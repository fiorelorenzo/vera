//! The chat of a person with each agent, where a job comes from, and what ended and was not shown yet.

use crate::{Fresh, alone_with_roles};
use sqlx::types::Uuid;
use sqlx::{
    AssertSqlSafe, ConnectOptions, Connection,
    postgres::{PgConnectOptions, PgConnection},
};
use std::{path::Path, str::FromStr};
use vera_database::{Database, Error, StartWith};
use vera_domain::conversation::chat_id;
use vera_protocol::{
    AccountId, ActionId, AgentId, Character, Colour, ConversationId, Ending, Figure, Look,
    MessageId, ModelChoice, ModelKind, ModelPick, ModelProfile, Notice, Reach, Refusal, Role,
    SpaceId, SpaceKind, Summary, Unseen, What, runner::Report,
};

struct Story {
    luca: AccountId,
    sara: AccountId,
    giulia: AccountId,
    /// Luca's own space.
    own: SpaceId,
    north: SpaceId,
    /// Luca's own agent, and one of the team.
    elia: AgentId,
    mattia: AgentId,
}

fn look() -> Look {
    Look {
        colour: Colour::Blue,
        figure: Figure::Character(Character::Pebble),
    }
}

async fn own_space(db: &Database, who: AccountId) -> SpaceId {
    let spaces = db.spaces(who).await.unwrap();
    let own = spaces.iter().find(|s| s.kind == SpaceKind::Personal);
    own.unwrap().id
}

async fn story(db: &Database) -> Story {
    let (luca, _) = db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = db.open_account("Sara", "sara@example.com").await.unwrap();
    let (giulia, _) = db
        .open_account("Giulia", "giulia@example.com")
        .await
        .unwrap();
    let north = db.make_team(luca, "Studio Nord").await.unwrap();
    db.join(north, sara, Role::Member).await.unwrap();
    db.join(north, giulia, Role::Guest).await.unwrap();
    let elia = db
        .add_agent(luca, "Elia", Some(&look()), None)
        .await
        .unwrap();
    let mattia = db
        .add_agent(luca, "Mattia", Some(&look()), Some(north))
        .await
        .unwrap();
    Story {
        luca,
        sara,
        giulia,
        own: own_space(db, luca).await,
        north,
        elia,
        mattia,
    }
}

fn why<T: std::fmt::Debug>(result: Result<T, Error>) -> Refusal {
    match result {
        Err(Error::No(why)) => why,
        other => panic!("{other:?}"),
    }
}

async fn open_chat(
    db: &Database,
    who: AccountId,
    id: ConversationId,
    space: SpaceId,
    agent: AgentId,
) -> Result<(), Error> {
    let with = StartWith {
        agent: Some(agent),
        chat: true,
        origin: None,
        ..StartWith::default()
    };
    db.start_with(who, id, space, "", Reach::Private, with)
        .await
}

async fn job(
    db: &Database,
    who: AccountId,
    space: SpaceId,
    reach: Reach,
    agent: Option<AgentId>,
    origin: Option<ConversationId>,
) -> ConversationId {
    let id = ConversationId::new();
    let with = StartWith {
        agent,
        chat: false,
        origin,
        ..StartWith::default()
    };
    db.start_with(who, id, space, "Il listino", reach, with)
        .await
        .unwrap();
    id
}

async fn summary(db: &Database, who: AccountId, id: ConversationId) -> Summary {
    db.summary(who, id).await.unwrap().unwrap()
}

#[tokio::test]
async fn two_devices_that_start_the_chat_at_once_end_with_one() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    // Many agents, each a new race of the same two devices.
    for round in 0..25 {
        let agent =
            t.db.add_agent(s.luca, &format!("Agente {round}"), Some(&look()), None)
                .await
                .unwrap();
        let id = chat_id(s.luca, agent);
        let device = || {
            let (db, who, own) = (t.db.clone(), s.luca, s.own);
            tokio::spawn(async move {
                open_chat(&db, who, id, own, agent).await.unwrap();
                db.say(who, id, MessageId::new(), "Ci sei?").await.unwrap()
            })
        };
        let (first, second) = (device(), device());
        let mut numbers = vec![first.await.unwrap(), second.await.unwrap()];
        numbers.sort();
        // Both words are there, each with its own events: a message and that it waits for the agent.
        assert_eq!(numbers, [1, 3], "round {round}");
        let seen = summary(&t.db, s.luca, id).await;
        assert!(seen.chat && seen.title.is_empty() && seen.reach == Reach::Private);
        let all = t.db.summaries(s.luca).await.unwrap();
        let with_it = all.iter().filter(|c| c.agent == Some(agent)).count();
        assert_eq!(with_it, 1, "round {round}");
    }
    t.end().await;
}

