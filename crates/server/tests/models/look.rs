//! Whatever makes a token go, the computer that holds the conversation gets a new one at the next look, or the
//! conversation says why not. The computer here only says hello and listens.

use crate::world::{Person, World};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use sqlx::{ConnectOptions, Connection};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{sync::mpsc, task::JoinHandle, time};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest, http::header::AUTHORIZATION},
};
use vera_protocol::{
    Character, Colour, ComputerId, ConversationId, DeviceKind, Ending, Fault, Figure, Look,
    MessageId, Notice, Reach, Role, SpaceId, SpaceKind, VERSION, What,
    runner::{FromRunner, Hold, Models, Report, ToRunner},
};

const PATIENCE: Duration = Duration::from_secs(30);

type Given = Arc<Mutex<HashMap<ConversationId, Models>>>;

/// The lease of each conversation the computer holds, and the number of its last report.
type Held = Arc<Mutex<HashMap<ConversationId, (i64, i64)>>>;

pub(crate) struct Computer {
    /// What it says of its conversations.
    says: mpsc::UnboundedSender<FromRunner>,
    id: ComputerId,
    /// What each conversation was last given.
    given: Given,
    held: Held,
    line: JoinHandle<()>,
}

impl Drop for Computer {
    fn drop(&mut self) {
        self.line.abort();
    }
}

impl Computer {
    /// Its line is kept apart from the test, pinging so that it is not taken for gone.
    pub(crate) async fn connect(world: &World, id: ComputerId, token: &str) -> Self {
        let mut request = format!("ws://{}/runner", world.server.address)
            .into_client_request()
            .unwrap();
        let bearer = format!("Bearer {token}").parse().unwrap();
        request.headers_mut().insert(AUTHORIZATION, bearer);
        let (mut socket, _) = connect_async(request).await.unwrap();
        let hello = FromRunner::Hello {
            protocol: VERSION,
            missing: None,
        };
        let hello = serde_json::to_string(&hello).unwrap();
        socket.send(Message::text(hello)).await.unwrap();
        let given = Given::default();
        let heard = given.clone();
        let held = Held::default();
        let holds_now = held.clone();
        let (says, mut said) = mpsc::unbounded_channel::<FromRunner>();
        let line = tokio::spawn(async move {
            let mut pings = time::interval(Duration::from_secs(2));
            loop {
                let frame = tokio::select! {
                    frame = socket.next() => frame,
                    Some(say) = said.recv() => {
                        let say = serde_json::to_string(&say).unwrap();
                        socket.send(Message::text(say)).await.unwrap();
                        continue;
                    }
                    _ = pings.tick() => {
                        socket.send(Message::Ping("".into())).await.unwrap();
                        continue;
                    }
                };
                let Message::Text(text) = frame.unwrap().unwrap() else {
                    continue;
                };
                let take = |h: Hold| {
                    let mut holds = holds_now.lock().unwrap();
                    holds.entry(h.conversation).or_insert((h.lease, h.reported));
                    h.models.map(|m| (h.conversation, m))
                };
                let now: Vec<(ConversationId, Models)> = match serde_json::from_str(&text).unwrap()
                {
                    ToRunner::Welcome { holds, .. } => holds.into_iter().filter_map(take).collect(),
                    ToRunner::Give { hold } => take(hold).into_iter().collect(),
                    ToRunner::Models {
                        conversation,
                        models,
                        ..
                    } => vec![(conversation, models)],
                    _ => Vec::new(),
                };
                heard.lock().unwrap().extend(now);
            }
        });
        Self {
            says,
            id,
            given,
            held,
            line,
        }
    }

    fn busy(&self, conversation: ConversationId, lease: i64, busy: bool) {
        let said = FromRunner::Busy {
            conversation,
            lease,
            busy,
        };
        self.says.send(said).unwrap();
    }

    /// Says that the turn under way failed.
    pub(crate) fn failed(&self, conversation: ConversationId) {
        let (lease, seq) = {
            let mut held = self.held.lock().unwrap();
            let (lease, last) = held.get_mut(&conversation).expect("not held");
            *last += 1;
            (*lease, *last)
        };
        let what = What::Turn {
            ending: Ending::Failed,
            error: None,
            model: None,
            usage: Default::default(),
            paid: None,
        };
        let said = FromRunner::Report {
            conversation,
            lease,
            seq,
            report: Report::Add { what },
        };
        self.says.send(said).unwrap();
    }

