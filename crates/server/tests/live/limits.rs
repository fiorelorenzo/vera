//! What one account, or a crowd of changes, can do to the server and to other people's connections.

use crate::{
    fresh::{Fresh, alone_with_roles},
    kit::{Device, Held, Server, person, program, session},
};
use sqlx::{ConnectOptions, Connection, PgConnection};
use std::time::Duration;
use tokio::time;
use vera_protocol::{
    AccountId, AgentId, ConversationId, DeviceKind, FromDevice, MessageId, Piece, Reach, Refusal,
    Role, TOO_MANY_CONNECTIONS, ToDevice,
};

fn say(conversation: ConversationId, text: &str) -> FromDevice {
    FromDevice::Say {
        conversation,
        message: MessageId::new(),
        text: text.into(),
        files: Vec::new(),
    }
}

async fn admin(t: &Fresh) -> PgConnection {
    t.place.connect().await.unwrap()
}

/// Sessions of the role that reads content, waiting for a row somebody holds.
async fn waiting_on_locks(db: &mut PgConnection) -> i64 {
    sqlx::query_scalar(
        "select count(*) from pg_stat_activity
         where datname = current_database() and usename = 'vera_app' and wait_event_type = 'Lock'",
    )
    .fetch_one(db)
    .await
    .unwrap()
}

/// Devices of one account, each with a session of its own.
async fn devices(t: &Fresh, server: &Server, account: AccountId, many: usize) -> Vec<Device> {
    let mut devices = Vec::new();
    for _ in 0..many {
        devices.push(Device::connect(server, &session(t, account).await).await);
    }
    devices
}