#[tokio::test]
async fn a_chat_is_one_for_each_person_and_agent_and_private() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    let luca = chat_id(s.luca, s.mattia);
    let sara = chat_id(s.sara, s.mattia);
    // Nobody takes the id of another's chat, as a job or as their own chat, before or after it is there.
    let squat = async || {
        let as_job =
            t.db.start(s.sara, luca, s.north, "Mio", Reach::Private)
                .await;
        assert_eq!(why(as_job), Refusal::NotAllowed);
        let as_chat = open_chat(&t.db, s.sara, luca, s.north, s.mattia).await;
        assert_eq!(why(as_chat), Refusal::NotAllowed);
    };
    squat().await;
    open_chat(&t.db, s.luca, luca, s.north, s.mattia)
        .await
        .unwrap();
    open_chat(&t.db, s.sara, sara, s.north, s.mattia)
        .await
        .unwrap();
    squat().await;
    for (who, mine, theirs) in [(s.luca, luca, sara), (s.sara, sara, luca)] {
        assert!(summary(&t.db, who, mine).await.chat);
        assert_eq!(t.db.summary(who, theirs).await.unwrap(), None);
        assert_eq!(why(t.db.read(who, theirs, 0).await), Refusal::Unknown);
    }
    // Private, with no id but its own, in the agent's space or the person's own, and shown to no guest.
    let open = StartWith {
        agent: Some(s.elia),
        chat: true,
        origin: None,
        ..StartWith::default()
    };
    let shared =
        t.db.start_with(
            s.luca,
            chat_id(s.luca, s.elia),
            s.own,
            "",
            Reach::Space,
            open,
        )
        .await;
    assert_eq!(why(shared), Refusal::NotAllowed);
    let other = open_chat(&t.db, s.luca, ConversationId::new(), s.own, s.elia).await;
    assert_eq!(why(other), Refusal::NotAllowed);
    let away = open_chat(&t.db, s.luca, chat_id(s.luca, s.elia), s.north, s.elia).await;
    assert_eq!(why(away), Refusal::Unknown);
    let shown = t.db.open_to(s.luca, luca, s.giulia).await;
    assert_eq!(why(shown), Refusal::NotAllowed);

    // The database says the same by itself.
    let mut tx = t.db.seen_by(s.luca).await.unwrap();
    let guest = sqlx::query(
        "insert into opening (conversation_id, space_id, account_id) values ($1, $2, $3)",
    )
    .bind(luca.0)
    .bind(s.north.0)
    .bind(s.giulia.0)
    .execute(&mut *tx)
    .await;
    assert!(
        guest.is_err(),
        "a chat was shown to a guest past the program"
    );
    drop(tx);
    // A second chat with the same agent, under an id made like a chat's.
    let forged = ConversationId(uuid::Uuid::new_v8([7; 16]));
    for (id, reach, chat) in [
        (forged, "private", true),
        (ConversationId::new(), "private", true),
        (forged, "private", false),
    ] {
        let mut tx = t.db.seen_by(s.luca).await.unwrap();
        let added = sqlx::query(
            "insert into conversation (id, space_id, author_id, title, reach, agent_id, chat)
             values ($1, $2, $3, '', $4, $5, $6)",
        )
        .bind(id.0)
        .bind(s.north.0)
        .bind(s.luca.0)
        .bind(reach)
        .bind(s.mattia.0)
        .bind(chat)
        .execute(&mut *tx)
        .await;
        assert!(added.is_err(), "{id:?} {chat}");
    }

    // It cannot be deleted: nothing of a conversation can. Without its agent it stays, and is nobody's chat.
    let mut tx = t.db.seen_by(s.luca).await.unwrap();
    let deleted = sqlx::query("delete from conversation where id = $1")
        .bind(luca.0)
        .execute(&mut *tx)
        .await;
    assert!(deleted.is_err());
    drop(tx);
    t.db.say(s.luca, luca, MessageId::new(), "Restano")
        .await
        .unwrap();
    let mut tx = t.db.seen_by(s.luca).await.unwrap();
    sqlx::query("delete from agent where id = $1")
        .bind(s.mattia.0)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    let left = summary(&t.db, s.luca, luca).await;
    assert!(!left.chat && left.agent.is_none() && left.last > 0);
    // A device that never heard of it starting it again is answered, and loses nothing.
    open_chat(&t.db, s.luca, luca, s.north, s.mattia)
        .await
        .unwrap();
    t.end().await;
}

