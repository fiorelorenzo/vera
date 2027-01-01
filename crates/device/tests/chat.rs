//! The one chat with an agent and what ended and was not shown, on two devices that lose their line and find it again.

// The helpers of a test fail the test like the test itself.
#![allow(clippy::unwrap_used)]

mod stand;

use std::time::Duration;

use stand::{Folder, Stand};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::time::sleep;
use vera_device::{Change, Connection, Device, Error, Listed, Listing, Stands};
use vera_domain::conversation::{Message, chat_id};
use vera_protocol::{AgentId, ConversationId, Ending, FromDevice, Unseen};

struct List {
    changes: UnboundedReceiver<Listing>,
    now: Listing,
}

impl List {
    fn of(device: &Device) -> Self {
        Self {
            changes: device.list(),
            now: Listing::default(),
        }
    }

    fn read(&mut self) -> &Listing {
        while let Ok(listing) = self.changes.try_recv() {
            self.now = listing;
        }
        &self.now
    }

    fn of_talk(&mut self, talk: ConversationId) -> Option<&Listed> {
        self.read();
        self.now.conversations.iter().find(|c| c.summary.id == talk)
    }

    fn unseen(&mut self, talk: ConversationId) -> Option<Unseen> {
        self.of_talk(talk).and_then(|c| c.summary.unseen)
    }
}

fn texts(groups: &mut UnboundedReceiver<Vec<Change>>, messages: &mut Vec<Message>) -> Vec<String> {
    while let Ok(group) = groups.try_recv() {
        for change in group {
            if let Change::From {
                from,
                messages: rest,
            } = change
            {
                messages.truncate(from as usize);
                messages.extend(rest);
            }
        }
    }
    messages.iter().map(|m| m.text.clone()).collect()
}

async fn until(what: &str, mut done: impl FnMut() -> bool) {
    for _ in 0..30_000 {
        if done() {
            return;
        }
        sleep(Duration::from_millis(20)).await;
    }
    panic!("never: {what}");
}

fn start(stand: &Stand, folder: &Folder, name: &str) -> Device {
    Device::open_over(folder.config(), stand.network(name)).unwrap()
}

async fn online(device: &Device) {
    let mut connection = device.connection();
    connection
        .wait_for(|state| *state == Connection::Online)
        .await
        .unwrap();
}

/// Connected, and told of the agents.
async fn joined(device: &Device) {
    online(device).await;
    let mut team = device.team();
    while team.recv().await.unwrap().agents.is_empty() {}
}

fn away(stand: &Stand) {
    stand.world().unreachable = true;
    stand.cut(None);
}

fn back(stand: &Stand, devices: &[&Device]) {
    stand.world().unreachable = false;
    for device in devices {
        device.network_back();
    }
}

#[tokio::test(start_paused = true)]
async fn the_chat_started_without_a_line_on_two_devices_is_one_with_every_word() {
    let stand = Stand::new(1);
    let folders = [Folder::new(), Folder::new()];
    let phone = start(&stand, &folders[0], "phone");
    let desk = start(&stand, &folders[1], "desk");
    let agents: Vec<AgentId> = (0..12).map(|_| stand.agent()).collect();
    joined(&phone).await;
    joined(&desk).await;
    let account = stand.world().account;
    let (mut on_phone, mut on_desk) = (List::of(&phone), List::of(&desk));

    // Each round both devices lose the line, start the chat with a new agent, write in it and come back together.
    for (round, &agent) in agents.iter().enumerate() {
        away(&stand);
        let one = phone.chat(agent).await.unwrap();
        let other = desk.chat(agent).await.unwrap();
        assert_eq!(one, other);
        assert_eq!(one, chat_id(account, agent));
        phone
            .say(one, "dal telefono".into(), Some(one))
            .await
            .unwrap();
        desk.say(one, "dal computer".into(), Some(one))
            .await
            .unwrap();
        // Asked again, it is the same and nothing more is started.
        assert_eq!(phone.chat(agent).await.unwrap(), one);
        back(&stand, &[&phone, &desk]);

        let mut pages = [
            (phone.conversation(one), Vec::new()),
            (desk.conversation(one), Vec::new()),
        ];
        until("the server has both", || {
            stand
                .world()
                .talks
                .get(&one)
                .is_some_and(|talk| talk.events.len() == 2)
        })
        .await;
        let server: Vec<String> = stand.messages(one).into_iter().map(|m| m.text).collect();
        until("both show both, in the order of the server", || {
            pages
                .iter_mut()
                .all(|(groups, messages)| texts(groups, messages) == server)
        })
        .await;
        for list in [&mut on_phone, &mut on_desk] {
            until("nothing waits", || {
                list.of_talk(one)
                    .is_some_and(|c| c.summary.chat && !c.waiting && c.unsent == 0)
            })
            .await;
            assert_eq!(list.now.returned, []);
            assert_eq!(list.now.conversations.len(), round + 1);
        }
    }
    // One the device was not told of.
    let unknown = phone.chat(AgentId::new()).await;
    assert!(matches!(unknown, Err(Error::Unknown)), "{unknown:?}");
}

#[tokio::test(start_paused = true)]
async fn the_chat_the_server_has_is_opened_whatever_its_id() {
    let stand = Stand::new(1);
    let agent = stand.agent();
    // As one that was a conversation before there were chats.
    let old = stand.talk("Il listino");
    {
        let mut world = stand.world();
        let summary = &mut world.talks.get_mut(&old).unwrap().summary;
        summary.agent = Some(agent);
        summary.chat = true;
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device).await;
    let mut list = List::of(&device);
    until("it is listed", || list.of_talk(old).is_some()).await;
    assert_eq!(device.chat(agent).await.unwrap(), old);
}

