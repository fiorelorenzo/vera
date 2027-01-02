//! What a person, or the server, would notice. The clock is paused: minutes of waiting and cutting pass in seconds.

// The helpers of a test fail the test like the test itself.
#![allow(clippy::unwrap_used)]

mod stand;

use std::collections::HashSet;
use std::time::Duration;

use rusqlite::Connection as Sqlite;
use stand::{Chance, Faults, Folder, Stand, TOKEN};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::time::{Instant, sleep};
use vera_device::{Change, Config, Connection, Device, Error, Key, Listing, Stands};
use vera_domain::conversation::{Message, State};
use vera_protocol::{
    AccountId, AgentId, Ask, Asked, ConversationId, Ending, FromDevice, MessageId, Reach, Refusal,
    RequestId, SpaceId, What,
};

/// A conversation as the page holds it, kept the way the page keeps it.
struct Page {
    groups: UnboundedReceiver<Vec<Change>>,
    messages: Vec<Message>,
}

impl Page {
    fn open(device: &Device, talk: ConversationId) -> Self {
        Self {
            groups: device.conversation(talk),
            messages: Vec::new(),
        }
    }

    fn apply(&mut self, group: Vec<Change>) {
        for change in group {
            match change {
                Change::From { from, messages } => {
                    assert!(
                        from as usize <= self.messages.len(),
                        "a place that is not there"
                    );
                    self.messages.truncate(from as usize);
                    self.messages.extend(messages);
                }
                Change::Grew { message, text } => {
                    let grown = self.messages.iter_mut().find(|m| m.id == message);
                    grown.expect("more text of nothing").text.push_str(&text);
                }
                Change::Unreadable => panic!("the copy could not be read"),
            }
        }
    }

    fn read(&mut self) -> &[Message] {
        while let Ok(group) = self.groups.try_recv() {
            self.apply(group);
        }
        &self.messages
    }

    async fn first(&mut self) {
        let group = self.groups.recv().await.expect("the core is running");
        self.apply(group);
    }

    fn texts(&mut self) -> Vec<String> {
        self.read().iter().map(|m| m.text.clone()).collect()
    }
}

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

/// Connected, and knowing this many conversations.
async fn joined(device: &Device, list: &mut List, talks: usize) {
    online(device).await;
    until("the conversations are listed", || {
        list.read().conversations.len() == talks
    })
    .await;
}