/// A database brought up to migration `version` and no further, to put in it what was there before the next one. With
/// it: the migrations, the lock on the roles to let go once they are done, its name and the connection that drops it.
async fn at_version(
    version: i64,
) -> (
    PgConnection,
    sqlx::migrate::Migrator,
    PgConnection,
    String,
    PgConnection,
) {
    let admin = std::env::var("VERA_TEST_DATABASE").unwrap();
    let admin = PgConnectOptions::from_str(&admin).unwrap();
    let name = format!("vera_test_{}", uuid::Uuid::new_v4().simple());
    let mut cluster = admin.connect().await.unwrap();
    sqlx::query(AssertSqlSafe(format!("create database {name}")))
        .execute(&mut cluster)
        .await
        .unwrap();
    let mut db = admin.clone().database(&name).connect().await.unwrap();
    let migrations = Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/migrations"));
    let migrator = sqlx::migrate::Migrator::new(migrations).await.unwrap();
    let alone = alone_with_roles().await;
    migrator.run_to(version, &mut db).await.unwrap();
    (db, migrator, alone, name, cluster)
}

async fn drop_database(db: PgConnection, cluster: &mut PgConnection, name: &str) {
    db.close().await.unwrap();
    sqlx::query(AssertSqlSafe(format!("drop database {name} with (force)")))
        .execute(cluster)
        .await
        .unwrap();
}

#[tokio::test]
async fn the_oldest_private_conversation_with_an_agent_becomes_the_chat() {
    let t = Fresh::new().await;
    // A database of before chats, with conversations in it, brought up to date.
    let (mut db, migrator, alone, name, mut cluster) = at_version(13).await;
    let id = |n: u8| uuid::Uuid::from_u128(u128::from(n));
    let [luca, own, north, elia, silvia, mattia] = [1, 2, 3, 4, 5, 6].map(id);
    let seed = format!(
        "insert into account (id, name, email) values ('{luca}', 'Luca', 'luca@example.com');
         insert into space (id, kind, name) values ('{own}', 'personal', 'Luca'), ('{north}', 'team', 'Studio Nord');
         insert into membership values ('{own}', 'personal', '{luca}', 'owner'), ('{north}', 'team', '{luca}', 'owner');
         insert into agent (id, name, look, account_id) values ('{elia}', 'Elia', '{{}}', '{luca}'),
             ('{silvia}', 'Silvia', '{{}}', '{luca}');
         insert into agent (id, name, look, space_id) values ('{mattia}', 'Mattia', '{{}}', '{north}');"
    );
    sqlx::raw_sql(AssertSqlSafe(seed))
        .execute(&mut db)
        .await
        .unwrap();
    // Each with the day its first words were said, which is not the order of the ids.
    let conversations = [
        (10, own, Some(elia), "private", Some(3)),
        (11, own, Some(elia), "private", Some(2)),
        (12, own, Some(elia), "space", Some(1)),
        (13, own, Some(silvia), "private", None),
        (14, own, None, "private", Some(1)),
        (15, north, Some(mattia), "private", Some(1)),
        (16, north, Some(elia), "private", Some(1)),
    ];
    for (n, space, agent, reach, day) in conversations {
        sqlx::query(
            "insert into conversation (id, space_id, author_id, title, reach, agent_id)
             values ($1, $2, $3, 'Il listino', $4, $5)",
        )
        .bind(id(n))
        .bind(space)
        .bind(luca)
        .bind(reach)
        .bind(agent)
        .execute(&mut db)
        .await
        .unwrap();
        if let Some(day) = day {
            sqlx::query(
                "insert into event (conversation_id, n, at, what, message_id, author_kind, author_id, text)
                 values ($1, 1, make_date(2026, 12, $2), 'said', $1, 'person', $3, 'Ciao')",
            )
            .bind(id(n))
            .bind(day)
            .bind(luca)
            .execute(&mut db)
            .await
            .unwrap();
        }
    }
    migrator.run_to(14, &mut db).await.unwrap();
    alone.close().await.unwrap();

    let chats: Vec<uuid::Uuid> =
        sqlx::query_scalar("select id from conversation where chat order by id")
            .fetch_all(&mut db)
            .await
            .unwrap();
    assert_eq!(chats, [id(11), id(13)]);
    drop_database(db, &mut cluster, &name).await;
    t.end().await;
}

