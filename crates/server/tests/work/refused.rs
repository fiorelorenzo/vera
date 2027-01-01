//! Who is kept out: a stranger, a colleague, a computer that was removed, one that lost its number, one that claims
//! another person's conversation. These need no omp: a test stands in for the runner and says what it should not.

use crate::{
    fresh::Fresh,
    kit::{Device, Server, open, person},
    stage::with_agent,
};
use futures_util::{SinkExt, StreamExt};
use sha2::{Digest, Sha256};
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
    /// Of the words it began with.
    order: ActionId,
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
    let first = MessageId::new();
    t.db.say(luca, talk, first, "Aggiorna il listino")
        .await
        .unwrap();
    let mut fake = Fake::connect(&server, &token).await.unwrap();
    assert_eq!(fake.holds.len(), 1);
    assert!(fake.holds[0].shared && fake.holds[0].lease == 1);
    let request = RequestId::new();
    let ask = Ask::Permission {
        step: None,
        call: "bash rm listino.txt".into(),
        input: r#"{"command":"rm listino.txt"}"#.into(),
        for_session: false,
        reaches: Vec::new(),
        lasts: None,
        cut: None,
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
        // The order of words carries the id of their message.
        order: ActionId(first.0),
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
    // An order can arrive twice on one connection, and a computer acts on it once: so does this one.
    let mut seen = vec![s.order];
    s.fake
        .until(|said| match said {
            ToRunner::Order { order, .. } if seen.contains(order) => None,
            ToRunner::Order {
                order,
                what: Order::Say { text, .. } | Order::Queue { text, .. },
                ..
            } => {
                seen.push(*order);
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
    // Words that wait in a conversation no computer has yet.
    let other = ConversationId::new();
    for limit in [Limit::Read, Limit::Nothing] {
        s.t.db
            .limit_agent(s.luca, agent, north, Limit::AsPerson)
            .await
            .unwrap();
        s.t.db
            .start_with(s.luca, other, north, "Le foto", Reach::Space, Some(agent))
            .await
            .unwrap();
        s.t.db
            .limit_agent(s.luca, agent, north, limit)
            .await
            .unwrap();
        s.t.db
            .say(s.luca, other, MessageId::new(), "Ordina le foto")
            .await
            .unwrap();
        // The computer is given nothing and asked nothing: the next it hears is that the work is not its own.
        let mut fake = Fake::connect(&s.server, &s.token).await.unwrap();
        assert!(fake.holds.is_empty(), "{limit:?} {:?}", fake.holds);
        fake.report(talk, 1, 2, notice("limite")).await;
        let next = fake.next().await;
        assert!(
            matches!(next, Some(ToRunner::Lost { .. })),
            "{limit:?} {next:?}"
        );
        let placed = s.t.db.now(s.luca, other).await.unwrap().unwrap().computer;
        assert!(placed.is_none(), "{limit:?}");
    }
    s.t.db
        .limit_agent(s.luca, agent, north, Limit::AsPerson)
        .await
        .unwrap();
    // What the limit ended stays ended: the next words give the conversation to the computer anew.
    s.t.db
        .say(s.luca, talk, MessageId::new(), "Riprova")
        .await
        .unwrap();
    let mut fake = Fake::connect(&s.server, &s.token).await.unwrap();
    assert_eq!(fake.holds.len(), 2);
    let lease = fake
        .holds
        .iter()
        .find(|h| h.conversation == talk)
        .unwrap()
        .lease;
    fake.report(talk, lease, 1, notice("limite")).await;
    assert!(fake.confirmed().await);
    // Its person leaves the team: the agent can do nothing there, whatever it was doing.
    s.t.db.remove(north, s.luca).await.unwrap();
    let mut fake = Fake::connect(&s.server, &s.token).await.unwrap();
    assert!(fake.holds.is_empty());
    fake.report(talk, lease, 2, notice("ancora")).await;
    assert!(!fake.confirmed().await);
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_yes_is_for_the_input_of_its_own_permission() {
    let mut s = story().await;
    let talk = s.talk;
    let kept = r#"{"command":"ls"}"#;
    let step = What::Step {
        step: "call_1".into(),
        tool: "bash".into(),
        intent: None,
        input: "ls".into(),
        more: true,
    };
    s.fake.report(talk, 1, 2, step).await;
    assert!(s.fake.confirmed().await);
    s.fake
        .send(&FromRunner::Whole {
            conversation: talk,
            lease: 1,
            step: "call_1".into(),
            part: vera_protocol::runner::Part::Input,
            from: 0,
            text: kept.into(),
        })
        .await;
    s.fake
        .until(|said| matches!(said, ToRunner::Stored { .. }).then_some(()))
        .await;
    let hash = |text: &str| -> String {
        Sha256::digest(text)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    };
    let mut luca = Device::connect(&s.server, &s.luca_token).await;
    // The step holds another input than the one of the first permission, and the one of the second.
    for (seq, input, may) in [(3, r#"{"command":"rm -r ."}"#, false), (4, kept, true)] {
        let request = RequestId::new();
        let ask = Ask::Permission {
            step: Some("call_1".into()),
            call: "bash".into(),
            input: String::new(),
            for_session: false,
            reaches: Vec::new(),
            lasts: None,
            cut: Some(hash(input)),
        };
        s.fake
            .send(&FromRunner::Report {
                conversation: talk,
                lease: 1,
                seq,
                report: Report::Asked { request, ask },
            })
            .await;
        assert!(s.fake.confirmed().await);
        let (opened, _) = s.t.db.detail(s.luca, talk, "call_1").await.unwrap();
        assert_eq!(opened.as_deref(), Some(kept));
        let action = ActionId::new();
        luca.send(&FromDevice::Decide {
            conversation: talk,
            action,
            request,
            decision: Decision::Allow,
        })
        .await;
        if may {
            luca.until(|m| {
                matches!(m, vera_protocol::ToDevice::Done { action: done, .. } if *done == action)
                    .then_some(())
            })
            .await;
        } else {
            assert_eq!(luca.refusal().await, Refusal::NotAllowed);
        }
    }
    s.t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn whoever_leaves_a_team_takes_their_computer_out_of_it() {
    let mut s = story().await;
    let talk = s.talk;
    let north = s.t.db.spaces(s.sara).await.unwrap()[1].id;
    let now = async |t: &Fresh| t.db.now(s.sara, talk).await.unwrap().unwrap();
    assert!(now(&s.t).await.computer.is_some());

    s.t.db.remove(north, s.luca).await.unwrap();
    s.fake
        .until(|said| matches!(said, ToRunner::Lost { .. }).then_some(()))
        .await;
    assert!(now(&s.t).await.computer.is_none());
    let all = events(&s.t, s.sara, talk).await;
    assert!(
        all.iter()
            .any(|w| matches!(w, What::Closed { request, by: None, .. } if *request == s.request)),
        "{all:?}"
    );
    assert!(
        all.iter().any(|w| matches!(w, What::Unread { .. })),
        "{all:?}"
    );

    // Invited back, nothing of before reaches the computer.
    s.t.db.join(north, s.luca, Role::Member).await.unwrap();
    let mut again = Fake::connect(&s.server, &s.token).await.unwrap();
    assert!(again.holds.is_empty(), "{:?}", again.holds);
    again.report(talk, 1, 2, notice("ancora")).await;
    let next = again.next().await;
    assert!(matches!(next, Some(ToRunner::Lost { .. })), "{next:?}");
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

    // An answer that began always ends, and its text is counted: nothing begins after it.
    let keeps = async |kept: i64| {
        let mut admin = sqlx::PgConnection::connect_with(&s.t.place).await.unwrap();
        sqlx::query("update conversation set kept = $2 where id = $1")
            .bind(talk.0)
            .bind(kept)
            .execute(&mut admin)
            .await
            .unwrap();
        admin
    };
    keeps(vera_database::MOST_KEPT - 2000).await;
    let agent = s.fake.holds[0].agent;
    let began = |message| What::Began {
        message,
        author: Author::Agent(agent),
    };
    let (first, second) = (MessageId::new(), MessageId::new());
    let ended = What::Ended {
        message: first,
        text: "t".repeat(5000),
        how: vera_protocol::Ending::Done,
    };
    for (seq, what) in [(5, began(first)), (6, ended.clone()), (7, began(second))] {
        s.fake.report(talk, 1, seq, what).await;
        assert!(s.fake.confirmed().await);
    }
    let all = events(&s.t, s.luca, talk).await;
    assert!(all.contains(&ended) && !all.contains(&began(second)));

    // The same for all the conversations of the account, however empty this one.
    let mut admin = keeps(0).await;
    sqlx::query("update account_kept set kept = $2 where account_id = $1")
        .bind(s.luca.0)
        .bind(vera_database::MOST_KEPT_BY_ACCOUNT - 100)
        .execute(&mut admin)
        .await
        .unwrap();
    s.fake.report(talk, 1, 8, notice("troppo")).await;
    assert!(s.fake.confirmed().await);
    assert!(!events(&s.t, s.luca, talk).await.contains(&notice("troppo")));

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
    // A guest of the team to whom nothing was opened, and somebody who was in it.
    let (giulia, _) = person(&s.t, "Giulia").await;
    let (marco, _) = person(&s.t, "Marco").await;
    let north = s.t.db.spaces(s.sara).await.unwrap()[1].id;
    s.t.db.join(north, giulia, Role::Guest).await.unwrap();
    s.t.db.join(north, marco, Role::Member).await.unwrap();
    s.t.db.remove(north, marco).await.unwrap();
    // The colleague reads what is in the conversation she is in, and no order given to the computer.
    let seen = [
        (s.luca, [1, 1, 1, 1, 1, 1]),
        (s.sara, [0, 0, 0, 1, 1, 1]),
        (giulia, [0; 6]),
        (marco, [0; 6]),
        // An agent of his own, and nothing else.
        (paolo, [1, 0, 0, 0, 0, 0]),
    ];
    let tables = ["agent", "computer", "command", "request", "detail", "step"];
    for (who, sees) in seen {
        for (table, sees) in tables.iter().zip(sees) {
            let mut tx = s.t.db.seen_by(who).await.unwrap();
            let query = format!("select count(*) from {table}");
            let count: i64 = sqlx::query_scalar(sqlx::AssertSqlSafe(query))
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            assert_eq!(count.min(1), sees, "{table} {who:?}");
        }
    }
    // Nobody but its author writes any of it: each try is refused, or finds no row.
    let talk = s.talk.0;
    for who in [s.sara, giulia, marco, paolo] {
        for write in [
            "insert into command (conversation_id, id, what, by) values ($1, gen_random_uuid(), '{}', me())",
            "insert into request (id, conversation_id, question) values (gen_random_uuid(), $1, false)",
            "insert into detail (conversation_id, step, part, from_byte, text) values ($1, 'call_1', 'input', 0, 'x')",
            "insert into step (conversation_id, step) values ($1, 'call_2')",
            "update command set done = false, what = '{}' where conversation_id = $1",
            "update request set closed = true where conversation_id = $1",
            "update step set ended = true where conversation_id = $1",
            "update conversation set computer_id = null, lease = lease + 1 where id = $1 and author_id = me()",
        ] {
            let mut tx = s.t.db.seen_by(who).await.unwrap();
            let done = sqlx::query(write).bind(talk).execute(&mut *tx).await;
            let changed = done.map_or(0, |done| done.rows_affected());
            assert_eq!(changed, 0, "{who:?}: {write}");
        }
    }
    s.t.end().await;
}