fn says(stand: &Stand) -> Vec<String> {
    stand
        .world()
        .heard
        .iter()
        .filter_map(|(_, said)| match said {
            FromDevice::Say { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn server_texts(stand: &Stand, talk: ConversationId) -> Vec<String> {
    stand.messages(talk).into_iter().map(|m| m.text).collect()
}

/// What the page shows that is not waiting is the start of what the server has, in its order, each once.
fn check(stand: &Stand, talk: ConversationId, shown: &[Message]) {
    let server = stand.messages(talk);
    let mut ids = HashSet::new();
    assert!(shown.iter().all(|m| ids.insert(m.id)), "a message twice");
    let waiting = shown.iter().position(|m| m.state == State::Waiting);
    let (confirmed, waiting) = shown.split_at(waiting.unwrap_or(shown.len()));
    assert!(waiting.iter().all(|m| m.state == State::Waiting));
    assert!(confirmed.len() <= server.len());
    let writing = stand.world().talks[&talk].writing.clone();
    for (mine, theirs) in confirmed.iter().zip(&server) {
        assert_eq!(mine.id, theirs.id, "out of order or with a hole");
        // The text of an answer is never anything but the start of what the server has.
        if mine.state == State::Writing {
            let whole = match &writing {
                Some((message, text)) if *message == mine.id => text,
                _ => &theirs.text,
            };
            assert!(whole.starts_with(&mine.text), "{:?} {whole:?}", mine.text);
        }
    }
}

/// Everything that was on the screen is there again, with at least the text it had.
fn nothing_lost(before: &[Message], after: &[Message]) {
    for shown in before {
        let found = after.iter().find(|m| m.id == shown.id);
        let found = found.unwrap_or_else(|| panic!("{:?} was shown and is gone", shown.text));
        assert!(
            found.text.starts_with(&shown.text),
            "text that was shown is gone"
        );
    }
}

struct Person {
    name: &'static str,
    folder: Folder,
    device: Device,
    pages: Vec<Page>,
    list: List,
}

impl Person {
    fn new(stand: &Stand, name: &'static str, talks: &[ConversationId]) -> Self {
        let folder = Folder::new();
        let device = start(stand, &folder, name);
        Self {
            name,
            pages: talks
                .iter()
                .map(|&talk| Page::open(&device, talk))
                .collect(),
            list: List::of(&device),
            folder,
            device,
        }
    }

    /// Closes the core, sometimes without a word, and opens it again.
    async fn restart(mut self, stand: &Stand, talks: &[ConversationId], politely: bool) -> Self {
        let before: Vec<Vec<Message>> = self.pages.iter_mut().map(|p| p.read().to_vec()).collect();
        if politely {
            self.device.close().await;
        } else {
            drop(self.device);
            sleep(Duration::from_millis(1)).await;
        }
        let device = start(stand, &self.folder, self.name);
        let mut pages: Vec<Page> = talks
            .iter()
            .map(|&talk| Page::open(&device, talk))
            .collect();
        for (page, before) in pages.iter_mut().zip(before) {
            page.first().await;
            nothing_lost(&before, page.read());
        }
        Self {
            list: List::of(&device),
            pages,
            device,
            ..self
        }
    }
}

#[tokio::test(start_paused = true)]
async fn ten_minutes_of_cuts_leave_every_device_with_the_same_conversation() {
    for seed in [3, 2027] {
        let stand = Stand::new(seed);
        stand.world().in_a_part = 1;
        let talks = [stand.talk("Sito"), stand.talk("Catalogo")];
        let mut people = vec![
            Person::new(&stand, "phone", &talks),
            Person::new(&stand, "laptop", &talks),
        ];
        for person in &mut people {
            joined(&person.device, &mut person.list, talks.len()).await;
        }
        stand.world().faults = Faults {
            lose: 4,
            repeat: 8,
            delay: 300,
        };
        let mut chance = Chance::new(seed * 77);
        let mut said = Vec::new();
        let mut restarts = 0;
        let mut answers = Vec::new();
        let end = Instant::now() + Duration::from_secs(600);
        while Instant::now() < end {
            sleep(Duration::from_millis(20 + chance.below(1500))).await;
            let who = chance.below(2) as usize;
            let name = people[who].name;
            let talk = chance.below(2) as usize;
            match chance.below(20) {
                0..=7 => {
                    let text = format!("{name} scrive {}", said.len());
                    let id = people[who]
                        .device
                        .say(talks[talk], text.clone(), Some(talks[talk]))
                        .await;
                    said.push((talks[talk], id.unwrap(), text));
                }
                8 | 9 => {
                    let (stand, talk) = (stand.clone(), talks[talk]);
                    let words = 3 + chance.below(30) as usize;
                    let between = Duration::from_millis(10 + chance.below(300));
                    answers.push(tokio::spawn(async move {
                        stand.answer(talk, words, between).await;
                    }));
                }
                10 | 11 => stand.cut(Some(name)),
                12 => stand.silence(Some(name)),
                13 => {
                    stand.world().unreachable = true;
                    stand.cut(None);
                }
                14 | 15 => stand.world().unreachable = false,
                16 => people[who].device.network_back(),
                17 | 18 => {
                    let person = people.remove(who);
                    let again = person.restart(&stand, &talks, chance.below(2) == 0).await;
                    people.insert(who, again);
                    restarts += 1;
                }
                _ => {}
            }
            for person in &mut people {
                for (page, talk) in person.pages.iter_mut().zip(talks) {
                    check(&stand, talk, page.read());
                }
            }
        }
        for answer in answers {
            answer.await.unwrap();
        }
        stand.world().faults = Faults::default();
        stand.world().unreachable = false;
        stand.cut(None);
        for person in &people {
            person.device.network_back();
        }
        // All at once: what still waits on one device is not yet on the others.
        until("the two devices and the server agree", || {
            people.iter_mut().all(|person| {
                let pages = person.pages.iter_mut().zip(talks);
                pages.fold(true, |all, (page, talk)| {
                    all & (page.read() == stand.messages(talk))
                })
            })
        })
        .await;
        for person in &mut people {
            assert!(person.list.read().returned.is_empty());
        }
        // Each message once, in the order it was written by its device.
        assert!(
            said.len() > 100 && restarts > 10,
            "{} {restarts}",
            said.len()
        );
        for talk in talks {
            let server = server_texts(&stand, talk);
            for name in ["phone", "laptop"] {
                let written: Vec<&String> = said
                    .iter()
                    .filter(|(at, _, text)| *at == talk && text.starts_with(name))
                    .map(|(_, _, text)| text)
                    .collect();
                let arrived: Vec<&String> = server.iter().filter(|t| t.starts_with(name)).collect();
                assert_eq!(written, arrived);
            }
        }
        // And the same after the app is closed, read from the copy alone.
        stand.world().unreachable = true;
        for person in people {
            let person = person.restart(&stand, &talks, true).await;
            for (mut page, talk) in person.pages.into_iter().zip(talks) {
                assert_eq!(page.read(), stand.messages(talk));
            }
        }
    }
}

#[tokio::test(start_paused = true)]
async fn what_is_missing_is_asked_for_with_the_open_conversation_first() {
    let stand = Stand::new(1);
    let talks: Vec<ConversationId> = (0..9).map(|i| stand.talk(&format!("Lavoro {i}"))).collect();
    for &talk in &talks {
        for i in 0..3 {
            stand.said(talk, &format!("riga {i}"));
        }
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    // The oldest, which would otherwise be asked for last.
    let mut page = Page::open(&device, talks[0]);
    let mut list = List::of(&device);
    joined(&device, &mut list, 9).await;
    until("everything is read", || stand.reads("phone").len() == 9).await;
    assert_eq!(stand.reads("phone")[0], (talks[0], 0));
    until("the open one is shown", || page.read().len() == 3).await;
    sleep(Duration::from_secs(30)).await;
    assert_eq!(stand.reads("phone").len(), 9, "nothing is asked for twice");

    stand.cut(None);
    stand.said(talks[4], "mentre non c'eri");
    until("the new line is asked for", || {
        stand.reads("phone").len() > 9
    })
    .await;
    sleep(Duration::from_secs(30)).await;
    assert_eq!(stand.reads("phone")[9..], [(talks[4], 3)]);
}

#[tokio::test(start_paused = true)]
async fn what_is_written_waits_on_disk_and_leaves_once_in_order() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device, &mut List::of(&device), 1).await;
    stand.world().unreachable = true;
    stand.cut(None);
    let mut page = Page::open(&device, talk);
    for text in ["uno", "due", "tre"] {
        device.say(talk, text.into(), Some(talk)).await.unwrap();
    }
    until("they are shown waiting", || page.read().len() == 3).await;
    assert!(page.read().iter().all(|m| m.state == State::Waiting));
    device.close().await;

    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    page.first().await;
    assert_eq!(page.texts(), ["uno", "due", "tre"]);

    // The server reads and does not answer: only the first leaves, again and again.
    stand.world().mute = true;
    stand.world().unreachable = false;
    device.network_back();
    online(&device).await;
    device
        .say(talk, "quattro".into(), Some(talk))
        .await
        .unwrap();
    sleep(Duration::from_secs(25)).await;
    let heard = says(&stand);
    assert!(
        heard.len() > 1 && heard.iter().all(|text| text == "uno"),
        "{heard:?}"
    );

    stand.world().mute = false;
    until("all have arrived", || server_texts(&stand, talk).len() == 4).await;
    sleep(Duration::from_secs(30)).await;
    assert_eq!(server_texts(&stand, talk), ["uno", "due", "tre", "quattro"]);
    until("none waits", || {
        page.read().iter().all(|m| m.state != State::Waiting)
    })
    .await;
    check(&stand, talk, page.read());
}

#[tokio::test(start_paused = true)]
async fn a_refusal_gives_the_text_back_and_later_is_tried_again() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    stand.world().refuse = vec![
        ("vietato".into(), Refusal::NotAllowed, 1),
        ("dopo".into(), Refusal::Later, 2),
    ];
    let mut page = Page::open(&device, talk);
    let began = Instant::now();
    let refused = device
        .say(talk, "vietato".into(), Some(talk))
        .await
        .unwrap();
    device.say(talk, "dopo".into(), Some(talk)).await.unwrap();
    device.say(talk, "infine".into(), Some(talk)).await.unwrap();
    until("the rest arrives", || server_texts(&stand, talk).len() == 2).await;
    assert_eq!(server_texts(&stand, talk), ["dopo", "infine"]);
    assert_eq!(says(&stand), ["vietato", "dopo", "dopo", "dopo", "infine"]);
    assert!(
        began.elapsed() >= Duration::from_secs(3),
        "no wait after Later"
    );
    until("the page has them", || page.texts() == ["dopo", "infine"]).await;
    let returned = list.read().returned.clone();
    assert_eq!(returned.len(), 1);
    assert_eq!(
        (returned[0].text.as_str(), returned[0].why),
        ("vietato", Refusal::NotAllowed)
    );

    // The person was moved out of the space while offline, and had started a conversation in it.
    let space = list.read().spaces[0].id;
    stand.world().unreachable = true;
    stand.cut(None);
    let started = device
        .start(space, "Preventivo".into(), Reach::Space)
        .await
        .unwrap();
    device
        .say(started, "dentro".into(), Some(started))
        .await
        .unwrap();
    stand.world().space.id = SpaceId::new();
    stand.world().unreachable = false;
    device.network_back();
    until("both come back", || list.read().returned.len() == 3).await;
    assert_eq!(list.read().conversations.len(), 1);
    let texts: Vec<&str> = list.now.returned.iter().map(|r| r.text.as_str()).collect();
    assert_eq!(texts, ["vietato", "Preventivo", "dentro"]);
    device.close().await;

    // Closing the app does not lose what came back; dismissing it does.
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    until("they are still there", || list.read().returned.len() == 3).await;
    device
        .dismiss(Asked::Message {
            conversation: talk,
            message: refused,
        })
        .await
        .unwrap();
    until("one is gone", || list.read().returned.len() == 2).await;
}

#[tokio::test(start_paused = true)]
async fn a_conversation_started_offline_takes_its_messages_with_it() {
    let stand = Stand::new(1);
    stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    let space = list.read().spaces[0].id;
    stand.world().unreachable = true;
    stand.cut(None);
    let talk = device
        .start(space, "Preventivo".into(), Reach::Private)
        .await
        .unwrap();
    device
        .say(talk, "prima riga".into(), Some(talk))
        .await
        .unwrap();
    until("it is listed as waiting", || {
        list.read()
            .conversations
            .iter()
            .any(|c| c.summary.id == talk && c.waiting)
    })
    .await;
    device.close().await;
    stand.world().unreachable = false;
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    until("the server has both", || {
        stand
            .world()
            .talks
            .get(&talk)
            .is_some_and(|t| t.events.len() == 1)
    })
    .await;
    until("nothing waits", || {
        page.read().len() == 1 && page.messages[0].state == State::Over(Ending::Done)
    })
    .await;
}

fn rows(folder: &Folder, sql: &str, talk: ConversationId) -> i64 {
    let file = std::fs::read_dir(&folder.0)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|e| e == "db"))
        .unwrap();
    Sqlite::open(file)
        .unwrap()
        .query_row(sql, [talk.0.as_bytes()], |row| row.get(0))
        .unwrap()
}