#[tokio::test]
async fn where_a_job_comes_from_is_told_only_to_who_reads_both() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    let chat = chat_id(s.luca, s.mattia);
    open_chat(&t.db, s.luca, chat, s.north, s.mattia)
        .await
        .unwrap();
    let shared = job(&t.db, s.luca, s.north, Reach::Space, None, None).await;
    let from_chat = job(&t.db, s.luca, s.north, Reach::Space, None, Some(chat)).await;
    let from_shared = job(&t.db, s.sara, s.north, Reach::Space, None, Some(shared)).await;
    // From what the person cannot read: the job starts, and says nothing of it.
    let blind = job(&t.db, s.sara, s.north, Reach::Space, None, Some(chat)).await;
    let nowhere = job(
        &t.db,
        s.sara,
        s.north,
        Reach::Space,
        None,
        Some(ConversationId::new()),
    )
    .await;

    for who in [s.luca, s.sara] {
        let origin = async |id| summary(&t.db, who, id).await.origin;
        assert_eq!(origin(from_shared).await, Some(shared));
        assert_eq!(origin(blind).await, None);
        assert_eq!(origin(nowhere).await, None);
        let mine = (who == s.luca).then_some(chat);
        assert_eq!(origin(from_chat).await, mine);
        let listed = t.db.summaries(who).await.unwrap();
        let listed = listed.iter().find(|c| c.id == from_chat).unwrap();
        assert_eq!(listed.origin, mine);
        // The database by itself, asked with no condition at all.
        let mut tx = t.db.seen_by(who).await.unwrap();
        let rows: Vec<(uuid::Uuid, uuid::Uuid)> =
            sqlx::query_as("select conversation_id, from_id from origin")
                .fetch_all(&mut *tx)
                .await
                .unwrap();
        let mut expected = vec![(from_shared.0, shared.0)];
        expected.extend(mine.map(|chat| (from_chat.0, chat.0)));
        expected.sort();
        let mut rows = rows;
        rows.sort();
        assert_eq!(rows, expected);
    }
    // Nor does it let one be written that points at what is not seen, or is said of another's.
    let own_job = job(&t.db, s.sara, s.north, Reach::Space, None, None).await;
    for (job, from) in [(own_job, chat), (shared, from_shared)] {
        let mut tx = t.db.seen_by(s.sara).await.unwrap();
        let added = sqlx::query("insert into origin (conversation_id, from_id) values ($1, $2)")
            .bind(job.0)
            .bind(from.0)
            .execute(&mut *tx)
            .await;
        assert!(added.is_err(), "{job:?} {from:?}");
    }
    t.end().await;
}

/// A job of Luca with a computer, which ends turns in it.
struct Working {
    id: ConversationId,
    runner: vera_database::Runner,
    lease: i64,
    reported: i64,
}

async fn computer(t: &Fresh, s: &Story) -> vera_database::Runner {
    let (_, token) = t.db.add_computer(s.luca, "Portatile").await.unwrap();
    t.db.runner(&token).await.unwrap().unwrap()
}