#[tokio::test]
async fn an_account_holds_only_so_many_connections() {
    let t = Fresh::new().await;
    let (luca, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    let mut all = devices(&t, &server, luca, 8).await;
    // One more: the oldest is let go, and told why in a way it can tell apart.
    let mut newest = Device::connect(&server, &token).await;
    assert_eq!(all[0].closed_with().await, Some(TOO_MANY_CONNECTIONS));
    let own = newest.spaces[0].id;
    newest.start(own, Reach::Private).await;
    all[1].ping("qui").await;
    t.end().await;
}

/// A phone that lost its line comes back: it takes its own old place, and nobody else's.
#[tokio::test]
async fn a_session_that_connects_again_replaces_itself() {
    let t = Fresh::new().await;
    let (luca, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    let mut others = devices(&t, &server, luca, 7).await;
    let mut old = Device::connect(&server, &token).await;
    let mut new = Device::connect(&server, &token).await;
    assert_eq!(old.closed_with().await, Some(TOO_MANY_CONNECTIONS));
    for device in &mut others {
        device.ping("qui").await;
    }
    new.ping("qui").await;
    t.end().await;
}

#[tokio::test]
async fn starting_too_much_is_put_off() {
    let t = Fresh::new().await;
    let (_, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    // All at once: sixty, and then what came back while they were being started.
    for _ in 0..100 {
        device
            .send(&FromDevice::Start {
                conversation: ConversationId::new(),
                space: own,
                title: "Ancora".into(),
                reach: Reach::Private,
                agent: None,
                chat: false,
                origin: None,
                folder: None,
            })
            .await;
    }
    let (why, seen) = device
        .until(|m| match m {
            ToDevice::Refused { why, .. } => Some(*why),
            _ => None,
        })
        .await;
    assert_eq!(why, Refusal::Later);
    let started = seen
        .iter()
        .filter(|m| matches!(m, ToDevice::Started { .. }))
        .count();
    assert!((60..100).contains(&started), "{started}");
    t.end().await;
}

#[tokio::test]
async fn one_account_takes_only_some_of_the_database() {
    let t = Fresh::new().await;
    let (luca, _) = person(&t, "Luca").await;
    let (_, other) = person(&t, "Sara").await;
    let server = Server::start(&t);
    let mut devices = devices(&t, &server, luca, 8).await;
    let own = devices[0].spaces[0].id;
    let chat = devices[0].start(own, Reach::Private).await;
    let mut db = admin(&t).await;
    let mut held = db.begin().await.unwrap();
    sqlx::query("select id from conversation for update")
        .execute(&mut *held)
        .await
        .unwrap();
    for device in &mut devices {
        device.send(&say(chat, "Aspetto")).await;
    }
    time::sleep(Duration::from_secs(3)).await;
    assert_eq!(waiting_on_locks(&mut admin(&t).await).await, 4);
    // Somebody else is served meanwhile.
    let mut sara = Device::connect(&server, &other).await;
    let hers = sara.spaces[0].id;
    let mine = sara.start(hers, Reach::Private).await;
    sara.say(mine, "Passo").await;
    held.rollback().await.unwrap();
    t.end().await;
}

/// Twenty requests held by the database fill its connections: a sixth person's device waits, and stays.
#[tokio::test]
async fn a_busy_database_closes_nobody() {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let mut crowd = Vec::new();
    let mut chats = Vec::new();
    for name in ["Luca", "Sara", "Paolo", "Giulia", "Anna"] {
        let (account, token) = person(&t, name).await;
        let mut first = Device::connect(&server, &token).await;
        let own = first.spaces[0].id;
        let chat = first.start(own, Reach::Private).await;
        chats.push(chat);
        crowd.push(first);
        crowd.extend(devices(&t, &server, account, 3).await);
    }
    let (marta, token) = person(&t, "Marta").await;
    let mut watching = Device::connect(&server, &token).await;
    let own = watching.spaces[0].id;
    let hers = watching.start(own, Reach::Private).await;

    let mut db = admin(&t).await;
    let mut held = db.begin().await.unwrap();
    sqlx::query("select id from conversation where id <> $1 for update")
        .bind(hers.0)
        .execute(&mut *held)
        .await
        .unwrap();
    for (at, device) in crowd.iter_mut().enumerate() {
        device.send(&say(chats[at / 4], "Aspetto")).await;
    }
    time::sleep(Duration::from_secs(2)).await;
    t.db.say(marta, hers, MessageId::new(), "Arriva")
        .await
        .unwrap();
    // Longer than a request waits for a connection of the database.
    time::sleep(Duration::from_secs(13)).await;
    held.rollback().await.unwrap();
    let mut seen = Held::default();
    seen.follow(&mut watching, hers, |c| c.last() == 1).await;
    watching.ping("sempre qui").await;
    t.end().await;
}

#[tokio::test]
async fn a_closed_session_is_not_served_its_backlog() {
    let t = Fresh::new().await;
    let (luca, _) = person(&t, "Luca").await;
    let (sara, _) = person(&t, "Sara").await;
    let (session, token) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    let chat = device.start(own, Reach::Private).await;
    let busy = ConversationId::new();
    let hers = t.db.spaces(sara).await.unwrap()[0].id;
    t.db.start(sara, busy, hers, "Altro", Reach::Private)
        .await
        .unwrap();

    let mut db = admin(&t).await;
    let mut held = db.begin().await.unwrap();
    sqlx::query("select id from conversation where id = $1 for update")
        .bind(chat.0)
        .execute(&mut *held)
        .await
        .unwrap();
    for _ in 0..40 {
        device.send(&say(chat, "Ancora")).await;
    }
    time::sleep(Duration::from_secs(1)).await;
    // Many changes of others, and then the end of the session: it may not wait behind them.
    for _ in 0..100 {
        t.db.say(sara, busy, MessageId::new(), "Rumore")
            .await
            .unwrap();
    }
    t.db.sign_out(luca, session).await.unwrap();
    time::sleep(Duration::from_secs(1)).await;
    held.rollback().await.unwrap();
    device.closed().await;
    // Only the request under way when the session ended was done.
    let done = t.db.read(luca, chat, 0).await.unwrap().events.len();
    assert_eq!(done, 1);
    t.end().await;
}

/// A device that reads slowly while the server is busy with other people is not let go for that.
#[tokio::test]
async fn a_crowd_of_changes_does_not_close_a_slow_device() {
    let t = Fresh::new().await;
    let (luca, token) = person(&t, "Luca").await;
    let (sara, _) = person(&t, "Sara").await;
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    let chat = device.start(own, Reach::Private).await;

    // More than the lines between them hold.
    let mut db = admin(&t).await;
    let mut tx = db.begin().await.unwrap();
    sqlx::query(
        "insert into event (conversation_id, n, what, message_id, author_kind, author_id, text)
         select $1, n, 'said', gen_random_uuid(), 'person', $2, repeat('a', 262000) from generate_series(1, 60) n",
    )
    .bind(chat.0)
    .bind(luca.0)
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query("update conversation set last = 60 where id = $1")
        .bind(chat.0)
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    time::sleep(Duration::from_secs(3)).await;
    // Twenty thousand changes somewhere else.
    sqlx::query(
        "insert into conversation (id, space_id, author_id, title, reach)
         select gen_random_uuid(), space_id, account_id, 'Altro', 'private'
         from membership, generate_series(1, 20000) where account_id = $1",
    )
    .bind(sara.0)
    .execute(&mut db)
    .await
    .unwrap();
    time::sleep(Duration::from_secs(2)).await;

    let mut held = Held::default();
    held.follow(&mut device, chat, |c| c.last() == 60).await;
    t.db.say(luca, chat, MessageId::new(), "Ancora qui")
        .await
        .unwrap();
    held.follow(&mut device, chat, |c| c.last() == 61).await;
    t.end().await;
}

#[tokio::test]
async fn a_piece_is_read_once_for_all_who_watch() {
    let t = Fresh::new().await;
    let (luca, _) = person(&t, "Luca").await;
    let (sara, _) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let server = Server::logging(&t, "info,sqlx::query=debug");
    let mut all = devices(&t, &server, luca, 3).await;
    all.extend(devices(&t, &server, sara, 2).await);
    let chat = all[0].start(north, Reach::Space).await;
    // The one that started it too: told of it only once the answer has begun, it would learn where it stands and be
    // sent nothing by itself.
    for device in &mut all {
        device
            .until(|m| matches!(m, ToDevice::Changed { .. }).then_some(()))
            .await;
    }
    let message = MessageId::new();
    t.db.begin(luca, chat, message, AgentId::new())
        .await
        .unwrap();
    for device in &mut all {
        device
            .until(|m| matches!(m, ToDevice::Events { .. }).then_some(()))
            .await;
    }
    server.log.lock().unwrap().clear();
    let mut from = 0;
    for text in ["uno ", "due ", "tre "] {
        let piece = Piece {
            message,
            from,
            text: text.into(),
        };
        t.db.piece(luca, chat, &piece).await.unwrap();
        from += text.len() as u64;
        for device in &mut all {
            let (arrived, _) = device
                .until(|m| match m {
                    ToDevice::Piece { piece, .. } => Some(piece.clone()),
                    _ => None,
                })
                .await;
            assert_eq!(arrived, piece);
        }
    }
    // A fourth would be logged within this, as the three are by now.
    time::sleep(Duration::from_millis(500)).await;
    // The read of a part alone. What a device reads as it catches up on events takes the text so far too, and its
    // line in the log, read by a thread of its own, can come after the log was cleared: it made a fourth.
    let reads = server
        .log
        .lock()
        .unwrap()
        .iter()
        .filter(|line| line.contains("min(from_byte)") && line.contains("from draft"))
        .count();
    assert_eq!(reads, 3);
    t.end().await;
}

/// What Postgres keeps of a password is enough to guess it at leisure: it stays out of every log.
#[tokio::test]
async fn migrating_logs_nothing_of_the_passwords() {
    let t = Fresh::new().await;
    let alone = alone_with_roles().await;
    let done = program(&t)
        .env("VERA_ADMIN_DATABASE", t.place.to_url_lossy().as_str())
        .env("RUST_LOG", "trace")
        .arg("migrate")
        .output()
        .unwrap();
    assert!(done.status.success(), "{done:?}");
    let log = String::from_utf8_lossy(&done.stderr);
    assert!(log.contains("up to date"), "{log}");
    assert!(!log.contains("SCRAM-SHA-256$"), "{log}");
    drop(alone);
    t.end().await;
}