#[tokio::test(start_paused = true)]
async fn what_one_device_showed_without_a_line_is_seen_everywhere_when_it_is_back() {
    let stand = Stand::new(1);
    let talk = stand.talk("Il listino");
    let folders = [Folder::new(), Folder::new()];
    let phone = start(&stand, &folders[0], "phone");
    let desk = start(&stand, &folders[1], "desk");
    let (mut on_phone, mut on_desk) = (List::of(&phone), List::of(&desk));
    online(&phone).await;
    online(&desk).await;
    stand.said(talk, "Preparo il listino");

    // Many times, each a new end.
    for round in 0..10 {
        stand.ended(talk, Ending::Done);
        until("both have the news and the end", || {
            [&mut on_phone, &mut on_desk].into_iter().all(|list| {
                list.of_talk(talk)
                    .is_some_and(|c| c.summary.unseen.is_some() && !c.behind)
            })
        })
        .await;
        away(&stand);
        // Gone for this device at once, and after it is closed and opened again.
        phone.seen(talk).await.unwrap();
        phone.seen(talk).await.unwrap();
        until("the phone shows it no more", || {
            on_phone.unseen(talk).is_none()
        })
        .await;
        assert_eq!(on_phone.now.conversations[0].unsent, 0, "round {round}");
        assert!(on_desk.unseen(talk).is_some(), "round {round}");
        // Nor does it stand among what was done in the conversation and still waits to leave.
        let mut work = phone.work(talk);
        let first = work.recv().await.unwrap();
        assert!(format!("{first:?}").contains("sending: []"), "{first:?}");
        back(&stand, &[&phone, &desk]);
        until("the desk hears it", || on_desk.unseen(talk).is_none()).await;
        until("the phone agrees", || on_phone.unseen(talk).is_none()).await;
    }
    let told = stand
        .world()
        .heard
        .iter()
        .filter(|(_, said)| matches!(said, FromDevice::Seen { .. }))
        .count();
    assert_eq!(told, 10, "each end is told once");

    // It survives the app: closed while nobody could be told, the news stays gone and is told at the next line.
    stand.ended(talk, Ending::Failed);
    until("the news is back", || {
        on_phone
            .of_talk(talk)
            .is_some_and(|c| c.summary.unseen.is_some() && !c.behind)
    })
    .await;
    assert_eq!(on_phone.unseen(talk).unwrap().ending, Ending::Failed);
    away(&stand);
    phone.seen(talk).await.unwrap();
    phone.close().await;
    let phone = start(&stand, &folders[0], "phone");
    let mut on_phone = List::of(&phone);
    until("it is listed again", || on_phone.of_talk(talk).is_some()).await;
    assert_eq!(on_phone.unseen(talk), None);
    back(&stand, &[&phone, &desk]);
    until("the desk hears it", || on_desk.unseen(talk).is_none()).await;
}

#[tokio::test(start_paused = true)]
async fn an_end_that_is_not_on_the_device_yet_is_not_marked_as_shown() {
    let stand = Stand::new(1);
    let talk = stand.talk("Il listino");
    let folder = Folder::new();
    let phone = start(&stand, &folder, "phone");
    let mut list = List::of(&phone);
    online(&phone).await;
    stand.said(talk, "Preparo il listino");
    until("it is listed", || {
        list.of_talk(talk).is_some_and(|c| !c.behind)
    })
    .await;
    // The news comes, and the events do not: what was read is not answered.
    stand.world().later_reads = 100;
    stand.cut(None);
    stand.ended(talk, Ending::Done);
    phone.network_back();
    until("the news is here before the end", || {
        list.of_talk(talk)
            .is_some_and(|c| c.summary.unseen.is_some() && c.behind)
    })
    .await;
    phone.seen(talk).await.unwrap();
    sleep(Duration::from_secs(1)).await;
    assert!(list.unseen(talk).is_some());
    stand.world().later_reads = 0;
    until("it has caught up", || {
        list.of_talk(talk).is_some_and(|c| !c.behind)
    })
    .await;
    phone.seen(talk).await.unwrap();
    until("it is shown", || list.unseen(talk).is_none()).await;
}

#[tokio::test(start_paused = true)]
async fn the_list_says_which_computer_works_while_there_is_a_line() {
    let stand = Stand::new(1);
    let talk = stand.talk("Il listino");
    // Where the work stands is said of a conversation with an agent.
    let agent = stand.agent();
    stand.world().talks.get_mut(&talk).unwrap().summary.agent = Some(agent);
    let folder = Folder::new();
    let phone = start(&stand, &folder, "phone");
    let mut list = List::of(&phone);
    online(&phone).await;
    until("it is listed", || list.of_talk(talk).is_some()).await;
    stand.working(talk, true);
    until("the computer at work is said", || {
        list.of_talk(talk).is_some_and(|c| {
            c.stands == Some(Stands::Working)
                && c.computer.as_ref().is_some_and(|c| c.name == "Portatile")
        })
    })
    .await;
    stand.working(talk, false);
    until("it rests", || {
        list.of_talk(talk)
            .is_some_and(|c| c.stands.is_none() && c.computer.is_some())
    })
    .await;
    away(&stand);
    until("nothing is known without a line", || {
        list.of_talk(talk)
            .is_some_and(|c| c.computer.is_none() && c.stands.is_none())
    })
    .await;
}