#[tokio::test(start_paused = true)]
async fn what_the_person_no_longer_sees_is_erased_from_the_copy() {
    let stand = Stand::new(1);
    stand.world().in_a_part = 1;
    let talks = [
        stand.talk("Resta"),
        stand.talk("Sparisce"),
        stand.talk("Tolta"),
    ];
    for talk in talks {
        stand.said(talk, "una riga");
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 3).await;
    let mut page = Page::open(&device, talks[1]);
    until("it is here", || page.read().len() == 1).await;
    until("all are read", || stand.reads("phone").len() == 3).await;
    stand.world().mute = true;
    device
        .say(talks[1], "non ancora partito".into(), Some(talks[1]))
        .await
        .unwrap();

    stand.gone(talks[1]);
    until("it leaves the list", || {
        list.read().conversations.len() == 2
    })
    .await;
    until("its page is empty", || page.read().is_empty()).await;
    let returned = &list.read().returned;
    assert_eq!(
        (returned[0].text.as_str(), returned[0].why),
        ("non ancora partito", Refusal::Unknown)
    );
    let held = "SELECT COUNT(*) FROM event WHERE conversation = ?";

    // Deleted while the device was away: the welcome, in parts, does not have it.
    stand.cut(None);
    stand.world().talks.remove(&talks[2]);
    until("it is forgotten", || list.read().conversations.len() == 1).await;
    assert_eq!(list.now.conversations[0].summary.id, talks[0]);
    device.close().await;
    assert_eq!(rows(&folder, held, talks[1]), 0);
    assert_eq!(rows(&folder, held, talks[2]), 0);
    assert_eq!(
        rows(&folder, held, talks[0]),
        1,
        "the one in the first part"
    );
}

