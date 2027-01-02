//! Two devices of a person and the one chat, what they have seen, and what a colleague is not told.

use crate::fresh::Fresh;
use crate::kit::{Device, Server, person, session, stored};
use vera_domain::conversation::chat_id;
use vera_protocol::{
    AccountId, ActionId, AgentId, Character, Colour, ConversationId, Ending, Figure, FromDevice,
    Look, MessageId, Reach, Refusal, Role, SpaceId, SpaceKind, Summary, ToDevice, Unseen, What,
    runner::Report,
};

async fn agent(t: &Fresh, who: AccountId, space: Option<SpaceId>) -> AgentId {
    let look = Look {
        colour: Colour::Blue,
        figure: Figure::Character(Character::Pebble),
    };
    t.db.add_agent(who, "Elia", Some(&look), space)
        .await
        .unwrap()
}

fn own(device: &Device) -> SpaceId {
    let own = device.spaces.iter().find(|s| s.kind == SpaceKind::Personal);
    own.unwrap().id
}

/// Waits until the device is told of the conversation as `wanted` says.
async fn told(
    device: &mut Device,
    id: ConversationId,
    wanted: impl Fn(&Summary) -> bool,
) -> Summary {
    let found = |m: &ToDevice| match m {
        ToDevice::Changed { conversation } if conversation.id == id && wanted(conversation) => {
            Some(conversation.clone())
        }
        _ => None,
    };
    device.until(found).await.0
}

#[tokio::test]
async fn two_devices_that_come_back_with_the_same_new_chat_are_both_taken() {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token) = person(&t, "Luca").await;
    let mut one = Device::connect(&server, &token).await;
    let mut other = Device::connect(&server, &session(&t, luca).await).await;
    let space = own(&one);
    // Each round is a new agent, and a new race of what both devices had waiting.
    for round in 0..25 {
        let agent = agent(&t, luca, None).await;
        let conversation = chat_id(luca, agent);
        let messages = [MessageId::new(), MessageId::new()];
        let start = FromDevice::Start {
            conversation,
            space,
            title: String::new(),
            reach: Reach::Private,
            agent: Some(agent),
            chat: true,
            origin: None,
            folder: None,
        };
        one.send(&start).await;
        other.send(&start).await;
        for (device, message) in [(&mut one, messages[0]), (&mut other, messages[1])] {
            let say = FromDevice::Say {
                conversation,
                message,
                text: "Ci sei?".into(),
                files: Vec::new(),
            };
            device.send(&say).await;
        }
        for (device, message) in [(&mut one, messages[0]), (&mut other, messages[1])] {
            let taken = |m: &ToDevice| match m {
                ToDevice::Taken { message: of, .. } if *of == message => Some(true),
                ToDevice::Refused { .. } => Some(false),
                _ => None,
            };
            let (taken, seen) = device.until(taken).await;
            assert!(taken, "round {round}: {:?}", seen.last());
        }
        let held = stored(&t, luca, conversation).await;
        let mut said: Vec<_> = held.messages().iter().map(|m| m.id).collect();
        said.sort();
        assert_eq!(said, messages, "round {round}");
    }
    t.end().await;
}

#[tokio::test]
async fn what_one_device_showed_the_others_stop_showing_until_the_next_end() {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token) = person(&t, "Luca").await;
    let mut one = Device::connect(&server, &token).await;
    let mut other = Device::connect(&server, &session(&t, luca).await).await;
    let space = own(&one);
    let agent = agent(&t, luca, None).await;
    let (_, key) = t.db.add_computer(luca, "Portatile").await.unwrap();
    let runner = t.db.runner(&key).await.unwrap().unwrap();
    let job = ConversationId::new();
    one.send(&FromDevice::Start {
        conversation: job,
        space,
        title: "Il listino".into(),
        reach: Reach::Private,
        agent: Some(agent),
        chat: false,
        origin: None,
        folder: None,
    })
    .await;
    one.say(job, "Prepara il listino").await;
    let lease = t.db.holds(runner).await.unwrap()[0].lease;
    let turn = async |seq: i64, ending| {
        let what = What::Turn {
            ending,
            error: None,
            model: None,
            usage: Default::default(),
            paid: None,
        };
        let report = Report::Add { what };
        t.db.report(runner, job, lease, seq, &report).await.unwrap();
        let last = t.db.summary(luca, job).await.unwrap().unwrap().last;
        Some(Unseen { ending, n: last })
    };

    let done = turn(1, Ending::Done).await;
    for device in [&mut one, &mut other] {
        told(device, job, |c| c.unseen == done).await;
    }
    let seen = |n| FromDevice::Seen {
        conversation: job,
        action: ActionId::new(),
        n,
    };
    let show = seen(done.unwrap().n);
    // Sent twice, as by a device that did not hear the answer.
    for _ in 0..2 {
        one.send(&show).await;
        let answered = |m: &ToDevice| match m {
            ToDevice::Done { conversation, .. } if *conversation == job => Some(()),
            _ => None,
        };
        one.until(answered).await;
    }
    told(&mut other, job, |c| c.unseen.is_none()).await;
    let failed = turn(2, Ending::Failed).await;
    told(&mut other, job, |c| c.unseen == failed).await;
    // A device that connects now is told the same.
    let again = Device::connect(&server, &token).await;
    let summary = again.conversations.iter().find(|c| c.id == job).unwrap();
    assert_eq!(summary.unseen, failed);

    let (_, stranger) = person(&t, "Paolo").await;
    let mut stranger = Device::connect(&server, &stranger).await;
    stranger.send(&seen(failed.unwrap().n)).await;
    assert_eq!(stranger.refusal().await, Refusal::Unknown);
    t.end().await;
}

#[tokio::test]
async fn a_colleague_is_not_told_of_the_chat_a_job_comes_from() {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token) = person(&t, "Luca").await;
    let (sara, hers) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let mattia = agent(&t, luca, Some(north)).await;
    let mut one = Device::connect(&server, &token).await;
    let mut colleague = Device::connect(&server, &hers).await;
    let chat = chat_id(luca, mattia);
    let job = ConversationId::new();
    for (conversation, reach, is_chat, origin) in [
        (chat, Reach::Private, true, None),
        (job, Reach::Space, false, Some(chat)),
    ] {
        one.send(&FromDevice::Start {
            conversation,
            space: north,
            title: String::new(),
            reach,
            agent: Some(mattia),
            chat: is_chat,
            origin,
            folder: None,
        })
        .await;
    }
    assert_eq!(
        told(&mut one, job, |_| true).await.origin,
        Some(chat),
        "the author is told"
    );
    let (summary, before) = colleague
        .until(|m| match m {
            ToDevice::Changed { conversation } if conversation.id == job => {
                Some(conversation.clone())
            }
            _ => None,
        })
        .await;
    assert_eq!(summary.origin, None);
    // Nor of the chat itself, by any message.
    assert!(!format!("{before:?}").contains(&format!("{:?}", chat.0)));
    let again = Device::connect(&server, &hers).await;
    assert_eq!(again.listed(), [job]);
    assert_eq!(again.conversations[0].origin, None);
    t.end().await;
}
