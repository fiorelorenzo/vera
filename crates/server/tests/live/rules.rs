//! Who may see and do what, through the live connection.

use crate::{
    fresh::Fresh,
    kit::{Device, Held, Server, open, person},
};
use sqlx::ConnectOptions;
use std::collections::BTreeSet;
use vera_protocol::{
    AgentId, ConversationId, DeviceKind, FromDevice, LONGEST_MESSAGE, LONGEST_TITLE, MessageId,
    Piece, Reach, Refusal, Role, ToDevice, VERSION,
};

/// The conversations that any of these messages speaks of.
fn mentioned(messages: &[ToDevice]) -> BTreeSet<ConversationId> {
    messages
        .iter()
        .filter_map(|message| match message {
            ToDevice::Changed { conversation } => Some(conversation.id),
            ToDevice::Events { conversation, .. }
            | ToDevice::Piece { conversation, .. }
            | ToDevice::Gone { conversation } => Some(*conversation),
            _ => None,
        })
        .collect()
}

/// Reads until the device was told of event `n`: changes arrive in order, so what concerned it before is here too.
async fn told(device: &mut Device, of: ConversationId, n: i64) -> Vec<ToDevice> {
    let reached = |m: &ToDevice| match m {
        ToDevice::Changed { conversation } if conversation.id == of => {
            (conversation.last >= n).then_some(())
        }
        ToDevice::Events {
            conversation,
            events,
            ..
        } if *conversation == of => events.iter().any(|e| e.n >= n).then_some(()),
        _ => None,
    };
    device.until(reached).await.1
}

#[tokio::test]
async fn two_people_in_overlapping_teams_see_their_own() {
    let t = Fresh::new().await;
    let (luca, luca_token) = person(&t, "Luca").await;
    let (sara, sara_token) = person(&t, "Sara").await;
    let (paolo, paolo_token) = person(&t, "Paolo").await;
    let (giulia, giulia_token) = person(&t, "Giulia").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    t.db.join(north, giulia, Role::Guest).await.unwrap();
    let riva = t.db.make_team(paolo, "Officina Riva").await.unwrap();
    t.db.join(riva, sara, Role::Member).await.unwrap();

    let (one, two) = (Server::start(&t), Server::start(&t));
    let mut luca_device = Device::connect(&one, &luca_token).await;
    let mut sara_device = Device::connect(&two, &sara_token).await;
    let mut giulia_device = Device::connect(&two, &giulia_token).await;
    let mut paolo_device = Device::connect(&one, &paolo_token).await;
    assert_eq!(sara_device.spaces.len(), 3);

    let private = luca_device.start(north, Reach::Private).await;
    luca_device.say(private, "Solo per me").await;
    let shared = luca_device.start(north, Reach::Space).await;
    luca_device.say(shared, "Per la squadra").await;
    let other = paolo_device.start(riva, Reach::Space).await;
    paolo_device.say(other, "In officina").await;
    let opened = luca_device.start(north, Reach::Space).await;
    luca_device.say(opened, "Anche per gli ospiti").await;
    t.db.open_to(luca, opened, giulia).await.unwrap();
    luca_device.say(private, "Ancora mio").await;
    luca_device.say(opened, "Fine").await;

    let sara_saw = told(&mut sara_device, opened, 2).await;
    assert_eq!(mentioned(&sara_saw), [shared, other, opened].into());
    let giulia_saw = told(&mut giulia_device, opened, 2).await;
    assert_eq!(mentioned(&giulia_saw), [opened].into());
    paolo_device.say(other, "Ultimo").await;
    let paolo_saw = told(&mut paolo_device, other, 2).await;
    // Nothing of Luca's, not even from a team Sara is in with both.
    assert_eq!(mentioned(&paolo_saw), [other].into());

    sara_device
        .send(&FromDevice::Read {
            conversation: private,
            after: 0,
        })
        .await;
    assert_eq!(sara_device.refusal().await, Refusal::Unknown);
    let say = |conversation| FromDevice::Say {
        conversation,
        message: MessageId::new(),
        text: "Io".into(),
        files: Vec::new(),
    };
    sara_device.send(&say(private)).await;
    assert_eq!(sara_device.refusal().await, Refusal::Unknown);
    let start = |space| FromDevice::Start {
        conversation: ConversationId::new(),
        space,
        title: "Mia".into(),
        reach: Reach::Space,
        agent: None,
        chat: false,
        origin: None,
        folder: None,
    };
    giulia_device.send(&say(opened)).await;
    assert_eq!(giulia_device.refusal().await, Refusal::NotAllowed);
    giulia_device.send(&start(north)).await;
    assert_eq!(giulia_device.refusal().await, Refusal::NotAllowed);
    giulia_device.send(&say(shared)).await;
    assert_eq!(giulia_device.refusal().await, Refusal::Unknown);
    paolo_device.send(&start(north)).await;
    assert_eq!(paolo_device.refusal().await, Refusal::Unknown);

    // A guest reads what was opened.
    let mut held = Held::default();
    held.read(&mut giulia_device, opened).await;
    held.follow(&mut giulia_device, opened, |c| c.last() == 2)
        .await;
    assert_eq!(held.texts(), ["Anche per gli ospiti", "Fine"]);

    // Sara writes in the team's one, and Luca's device on the other process gets it.
    sara_device.say(shared, "Ci sono").await;
    told(&mut luca_device, shared, 2).await;

    let again = Device::connect(&one, &sara_token).await;
    let mut expected = vec![shared, other, opened];
    expected.sort();
    assert_eq!(again.listed(), expected);
    t.end().await;
}