#[tokio::test(start_paused = true)]
async fn a_draft_survives_the_app_and_goes_with_its_conversation() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    device
        .set_draft(Some(talk), "mezza frase".into())
        .await
        .unwrap();
    device
        .set_draft(None, "nuova richiesta".into())
        .await
        .unwrap();
    device.close().await;
    let held = "SELECT COUNT(*) FROM draft WHERE conversation = ?";
    assert_eq!(rows(&folder, held, talk), 1);

    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    let mut drafts = device.drafts().await.unwrap();
    drafts.sort_by_key(|draft| draft.conversation.is_some());
    let shown: Vec<_> = drafts
        .iter()
        .map(|d| (d.conversation, d.text.as_str()))
        .collect();
    assert_eq!(
        shown,
        [(None, "nuova richiesta"), (Some(talk), "mezza frase")]
    );
    // It is never sent.
    assert!(says(&stand).is_empty());

    device.set_draft(None, String::new()).await.unwrap();
    stand.gone(talk);
    until("it leaves the list", || {
        list.read().conversations.is_empty()
    })
    .await;
    assert!(device.drafts().await.unwrap().is_empty());
    let late = device.set_draft(Some(talk), "troppo tardi".into()).await;
    assert!(matches!(late, Err(Error::Unknown)));
}

#[tokio::test(start_paused = true)]
async fn a_start_that_is_refused_keeps_what_was_begun_in_it() {
    let stand = Stand::new(1);
    stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    let space = list.read().spaces[0].id;
    stand.world().unreachable = true;
    stand.cut(None);
    let talk = device
        .start(space, "Preventivo".into(), Reach::Private)
        .await
        .unwrap();
    device
        .set_draft(Some(talk), "non ancora inviato".into())
        .await
        .unwrap();
    // The person was moved out of the space meanwhile.
    stand.world().space.id = SpaceId::new();
    stand.world().unreachable = false;
    device.network_back();
    until("it comes back", || list.read().returned.len() == 1).await;
    device.close().await;

    let device = start(&stand, &folder, "phone");
    let drafts = device.drafts().await.unwrap();
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].text, "non ancora inviato");
    device
        .dismiss(Asked::Conversation { conversation: talk })
        .await
        .unwrap();
    assert!(device.drafts().await.unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn a_message_said_takes_its_draft_with_it() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device, &mut List::of(&device), 1).await;
    stand.world().mute = true;
    device.set_draft(Some(talk), "parte".into()).await.unwrap();
    device
        .set_draft(None, "per una nuova".into())
        .await
        .unwrap();
    device.say(talk, "parte".into(), Some(talk)).await.unwrap();
    // The app is stopped before the page has emptied its field.
    drop(device);
    sleep(Duration::from_millis(1)).await;
    let device = start(&stand, &folder, "phone");
    let drafts = device.drafts().await.unwrap();
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].conversation, None);

    // The field that starts a conversation goes with its first message too.
    device
        .say(talk, "per una nuova".into(), None)
        .await
        .unwrap();
    assert!(device.drafts().await.unwrap().is_empty());
}

#[tokio::test(start_paused = true)]
async fn only_what_reached_the_server_is_counted_as_sent() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    stand.world().refuse = vec![("vietato".into(), Refusal::NotAllowed, 1)];
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    stand.world().unreachable = true;
    stand.cut(None);
    let space = list.read().spaces[0].id;
    device
        .start(space, "Nuova".into(), Reach::Private)
        .await
        .unwrap();
    device.say(talk, "uno".into(), Some(talk)).await.unwrap();
    device
        .say(talk, "vietato".into(), Some(talk))
        .await
        .unwrap();
    let taken_back = device
        .say(talk, "ripreso".into(), Some(talk))
        .await
        .unwrap();
    device
        .dismiss(Asked::Message {
            conversation: talk,
            message: taken_back,
        })
        .await
        .unwrap();
    stand.world().unreachable = false;
    device.network_back();
    until("all is settled", || {
        list.read().returned.len() == 1 && list.now.conversations.iter().all(|c| c.unsent == 0)
    })
    .await;
    assert_eq!(list.read().sent, 1);
}

#[tokio::test(start_paused = true)]
async fn a_conversation_that_cannot_be_read_says_so() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    stand.said(talk, "una riga");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    until("it is here", || page.read().len() == 1).await;
    device.close().await;
    let file = std::fs::read_dir(&folder.0)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.extension().is_some_and(|e| e == "db"))
        .unwrap();
    Sqlite::open(file)
        .unwrap()
        .execute("UPDATE event SET body = x'00'", [])
        .unwrap();

    stand.world().unreachable = true;
    let device = start(&stand, &folder, "phone");
    let mut changes = device.conversation(talk);
    assert_eq!(changes.recv().await, Some(vec![Change::Unreadable]));
}

