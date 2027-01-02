//! Nothing is lost and nothing is doubled, whatever happens to a connection.

use crate::{
    fresh::Fresh,
    kit::{Device, Held, Server, open, person, stored},
};
use sqlx::{AssertSqlSafe, ConnectOptions, Connection, PgConnection};
use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::time;
use vera_protocol::{
    AgentId, Ending, FromDevice, MessageId, Piece, Reach, Refusal, Role, ToDevice, VERSION,
};

#[tokio::test]
async fn fifty_at_once_from_two_processes_are_numbered_without_gaps() {
    let t = Fresh::new().await;
    let (luca, luca_token) = person(&t, "Luca").await;
    let (sara, sara_token) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let (one, two) = (Server::start(&t), Server::start(&t));
    let mut devices = [
        Device::connect(&one, &luca_token).await,
        Device::connect(&two, &sara_token).await,
    ];
    let chat = devices[0].start(north, Reach::Space).await;
    // Sent again, it is the same conversation.
    devices[0]
        .send(&FromDevice::Start {
            conversation: chat,
            space: north,
            title: "Il catalogo di primavera".into(),
            reach: Reach::Space,
            agent: None,
            chat: false,
            origin: None,
            folder: None,
        })
        .await;
    devices[0]
        .until(|m| (*m == ToDevice::Started { conversation: chat }).then_some(()))
        .await;

    let messages: Vec<_> = (0..50).map(|_| MessageId::new()).collect();
    let say = |message| FromDevice::Say {
        conversation: chat,
        message,
        text: "Ciao".into(),
        files: Vec::new(),
    };
    // All of them before any answer is read, and then all of them again.
    for _ in 0..2 {
        for (i, &message) in messages.iter().enumerate() {
            devices[i % 2].send(&say(message)).await;
        }
    }
    let mut numbers = HashMap::new();
    let mut held = [Held::default(), Held::default()];
    for (who, device) in devices.iter_mut().enumerate() {
        let mut answers = 0;
        while answers < 50 || held[who].0.last() < 50 {
            let message = device.next().await.unwrap();
            if let ToDevice::Taken { message, n, .. } = message {
                assert_eq!(*numbers.entry(message).or_insert(n), n);
                answers += 1;
            }
            if let Some(ask) = held[who].take(chat, &message) {
                device.send(&ask).await;
            }
        }
    }
    let mut given: Vec<i64> = numbers.into_values().collect();
    given.sort();
    assert_eq!(given, (1..=50).collect::<Vec<_>>());
    let whole = stored(&t, luca, chat).await;
    assert_eq!(whole.messages().len(), 50);
    for held in held {
        assert_eq!(held.0, whole);
    }

    // Luca's id in Sara's hands.
    devices[1].send(&say(messages[0])).await;
    assert_eq!(devices[1].refusal().await, Refusal::Unknown);
    assert_eq!(stored(&t, luca, chat).await.last(), 50);
    t.end().await;
}

#[tokio::test]
async fn a_connection_cut_goes_on_where_it_was() {
    let t = Fresh::new().await;
    let (luca, luca_token) = person(&t, "Luca").await;
    let (sara, sara_token) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let (one, two) = (Server::start(&t), Server::start(&t));
    let mut luca_device = Device::connect(&one, &luca_token).await;
    let chat = luca_device.start(north, Reach::Space).await;
    luca_device.say(chat, "Uno").await;
    let mut held = Held::default();
    let mut sara_device = Device::connect(&two, &sara_token).await;
    held.read(&mut sara_device, chat).await;
    held.follow(&mut sara_device, chat, |c| c.last() == 1).await;
    drop(sara_device);

    luca_device.say(chat, "Due").await;
    let (answer, agent) = (MessageId::new(), AgentId::new());
    t.db.begin(luca, chat, answer, agent).await.unwrap();
    let piece = |from, text: &str| Piece {
        message: answer,
        from,
        text: text.into(),
    };
    t.db.piece(luca, chat, &piece(0, "Qua")).await.unwrap();

    let mut sara_device = Device::connect(&two, &sara_token).await;
    assert_eq!(sara_device.conversations[0].last, 3);
    held.read(&mut sara_device, chat).await;
    let (draft, _) = sara_device
        .until(|m| match m {
            ToDevice::Events { events, draft, .. } => {
                assert_eq!(events.iter().map(|e| e.n).collect::<Vec<_>>(), [2, 3]);
                for event in events {
                    held.0.event(event.clone());
                }
                draft.clone()
            }
            _ => None,
        })
        .await;
    assert_eq!(draft, piece(0, "Qua"));
    held.0.piece(&draft);

    // What is written from now on arrives by itself, on the other process too.
    t.db.piece(luca, chat, &piece(3, "rantotto")).await.unwrap();
    for device in [&mut sara_device, &mut luca_device] {
        let next = |m: &ToDevice| match m {
            ToDevice::Piece { piece, .. } => (piece.from == 3).then(|| piece.clone()),
            _ => None,
        };
        let (arrived, _) = device.until(next).await;
        assert_eq!(arrived, piece(3, "rantotto"));
    }
    held.0.piece(&piece(3, "rantotto"));
    assert_eq!(held.texts(), ["Uno", "Due", "Quarantotto"]);
    t.db.end(luca, chat, answer, "Quarantotto pagine.", Ending::Done)
        .await
        .unwrap();
    held.follow(&mut sara_device, chat, |c| c.last() == 4).await;
    assert_eq!(held.0, stored(&t, sara, chat).await);
    t.end().await;
}