#[tokio::test]
async fn a_guest_is_shown_and_shut_out_while_connected() {
    let t = Fresh::new().await;
    let (luca, luca_token) = person(&t, "Luca").await;
    let (giulia, giulia_token) = person(&t, "Giulia").await;
    let (marco, marco_token) = person(&t, "Marco").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, giulia, Role::Guest).await.unwrap();
    t.db.join(north, marco, Role::Guest).await.unwrap();
    let (one, two) = (Server::start(&t), Server::start(&t));
    let mut luca_device = Device::connect(&one, &luca_token).await;
    let chat = luca_device.start(north, Reach::Space).await;
    luca_device.say(chat, "Prima").await;
    let theirs = luca_device.start(north, Reach::Space).await;
    let mut guest = Device::connect(&two, &giulia_token).await;
    let mut other = Device::connect(&one, &marco_token).await;
    assert_eq!(guest.listed(), []);

    t.db.open_to(luca, theirs, marco).await.unwrap();
    t.db.open_to(luca, chat, giulia).await.unwrap();
    let changed = |m: &ToDevice| match m {
        ToDevice::Changed { conversation } => Some(conversation.id),
        _ => None,
    };
    let (shown, before) = guest.until(changed).await;
    assert_eq!((shown, before.len()), (chat, 1));
    let mut held = Held::default();
    held.read(&mut guest, chat).await;
    held.follow(&mut guest, chat, |c| c.last() == 1).await;
    luca_device.say(chat, "Seconda").await;
    held.follow(&mut guest, chat, |c| c.last() == 2).await;
    let answer = MessageId::new();
    t.db.begin(luca, chat, answer, AgentId::new())
        .await
        .unwrap();
    held.follow(&mut guest, chat, |c| c.last() == 3).await;

    t.db.close_to(luca, chat, giulia).await.unwrap();
    let gone = ToDevice::Gone { conversation: chat };
    guest.until(|m| (*m == gone).then_some(())).await;
    // Nothing of it arrives any more: the next thing heard is another conversation.
    let piece = Piece {
        message: answer,
        from: 0,
        text: "Segreto".into(),
    };
    t.db.piece(luca, chat, &piece).await.unwrap();
    luca_device.say(chat, "Dopo").await;
    t.db.open_to(luca, theirs, giulia).await.unwrap();
    let (next, between) = guest.until(changed).await;
    assert_eq!((next, between.len()), (theirs, 1));
    // The other guest was shown their own, and never heard of this one.
    let (_, seen) = other.until(changed).await;
    assert_eq!(mentioned(&seen), [theirs].into());
    t.end().await;
}