#[tokio::test(start_paused = true)]
async fn the_list_says_where_the_work_of_an_agent_stands_also_after_a_restart() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let agent = AgentId::new();
    stand.world().talks.get_mut(&talk).unwrap().summary.agent = Some(agent);
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    let stands = |list: &mut List| list.read().conversations[0].stands;
    let request = RequestId::new();
    stand.world().happen(
        talk,
        What::Asked {
            request,
            ask: Ask::Unknown,
        },
    );
    until("it asks", || stands(&mut list) == Some(Stands::Asks)).await;

    // What the person does besides writing is no message that waits.
    stand.world().mute = true;
    device.stop(talk).await.unwrap();
    assert_eq!(list.read().conversations[0].unsent, 0);

    // Said from the copy alone, before any line.
    device.close().await;
    stand.cut(None);
    stand.put_out("phone");
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    until("it asks still", || {
        list.read().conversations.len() == 1 && stands(&mut list) == Some(Stands::Asks)
    })
    .await;
}

#[tokio::test(start_paused = true)]
async fn the_list_says_what_has_not_left_and_what_is_still_to_come() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    stand.world().mute = true;
    device.say(talk, "uno".into(), Some(talk)).await.unwrap();
    device.say(talk, "due".into(), Some(talk)).await.unwrap();
    until("both are counted", || {
        list.read().conversations[0].unsent == 2
    })
    .await;
    assert!(!list.now.conversations[0].behind);
    stand.world().mute = false;
    until("they have left", || {
        list.read().conversations[0].unsent == 0
    })
    .await;

    // Written by others while the device was away, on a line that brings it slowly.
    stand.cut(None);
    for i in 0..30 {
        stand.said(talk, &format!("da leggere {i}"));
    }
    stand.world().slow = 500;
    device.network_back();
    until("it is behind", || list.read().conversations[0].behind).await;
    until("it has caught up", || !list.read().conversations[0].behind).await;
}

#[tokio::test(start_paused = true)]
async fn the_file_holds_no_text_and_another_key_does_not_open_it() {
    let stand = Stand::new(1);
    let talk = stand.talk("Listino riservato");
    stand.said(talk, "la parola è girasole");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    until("it is here", || page.read().len() == 1).await;
    stand.world().mute = true;
    device
        .say(talk, "e questa è papavero".into(), Some(talk))
        .await
        .unwrap();
    device
        .set_draft(Some(talk), "e una bozza di tulipano".into())
        .await
        .unwrap();
    let answering = stand.clone();
    tokio::spawn(async move { answering.answer(talk, 3, Duration::from_secs(5)).await });
    // The message that waits stays at the end: the answer is the one before it.
    until("an answer is being written", || {
        page.read().len() == 3 && !page.messages[1].text.is_empty()
    })
    .await;
    let words = [
        "girasole",
        "papavero",
        "tulipano",
        "già 0",
        "Listino",
        "Studio Nord",
    ];
    let holds = |needle: &str| {
        std::fs::read_dir(&folder.0).unwrap().any(|file| {
            let bytes = std::fs::read(file.unwrap().path()).unwrap();
            bytes.windows(needle.len()).any(|w| w == needle.as_bytes())
        })
    };
    // While it runs, with the log beside the database, and after.
    assert!(words.iter().all(|word| !holds(word)));
    device.close().await;
    assert!(words.iter().all(|word| !holds(word)));
    assert!(holds("SQLite format 3"), "the search looks at the database");

    let other = Config {
        key: Key::new([8; 32]),
        ..folder.config()
    };
    let refused = Device::open_over(other, stand.network("thief"));
    assert!(matches!(refused, Err(Error::WrongKey)));
    stand.world().unreachable = true;
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    page.first().await;
    assert_eq!(page.texts()[0], "la parola è girasole");
}

#[tokio::test(start_paused = true)]
async fn silence_is_not_trusted_and_a_network_that_is_back_is_not_waited_for() {
    let stand = Stand::new(1);
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    online(&device).await;
    let mut connection = device.connection();
    connection.borrow_and_update();
    sleep(Duration::from_secs(120)).await;
    assert!(!connection.has_changed().unwrap(), "a quiet line was cut");

    stand.silence(None);
    let silent = Instant::now();
    connection.changed().await.unwrap();
    let noticed = silent.elapsed();
    assert!(
        noticed > Duration::from_secs(2) && noticed < Duration::from_secs(6),
        "{noticed:?}"
    );
    online(&device).await;

    stand.world().unreachable = true;
    stand.cut(None);
    sleep(Duration::from_secs(60)).await;
    stand.world().unreachable = false;
    let back = Instant::now();
    device.network_back();
    online(&device).await;
    assert!(
        back.elapsed() < Duration::from_millis(100),
        "{:?}",
        back.elapsed()
    );
}

#[tokio::test(start_paused = true)]
async fn a_long_message_on_a_slow_line_is_not_silence() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    stand.said(talk, &"lungo ".repeat(20_000));
    stand.world().slow = 8 * 1024;
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut connection = device.connection();
    online(&device).await;
    connection.borrow_and_update();
    let mut page = Page::open(&device, talk);
    // 120 KB down and 100 KB up at 8 KB a second: each far longer than the four seconds of silence.
    until("the long one arrives", || page.read().len() == 1).await;
    device
        .say(talk, "x".repeat(100 * 1024), Some(talk))
        .await
        .unwrap();
    until("the long one leaves", || {
        page.read().len() == 2 && page.messages[1].state != State::Waiting
    })
    .await;
    assert!(!connection.has_changed().unwrap(), "the line was cut");
    assert_eq!(says(&stand).len(), 1);
}

