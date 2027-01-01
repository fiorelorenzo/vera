//! Whatever began has an end in the log, whoever died, and whoever comes back says what it still holds.

use crate::{
    fresh::Fresh,
    kit::Server,
    model::Model,
    stage::{Computer, Line, Screen, Shown, omp, until, with_agent},
};
use serde_json::json;
use sqlx::ConnectOptions;
use std::time::Duration;
use vera_database::{Runner, Taken};
use vera_domain::access::Limit;
use vera_domain::conversation::Did;
use vera_protocol::{
    AccountId, ActionId, Ask, ConversationId, Decision, DeviceKind, Ending, How, MessageId, Notice,
    Reach, Refusal, RequestId, What, Where,
    runner::{Order, Report},
};

fn bash(command: &str) -> String {
    format!("@@bash {}", json!({ "command": command, "i": "Working" }))
}

/// A command that says when it has started and then takes long.
fn long(file: &str) -> String {
    bash(&format!("echo start >> {file}; sleep 120"))
}

/// The same command again and again: with [`Model::again`], what the agent calls after each cut.
fn again_and_again(file: &str) -> String {
    vec![long(file); 10].join("\n")
}

struct Story {
    t: Fresh,
    server: Server,
    model: Model,
    luca: AccountId,
    token: String,
    agent: vera_protocol::AgentId,
    computer: Computer,
    desk: Screen,
}

async fn story() -> Option<Story> {
    let omp = omp()?;
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    Some(Story {
        t,
        server,
        model,
        luca,
        token,
        agent,
        computer,
        desk,
    })
}

impl Story {
    /// Says yes to the card that waits.
    async fn allow(&self, talk: ConversationId) {
        self.desk
            .until(talk, "a permission", |s| !s.waiting().is_empty())
            .await;
        let request = self.desk.shown(talk).waiting()[0];
        self.desk
            .app
            .decide(talk, request, Decision::Allow)
            .await
            .unwrap();
        self.desk
            .until(talk, "the card closed", |s| !s.waiting().contains(&request))
            .await;
    }

    /// Waits until the command of [`long`] has started `times` times.
    async fn started(&self, file: &str, times: usize) {
        let file = self.computer.folder.0.join(file);
        until(
            &format!("{} started {times} times", file.display()),
            || std::fs::read_to_string(&file).is_ok_and(|text| text.lines().count() >= times),
            || std::fs::read_to_string(&file),
        )
        .await;
    }

    /// Waits until the computer has confirmed every order, the ones of these messages among them.
    async fn taken(&self, talk: ConversationId, messages: &[MessageId]) {
        self.desk
            .until(talk, "the server has them", |shown| {
                let there = |m: &MessageId| shown.state.pending.iter().any(|p| p.message == *m);
                messages.iter().all(there)
            })
            .await;
        until_done(&mut self.t.place.connect().await.unwrap()).await;
    }

    async fn events(&self, talk: ConversationId) -> Vec<What> {
        events(&self.t, self.luca, talk).await
    }
}

async fn events(t: &Fresh, who: AccountId, talk: ConversationId) -> Vec<What> {
    let mut all = Vec::new();
    let mut after = 0;
    loop {
        let page = t.db.read(who, talk, after).await.unwrap();
        after = page.events.last().map_or(after, |e| e.n);
        all.extend(page.events.into_iter().map(|e| e.what));
        if !page.more {
            return all;
        }
    }
}

fn open_steps(work: &[vera_domain::conversation::Work]) -> usize {
    work.iter()
        .filter(|w| matches!(&w.did, Did::Step { result: None, .. }))
        .count()
}