#[tokio::test]
async fn a_person_removed_loses_the_conversations_at_once() {
    let t = Fresh::new().await;
    let (luca, luca_token) = person(&t, "Luca").await;
    let (sara, sara_token) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let (one, two) = (Server::start(&t), Server::start(&t));
    let mut luca_device = Device::connect(&one, &luca_token).await;
    let mut sara_device = Device::connect(&two, &sara_token).await;
    let shared = luca_device.start(north, Reach::Space).await;
    luca_device.say(shared, "Prima").await;
    told(&mut sara_device, shared, 1).await;

    t.db.remove(north, sara).await.unwrap();
    let last_words = sara_device.closed().await;
    assert_eq!(mentioned(&last_words), BTreeSet::new());
    let mut back = Device::connect(&two, &sara_token).await;
    assert_eq!(back.spaces.len(), 1);
    assert_eq!(back.listed(), []);
    let n = luca_device.say(shared, "Dopo").await;
    assert_eq!(n, 2, "who was not removed goes on");
    back.send(&FromDevice::Read {
        conversation: shared,
        after: 0,
    })
    .await;
    let (why, before) = back
        .until(|m| match m {
            ToDevice::Refused { why, .. } => Some(*why),
            _ => None,
        })
        .await;
    assert_eq!((why, before.len()), (Refusal::Unknown, 1));

    // Entering again is told the same way: by closing, and a `Welcome` with what is so now.
    t.db.join(north, sara, Role::Member).await.unwrap();
    back.closed().await;
    // The other process may hear of it a moment later: a connection made in between is welcomed with it already.
    let back = Device::connect(&one, &sara_token).await;
    assert_eq!(back.listed(), [shared]);
    t.end().await;
}

/// What the database says can arrive after a device connected: of an account made a moment ago, or, to another
/// process, of a team just joined. Only a change of what the person is in a space ends the connection.
#[tokio::test]
async fn a_late_word_of_a_membership_that_did_not_change_closes_nothing() {
    let t = Fresh::new().await;
    let (luca, _) = person(&t, "Luca").await;
    let (sara, token) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    let own = device.spaces[0].id;
    let chat = device.start(own, Reach::Private).await;
    // The word as the database says it, arriving late.
    let mut db = t.place.connect().await.unwrap();
    sqlx::query("select pg_notify('vera', 'membership ' || $1)")
        .bind(sara.0.to_string())
        .execute(&mut db)
        .await
        .unwrap();
    // What is said after it arrives after it.
    t.db.say(sara, chat, MessageId::new(), "Ancora qui")
        .await
        .unwrap();
    let mut held = Held::default();
    held.follow(&mut device, chat, |c| c.last() == 1).await;
    // A real change still ends it.
    t.db.join(north, sara, Role::Member).await.unwrap();
    assert_eq!(device.closed_with().await, Some(1012));
    t.end().await;
}

#[tokio::test]
async fn a_session_that_is_not_there_opens_nothing() {
    let t = Fresh::new().await;
    let (luca, token) = person(&t, "Luca").await;
    let server = Server::start(&t);
    assert_eq!(open(&server, None).await.err(), Some(401));
    assert_eq!(open(&server, Some("not a token")).await.err(), Some(401));

    // Closed while connected.
    let (session, closing) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let mut device = Device::connect(&server, &closing).await;
    let mut other = Device::connect(&server, &token).await;
    t.db.sign_out(luca, session).await.unwrap();
    device.closed().await;
    assert_eq!(open(&server, Some(&closing)).await.err(), Some(401));
    let own = other.spaces[0].id;
    other.start(own, Reach::Private).await;

    // Over while connected.
    let (_, short) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let mut db = t.place.connect().await.unwrap();
    sqlx::query(
        "update session set expires_at = now() + interval '2 seconds'
         where expires_at = (select max(expires_at) from session)",
    )
    .execute(&mut db)
    .await
    .unwrap();
    let mut device = Device::connect(&server, &short).await;
    device.closed().await;
    assert_eq!(open(&server, Some(&short)).await.err(), Some(401));
    t.end().await;
}