#[tokio::test(start_paused = true)]
async fn a_new_word_does_not_send_the_conversation_again() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    for i in 0..100 {
        stand.said(talk, &format!("riga {i}"));
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    until("all is here", || page.read().len() == 100).await;
    let answering = stand.clone();
    let began = Instant::now();
    tokio::spawn(async move { answering.answer(talk, 300, Duration::from_millis(2)).await });
    let mut groups = 0;
    while page.messages.len() < 101 || page.messages[100].state == State::Writing {
        let group = page.groups.recv().await.unwrap();
        groups += 1;
        for change in &group {
            if let Change::From { from, .. } = change {
                assert!(*from >= 100, "the conversation was sent again");
            }
        }
        page.apply(group);
    }
    let pictures = began.elapsed().as_millis() / 16;
    assert!(
        groups > 5 && groups <= pictures + 2,
        "{groups} in {pictures}"
    );
    assert_eq!(page.messages, stand.messages(talk));

    // What had arrived of an answer is there after the app is closed, without the server.
    let answering = stand.clone();
    tokio::spawn(async move { answering.answer(talk, 2, Duration::from_secs(1)).await });
    until("the first word", || {
        page.read().len() == 102 && !page.messages[101].text.is_empty()
    })
    .await;
    let shown = page.messages.clone();
    stand.world().unreachable = true;
    device.close().await;
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    page.first().await;
    assert_eq!(page.messages, shown);
}

#[tokio::test(start_paused = true)]
async fn what_cannot_be_read_or_does_not_fit_is_read_again_from_the_start() {
    let stand = Stand::new(1);
    let broken = stand.talk("Rotta");
    let newer = stand.talk("Nuova");
    for talk in [broken, newer] {
        stand.said(talk, "prima");
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut pages = [Page::open(&device, broken), Page::open(&device, newer)];
    until("both are here", || {
        pages.iter_mut().all(|p| p.read().len() == 1)
    })
    .await;

    // An answer ends that never began.
    stand.world().happen(
        broken,
        What::Ended {
            message: MessageId::new(),
            text: "?".into(),
            how: Ending::Done,
        },
    );
    until("it is read from the start", || {
        stand
            .reads("phone")
            .iter()
            .filter(|r| **r == (broken, 0))
            .count()
            == 2
    })
    .await;
    sleep(Duration::from_secs(60)).await;
    assert_eq!(stand.reads("phone").len(), 3, "not for ever");
    assert_eq!(pages[0].texts(), ["prima"]);

    // A kind of event this app does not know counts for the number and shows nothing.
    stand.world().happen(newer, What::Unknown);
    stand.said(newer, "dopo");
    until("the list goes on", || pages[1].texts() == ["prima", "dopo"]).await;
    assert_eq!(stand.reads("phone").len(), 3);
    device.close().await;

    // A newer program opens the copy.
    let older = "UPDATE conversation SET unread = '0 0.0.0' WHERE unread IS NOT NULL AND id = ? RETURNING 1";
    assert_eq!(rows(&folder, older, newer), 1);
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, newer);
    until("it is read again", || {
        stand
            .reads("phone")
            .iter()
            .filter(|r| **r == (newer, 0))
            .count()
            == 2
    })
    .await;
    until("and shown", || page.texts() == ["prima", "dopo"]).await;
}

#[tokio::test]
async fn over_a_socket_with_a_token() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let serving = stand.clone();
    tokio::spawn(async move {
        while let Ok((line, _)) = listener.accept().await {
            tokio::spawn(serving.clone().serve(line, "phone".into()));
        }
    });
    let folder = Folder::new();
    let config = |scheme: &str, token: &str| Config {
        server: format!("{scheme}://{address}"),
        token: token.into(),
        ..folder.config()
    };

    let stranger = Device::open(config("http", "not-the-token")).unwrap();
    let mut connection = stranger.connection();
    let refused = connection.wait_for(|state| *state == Connection::SignedOut);
    tokio::time::timeout(Duration::from_secs(5), refused)
        .await
        .unwrap()
        .unwrap();
    assert!(stand.world().heard.is_empty());
    stranger.close().await;

    let device = Device::open(config("http", TOKEN)).unwrap();
    let mut list = List::of(&device);
    joined(&device, &mut list, 1).await;
    device.say(talk, "ciao".into(), Some(talk)).await.unwrap();
    until("it arrives", || server_texts(&stand, talk) == ["ciao"]).await;
    device.close().await;

    // TLS to a server that speaks none is a lost line, not a crash.
    let device = Device::open(config("https", TOKEN)).unwrap();
    let mut connection = device.connection();
    let lost = connection.wait_for(|state| *state == Connection::Offline);
    tokio::time::timeout(Duration::from_secs(10), lost)
        .await
        .unwrap()
        .unwrap();
    device.close().await;
}

#[tokio::test]
async fn a_conversation_of_ten_thousand_events_opens_from_the_copy() {
    let stand = Stand::new(1);
    let talk = stand.talk("Lunga");
    stand.world().in_a_page = 500;
    for i in 0..10_000 {
        stand.said(
            talk,
            &format!(
                "riga {i}: {}",
                "il catalogo di primavera ".repeat(1 + i % 4)
            ),
        );
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    until("all is here", || page.read().len() == 10_000).await;
    device.close().await;

    stand.world().unreachable = true;
    let began = std::time::Instant::now();
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    page.first().await;
    let took = began.elapsed();
    assert_eq!(page.messages.len(), 10_000);
    println!("opening 10,000 events from the copy: {took:?}");
    assert!(took < Duration::from_secs(20), "{took:?}");
}

#[tokio::test(start_paused = true)]
async fn a_read_put_off_is_made_again_while_others_are_busy() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let other = stand.talk("Catalogo");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device, &mut List::of(&device), 2).await;
    let mut page = Page::open(&device, talk);
    // Written while the device is away, so that it has to ask, and the first time it is put off.
    stand.world().unreachable = true;
    stand.cut(None);
    stand.said(talk, "eccomi");
    stand.world().later_reads = 1;
    stand.world().unreachable = false;
    device.network_back();
    let busy = stand.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_millis(200)).await;
            busy.said(other, &"intanto ".repeat(100));
        }
    });
    until("it has arrived", || page.texts() == ["eccomi"]).await;
}