impl Working {
    async fn new(t: &Fresh, s: &Story, runner: vera_database::Runner) -> Self {
        let id = job(&t.db, s.luca, s.north, Reach::Space, Some(s.mattia), None).await;
        t.db.say(s.luca, id, MessageId::new(), "Prepara il listino")
            .await
            .unwrap();
        let held = t.db.holds(runner).await.unwrap();
        let lease = held.iter().find(|h| h.conversation == id).unwrap().lease;
        Self {
            id,
            runner,
            lease,
            reported: 0,
        }
    }

    async fn report(&mut self, t: &Fresh, what: What) {
        self.reported += 1;
        let report = Report::Add { what };
        t.db.report(self.runner, self.id, self.lease, self.reported, &report)
            .await
            .unwrap();
    }

    /// Ends a turn and gives the number it ended with.
    async fn turn(&mut self, t: &Fresh, s: &Story, ending: Ending) -> i64 {
        let turn = What::Turn {
            ending,
            error: None,
            model: None,
            usage: Default::default(),
            paid: None,
        };
        self.report(t, turn).await;
        summary(&t.db, s.luca, self.id).await.last
    }
}

#[tokio::test]
async fn an_end_stays_in_front_of_each_person_until_they_see_it() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    let runner = computer(&t, &s).await;
    let mut job = Working::new(&t, &s, runner).await;
    let id = job.id;
    let unseen = async |who| summary(&t.db, who, id).await.unseen;
    assert_eq!(unseen(s.luca).await, None);

    let n = job.turn(&t, &s, Ending::Done).await;
    let done = Some(Unseen {
        ending: Ending::Done,
        n,
    });
    assert_eq!((unseen(s.luca).await, unseen(s.sara).await), (done, done));
    // Shown up to before the end: still news. Up to it: no longer, for that person alone.
    t.db.mark_seen(s.luca, id, n - 1).await.unwrap();
    assert_eq!(unseen(s.luca).await, done);
    t.db.mark_seen(s.luca, id, n).await.unwrap();
    assert_eq!((unseen(s.luca).await, unseen(s.sara).await), (None, done));
    // A device that is behind does not bring it back.
    t.db.mark_seen(s.luca, id, 0).await.unwrap();
    assert_eq!(unseen(s.luca).await, None);
    // Nor does one that claims to be ahead hide what comes later.
    t.db.mark_seen(s.luca, id, i64::MAX).await.unwrap();
    let n = job.turn(&t, &s, Ending::Failed).await;
    let failed = Some(Unseen {
        ending: Ending::Failed,
        n,
    });
    assert_eq!(unseen(s.luca).await, failed);

    // Many devices at once, in any order: the furthest counts. Many times.
    for round in 0..25 {
        let n = job.turn(&t, &s, Ending::Done).await;
        let all: Vec<_> = [n, n - 1, 0, n - 2]
            .into_iter()
            .map(|upto| {
                let (db, who) = (t.db.clone(), s.luca);
                tokio::spawn(async move { db.mark_seen(who, id, upto).await.unwrap() })
            })
            .collect();
        for one in all {
            one.await.unwrap();
        }
        assert_eq!(unseen(s.luca).await, None, "round {round}");
    }

    // Nobody sees for another, nor reads how far another has seen.
    t.db.mark_seen(s.sara, id, 1).await.unwrap();
    assert_eq!(why(t.db.mark_seen(s.giulia, id, n).await), Refusal::Unknown);
    let mut tx = t.db.seen_by(s.sara).await.unwrap();
    let rows: Vec<uuid::Uuid> = sqlx::query_scalar("select account_id from seen")
        .fetch_all(&mut *tx)
        .await
        .unwrap();
    assert_eq!(rows, [s.sara.0]);
    let forged = sqlx::query("update seen set n = 1000 where account_id = $1")
        .bind(s.luca.0)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(forged.rows_affected(), 0);
    let forged =
        sqlx::query("insert into seen (conversation_id, account_id, n) values ($1, $2, 1000)")
            .bind(id.0)
            .bind(s.giulia.0)
            .execute(&mut *tx)
            .await;
    assert!(forged.is_err());
    t.end().await;
}