#[tokio::test]
async fn an_outdated_device_and_what_is_too_long_are_refused() {
    let t = Fresh::new().await;
    let (_, token) = person(&t, "Luca").await;
    let server = Server::start(&t);

    let mut old = Device::connect(&server, &token).await;
    let own = old.spaces[0].id;
    let chat = old.start(own, Reach::Private).await;
    // Longest text, with each byte written as six.
    let longest = "\u{1}".repeat(LONGEST_MESSAGE);
    assert_eq!(old.say(chat, &longest).await, 1);
    old.send(&FromDevice::Say {
        conversation: chat,
        message: MessageId::new(),
        text: "a".repeat(LONGEST_MESSAGE + 1),
        files: Vec::new(),
    })
    .await;
    assert_eq!(old.refusal().await, Refusal::TooLong);
    old.send(&FromDevice::Start {
        conversation: ConversationId::new(),
        space: own,
        title: "a".repeat(LONGEST_TITLE + 1),
        reach: Reach::Private,
        agent: None,
        chat: false,
        origin: None,
        folder: None,
    })
    .await;
    assert_eq!(old.refusal().await, Refusal::TooLong);
    // Larger than any message can be.
    old.send_text("a".repeat(7 * LONGEST_MESSAGE)).await;
    old.closed().await;

    for garbled in ["{}".to_string(), "hello".to_string()] {
        let mut device = Device::connect(&server, &token).await;
        device.send_text(garbled).await;
        device.closed().await;
    }

    let mut device = Device::connect(&server, &token).await;
    device.send(&FromDevice::Hello { protocol: VERSION }).await;
    device.closed().await;

    // The first message decides.
    for (first, refused) in [
        (FromDevice::Hello { protocol: 0 }, true),
        (
            FromDevice::Read {
                conversation: chat,
                after: 0,
            },
            false,
        ),
    ] {
        let socket = open(&server, Some(&token)).await.unwrap();
        let mut device = Device::raw(socket);
        device.send(&first).await;
        let answers = device.closed().await;
        let outdated = ToDevice::Refused {
            asked: vera_protocol::Asked::Hello,
            why: Refusal::Outdated,
        };
        let expected = if refused { vec![outdated] } else { Vec::new() };
        assert_eq!(answers, expected);
    }
    t.end().await;
}

#[tokio::test]
async fn a_long_list_comes_in_parts() {
    let t = Fresh::new().await;
    let (luca, token) = person(&t, "Luca").await;
    let mut db = t.place.connect().await.unwrap();
    sqlx::query(
        "insert into conversation (id, space_id, author_id, title, reach)
         select gen_random_uuid(), space_id, account_id, 'Catalogo', 'private'
         from membership, generate_series(1, 1201) where account_id = $1",
    )
    .bind(luca.0)
    .execute(&mut db)
    .await
    .unwrap();
    let server = Server::start(&t);
    let mut device = Device::raw(open(&server, Some(&token)).await.unwrap());
    device.send(&FromDevice::Hello { protocol: VERSION }).await;
    let mut parts = Vec::new();
    let mut all = BTreeSet::new();
    loop {
        let Some(ToDevice::Welcome {
            conversations,
            more,
            ..
        }) = device.next().await
        else {
            panic!("expected a welcome");
        };
        parts.push(conversations.len());
        all.extend(conversations.into_iter().map(|c| c.id));
        if !more {
            break;
        }
    }
    assert_eq!((parts, all.len()), (vec![500, 500, 201], 1201));
    t.end().await;
}