#[tokio::test(start_paused = true)]
async fn a_slow_page_is_asked_for_once() {
    let stand = Stand::new(1);
    let talk = stand.talk("Lunga");
    for i in 0..40 {
        stand.said(talk, &format!("{i} {}", "x".repeat(10 * 1024)));
    }
    {
        let mut world = stand.world();
        world.in_a_page = 10;
        world.slow = 4 * 1024;
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut page = Page::open(&device, talk);
    // Four pages of 100 KB at 4 KB a second: each takes far longer than a request waits for its answer.
    let began = Instant::now();
    until("all is here", || page.read().len() == 40).await;
    assert!(
        began.elapsed() < Duration::from_secs(130),
        "{:?}",
        began.elapsed()
    );
    let asked: Vec<i64> = stand.reads("phone").iter().map(|read| read.1).collect();
    assert_eq!(asked, [0, 10, 20, 30]);
}

#[tokio::test(start_paused = true)]
async fn what_arrives_during_a_long_upload_does_not_cut_it() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let other = stand.talk("Catalogo");
    stand.world().slow = 8 * 1024;
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device, &mut List::of(&device), 2).await;
    let mut connection = device.connection();
    connection.borrow_and_update();
    let busy = stand.clone();
    tokio::spawn(async move {
        loop {
            sleep(Duration::from_secs(8)).await;
            busy.said(other, "intanto");
        }
    });
    let mut page = Page::open(&device, talk);
    device
        .say(talk, "x".repeat(200 * 1024), Some(talk))
        .await
        .unwrap();
    until("it has left", || {
        page.read().len() == 1 && page.messages[0].state != State::Waiting
    })
    .await;
    assert!(!connection.has_changed().unwrap(), "the line was cut");
    assert_eq!(says(&stand).len(), 1);
}

/// A device that holds three conversations of one message each, which came in three parts.
async fn three_held(stand: &Stand, folder: &Folder) -> (Device, List) {
    stand.world().in_a_part = 1;
    for title in ["Uno", "Due", "Tre"] {
        let talk = stand.talk(title);
        stand.said(talk, "una riga");
    }
    let device = start(stand, folder, "phone");
    let mut list = List::of(&device);
    joined(&device, &mut list, 3).await;
    until("all are read", || stand.reads("phone").len() == 3).await;
    sleep(Duration::from_secs(1)).await;
    (device, list)
}

/// Every conversation the list has still opens with its message.
async fn all_three_are_whole(device: &Device, list: &mut List) {
    let talks: Vec<ConversationId> = list
        .read()
        .conversations
        .iter()
        .map(|c| c.summary.id)
        .collect();
    assert_eq!(talks.len(), 3, "a conversation was forgotten");
    for talk in talks {
        let mut page = Page::open(device, talk);
        page.first().await;
        assert_eq!(page.texts(), ["una riga"]);
    }
}

#[tokio::test(start_paused = true)]
async fn a_welcome_that_cannot_be_read_forgets_nothing() {
    let stand = Stand::new(1);
    let folder = Folder::new();
    let (device, mut list) = three_held(&stand, &folder).await;
    // A newer server: a role this app has never heard of, in the first part.
    stand.world().garble = Some(("\"member\"".into(), "\"overseer\"".into()));
    stand.cut(None);
    sleep(Duration::from_secs(30)).await;
    all_three_are_whole(&device, &mut list).await;
    assert_eq!(*device.connection().borrow(), Connection::Outdated);
}

#[tokio::test(start_paused = true)]
async fn a_line_cut_in_the_middle_of_a_welcome_forgets_nothing() {
    let stand = Stand::new(1);
    let folder = Folder::new();
    let (device, mut list) = three_held(&stand, &folder).await;
    stand.world().welcome_cut_after = Some(2);
    stand.cut(None);
    sleep(Duration::from_secs(30)).await;
    all_three_are_whole(&device, &mut list).await;
}

#[tokio::test(start_paused = true)]
async fn a_token_of_another_account_does_not_touch_the_copy() {
    let stand = Stand::new(1);
    let folder = Folder::new();
    let (device, mut list) = three_held(&stand, &folder).await;
    {
        let mut world = stand.world();
        world.account = AccountId::new();
        world.talks.clear();
    }
    stand.cut(None);
    sleep(Duration::from_secs(30)).await;
    all_three_are_whole(&device, &mut list).await;
    assert_eq!(*device.connection().borrow(), Connection::SignedOut);
}

/// A command of `vera-line` acts on what is listed as soon as the device says it is online: "there is no such
/// conversation" for one that the list had not been given yet.
#[tokio::test(start_paused = true)]
async fn a_device_that_says_it_is_online_has_listed_every_conversation() {
    let stand = Stand::new(1);
    for title in ["Uno", "Due", "Tre", "Quattro", "Cinque"] {
        stand.talk(title);
    }
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let mut list = List::of(&device);
    online(&device).await;
    assert_eq!(list.read().conversations.len(), 5);
}