#[tokio::test]
async fn a_computer_that_loses_work_stops_it_and_one_at_rest_says_nothing() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    let runner = computer(&t, &s).await;
    let mut resting = Working::new(&t, &s, runner).await;
    let done = Some(Unseen {
        n: resting.turn(&t, &s, Ending::Done).await,
        ending: Ending::Done,
    });
    let mut working = Working::new(&t, &s, runner).await;
    working
        .report(
            &t,
            What::Step {
                step: "1".into(),
                tool: "read".into(),
                intent: None,
                input: "{}".into(),
                more: false,
            },
        )
        .await;
    let removed = t.db.remove_computer(s.luca, runner.computer).await;
    assert!(removed.unwrap());
    // What was at rest ended as it had: nothing says that it was stopped.
    assert_eq!(summary(&t.db, s.luca, resting.id).await.unseen, done);
    let stopped = summary(&t.db, s.luca, working.id).await.unseen.unwrap();
    assert_eq!(stopped.ending, Ending::Stopped);
    t.end().await;
}

#[tokio::test]
async fn nobody_but_its_person_reads_or_writes_a_choice_of_models() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    let choice = ModelChoice {
        profile: ModelProfile::Best,
        chains: [(
            ModelKind::Chat,
            vec![ModelPick {
                account: Uuid::new_v4(),
                model: "opus".to_owned(),
            }],
        )]
        .into(),
    };
    t.db.set_model_choice(s.luca, None, &choice).await.unwrap();
    t.db.set_model_choice(s.luca, Some(s.elia), &choice)
        .await
        .unwrap();
    // Sara sees the team's agent and has a choice of her own for it; Luca's own agent she does not see.
    t.db.set_model_choice(s.sara, Some(s.mattia), &choice)
        .await
        .unwrap();
    let refused = t.db.set_model_choice(s.sara, Some(s.elia), &choice).await;
    assert_eq!(why(refused), Refusal::Unknown);
    assert_eq!(t.db.model_choices(s.sara).await.unwrap().len(), 1);
    assert_eq!(t.db.model_choices(s.luca).await.unwrap().len(), 2);

    // A query that forgot whose rows it wants still reads and changes only its own.
    let rows = async |who| {
        let mut tx = t.db.seen_by(who).await.unwrap();
        let rows: Vec<Uuid> = sqlx::query_scalar("select account_id from model_choice")
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        rows
    };
    assert_eq!(rows(s.sara).await, [s.sara.0]);
    assert_eq!(rows(s.giulia).await, Vec::<Uuid>::new());
    let mut tx = t.db.seen_by(s.sara).await.unwrap();
    let gone = sqlx::query("delete from model_choice")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(gone.rows_affected(), 1);
    let forged = sqlx::query(
        "insert into model_choice (account_id, profile, chains) values ($1, 'fast', '{}')",
    )
    .bind(s.luca.0)
    .execute(&mut *tx)
    .await;
    assert!(forged.is_err(), "a row in another's name was written");
    drop(tx);

    // An agent that acts for the person reads none of it.
    let mut tx = t.db.seen_by(s.luca).await.unwrap();
    sqlx::query("select set_config('app.agent', $1, true)")
        .bind(s.elia.0.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let seen: i64 = sqlx::query_scalar("select count(*) from model_choice")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(seen, 0);
}