#[tokio::test]
async fn changes_the_server_misses_are_not_lost() {
    let t = Fresh::new().await;
    let (luca, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    let chat = device.start(own, Reach::Private).await;
    device.say(chat, "Prima").await;
    let mut held = Held::default();
    held.read(&mut device, chat).await;
    held.follow(&mut device, chat, |c| c.last() == 1).await;

    let mut db = t.place.connect().await.unwrap();
    let cut: i64 = sqlx::query_scalar(
        "select count(pg_terminate_backend(pid)) from pg_stat_activity
         where datname = current_database() and query like 'LISTEN%'",
    )
    .fetch_one(&mut db)
    .await
    .unwrap();
    assert_eq!(cut, 1);
    // Written while the server may not be hearing.
    t.db.say(luca, chat, MessageId::new(), "In mezzo")
        .await
        .unwrap();
    device.closed().await;

    let mut device = loop {
        match open(&server, Some(&token)).await {
            Ok(_) => break Device::connect(&server, &token).await,
            Err(status) => assert_eq!(status, 503),
        }
        time::sleep(Duration::from_millis(100)).await;
    };
    assert_eq!(device.conversations[0].last, 2);
    held.read(&mut device, chat).await;
    held.follow(&mut device, chat, |c| c.last() == 2).await;
    // And it hears again.
    t.db.say(luca, chat, MessageId::new(), "Dopo")
        .await
        .unwrap();
    held.follow(&mut device, chat, |c| c.last() == 3).await;
    assert_eq!(held.texts(), ["Prima", "In mezzo", "Dopo"]);
    t.end().await;
}

#[tokio::test]
async fn a_read_with_nothing_new_still_tells_of_the_answer_being_written() {
    let t = Fresh::new().await;
    let (luca, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    let chat = device.start(own, Reach::Private).await;
    let read = |after| FromDevice::Read {
        conversation: chat,
        after,
    };
    let nothing = |draft| ToDevice::Events {
        conversation: chat,
        events: Vec::new(),
        draft,
        more: false,
    };
    device.send(&read(0)).await;
    let expected = nothing(None);
    device.until(|m| (*m == expected).then_some(())).await;

    let answer = MessageId::new();
    t.db.begin(luca, chat, answer, AgentId::new())
        .await
        .unwrap();
    let so_far = |text: &str| Piece {
        message: answer,
        from: 0,
        text: text.into(),
    };
    for (text, piece) in [("", None), ("Sì", Some("Sì"))] {
        if let Some(piece) = piece {
            t.db.piece(luca, chat, &so_far(piece)).await.unwrap();
        }
        device.send(&read(1)).await;
        let expected = nothing(Some(so_far(text)));
        device.until(|m| (*m == expected).then_some(())).await;
    }
    t.end().await;
}

#[tokio::test]
async fn a_ping_is_answered_while_the_server_waits_on_the_database() {
    let t = Fresh::new().await;
    let (_, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    let chat = device.start(own, Reach::Private).await;
    // Somebody else holds the conversation: the message has to wait.
    let mut db = t.place.connect().await.unwrap();
    let mut held = db.begin().await.unwrap();
    sqlx::query("select id from conversation for update")
        .execute(&mut *held)
        .await
        .unwrap();
    let message = MessageId::new();
    device
        .send(&FromDevice::Say {
            conversation: chat,
            message,
            text: "Aspetto".into(),
            files: Vec::new(),
        })
        .await;
    time::sleep(Duration::from_millis(500)).await;
    device.ping("ci sei?").await;
    held.rollback().await.unwrap();
    assert_eq!(device.taken(message).await, 1);
    t.end().await;
}

/// A device erases what it is told is unknown: a database in trouble must never sound like that.
#[tokio::test]
async fn a_passing_trouble_is_never_said_as_unknown() {
    let t = Fresh::new().await;
    let (_, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    let chat = device.start(own, Reach::Private).await;
    device.say(chat, "Prima").await;

    let address = std::env::var("VERA_TEST_DATABASE").unwrap();
    let mut admin = PgConnection::connect(&address).await.unwrap();
    let name = t.place.get_database().unwrap().to_string();
    let allow = |yes| AssertSqlSafe(format!("alter database {name} allow_connections {yes}"));
    sqlx::query(allow(false)).execute(&mut admin).await.unwrap();
    sqlx::query(
        "select pg_terminate_backend(pid) from pg_stat_activity where datname = $1 and usename = 'vera_app'",
    )
    .bind(&name)
    .execute(&mut admin)
    .await
    .unwrap();
    let read = FromDevice::Read {
        conversation: chat,
        after: 0,
    };
    device.send(&read).await;
    // The connection ends, or the answer is to try again.
    while let Some(answer) = device.next().await {
        match answer {
            // News of before the trouble, sent by itself.
            ToDevice::Changed { .. } | ToDevice::Events { .. } => {}
            ToDevice::Refused { why, .. } => {
                assert_eq!(why, Refusal::Later);
                break;
            }
            other => panic!("{other:?}"),
        }
    }
    sqlx::query(allow(true)).execute(&mut admin).await.unwrap();

    let mut device = Device::connect(&server, &token).await;
    device.send(&read).await;
    let events = |m: &ToDevice| match m {
        ToDevice::Events { events, .. } => Some(events.len()),
        _ => None,
    };
    assert_eq!(device.until(events).await.0, 1);
    t.end().await;
}

/// A number below `below`, different each time.
fn some(below: u64) -> u64 {
    let random = uuid::Uuid::new_v4();
    random.as_u64_pair().1 % below
}

#[tokio::test]
async fn a_device_cut_at_random_ends_with_the_same_list() {
    let t = Fresh::new().await;
    let (luca, luca_token) = person(&t, "Luca").await;
    let (sara, sara_token) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let servers = [Server::start(&t), Server::start(&t)];
    let mut writer = Device::connect(&servers[0], &luca_token).await;
    let chat = writer.start(north, Reach::Space).await;

    // A person and an agent write while the other device is cut again and again.
    let over = Arc::new(AtomicBool::new(false));
    let writes = {
        let (db, over) = (t.db.clone(), over.clone());
        async move {
            let agent = AgentId::new();
            for turn in 0..15 {
                writer.say(chat, &format!("Domanda {turn}")).await;
                let answer = MessageId::new();
                db.begin(luca, chat, answer, agent).await.unwrap();
                let mut text = String::new();
                for word in 0..6 {
                    let piece = Piece {
                        message: answer,
                        from: text.len() as u64,
                        text: format!("parola{word} è "),
                    };
                    db.piece(luca, chat, &piece).await.unwrap();
                    text += &piece.text;
                    time::sleep(Duration::from_millis(some(20))).await;
                }
                db.end(luca, chat, answer, &text, Ending::Done)
                    .await
                    .unwrap();
            }
            over.store(true, Ordering::Release);
        }
    };
    let reads = async {
        let mut held = Held::default();
        let mut cuts = 0;
        while !over.load(Ordering::Acquire) {
            let server = &servers[usize::from(some(2) == 1)];
            // Cut at any moment: while connecting, before the welcome, halfway through what arrives.
            let lived = Duration::from_millis(some(600));
            let _ = time::timeout(lived, async {
                let socket = open(server, Some(&sara_token)).await.unwrap();
                let mut device = Device::raw(socket);
                device.send(&FromDevice::Hello { protocol: VERSION }).await;
                loop {
                    let message = device.next().await.expect("the server closed");
                    if let Some(ask) = held.take(chat, &message) {
                        device.send(&ask).await;
                    }
                }
            })
            .await;
            cuts += 1;
        }
        let mut device = Device::connect(&servers[1], &sara_token).await;
        let last = device.conversations[0].last;
        assert_eq!(last, 45);
        held.read(&mut device, chat).await;
        held.follow(&mut device, chat, |c| c.last() == last).await;
        (held, cuts)
    };
    let ((), (held, cuts)) = tokio::join!(writes, reads);
    eprintln!("cut {cuts} times");
    assert!(cuts > 3);
    assert_eq!(held.0, stored(&t, sara, chat).await);
    assert_eq!(held.0.messages().len(), 30);
    t.end().await;
}