#[tokio::test(start_paused = true)]
async fn a_server_that_welcomes_and_drops_is_not_hammered() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device, &mut List::of(&device), 1).await;
    // Every line is dropped as soon as something is said on it.
    stand.world().drop_on_say = true;
    device.say(talk, "ciao".into(), Some(talk)).await.unwrap();
    sleep(Duration::from_secs(60)).await;
    let tries = says(&stand).len();
    assert!(tries > 5 && tries < 30, "{tries} tries in a minute");
}

#[tokio::test]
async fn without_tls_only_the_machine_itself_is_spoken_to() {
    let stand = Stand::new(1);
    let open = |server: &str| {
        let folder = Folder::new();
        let config = Config {
            server: server.into(),
            ..folder.config()
        };
        Device::open_over(config, stand.network("phone")).map(drop)
    };
    for address in [
        "http://server.example.com",
        "ws://10.0.2.2:4000",
        "http://localhost.example.com",
    ] {
        assert!(matches!(open(address), Err(Error::Address)), "{address}");
    }
    for address in [
        "http://127.0.0.1:4000",
        "http://localhost:4000",
        "http://[::1]:4000",
        "https://server.example.com",
    ] {
        assert!(open(address).is_ok(), "{address}");
    }
}

#[tokio::test(start_paused = true)]
async fn a_value_moved_to_another_row_is_refused() {
    let stand = Stand::new(1);
    let first = stand.talk("Prima");
    let second = stand.talk("Seconda");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device, &mut List::of(&device), 2).await;
    device.close().await;
    let moved = "UPDATE conversation SET summary = (SELECT summary FROM conversation WHERE id != ?1) \
                 WHERE id = ?1 RETURNING 1";
    assert_eq!(rows(&folder, moved, first), 1);
    let opened = Device::open_over(folder.config(), stand.network("phone"));
    assert!(
        matches!(opened, Err(Error::Damaged)),
        "{second:?} passed for {first:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn one_copy_is_opened_once_at_a_time() {
    let stand = Stand::new(1);
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    let second = Device::open_over(folder.config(), stand.network("twin"));
    assert!(matches!(second, Err(Error::InUse)));
    device.close().await;
    start(&stand, &folder, "phone").close().await;
}

#[tokio::test(start_paused = true)]
async fn an_app_nobody_looks_at_leaves_the_phone_asleep() {
    let stand = Stand::new(1);
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    online(&device).await;
    let mut connection = device.connection();
    connection.borrow_and_update();
    let questions = || std::mem::take(&mut stand.world().pings);

    sleep(Duration::from_secs(60)).await;
    assert!(
        questions() > 30,
        "a line that is looked at is checked closely"
    );
    device.in_view(false);
    sleep(Duration::from_secs(300)).await;
    let asked = questions();
    assert!(
        (5..=12).contains(&asked),
        "{asked} questions in five minutes"
    );
    device.in_view(true);
    sleep(Duration::from_secs(10)).await;
    assert!(!connection.has_changed().unwrap(), "a healthy line was cut");

    // A line that died while nobody looked is found out, later while hidden and at once when seen.
    device.in_view(false);
    stand.silence(None);
    let silent = Instant::now();
    connection.changed().await.unwrap();
    let noticed = silent.elapsed();
    assert!(
        noticed > Duration::from_secs(30) && noticed < Duration::from_secs(45),
        "{noticed:?}"
    );

    // And without a server it is tried rarely, until somebody looks.
    stand.world().unreachable = true;
    stand.cut(None);
    stand.world().dials = 0;
    sleep(Duration::from_secs(600)).await;
    let dials = stand.world().dials;
    assert!(dials < 30, "{dials} tries in ten minutes");
    stand.world().unreachable = false;
    let back = Instant::now();
    device.in_view(true);
    online(&device).await;
    assert!(
        back.elapsed() < Duration::from_millis(100),
        "{:?}",
        back.elapsed()
    );
}

#[tokio::test(start_paused = true)]
async fn a_device_too_many_stays_away_until_somebody_looks_at_it_again() {
    let stand = Stand::new(1);
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    online(&device).await;
    let connection = device.connection();
    stand.world().dials = 0;
    stand.put_out("phone");
    until("it says why", || {
        *connection.borrow() == Connection::TooManyDevices
    })
    .await;
    // Being looked at already is not looking again, and being put away is not either.
    sleep(Duration::from_secs(600)).await;
    device.in_view(false);
    sleep(Duration::from_secs(600)).await;
    assert_eq!(stand.world().dials, 0);
    device.in_view(true);
    online(&device).await;
    assert_eq!(stand.world().dials, 1);

    // The system saying that the network is back is a reason to try too.
    stand.put_out("phone");
    until("it is away again", || {
        *connection.borrow() == Connection::TooManyDevices
    })
    .await;
    device.network_back();
    online(&device).await;
}

#[tokio::test(start_paused = true)]
async fn a_read_put_off_again_and_again_never_waits_more_than_a_minute() {
    let stand = Stand::new(1);
    let talk = stand.talk("Sito");
    let folder = Folder::new();
    let device = start(&stand, &folder, "phone");
    joined(&device, &mut List::of(&device), 1).await;
    let mut page = Page::open(&device, talk);
    stand.world().unreachable = true;
    stand.cut(None);
    stand.said(talk, "eccomi");
    stand.world().later_reads = 6;
    stand.world().unreachable = false;
    device.network_back();
    let began = Instant::now();
    until("it has arrived", || page.texts() == ["eccomi"]).await;
    // Ten, twenty, forty seconds, and then a minute each time.
    let taken = began.elapsed();
    assert!(taken < Duration::from_secs(270), "{taken:?}");
}