#[tokio::test]
async fn a_model_chosen_before_the_choices_is_carried_into_them() {
    let (mut db, migrator, alone, name, mut cluster) = at_version(20).await;
    let id = |n: u8| uuid::Uuid::from_u128(u128::from(n));
    let [luca, own, north, elia, mattia, account] = [1, 2, 3, 4, 5, 6].map(id);
    let seed = format!(
        "insert into account (id, name, email) values ('{luca}', 'Luca', 'luca@example.com');
         insert into space (id, kind, name) values ('{own}', 'personal', 'Luca'), ('{north}', 'team', 'Studio Nord');
         insert into membership values ('{own}', 'personal', '{luca}', 'owner'), ('{north}', 'team', '{luca}', 'owner');
         insert into data_key (account_id, version, wrapped, master) values ('{luca}', 1, '', '12345678');
         insert into secret (id, account_id, kind, name, key_version, sealed, added_by)
             values ('{account}', '{luca}', 'provider_account', 'Claude', 1, '', '{luca}');
         insert into provider_account (id, account_id, provider, way, kind)
             values ('{account}', '{luca}', 'anthropic', 'anthropic', 'sign_in');
         insert into agent (id, name, look, account_id, model)
             values ('{elia}', 'Elia', '{{}}', '{luca}', 'anthropic/claude-opus-5-6');
         insert into agent (id, name, look, space_id, model)
             values ('{mattia}', 'Mattia', '{{}}', '{north}', 'openai/gpt-6');
         insert into permission_default (account_id, mode, model) values ('{luca}', 'auto', 'anthropic/claude-haiku-5-5');"
    );
    sqlx::raw_sql(AssertSqlSafe(seed))
        .execute(&mut db)
        .await
        .unwrap();
    migrator.run_to(21, &mut db).await.unwrap();
    alone.close().await.unwrap();

    let chosen: Vec<(Option<uuid::Uuid>, String)> =
        sqlx::query_as("select agent_id, chains from model_choice order by agent_id nulls first")
            .fetch_all(&mut db)
            .await
            .unwrap();
    // Mattia's model is of a provider Luca has no account of: nothing to carry.
    let agents: Vec<_> = chosen.iter().map(|(agent, _)| *agent).collect();
    assert_eq!(agents, [None, Some(elia)]);
    let chains = |at: usize| serde_json::from_str::<serde_json::Value>(&chosen[at].1).unwrap();
    let pick = |model: &str| serde_json::json!([{ "account": account, "model": model }]);
    let check = pick("claude-haiku-5-5");
    assert_eq!(chains(0), serde_json::json!({ "check": check }));
    let opus = pick("claude-opus-5-6");
    assert_eq!(
        chains(1),
        serde_json::json!({ "chat": opus, "complex": opus, "check": check })
    );
    drop_database(db, &mut cluster, &name).await;
}