fn endings(events: &[What]) -> Vec<Ending> {
    events
        .iter()
        .filter_map(|what| match what {
            What::Turn { ending, .. } => Some(*ending),
            _ => None,
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_command_cut_by_a_restart_ends_in_the_log() {
    let Some(mut s) = story().await else { return };
    let talk = s.desk.start(s.agent).await;
    s.desk.app.say(talk, long("a.txt"), None).await.unwrap();
    s.allow(talk).await;
    s.started("a.txt", 1).await;
    s.computer.kill();
    s.computer.run(&s.server.address);
    s.desk
        .until(talk, "the end of the turn", |shown| shown.turns() == 1)
        .await;
    let shown = s.desk.shown(talk);
    assert_eq!(open_steps(&shown.work), 0, "{:#?}", shown.work);
    s.computer.kill();
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn after_three_tries_with_nothing_new_the_work_ends_and_says_why() {
    let Some(mut s) = story().await else { return };
    s.model.again();
    let talk = s.desk.start(s.agent).await;
    s.desk
        .app
        .say(talk, again_and_again("b.txt"), None)
        .await
        .unwrap();
    // The first run and three more tries, each cut before anything came of it.
    for times in 1..=4 {
        s.allow(talk).await;
        s.started("b.txt", times).await;
        s.computer.kill();
        s.computer.run(&s.server.address);
    }
    s.desk
        .until(talk, "given up", |shown| shown.turns() == 1)
        .await;
    let events = s.events(talk).await;
    assert_eq!(endings(&events), [Ending::Failed]);
    let shown = s.desk.shown(talk);
    assert_eq!(open_steps(&shown.work), 0, "{:#?}", shown.work);
    assert!(shown.waiting().is_empty());
    assert!(
        events.iter().any(|w| matches!(w, What::Notice { .. })),
        "it does not say why: {events:#?}"
    );
    s.computer.kill();
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn ordinary_restarts_never_make_the_runner_give_up() {
    let Some(mut s) = story().await else { return };
    s.model.again();
    let talk = s.desk.start(s.agent).await;
    s.desk
        .app
        .say(talk, again_and_again("c.txt"), None)
        .await
        .unwrap();
    for times in 1..=6 {
        s.allow(talk).await;
        s.started("c.txt", times).await;
        // As an update does it.
        s.computer.stop();
        s.computer.run(&s.server.address);
    }
    s.allow(talk).await;
    s.started("c.txt", 7).await;
    assert_eq!(endings(&s.events(talk).await), []);
    s.computer.kill();
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_data_folder_leaves_nothing_waiting() {
    let Some(mut s) = story().await else { return };
    let talk = s.desk.start(s.agent).await;
    s.desk.app.say(talk, bash("echo mai"), None).await.unwrap();
    s.desk
        .until(talk, "a permission", |shown| !shown.waiting().is_empty())
        .await;
    let later = s
        .desk
        .app
        .queue(talk, "@@say dopo".into(), None)
        .await
        .unwrap();
    s.taken(talk, &[later]).await;
    s.computer.kill();
    std::fs::remove_dir_all(&s.computer.data.0).unwrap();
    std::fs::create_dir_all(&s.computer.data.0).unwrap();
    s.computer.run(&s.server.address);
    s.desk
        .until(talk, "nothing waits", |shown| {
            shown.waiting().is_empty()
                && shown.state.pending.is_empty()
                && shown.state.never_read.contains(&later)
        })
        .await;
    let shown = s.desk.shown(talk);
    assert_eq!(open_steps(&shown.work), 0, "{:#?}", shown.work);
    assert!(shown.work.iter().any(|w| matches!(&w.did,
        Did::Request { closed: Some(closed), .. } if closed.how == How::Withdrawn)));
    s.computer.kill();
    s.t.end().await;
}

/// Waits until the computer has confirmed every order.
async fn until_done(admin: &mut sqlx::PgConnection) {
    for _ in 0..600 {
        let left: i64 = sqlx::query_scalar("select count(*) from command where not done")
            .fetch_one(&mut *admin)
            .await
            .unwrap();
        if left == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("the orders were never done");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_brought_back_from_a_copy_does_not_act_again() {
    let Some(mut s) = story().await else { return };
    let talk = s.desk.start(s.agent).await;
    s.desk.app.say(talk, long("r.txt"), None).await.unwrap();
    s.allow(talk).await;
    s.started("r.txt", 1).await;
    // A copy of the folder in the middle of the work.
    s.computer.kill();
    let copy = s.computer.data.0.with_extension("copy");
    copy_folder(&s.computer.data.0, &copy);
    s.computer.run(&s.server.address);
    // The work goes on past the copy, and is over.
    s.desk
        .until(talk, "the end of the turn", |shown| shown.turns() == 1)
        .await;
    let asked = s.model.asked().len();
    s.computer.kill();
    std::fs::remove_dir_all(&s.computer.data.0).unwrap();
    std::fs::rename(&copy, &s.computer.data.0).unwrap();
    s.computer.run(&s.server.address);
    // Something new, so that the runner is known to be at work again.
    let after = s.desk.start(s.agent).await;
    s.desk
        .app
        .say(after, "@@say eccomi".into(), None)
        .await
        .unwrap();
    s.desk
        .until(after, "an answer", |shown| shown.said("eccomi"))
        .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(
        s.model.asked().len(),
        asked + 1,
        "the old work was taken up again"
    );
    assert_eq!(endings(&s.events(talk).await).len(), 1);
    s.computer.kill();
    s.t.end().await;
}

fn copy_folder(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        let kind = entry.file_type().unwrap();
        if kind.is_dir() {
            copy_folder(&entry.path(), &target);
        } else if kind.is_file() {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_pressed_without_a_line_leaves_later_work_alone() {
    let Some(s) = story().await else { return };
    let phone =
        s.t.db
            .open_session(s.luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap()
            .1;
    let line = Line::new(&s.server.address).await;
    let pocket = Screen::new(&line.address, "pocket", &phone);
    pocket.ready().await;
    let talk = s.desk.start(s.agent).await;
    let first = format!("{}\n@@say primo", bash("echo uno >> s.txt"));
    s.desk.app.say(talk, first, None).await.unwrap();
    pocket
        .until(talk, "a permission", |shown| !shown.waiting().is_empty())
        .await;
    line.cut();
    pocket.app.stop(talk).await.unwrap();
    pocket
        .until(talk, "the stop is on its way", |shown| {
            !shown.state.sending.is_empty()
        })
        .await;
    s.allow(talk).await;
    s.desk
        .until(talk, "the first is over", |shown| shown.turns() == 1)
        .await;
    let second = format!("{}\n@@say secondo", bash("sleep 4; echo due >> s.txt"));
    s.desk.app.say(talk, second, None).await.unwrap();
    s.allow(talk).await;
    line.mend();
    pocket.app.network_back();
    pocket
        .until(talk, "the stop is gone", |shown| {
            shown.state.sending.is_empty()
        })
        .await;
    s.desk
        .until(talk, "the second is over", |shown| shown.turns() == 2)
        .await;
    assert_eq!(endings(&s.events(talk).await), [Ending::Done, Ending::Done]);
    assert!(s.desk.shown(talk).said("secondo"));
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stop_that_waited_for_the_computer_comes_before_any_resume() {
    let Some(mut s) = story().await else { return };
    let talk = s.desk.start(s.agent).await;
    s.desk.app.say(talk, long("d.txt"), None).await.unwrap();
    s.allow(talk).await;
    s.started("d.txt", 1).await;
    s.computer.kill();
    let asked = s.model.asked().len();
    s.desk.app.stop(talk).await.unwrap();
    s.desk
        .until(talk, "the stop taken", |shown| {
            shown.state.sending.is_empty()
                && shown.work.iter().any(|w| matches!(w.did, Did::Stop { .. }))
        })
        .await;
    s.computer.run(&s.server.address);
    let mut admin = s.t.place.connect().await.unwrap();
    until_done(&mut admin).await;
    s.desk
        .until(talk, "nothing is left open", |shown| {
            open_steps(&shown.work) == 0 && !shown.working()
        })
        .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(s.model.asked().len(), asked, "the work was resumed first");
    s.computer.kill();
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_keeps_what_waited_until_its_author_sends_it() {
    let Some(mut s) = story().await else { return };
    let talk = s.desk.start(s.agent).await;
    s.desk.app.say(talk, long("h.txt"), None).await.unwrap();
    // While it waits for a yes, the agent reads nothing new.
    s.desk
        .until(talk, "a permission", |shown| !shown.waiting().is_empty())
        .await;
    let queued = s
        .desk
        .app
        .queue(talk, "@@say dopo".into(), None)
        .await
        .unwrap();
    let correction = s
        .desk
        .app
        .say(talk, "@@say correggo".into(), None)
        .await
        .unwrap();
    let held = |shown: &Shown, message| {
        shown
            .state
            .pending
            .iter()
            .any(|p| p.message == message && p.held)
    };
    s.taken(talk, &[queued, correction]).await;
    s.desk.app.stop(talk).await.unwrap();
    s.desk
        .until(talk, "both held", |shown| {
            held(shown, queued) && held(shown, correction) && !shown.working()
        })
        .await;
    tokio::time::sleep(Duration::from_secs(1)).await;
    let given =
        |text: &str| {
            s.model.asked().iter().any(|request| {
                request["messages"].as_array().unwrap().iter().any(|m| {
                    m["role"] == "user" && crate::model::text(&m["content"]).contains(text)
                })
            })
        };
    assert!(!given("@@say dopo") && !given("@@say correggo"));
    assert_eq!(open_steps(&s.desk.shown(talk).work), 0);
    s.desk.app.send_now(talk, queued).await.unwrap();
    s.desk
        .until(talk, "the queued one is answered", |shown| {
            shown.said("dopo") && !shown.state.pending.iter().any(|p| p.message == queued)
        })
        .await;
    assert!(
        held(&s.desk.shown(talk), correction),
        "the other still waits"
    );
    let events = s.events(talk).await;
    assert!(events.contains(&What::Heard { message: queued }));
    s.computer.kill();
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn words_that_cannot_be_given_are_tried_again_and_then_held() {
    let Some(mut s) = story().await else { return };
    // Nothing can be started in a folder that is not there.
    std::fs::remove_dir_all(&s.computer.folder.0).unwrap();
    let talk = s.desk.start(s.agent).await;
    let message = s
        .desk
        .app
        .say(talk, "@@say mai".into(), None)
        .await
        .unwrap();
    s.desk
        .until(talk, "held", |shown| {
            shown
                .state
                .pending
                .iter()
                .any(|p| p.message == message && p.held)
        })
        .await;
    assert!(s.events(talk).await.iter().any(|what| matches!(
        what,
        What::Notice {
            notice: Notice::NotDelivered { tries: 3, .. }
        }
    )));
    // Made again, the same words are taken.
    std::fs::create_dir_all(&s.computer.folder.0).unwrap();
    s.desk.app.send_now(talk, message).await.unwrap();
    s.desk
        .until(talk, "answered", |shown| shown.said("mai"))
        .await;
    s.computer.kill();
    s.t.end().await;
}

/// A conversation whose computer is spoken for by hand, through the database alone.
struct ByHand {
    t: Fresh,
    luca: AccountId,
    talk: ConversationId,
    runner: Runner,
    message: MessageId,
    lease: i64,
}

async fn by_hand() -> ByHand {
    let t = Fresh::new().await;
    let (luca, _, agent) = with_agent(&t, "Luca").await;
    let (_, token) = t.db.add_computer(luca, "Portatile").await.unwrap();
    let runner = t.db.runner(&token).await.unwrap().unwrap();
    let space = t.db.spaces(luca).await.unwrap()[0].id;
    let talk = ConversationId::new();
    t.db.start_with(luca, talk, space, "Il listino", Reach::Private, Some(agent))
        .await
        .unwrap();
    let message = MessageId::new();
    t.db.say(luca, talk, message, "Aggiorna il listino")
        .await
        .unwrap();
    let lease = t.db.holds(runner).await.unwrap()[0].lease;
    t.db.orders(runner, &|_, _| false).await.unwrap();
    ByHand {
        t,
        luca,
        talk,
        runner,
        message,
        lease,
    }
}

impl ByHand {
    async fn report(&self, seq: i64, report: Report) -> vera_database::Result<Taken> {
        self.t
            .db
            .report(self.runner, self.talk, self.lease, seq, &report)
            .await
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn only_an_error_that_would_come_back_skips_a_report_and_the_conversation_says_so() {
    let s = by_hand().await;
    let mut admin = s.t.place.connect().await.unwrap();
    // The first write of an event fails as a deadlock does, which the next try does not.
    for sql in [
        "create sequence tries",
        "grant usage on sequence tries to public",
        "create function passing() returns trigger language plpgsql as $$ begin
            if nextval('tries') = 1 then raise exception 'deadlock' using errcode = '40P01'; end if;
            return new;
        end $$",
        "create trigger passing before insert on event for each row execute function passing()",
    ] {
        sqlx::raw_sql(sql).execute(&mut admin).await.unwrap();
    }
    let done = Report::Add {
        what: What::Heard { message: s.message },
    };
    assert!(s.report(1, done.clone()).await.is_err());
    assert_eq!(s.report(1, done).await.unwrap(), Taken::Yes);
    let heard = What::Heard { message: s.message };
    assert!(events(&s.t, s.luca, s.talk).await.contains(&heard));

    // What would fail the same way again is passed over, and the conversation says that something is missing.
    for sql in [
        "create or replace function passing() returns trigger language plpgsql as $$ begin
            if new.body like '%\"began\"%' or new.what = 'began' then
                raise exception 'never' using errcode = '23514';
            end if;
            return new;
        end $$",
    ] {
        sqlx::raw_sql(sql).execute(&mut admin).await.unwrap();
    }
    let agent = s.t.db.held(s.runner, Some(s.talk)).await.unwrap()[0].agent;
    let began = Report::Add {
        what: What::Began {
            message: MessageId::new(),
            author: vera_protocol::Author::Agent(agent),
        },
    };
    assert!(matches!(
        s.report(2, began).await.unwrap(),
        Taken::Skipped(_)
    ));
    let after = events(&s.t, s.luca, s.talk).await;
    assert!(
        after.iter().any(|w| matches!(w, What::Notice { .. })),
        "nothing says that a report was skipped: {after:#?}"
    );
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn words_a_removed_computer_had_taken_do_not_stay_pending() {
    let s = by_hand().await;
    s.report(
        1,
        Report::Done {
            order: ActionId(s.message.0),
        },
    )
    .await
    .unwrap();
    assert!(
        s.t.db
            .remove_computer(s.luca, s.runner.computer)
            .await
            .unwrap()
    );
    let after = events(&s.t, s.luca, s.talk).await;
    assert!(
        after.contains(&What::Unread { message: s.message }),
        "{after:#?}"
    );
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_held_message_its_computer_may_have_read_is_taken_back_by_asking_it() {
    let s = by_hand().await;
    let db = &s.t.db;
    db.stop(s.luca, s.talk, ActionId::new(), i64::MAX)
        .await
        .unwrap();
    db.take_back_words(s.luca, s.talk, ActionId::new(), s.message)
        .await
        .unwrap();
    // Not said to be removed before the computer says whether the agent read it, which it had.
    let removed = What::Removed { message: s.message };
    assert!(!events(&s.t, s.luca, s.talk).await.contains(&removed));
    for (seq, what) in [
        (1, What::Heard { message: s.message }),
        (2, removed.clone()),
    ] {
        s.report(seq, Report::Add { what }).await.unwrap();
    }
    let after = events(&s.t, s.luca, s.talk).await;
    assert!(after.contains(&What::Heard { message: s.message }));
    assert!(!after.contains(&removed), "{after:#?}");
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_yes_offered_for_one_call_is_not_taken_for_the_session() {
    let s = by_hand().await;
    let request = RequestId::new();
    let ask = Ask::Permission {
        step: None,
        call: "read".into(),
        input: String::new(),
        for_session: false,
        reaches: vec!["/elsewhere".into()],
        lasts: None,
        cut: None,
    };
    s.report(1, Report::Asked { request, ask }).await.unwrap();
    let from = Where {
        account: s.luca,
        device: "Portatile".into(),
    };
    let decide = async |decision| {
        s.t.db
            .decide(s.luca, s.talk, ActionId::new(), request, decision, &from)
            .await
    };
    assert!(matches!(
        decide(Decision::AllowForSession).await,
        Err(vera_database::Error::No(Refusal::NotAllowed))
    ));
    decide(Decision::Allow).await.unwrap();
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_taken_back_is_never_sent_by_the_removal_and_then_by_send() {
    let s = by_hand().await;
    let db = &s.t.db;
    db.stop(s.luca, s.talk, ActionId::new(), i64::MAX)
        .await
        .unwrap();
    // The computer was given nothing of the removal yet: it is off. The screens say it is being removed.
    db.take_back_words(s.luca, s.talk, ActionId::new(), s.message)
        .await
        .unwrap();
    let removing = What::Removing { message: s.message };
    assert!(events(&s.t, s.luca, s.talk).await.contains(&removing));
    db.send_now(s.luca, s.talk, ActionId::new(), s.message)
        .await
        .unwrap();
    let orders = db.orders(s.runner, &|_, _| false).await.unwrap();
    let asked: Vec<&Order> = orders.iter().map(|(.., order)| order).collect();
    assert!(
        !asked.iter().any(|o| matches!(o, Order::TakeBack { .. })),
        "{asked:?}"
    );
    assert!(asked.iter().any(|o| matches!(o, Order::Say { .. })));
    // Once the computer has the removal, it wins.
    db.stop(s.luca, s.talk, ActionId::new(), i64::MAX)
        .await
        .unwrap();
    db.take_back_words(s.luca, s.talk, ActionId::new(), s.message)
        .await
        .unwrap();
    db.orders(s.runner, &|_, _| false).await.unwrap();
    db.send_now(s.luca, s.talk, ActionId::new(), s.message)
        .await
        .unwrap();
    let orders = db.orders(s.runner, &|_, _| false).await.unwrap();
    assert!(
        !orders.iter().any(|(.., o)| matches!(o, Order::Say { .. })),
        "{orders:?}"
    );
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn limiting_an_agent_ends_in_the_log_what_it_had_begun() {
    let s = by_hand().await;
    let step = What::Step {
        step: "one".into(),
        tool: "bash".into(),
        intent: None,
        input: "ls".into(),
        more: false,
    };
    s.report(1, Report::Add { what: step }).await.unwrap();
    s.report(
        2,
        Report::Done {
            order: ActionId(s.message.0),
        },
    )
    .await
    .unwrap();
    let space = s.t.db.spaces(s.luca).await.unwrap()[0].id;
    let agent = s.t.db.held(s.runner, Some(s.talk)).await.unwrap()[0].agent;
    s.t.db
        .limit_agent(s.luca, agent, space, Limit::Read)
        .await
        .unwrap();
    let after = events(&s.t, s.luca, s.talk).await;
    assert!(
        after
            .iter()
            .any(|w| matches!(w, What::Stepped { ok: false, .. })),
        "{after:#?}"
    );
    assert!(after.contains(&What::Unread { message: s.message }));
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn words_sent_again_are_not_held_by_what_is_said_late_of_the_delivery_before() {
    let s = by_hand().await;
    let db = &s.t.db;
    db.stop(s.luca, s.talk, ActionId::new(), i64::MAX)
        .await
        .unwrap();
    let again = ActionId::new();
    db.send_now(s.luca, s.talk, again, s.message).await.unwrap();
    db.orders(s.runner, &|_, _| false).await.unwrap();
    // The computer held them when stopped, and says so only now.
    let first = ActionId(s.message.0);
    s.report(1, Report::Held { order: first }).await.unwrap();
    // They are with the computer again: taking them back asks it.
    db.take_back_words(s.luca, s.talk, ActionId::new(), s.message)
        .await
        .unwrap();
    let after = events(&s.t, s.luca, s.talk).await;
    let removed = What::Removed { message: s.message };
    assert!(!after.contains(&removed), "{after:#?}");
    s.report(2, Report::Held { order: again }).await.unwrap();
    let held = What::Held { message: s.message };
    let now = events(&s.t, s.luca, s.talk).await;
    assert_eq!(now.iter().filter(|w| **w == held).count(), 2, "{now:#?}");
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_removal_is_asked_once_and_is_not_left_on_a_message_its_computer_held() {
    let s = by_hand().await;
    let db = &s.t.db;
    let removing = What::Removing { message: s.message };
    let take_back = || db.take_back_words(s.luca, s.talk, ActionId::new(), s.message);
    take_back().await.unwrap();
    take_back().await.unwrap();
    let said = events(&s.t, s.luca, s.talk).await;
    assert_eq!(
        said.iter().filter(|w| **w == removing).count(),
        1,
        "{said:#?}"
    );
    // A stop holds it while the removal still waits: it is held and being removed.
    db.stop(s.luca, s.talk, ActionId::new(), i64::MAX)
        .await
        .unwrap();
    let said = events(&s.t, s.luca, s.talk).await;
    let held = What::Held { message: s.message };
    assert_eq!(said[said.len() - 2..], [held, removing], "{said:#?}");
    let orders = db.orders(s.runner, &|_, _| false).await.unwrap();
    let removals = orders
        .iter()
        .filter(|(.., order)| matches!(order, Order::TakeBack { .. }))
        .count();
    assert_eq!(removals, 1, "{orders:?}");
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_sent_now_is_given_again_as_said_and_not_as_queued() {
    let s = by_hand().await;
    let db = &s.t.db;
    let queued = MessageId::new();
    db.queue(s.luca, s.talk, queued, "Poi le foto")
        .await
        .unwrap();
    db.orders(s.runner, &|_, _| false).await.unwrap();
    db.send_now(s.luca, s.talk, ActionId::new(), queued)
        .await
        .unwrap();
    // The line drops while it still waits on the computer: it is asked for again.
    let orders = db.orders(s.runner, &|_, _| false).await.unwrap();
    let said = orders
        .iter()
        .any(|(.., order)| matches!(order, Order::Say { message, .. } if *message == queued));
    assert!(said, "{orders:?}");
    let hurried = orders
        .iter()
        .any(|(.., order)| matches!(order, Order::SendNow { message } if *message == queued));
    assert!(hurried, "{orders:?}");
    s.t.end().await;
}
