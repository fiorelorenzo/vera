//! Who is kept out: a stranger, a colleague, a computer that was removed, one that lost its number, one that claims
//! another person's conversation. These need no omp: a test stands in for the runner and says what it should not.

use crate::{
    fresh::Fresh,
    kit::{Device, Server, open, person},
    stage::with_agent,
};
use futures_util::{SinkExt, StreamExt};
use sqlx::Connection;
use std::time::Duration;
use tokio::{net::TcpStream, time};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest, http::header::AUTHORIZATION},
};
use vera_domain::access::Limit;
use vera_protocol::{
    AccountId, ActionId, Ask, Author, ConversationId, Decision, FromDevice, MessageId, Notice,
    Reach, Refusal, RequestId, Role, VERSION, What,
    runner::{FromRunner, Hold, Order, Report, ToRunner},
};

const PATIENCE: Duration = Duration::from_secs(20);

/// What a runner would say, said by hand.
struct Fake {
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    holds: Vec<Hold>,
}

impl Fake {
    /// Connects and takes the welcome, or gives the status that refused it.
    async fn connect(server: &Server, token: &str) -> Result<Self, u16> {
        let mut request = format!("ws://{}/runner", server.address)
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert(AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        let socket = match connect_async(request).await {
            Ok((socket, _)) => socket,
            Err(Error::Http(response)) => return Err(response.status().as_u16()),
            Err(error) => panic!("cannot connect: {error}"),
        };
        let mut fake = Self {
            socket,
            holds: Vec::new(),
        };
        fake.send(&FromRunner::Hello {
            protocol: VERSION,
            missing: None,
        })
        .await;
        match fake.next().await {
            Some(ToRunner::Welcome { holds, .. }) => fake.holds = holds,
            other => panic!("expected a welcome, got {other:?}"),
        }
        Ok(fake)
    }

    async fn send(&mut self, message: &FromRunner) {
        let text = serde_json::to_string(message).unwrap();
        let _ = self.socket.send(Message::text(text)).await;
    }

    async fn next(&mut self) -> Option<ToRunner> {
        loop {
            let frame = time::timeout(PATIENCE, self.socket.next())
                .await
                .expect("nothing came from the server");
            match frame {
                Some(Ok(Message::Text(text))) => return Some(serde_json::from_str(&text).unwrap()),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => return None,
            }
        }
    }

    async fn until<T>(&mut self, mut wanted: impl FnMut(&ToRunner) -> Option<T>) -> T {
        loop {
            let said = self.next().await.expect("the connection ended");
            if let Some(found) = wanted(&said) {
                return found;
            }
        }
    }

    async fn report(&mut self, conversation: ConversationId, lease: i64, seq: i64, what: What) {
        self.send(&FromRunner::Report {
            conversation,
            lease,
            seq,
            report: Report::Add { what },
        })
        .await;
    }

    /// True when the report was confirmed, false when the conversation was said not to be its own.
    async fn confirmed(&mut self) -> bool {
        self.until(|said| match said {
            ToRunner::Ack { .. } => Some(true),
            ToRunner::Lost { .. } => Some(false),
            _ => None,
        })
        .await
    }

    async fn closed(&mut self) {
        while self.next().await.is_some() {}
    }
}

fn notice(text: &str) -> What {
    What::Notice {
        notice: Notice::Said {
            error: false,
            text: text.into(),
        },
    }
}

async fn events(t: &Fresh, who: AccountId, conversation: ConversationId) -> Vec<What> {
    let page = t.db.read(who, conversation, 0).await.unwrap();
    page.events.into_iter().map(|event| event.what).collect()
}

/// Luca's conversation with his agent, in a team where Sara is, with his computer on and a permission waiting.
struct Story {
    t: Fresh,
    server: Server,
    luca: AccountId,
    luca_token: String,
    sara: AccountId,
    sara_token: String,
    talk: ConversationId,
    computer: vera_protocol::ComputerId,
    token: String,
    fake: Fake,
    request: RequestId,
}

async fn story() -> Story {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, luca_token, agent) = with_agent(&t, "Luca").await;
    let (sara, sara_token) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let (computer, token) = t.db.add_computer(luca, "Portatile").await.unwrap();
    let talk = ConversationId::new();
    t.db.start_with(luca, talk, north, "Il listino", Reach::Space, Some(agent))
        .await
        .unwrap();
    t.db.say(luca, talk, MessageId::new(), "Aggiorna il listino")
        .await
        .unwrap();
    let mut fake = Fake::connect(&server, &token).await.unwrap();
    assert_eq!(fake.holds.len(), 1);
    assert!(fake.holds[0].shared && fake.holds[0].lease == 1);
    let request = RequestId::new();
    let ask = Ask::Permission {
        step: None,
        call: "bash rm listino.txt".into(),
        for_session: false,
    };
    fake.send(&FromRunner::Report {
        conversation: talk,
        lease: 1,
        seq: 1,
        report: Report::Asked { request, ask },
    })
    .await;
    assert!(fake.confirmed().await);
    Story {
        t,
        server,
        luca,
        luca_token,
        sara,
        sara_token,
        talk,
        computer,
        token,
        fake,
        request,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stranger_and_a_colleague_cannot_answer_for_the_person_nor_claim_their_conversation() {
    let mut s = story().await;
    let (paolo, paolo_token) = person(&s.t, "Paolo").await;
    let before = events(&s.t, s.luca, s.talk).await;

    // The door of the runner takes computers only, and the door of devices takes none.
    for token in [s.luca_token.as_str(), "not-a-token"] {
        assert_eq!(Fake::connect(&s.server, token).await.err(), Some(401));
    }
    assert_eq!(open(&s.server, Some(&s.token)).await.err(), Some(401));

    // A stranger's device finds nothing there.
    let mut stranger = Device::connect(&s.server, &paolo_token).await;
    let talk = s.talk;
    let action = ActionId::new();
    let tries = [
        FromDevice::Decide {
            conversation: talk,
            action,
            request: s.request,
            decision: Decision::Allow,
        },
        FromDevice::Stop {
            conversation: talk,
            action,
            after: 0,
        },
        FromDevice::Say {
            conversation: talk,
            message: MessageId::new(),
            text: "Ci penso io".into(),
        },
    ];
    for request in &tries {
        stranger.send(request).await;
        assert_eq!(stranger.refusal().await, Refusal::Unknown, "{request:?}");
    }

    // A colleague writes in it: a message for the people. Nothing of theirs is asked of the agent or of its computer.
    let mut colleague = Device::connect(&s.server, &s.sara_token).await;
    let aside = MessageId::new();
    let queued = MessageId::new();
    colleague
        .send(&FromDevice::Say {
            conversation: talk,
            message: aside,
            text: "Anche i prezzi".into(),
        })
        .await;
    colleague
        .send(&FromDevice::Queue {
            conversation: talk,
            message: queued,
            text: "Poi le foto".into(),
        })
        .await;
    for request in [
        FromDevice::Decide {
            conversation: talk,
            action: ActionId::new(),
            request: s.request,
            decision: Decision::Allow,
        },
        FromDevice::Stop {
            conversation: talk,
            action: ActionId::new(),
            after: 0,
        },
        FromDevice::SendNow {
            conversation: talk,
            action: ActionId::new(),
            message: queued,
        },
        FromDevice::StopRunning {
            conversation: talk,
            action: ActionId::new(),
            running: "bg_1".into(),
        },
    ] {
        colleague.send(&request).await;
        assert_eq!(
            colleague.refusal().await,
            Refusal::NotAllowed,
            "{request:?}"
        );
    }
    // Luca's own yes for the whole session is refused too: others write here.
    let mut luca = Device::connect(&s.server, &s.luca_token).await;
    luca.send(&FromDevice::Decide {
        conversation: talk,
        action: ActionId::new(),
        request: s.request,
        decision: Decision::AllowForSession,
    })
    .await;
    assert_eq!(luca.refusal().await, Refusal::NotAllowed);
    // His words are the next thing the computer is asked: none of hers were before them.
    luca.say(talk, "Solo quelli di listino").await;
    let mut asked = Vec::new();
    s.fake
        .until(|said| match said {
            ToRunner::Order {
                what: Order::Say { text, .. } | Order::Queue { text, .. },
                ..
            } => {
                asked.push(text.clone());
                (text == "Solo quelli di listino").then_some(())
            }
            ToRunner::Order { what, .. } => panic!("asked: {what:?}"),
            _ => None,
        })
        .await;
    assert_eq!(asked, ["Solo quelli di listino"]);
    let after = events(&s.t, s.luca, talk).await;
    assert!(!after.iter().any(|what| matches!(what, What::Closed { .. })));
    for message in [aside, queued] {
        assert!(after.contains(&What::Aside { message }), "{after:?}");
        assert!(
            !after
                .iter()
                .any(|w| matches!(w, What::Pending { message: of, .. } if *of == message))
        );
    }
    // Nor does the database let her write what the computer would be asked, when a query forgets to check.
    let mut tx = s.t.db.seen_by(s.sara).await.unwrap();
    let forged = sqlx::query(
        "insert into command (conversation_id, id, what, by) values ($1, $2, '{}', $3)",
    )
    .bind(talk.0)
    .bind(uuid::Uuid::new_v4())
    .bind(s.sara.0)
    .execute(&mut *tx)
    .await;
    assert!(forged.is_err(), "a colleague wrote a command");
    drop(tx);

    // Nor can their computer, or a stranger's, claim it.
    for (who, account) in [("Sara", s.sara), ("Paolo", paolo)] {
        let (_, token) = s.t.db.add_computer(account, who).await.unwrap();
        let mut theirs = Fake::connect(&s.server, &token).await.unwrap();
        assert!(theirs.holds.is_empty(), "{:?}", theirs.holds);
        for lease in [0, 1] {
            theirs.report(talk, lease, 2, notice("Sono io")).await;
            assert!(!theirs.confirmed().await);
        }
    }
    let after_computers = events(&s.t, s.luca, talk).await;
    assert_eq!(after_computers, after);
    assert!(after.len() > before.len());

    // Luca's answer is one: the second is told that it was answered.
    let decide = |action| FromDevice::Decide {
        conversation: talk,
        action,
        request: s.request,
        decision: Decision::Deny,
    };
    let first = ActionId::new();
    for _ in 0..2 {
        // The same action again is the same answer.
        luca.send(&decide(first)).await;
        luca.until(|m| {
            matches!(m, vera_protocol::ToDevice::Done { action, .. } if *action == first)
                .then_some(())
        })
        .await;
    }
    luca.send(&decide(ActionId::new())).await;
    assert_eq!(luca.refusal().await, Refusal::Answered);
    let closed = events(&s.t, s.luca, talk).await;
    let closed = closed
        .iter()
        .filter(|what| matches!(what, What::Closed { .. }))
        .count();
    assert_eq!(closed, 1);
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_removed_computer_and_an_old_number_are_refused() {
    let mut s = story().await;
    let talk = s.talk;
    // What it reports again is confirmed and added once; what leaves a hole closes the line.
    s.fake.report(talk, 1, 2, notice("uno")).await;
    assert!(s.fake.confirmed().await);
    s.fake.report(talk, 1, 2, notice("uno")).await;
    assert!(s.fake.confirmed().await);
    let count = |all: &[What], text: &str| all.iter().filter(|w| **w == notice(text)).count();
    assert_eq!(count(&events(&s.t, s.luca, talk).await, "uno"), 1);
    // Words of a person are not a runner's to write.
    let forged = What::Said {
        message: MessageId::new(),
        author: Author::Person(s.luca),
        text: "Paga tutto".into(),
    };
    s.fake.report(talk, 1, 3, forged.clone()).await;
    assert!(s.fake.confirmed().await);
    assert!(!events(&s.t, s.luca, talk).await.contains(&forged));
    s.fake.report(talk, 1, 9, notice("salto")).await;
    s.fake.closed().await;
    let mut again = Fake::connect(&s.server, &s.token).await.unwrap();
    assert_eq!(again.holds[0].reported, 3);

    // Moved to another computer: the one that had it is told, and its old number is refused.
    let (other, other_token) = s.t.db.add_computer(s.luca, "Fisso").await.unwrap();
    let mut second = Fake::connect(&s.server, &other_token).await.unwrap();
    s.t.db.give(s.luca, talk, other).await.unwrap();
    let hold = second
        .until(|said| match said {
            ToRunner::Give { hold } => Some(hold.clone()),
            _ => None,
        })
        .await;
    assert_eq!((hold.conversation, hold.lease, hold.reported), (talk, 2, 0));
    // The words that were not read wait for the new one.
    second
        .until(|said| {
            matches!(
                said,
                ToRunner::Order {
                    what: Order::Say { .. },
                    lease: 2,
                    ..
                }
            )
            .then_some(())
        })
        .await;
    again
        .until(|said| matches!(said, ToRunner::Lost { .. }).then_some(()))
        .await;
    for lease in [1, 2] {
        again.report(talk, lease, 1, notice("vecchio")).await;
        assert!(!again.confirmed().await);
    }
    second.report(talk, 1, 1, notice("vecchio")).await;
    assert!(!second.confirmed().await);
    // What was asked of the old one is withdrawn.
    let all = events(&s.t, s.luca, talk).await;
    assert!(
        all.iter()
            .any(|w| matches!(w, What::Closed { by: None, .. }))
    );
    second.report(talk, 2, 1, notice("nuovo")).await;
    assert!(second.confirmed().await);
    let all = events(&s.t, s.luca, talk).await;
    assert_eq!((count(&all, "vecchio"), count(&all, "nuovo")), (0, 1));

    // Removing cuts at once and for good.
    assert!(
        !s.t.db.remove_computer(s.sara, other).await.unwrap(),
        "somebody else removed it"
    );
    assert!(s.t.db.remove_computer(s.luca, other).await.unwrap());
    second.closed().await;
    assert_eq!(
        Fake::connect(&s.server, &other_token).await.err(),
        Some(401)
    );
    assert!(s.t.db.remove_computer(s.luca, s.computer).await.unwrap());
    again.closed().await;
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_does_no_more_than_its_person_and_less_where_it_is_limited() {
    let s = story().await;
    let talk = s.talk;
    let spaces = s.t.db.spaces(s.luca).await.unwrap();
    let north = spaces
        .iter()
        .find(|sp| sp.name == "Studio Nord")
        .unwrap()
        .id;
    let agent = s.fake.holds[0].agent;
    for (limit, may) in [
        (Limit::Read, false),
        (Limit::Nothing, false),
        (Limit::AsPerson, true),
    ] {
        s.t.db
            .limit_agent(s.luca, agent, north, limit)
            .await
            .unwrap();
        let mut fake = Fake::connect(&s.server, &s.token).await.unwrap();
        let seq = fake.holds[0].reported + 1;
        fake.report(talk, 1, seq, notice("limite")).await;
        assert_eq!(fake.confirmed().await, may, "{limit:?}");
    }
    // Its person leaves the team: the agent can do nothing there, whatever it was doing.
    s.t.db.remove(north, s.luca).await.unwrap();
    let mut fake = Fake::connect(&s.server, &s.token).await.unwrap();
    assert!(fake.holds.is_empty());
    fake.report(talk, 1, 3, notice("ancora")).await;
    assert!(!fake.confirmed().await);
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_fills_only_so_much_and_holds_only_so_many_lines() {
    let mut s = story().await;
    let talk = s.talk;
    let whole = |step: &str| FromRunner::Whole {
        conversation: talk,
        lease: 1,
        step: step.into(),
        part: vera_protocol::runner::Part::Output,
        from: 0,
        text: "x".repeat(1000),
    };
    let step = |step: &str| What::Step {
        step: step.into(),
        tool: "bash".into(),
        intent: None,
        input: "ls".into(),
        more: false,
    };
    let kept = async |t: &Fresh| {
        let (input, output) = t.db.detail(s.luca, talk, "vero").await.unwrap();
        let (_, invented) = t.db.detail(s.luca, talk, "inventato").await.unwrap();
        assert!(input.is_none() && invented.is_none());
        output.map_or(0, |o| o.len())
    };
    // The whole of a step that never was is let go, and of one that is it is kept.
    s.fake.report(talk, 1, 2, step("vero")).await;
    assert!(s.fake.confirmed().await);
    for name in ["inventato", "vero"] {
        s.fake.send(&whole(name)).await;
        s.fake
            .until(|said| matches!(said, ToRunner::Stored { upto: 1000, .. }).then_some(()))
            .await;
    }
    assert_eq!(kept(&s.t).await, 1000);
    // With the conversation nearly full, nothing more is kept, and the runner is not held up.
    let mut admin = sqlx::PgConnection::connect_with(&s.t.place).await.unwrap();
    sqlx::query("update conversation set kept = $2 where id = $1")
        .bind(talk.0)
        .bind(vera_database::MOST_KEPT - 100)
        .execute(&mut admin)
        .await
        .unwrap();
    s.fake.report(talk, 1, 3, step("tardi")).await;
    assert!(s.fake.confirmed().await);
    s.fake.report(talk, 1, 4, notice(&"n".repeat(100))).await;
    assert!(s.fake.confirmed().await);
    let all = events(&s.t, s.luca, talk).await;
    assert!(!all.contains(&step("tardi")) && !all.contains(&notice(&"n".repeat(100))));

    // Nine computers of one person at once: the first that connected is put out, and only it.
    let mut lines = Vec::new();
    for n in 0..8 {
        let (_, token) =
            s.t.db
                .add_computer(s.luca, &format!("Fisso {n}"))
                .await
                .unwrap();
        lines.push(Fake::connect(&s.server, &token).await.unwrap());
    }
    s.fake.closed().await;
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_query_without_its_condition_gives_nothing_of_others() {
    let mut s = story().await;
    let step = What::Step {
        step: "call_1".into(),
        tool: "bash".into(),
        intent: None,
        input: "ls".into(),
        more: false,
    };
    s.fake.report(s.talk, 1, 2, step).await;
    assert!(s.fake.confirmed().await);
    s.fake
        .send(&FromRunner::Whole {
            conversation: s.talk,
            lease: 1,
            step: "call_1".into(),
            part: vera_protocol::runner::Part::Output,
            from: 0,
            text: "segreto".into(),
        })
        .await;
    s.fake
        .until(|said| matches!(said, ToRunner::Stored { .. }).then_some(()))
        .await;
    let (paolo, _, _) = with_agent(&s.t, "Paolo").await;
    for table in ["agent", "computer", "command", "request", "detail", "step"] {
        for (who, sees) in [(s.luca, true), (paolo, false)] {
            let mut tx = s.t.db.seen_by(who).await.unwrap();
            let owned = match table {
                // Each of them has an agent of their own.
                "agent" if who == paolo => 1,
                _ => i64::from(sees),
            };
            let query = format!("select count(*) from {table}");
            let count: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(query))
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            assert_eq!(count.min(1), owned, "{table} {who:?}");
        }
    }
    s.t.end().await;
}