#[tokio::test]
async fn whether_paid_accounts_go_on_is_for_each_person_alone_to_say_and_see() {
    // And a yes for one job is its author's alone: see the end.
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    assert!(!t.db.paid_goes_on(s.luca).await.unwrap(), "on before a yes");
    t.db.set_paid_goes_on(s.luca, true).await.unwrap();
    // A new choice of models leaves it as it is.
    t.db.set_model_choice(s.luca, None, &ModelChoice::default())
        .await
        .unwrap();
    assert!(t.db.paid_goes_on(s.luca).await.unwrap());

    // Sara, of the same team, neither sees his yes nor changes it with hers, and he not hers.
    assert!(!t.db.paid_goes_on(s.sara).await.unwrap());
    t.db.set_paid_goes_on(s.sara, false).await.unwrap();
    assert!(t.db.paid_goes_on(s.luca).await.unwrap());
    let mut tx = t.db.seen_by(s.sara).await.unwrap();
    let changed = sqlx::query("update model_choice set paid_goes_on = false where account_id = $1")
        .bind(s.luca.0)
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(changed.rows_affected(), 0);
    drop(tx);

    // Nor does an agent that acts for him.
    let mut tx = t.db.seen_by(s.luca).await.unwrap();
    sqlx::query("select set_config('app.agent', $1, true)")
        .bind(s.elia.0.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let changed = sqlx::query("update model_choice set paid_goes_on = false")
        .execute(&mut *tx)
        .await
        .unwrap();
    assert_eq!(changed.rows_affected(), 0);
    drop(tx);

    // One answer for all the agents: none has one of its own.
    t.db.set_model_choice(s.luca, Some(s.elia), &ModelChoice::default())
        .await
        .unwrap();
    let mut tx = t.db.seen_by(s.luca).await.unwrap();
    let forged = sqlx::query("update model_choice set paid_goes_on = true where agent_id = $1")
        .bind(s.elia.0)
        .execute(&mut *tx)
        .await;
    assert!(forged.is_err());
    drop(tx);

    // The yes for one job: Sara writes in Luca's conversation with the team's agent, and says nothing of his money.
    let job = ConversationId::new();
    t.db.start_with(
        s.luca,
        job,
        s.north,
        "Il listino",
        Reach::Space,
        Some(s.mattia),
    )
    .await
    .unwrap();
    assert_eq!(why(t.db.go_on_paid(s.sara, job).await), Refusal::Unknown);
    let mut tx = t.db.seen_by(s.sara).await.unwrap();
    let forged = sqlx::query("update conversation set paid_until = 'infinity' where id = $1")
        .bind(job.0)
        .execute(&mut *tx)
        .await;
    assert!(forged.is_err(), "a colleague allowed his money");
    drop(tx);
    t.db.go_on_paid(s.luca, job).await.unwrap();
}

/// A job that goes on by itself and stops at the limit again does so a few times, and then waits for its person.
#[tokio::test]
async fn a_job_goes_on_by_itself_only_a_few_times_and_is_its_persons_to_stop() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    let runner = computer(&t, &s).await;
    let mut job = Working::new(&t, &s, runner).await;
    let failed = || What::Turn {
        ending: Ending::Failed,
        error: None,
        model: None,
        usage: Default::default(),
        paid: None,
    };
    // A minute from now: the wait is longer than that, whatever the provider said.
    let soon = || {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        i64::try_from(now.unwrap().as_millis()).unwrap() + 60_000
    };
    let id = job.id;
    let plan = vera_database::SecretId(ActionId::new().0);
    let resumes = async || summary(&t.db, s.luca, id).await.resumes_at;
    for _ in 0..3 {
        t.db.wait_for_plan(s.luca, job.id, plan, soon())
            .await
            .unwrap();
        assert_eq!(resumes().await, None, "waiting while the turn is under way");
        job.report(&t, failed()).await;
        assert!(resumes().await.unwrap() > soon() + 200_000);
        t.db.resume(s.luca, job.id).await.unwrap();
        assert_eq!(resumes().await, None);
    }
    t.db.wait_for_plan(s.luca, job.id, plan, soon())
        .await
        .unwrap();
    job.report(&t, failed()).await;
    assert_eq!(resumes().await, None, "a fourth time by itself");
    let page = t.db.read(s.luca, job.id, 0).await.unwrap();
    assert!(page.events.iter().any(|e| matches!(
        e.what,
        What::Notice {
            notice: Notice::StillLimited { tries: 3 }
        }
    )));

    // Its person's yes starts the count again, is shown to them alone, and a no to the switch takes it back.
    t.db.go_on_paid(s.luca, job.id).await.unwrap();
    assert!(summary(&t.db, s.luca, job.id).await.paying);
    t.db.set_paid_goes_on(s.luca, false).await.unwrap();
    assert!(!summary(&t.db, s.luca, job.id).await.paying);
    t.db.go_on_paid(s.luca, job.id).await.unwrap();
    t.db.stop_paying(s.luca, job.id).await.unwrap();
    assert!(!summary(&t.db, s.luca, job.id).await.paying);

    // Stopped while it waits, it waits no more.
    t.db.wait_for_plan(s.luca, job.id, plan, soon())
        .await
        .unwrap();
    job.report(&t, failed()).await;
    assert!(resumes().await.is_some());
    let last = t.db.read(s.luca, job.id, 0).await.unwrap().events.len() as i64;
    t.db.stop(s.luca, job.id, ActionId::new(), last)
        .await
        .unwrap();
    assert_eq!(resumes().await, None);

    // A yes in the chat, which has no end, has one.
    let chat = chat_id(s.luca, s.elia);
    open_chat(&t.db, s.luca, chat, s.own, s.elia).await.unwrap();
    t.db.go_on_paid(s.luca, chat).await.unwrap();
    let ends: bool = sqlx::query_scalar(
        "select paid_until < now() + interval '6 hours' from conversation where id = $1",
    )
    .bind(chat.0)
    .fetch_one(&mut t.place.connect().await.unwrap())
    .await
    .unwrap();
    assert!(ends);
    t.end().await;
}