    /// What the conversation was last given to run on.
    pub(crate) fn models(&self, conversation: ConversationId) -> Models {
        let given = self.given.lock().unwrap();
        given.get(&conversation).expect("nothing was given").clone()
    }

    pub(crate) fn token(&self, conversation: ConversationId) -> Option<String> {
        self.given.lock().unwrap().get(&conversation)?.token.clone()
    }

    /// Lets the server take a few looks.
    pub(crate) async fn listen(&self, during: Duration) {
        time::sleep(during).await;
        assert!(!self.line.is_finished(), "the line was closed");
    }

    /// Waits for a token of the conversation other than `before`.
    pub(crate) async fn new_token(
        &self,
        conversation: ConversationId,
        before: Option<&str>,
    ) -> String {
        let end = Instant::now() + PATIENCE;
        loop {
            if let Some(token) = self.token(conversation)
                && Some(token.as_str()) != before
            {
                return token;
            }
            assert!(Instant::now() < end, "no new token: {:?}", self.given);
            self.listen(Duration::from_millis(200)).await;
        }
    }
}

pub(crate) async fn sql(world: &World, query: String) {
    sqlx::raw_sql(sqlx::AssertSqlSafe(query))
        .execute(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap();
}

async fn good(world: &World, token: &str) -> bool {
    world.t.db.model_reach(token).await.unwrap().is_some()
}

async fn agent(world: &World, person: &Person, space: Option<SpaceId>) -> vera_protocol::AgentId {
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let added = world
        .t
        .db
        .add_agent(person.account, "Elia", Some(&look), space);
    added.await.unwrap()
}

/// A conversation of the person with words waiting, which the computer holds.
pub(crate) async fn asked(
    world: &World,
    person: &Person,
    space: SpaceId,
    on: ComputerId,
) -> ConversationId {
    let db = &world.t.db;
    let agent = agent(world, person, None).await;
    let conversation = ConversationId::new();
    db.start_with(
        person.account,
        conversation,
        space,
        "",
        Reach::Private,
        Some(agent),
    )
    .await
    .unwrap();
    db.give(person.account, conversation, on).await.unwrap();
    db.say(person.account, conversation, MessageId::new(), "Ciao")
        .await
        .unwrap();
    conversation
}

pub(crate) async fn own(world: &World, person: &Person) -> SpaceId {
    let spaces = world.t.db.spaces(person.account).await.unwrap();
    spaces
        .iter()
        .find(|s| s.kind == SpaceKind::Personal)
        .unwrap()
        .id
}

pub(crate) async fn notices(
    world: &World,
    person: &Person,
    conversation: ConversationId,
) -> Vec<Notice> {
    let page = world.t.db.read(person.account, conversation, 0).await;
    page.unwrap()
        .events
        .into_iter()
        .filter_map(|event| match event.what {
            What::Notice { notice } => Some(notice),
            _ => None,
        })
        .collect()
}

async fn told(
    world: &World,
    person: &Person,
    computer: &Computer,
    conversation: ConversationId,
    notice: Notice,
) {
    let end = Instant::now() + PATIENCE;
    loop {
        let said = notices(world, person, conversation).await;
        if said.contains(&notice) {
            return;
        }
        assert!(Instant::now() < end, "never told {notice:?}: {said:?}");
        computer.listen(Duration::from_millis(200)).await;
    }
}

async fn tokens(world: &World, computer: ComputerId) -> i64 {
    sqlx::query_scalar("select count(*) from runner_token where computer_id = $1")
        .bind(computer.0)
        .fetch_one(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn whatever_takes_a_token_the_computer_gets_another_or_the_conversation_says_why() {
    // A look every second.
    let world = World::with(&[("VERA_MODEL_TOKEN_SECONDS", "4")]).await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let db = &world.t.db;
    let (id, secret) = db.add_computer(sara.account, "Portatile").await.unwrap();
    let conversation = asked(&world, &sara, own(&world, &sara).await, id).await;

    // A provider that takes long to say which models it has holds nothing up.
    world.set(json!({ "slowRefreshMs": 6000 })).await;
    sql(
        &world,
        "update provider_account set renew_at = now() - interval '1 second'".into(),
    )
    .await;
    let started = Instant::now();
    let computer = Computer::connect(&world, id, &secret).await;
    let end = Instant::now() + PATIENCE;
    while computer.given.lock().unwrap().is_empty() {
        assert!(Instant::now() < end, "never welcomed");
        computer.listen(Duration::from_millis(100)).await;
    }
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "the welcome waited"
    );
    let mut token = computer.new_token(conversation, None).await;
    assert!(good(&world, &token).await);

    // Signing another device out leaves a computer's tokens: they are no session's.
    let (other, _) = db
        .open_session(sara.account, "Telefono", DeviceKind::Phone)
        .await
        .unwrap();
    db.sign_out(sara.account, other).await.unwrap().unwrap();
    computer.listen(Duration::from_millis(1500)).await;
    assert_eq!(computer.token(conversation), Some(token.clone()));
    assert!(good(&world, &token).await, "signed out with a device");

    // Taken back by the person, run out, deleted by anything else, another agent, the conversation given anew.
    let (status, _) = world
        .api(&sara.session, "DELETE", "/api/models/tokens", None)
        .await;
    assert!(status < 300, "{status}");
    token = computer.new_token(conversation, Some(&token)).await;
    let another = agent(&world, &sara, None).await;
    for taken in [
        "update runner_token set expires_at = now()".to_owned(),
        "delete from runner_token".to_owned(),
        format!("update conversation set agent_id = '{}'", another.0),
        "update conversation set lease = lease + 1".to_owned(),
    ] {
        sql(&world, taken.clone()).await;
        assert!(!good(&world, &token).await, "{taken}");
        token = computer.new_token(conversation, Some(&token)).await;
        assert!(good(&world, &token).await, "{taken}");
    }

    // The account's sign-in ends: the conversation says so, and gets a token again once it is connected again.
    sql(&world, "update provider_account set ends_at = now()".into()).await;
    let ended = Notice::Account {
        provider: "anthropic".into(),
        fault: Fault::Ended,
        paid_off: false,
        name: "Anthropic (Claude Pro/Max)".into(),
        account: None,
        by_use: false,
    };
    told(&world, &sara, &computer, conversation, ended).await;
    // What the computer is told follows what the conversation says.
    computer.listen(Duration::from_millis(1500)).await;
    assert!(computer.token(conversation).is_none());
    assert_eq!(tokens(&world, computer.id).await, 0);
    sql(&world, "update provider_account set ends_at = null".into()).await;
    token = computer.new_token(conversation, Some(&token)).await;

    // Removed.
    let path = format!("/api/models/accounts/{account}");
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    told(&world, &sara, &computer, conversation, Notice::NoAccount).await;
    world.connect(&sara, "sara", "anthropic").await;
    token = computer.new_token(conversation, Some(&token)).await;

    // The computer has done with the words and says so, or not yet: the token follows what it says.
    let lease: i64 = sqlx::query_scalar("select lease from conversation where id = $1")
        .bind(conversation.0)
        .fetch_one(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap();
    computer.busy(conversation, lease, true);
    sql(&world, "update command set done = true".into()).await;
    computer.listen(Duration::from_millis(2500)).await;
    assert_eq!(computer.token(conversation), Some(token.clone()));
    assert!(good(&world, &token).await, "at work, with nothing ordered");
    computer.busy(conversation, lease, false);
    let end = Instant::now() + PATIENCE;
    while tokens(&world, computer.id).await > 0 {
        assert!(Instant::now() < end, "an idle conversation keeps its token");
        computer.listen(Duration::from_millis(200)).await;
    }
    // Woken by itself, as by something behind.
    computer.busy(conversation, lease, true);
    token = computer.new_token(conversation, Some(&token)).await;

    // Gone from the computer: the token goes, and none is given.
    let (second, _) = db.add_computer(sara.account, "Fisso").await.unwrap();
    db.give(sara.account, conversation, second).await.unwrap();
    assert!(!good(&world, &token).await, "moved");
    computer.listen(Duration::from_millis(1500)).await;
    assert_eq!(tokens(&world, computer.id).await, 0);

    // A computer taken away has its tokens taken back at once.
    db.give(sara.account, conversation, computer.id)
        .await
        .unwrap();
    db.say(sara.account, conversation, MessageId::new(), "Eccomi")
        .await
        .unwrap();
    token = computer.new_token(conversation, Some(&token)).await;
    assert!(db.remove_computer(sara.account, computer.id).await.unwrap());
    assert!(!good(&world, &token).await, "removed");

    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_teams_words_spend_their_authors_plan_only_after_one_yes() {
    let world = World::with(&[("VERA_MODEL_TOKEN_SECONDS", "4")]).await;
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    world.connect(&sara, "sara", "anthropic").await;
    let db = &world.t.db;
    let team = db.make_team(sara.account, "Studio").await.unwrap();
    let (id, secret) = db.add_computer(sara.account, "Portatile").await.unwrap();
    let first = asked(&world, &sara, team, id).await;
    let computer = Computer::connect(&world, id, &secret).await;
    let ask = Notice::AskPlan { space: team };
    told(&world, &sara, &computer, first, ask.clone()).await;
    computer.listen(Duration::from_millis(1500)).await;
    assert!(computer.token(first).is_none());
    assert_eq!(tokens(&world, id).await, 0);
    assert_eq!(notices(&world, &sara, first).await, [ask]);

    let path = format!("/api/spaces/{}/plan", team.0);
    let (status, _) = world.api(&luca.session, "POST", &path, None).await;
    assert_eq!(status, 404, "somebody else's team");
    let (status, _) = world.api(&sara.session, "POST", &path, None).await;
    assert_eq!(status, 204);
    let (_, plans) = world
        .api(&sara.session, "GET", "/api/models/plans", None)
        .await;
    assert_eq!(plans, json!([team.0]));
    let (_, plans) = world
        .api(&luca.session, "GET", "/api/models/plans", None)
        .await;
    assert_eq!(plans, json!([]), "somebody else's yes");
    computer.new_token(first, None).await;
    // Once for the team, not for each conversation.
    let second = asked(&world, &sara, team, id).await;
    let token = computer.new_token(second, None).await;
    assert!(notices(&world, &sara, second).await.is_empty());

    // Taken back: the answers under way lose their token at once.
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    assert!(!good(&world, &token).await, "withdrawn");
    let (_, plans) = world
        .api(&sara.session, "GET", "/api/models/plans", None)
        .await;
    assert_eq!(plans, json!([]));
    computer.listen(Duration::from_millis(1500)).await;
    assert_eq!(tokens(&world, id).await, 0);
    assert!(
        notices(&world, &sara, second)
            .await
            .contains(&Notice::AskPlan { space: team })
    );

    // Leaving the team takes the yes with it.
    let (status, _) = world.api(&luca.session, "POST", &path, None).await;
    assert_eq!(status, 404);
    db.join(team, luca.account, Role::Member).await.unwrap();
    let (status, _) = world.api(&luca.session, "POST", &path, None).await;
    assert_eq!(status, 204);
    db.remove(team, luca.account).await.unwrap();
    let kept: i64 = sqlx::query_scalar("select count(*) from plan_yes where account_id = $1")
        .bind(luca.account.0)
        .fetch_one(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap();
    assert_eq!(kept, 0);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_list_that_fails_after_a_reconnection_gives_no_token_and_takes_none_away() {
    let mut world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    let db = &world.t.db;
    let (id, secret) = db.add_computer(sara.account, "Portatile").await.unwrap();
    let conversation = asked(&world, &sara, own(&world, &sara).await, id).await;
    let computer = Computer::connect(&world, id, &secret).await;
    let token = computer.new_token(conversation, None).await;
    drop(computer);

    // The account service is gone, so a server started anew cannot learn which models there are.
    world.service.stop();
    world.server = world.service.server(&world.t);
    let computer = Computer::connect(&world, id, &secret).await;
    // A server started anew has not heard what the provider is called.
    let unlisted = Notice::Account {
        provider: "anthropic".into(),
        fault: Fault::Unreachable,
        paid_off: false,
        name: "anthropic".into(),
        account: None,
        by_use: false,
    };
    told(&world, &sara, &computer, conversation, unlisted).await;
    computer.listen(Duration::from_millis(1500)).await;
    assert!(
        computer.token(conversation).is_none(),
        "a token with no model"
    );
    assert!(
        good(&world, &token).await,
        "the turn under way lost its token"
    );
    assert_eq!(tokens(&world, id).await, 1);
    world.end().await;
}

/// Waits until something in this database waits for a lock: what a gate holds has been reached.
async fn reached(world: &World) {
    let mut c = world.t.place.connect().await.unwrap();
    let end = Instant::now() + PATIENCE;
    loop {
        let waiting: i64 = sqlx::query_scalar(
            "select count(*) from pg_stat_activity
             where datname = current_database() and wait_event_type = 'Lock'",
        )
        .fetch_one(&mut c)
        .await
        .unwrap();
        if waiting > 0 {
            return;
        }
        assert!(Instant::now() < end, "nothing came to the gate");
        time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_yes_taken_back_between_the_look_and_the_token_gives_no_token() {
    let world = World::with(&[("VERA_MODEL_TOKEN_SECONDS", "4")]).await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    let db = &world.t.db;
    let team = db.make_team(sara.account, "Studio").await.unwrap();
    let (id, secret) = db.add_computer(sara.account, "Portatile").await.unwrap();
    let conversation = asked(&world, &sara, team, id).await;
    let computer = Computer::connect(&world, id, &secret).await;
    let ask = Notice::AskPlan { space: team };
    told(&world, &sara, &computer, conversation, ask.clone()).await;
    // Every token ever made, whatever becomes of it after.
    sql(
        &world,
        "create table made (id uuid);
         create function note_made() returns trigger language plpgsql security definer as
             $$ begin insert into made values (new.id); return null; end $$;
         create trigger note_made after insert on runner_token for each row execute function note_made();"
            .into(),
    )
    .await;

    // The gate: the look reads the yes and the tokens freely, and stops where it gives one, which needs the
    // conversation.
    let mut gate = world.t.place.connect().await.unwrap();
    let mut held = gate.begin().await.unwrap();
    sqlx::query("select from conversation where id = $1 for update")
        .bind(conversation.0)
        .execute(&mut *held)
        .await
        .unwrap();
    let path = format!("/api/spaces/{}/plan", team.0);
    let (status, _) = world.api(&sara.session, "POST", &path, None).await;
    assert_eq!(status, 204);
    reached(&world).await;
    sqlx::query("delete from plan_yes")
        .execute(&mut *held)
        .await
        .unwrap();
    held.commit().await.unwrap();

    // No token was made, the line stays, and the words wait with their notice.
    computer.listen(Duration::from_millis(2500)).await;
    let made: i64 = sqlx::query_scalar("select count(*) from made")
        .fetch_one(&mut gate)
        .await
        .unwrap();
    assert_eq!(made, 0, "a token was made for a yes taken back");
    assert!(computer.token(conversation).is_none());
    assert_eq!(notices(&world, &sara, conversation).await, [ask]);
    // Said again, the same line carries the token.
    let (status, _) = world.api(&sara.session, "POST", &path, None).await;
    assert_eq!(status, 204);
    computer.new_token(conversation, None).await;
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_yes_said_while_leaving_the_team_leaves_none() {
    let world = World::new().await;
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    let db = &world.t.db;
    let team = db.make_team(sara.account, "Studio").await.unwrap();
    db.join(team, luca.account, Role::Member).await.unwrap();

    // The gate: a departure under way, not over yet.
    let mut gate = world.t.place.connect().await.unwrap();
    let mut held = gate.begin().await.unwrap();
    sqlx::query("delete from membership where space_id = $1 and account_id = $2")
        .bind(team.0)
        .bind(luca.account.0)
        .execute(&mut *held)
        .await
        .unwrap();
    let path = format!("/api/spaces/{}/plan", team.0);
    let said = world.api(&luca.session, "POST", &path, None);
    let leave = async {
        reached(&world).await;
        held.commit().await.unwrap();
    };
    let ((status, _), ()) = tokio::join!(said, leave);
    assert_eq!(status, 404);
    let kept: i64 = sqlx::query_scalar("select count(*) from plan_yes")
        .fetch_one(&mut gate)
        .await
        .unwrap();
    assert_eq!(kept, 0);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_signed_out_while_it_asks_for_a_token_gets_none() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    let db = &world.t.db;
    let space = own(&world, &sara).await;

    // The gate: the session has been checked, and the request stops where it reads the accounts.
    let mut gate = world.t.place.connect().await.unwrap();
    let mut held = gate.begin().await.unwrap();
    sqlx::query("lock table provider_account in access exclusive mode")
        .execute(&mut *held)
        .await
        .unwrap();
    let body = json!({ "space": space.0 });
    let asked = world.api(&sara.session, "POST", "/api/models/token", Some(body));
    let sign_out = async {
        reached(&world).await;
        sqlx::query("delete from session where account_id = $1")
            .bind(sara.account.0)
            .execute(&mut *held)
            .await
            .unwrap();
        held.commit().await.unwrap();
    };
    let ((status, _), ()) = tokio::join!(asked, sign_out);
    assert_eq!(status, 401);
    assert!(db.tokens(sara.account).await.unwrap().is_empty());
    world.end().await;
}
