//! The app's own core against real server processes for ten minutes, through a proxy that cuts and goes silent at
//! random, while the servers are restarted and lose the database's changes and a person is removed and taken back.
//! Ignored because of its length: `cargo test -p vera-server --test interop -- --ignored --nocapture`.

// The helpers of the other tests are here in part only, and a helper fails the test like the test itself.
#![allow(clippy::unwrap_used, dead_code)]

#[path = "live/kit.rs"]
mod kit;

#[path = "../../database/tests/it/fresh.rs"]
mod fresh;

use fresh::Fresh;
use kit::{Server, person, stored};
use sqlx::{ConnectOptions, Connection};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time,
};
use vera_device::{Change, Config, Device, Key, Listing};
use vera_domain::conversation::{Message, State};
use vera_protocol::{AgentId, ConversationId, Ending, MessageId, Piece, Reach, Role};

fn some(below: u64) -> u64 {
    uuid::Uuid::new_v4().as_u64_pair().1 % below
}

#[derive(Default)]
struct Faults {
    calm: AtomicBool,
    connections: AtomicUsize,
    cuts: AtomicUsize,
    tunnels: AtomicUsize,
}

async fn proxy(servers: Arc<Mutex<Vec<String>>>, faults: Arc<Faults>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        loop {
            let (mut near, _) = listener.accept().await.unwrap();
            let target = {
                let all = servers.lock().unwrap();
                all[some(all.len() as u64) as usize].clone()
            };
            let faults = faults.clone();
            faults.connections.fetch_add(1, Ordering::Relaxed);
            tokio::spawn(async move {
                let Ok(mut far) = TcpStream::connect(&target).await else {
                    return;
                };
                let lived = Duration::from_millis(match some(4) {
                    0 => 100 + some(600),
                    1 => 500 + some(3000),
                    _ => 3000 + some(15000),
                });
                let slow = some(3) == 0;
                let (mut nr, mut nw) = near.split();
                let (mut fr, mut fw) = far.split();
                let pump = async {
                    tokio::select! {
                        () = forward(&mut nr, &mut fw, slow) => {}
                        () = forward(&mut fr, &mut nw, slow) => {}
                    }
                };
                tokio::pin!(pump);
                tokio::select! {
                    () = &mut pump => return,
                    () = time::sleep(lived) => {}
                }
                if faults.calm.load(Ordering::Relaxed) {
                    pump.await;
                } else if some(3) == 0 {
                    // A tunnel: the line stays open and nothing passes.
                    faults.tunnels.fetch_add(1, Ordering::Relaxed);
                    time::sleep(Duration::from_secs(7)).await;
                } else {
                    faults.cuts.fetch_add(1, Ordering::Relaxed);
                }
            });
        }
    });
    address
}

async fn forward(
    from: &mut (impl AsyncReadExt + Unpin),
    to: &mut (impl AsyncWriteExt + Unpin),
    slow: bool,
) {
    let mut buffer = vec![0; 16 * 1024];
    loop {
        let Ok(n) = from.read(&mut buffer).await else {
            return;
        };
        if n == 0 {
            return;
        }
        if slow {
            time::sleep(Duration::from_millis(some(60))).await;
        }
        if to.write_all(&buffer[..n]).await.is_err() {
            return;
        }
    }
}

type Page = Arc<Mutex<Vec<Message>>>;

/// The app as a person sees it: the list, and every conversation on it open.
struct Screen {
    app: Arc<Device>,
    list: Arc<Mutex<Listing>>,
    pages: Arc<Mutex<HashMap<ConversationId, Page>>>,
    /// Changes that could not be applied to what the page held.
    wrong: Arc<Mutex<Vec<String>>>,
    folder: std::path::PathBuf,
}

fn open_page(app: &Device, id: ConversationId, wrong: Arc<Mutex<Vec<String>>>) -> Page {
    let page: Page = Arc::default();
    let mut groups = app.conversation(id);
    let drawn = page.clone();
    tokio::spawn(async move {
        while let Some(group) = groups.recv().await {
            let mut page = drawn.lock().unwrap();
            for change in group {
                match change {
                    Change::From { from, messages } => {
                        if from as usize > page.len() {
                            wrong
                                .lock()
                                .unwrap()
                                .push(format!("From {from} with {} on the page", page.len()));
                        }
                        page.truncate(from as usize);
                        page.extend(messages);
                    }
                    Change::Grew { message, text } => {
                        match page.iter_mut().find(|m| m.id == message) {
                            Some(m) => m.text.push_str(&text),
                            None => wrong.lock().unwrap().push("Grew of nothing".into()),
                        }
                    }
                    Change::Unreadable => wrong.lock().unwrap().push("Unreadable".into()),
                }
            }
        }
    });
    page
}

impl Screen {
    fn new(proxy: &str, name: &str, token: &str) -> Self {
        let folder = std::env::temp_dir().join(format!("vera-interop-{}", MessageId::new().0));
        let app = Arc::new(
            Device::open(Config {
                folder: folder.clone(),
                server: format!("http://{proxy}"),
                account: name.into(),
                token: token.into(),
                key: Key::new([7; 32]),
            })
            .unwrap(),
        );
        let list: Arc<Mutex<Listing>> = Arc::default();
        let pages: Arc<Mutex<HashMap<ConversationId, Page>>> = Arc::default();
        let wrong: Arc<Mutex<Vec<String>>> = Arc::default();
        let mut listings = app.list();
        let (into, shown, open, errors) = (list.clone(), pages.clone(), app.clone(), wrong.clone());
        tokio::spawn(async move {
            while let Some(listing) = listings.recv().await {
                for listed in &listing.conversations {
                    let id = listed.summary.id;
                    shown
                        .lock()
                        .unwrap()
                        .entry(id)
                        .or_insert_with(|| open_page(&open, id, errors.clone()));
                }
                *into.lock().unwrap() = listing;
            }
        });
        Self {
            app,
            list,
            pages,
            wrong,
            folder,
        }
    }

    fn talks(&self) -> Vec<ConversationId> {
        self.list
            .lock()
            .unwrap()
            .conversations
            .iter()
            .map(|c| c.summary.id)
            .collect()
    }

    fn any_talk(&self) -> Option<ConversationId> {
        let talks = self.talks();
        (!talks.is_empty()).then(|| talks[some(talks.len() as u64) as usize])
    }
}

/// What differs between a screen and the database, empty when they agree.
async fn differs(t: &Fresh, who: vera_protocol::AccountId, screen: &Screen) -> Vec<String> {
    let mut found = Vec::new();
    let mut theirs: Vec<_> = t.db.summaries(who).await.unwrap();
    theirs.sort_by_key(|c| c.id);
    let listing = screen.list.lock().unwrap().clone();
    let mut mine: Vec<_> = listing.conversations.iter().collect();
    mine.sort_by_key(|c| c.summary.id);
    let ids: Vec<_> = theirs.iter().map(|c| c.id).collect();
    let held: Vec<_> = mine.iter().map(|c| c.summary.id).collect();
    if ids != held {
        let missing: Vec<_> = ids.iter().filter(|i| !held.contains(i)).collect();
        let extra: Vec<_> = held.iter().filter(|i| !ids.contains(i)).collect();
        found.push(format!("list: missing {missing:?}, extra {extra:?}"));
    }
    if mine.iter().any(|c| c.waiting) {
        found.push("a conversation still waits".into());
    }
    let pages: BTreeMap<_, _> = screen
        .pages
        .lock()
        .unwrap()
        .iter()
        .map(|(id, page)| (*id, page.lock().unwrap().clone()))
        .collect();
    for id in ids {
        let whole = stored(t, who, id).await;
        let page = pages.get(&id).cloned().unwrap_or_default();
        if page != whole.messages() {
            let at = page
                .iter()
                .zip(whole.messages())
                .position(|(a, b)| a != b)
                .unwrap_or(page.len().min(whole.messages().len()));
            found.push(format!(
                "{id:?}: page {} messages, database {}, first difference at {at}: {:?} / {:?}",
                page.len(),
                whole.messages().len(),
                page.get(at).map(|m| (&m.state, m.text.len())),
                whole.messages().get(at).map(|m| (&m.state, m.text.len())),
            ));
        }
    }
    found
}

const LASTS: Duration = Duration::from_secs(10 * 60);

#[tokio::test(flavor = "multi_thread")]
#[ignore = "takes a quarter of an hour"]
async fn ten_minutes_of_faults_leave_the_app_and_the_server_the_same() {
    let t = Fresh::new().await;
    let (luca, luca_token) = person(&t, "Luca").await;
    let (sara, sara_token) = person(&t, "Sara").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();

    let mut processes = [Server::start(&t), Server::start(&t)];
    let servers = Arc::new(Mutex::new(
        processes
            .iter()
            .map(|s| s.address.clone())
            .collect::<Vec<_>>(),
    ));
    let faults = Arc::new(Faults::default());
    let address = proxy(servers.clone(), faults.clone()).await;
    let screens = [
        Screen::new(&address, "luca", &luca_token),
        Screen::new(&address, "sara", &sara_token),
    ];
    // Until both know their spaces.
    time::timeout(Duration::from_secs(60), async {
        while screens
            .iter()
            .any(|s| s.list.lock().unwrap().spaces.len() < 2)
        {
            time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the devices never joined");

    // An agent answers in whatever conversation of the team Luca has, all the time.
    let over = Arc::new(AtomicBool::new(false));
    let answers = {
        let (db, over) = (t.db.clone(), over.clone());
        tokio::spawn(async move {
            let agent = AgentId::new();
            let mut answers = 0;
            while !over.load(Ordering::Relaxed) {
                let talks = db.summaries(luca).await.unwrap();
                if !talks.is_empty() {
                    let talk = talks[some(talks.len() as u64) as usize].id;
                    let message = MessageId::new();
                    db.begin(luca, talk, message, agent).await.unwrap();
                    let mut text = String::new();
                    for word in 0..some(60) {
                        let piece = Piece {
                            message,
                            from: text.len() as u64,
                            text: format!("parola{word} è già "),
                        };
                        db.piece(luca, talk, &piece).await.unwrap();
                        text += &piece.text;
                        time::sleep(Duration::from_millis(some(80))).await;
                    }
                    db.end(luca, talk, message, &text, Ending::Done)
                        .await
                        .unwrap();
                    answers += 1;
                }
                time::sleep(Duration::from_millis(some(1500))).await;
            }
            answers
        })
    };

    let start = Instant::now();
    let mut sent: Vec<(usize, ConversationId, MessageId, u64)> = Vec::new();
    let (mut started, mut refused_here, mut removals, mut lost_listeners, mut restarts) =
        (0, 0, 0, 0, 0);
    let mut admin = t.place.connect().await.unwrap();
    let mut removed_at: Option<Instant> = None;
    // Whether each conversation a device asked to start was in the team.
    let mut asked_in: HashMap<ConversationId, bool> = HashMap::new();
    let mut turn = 0u64;
    while start.elapsed() < LASTS {
        turn += 1;
        let who = some(2) as usize;
        let screen = &screens[who];
        match some(12) {
            0 if started < 14 => {
                let space = {
                    let list = screen.list.lock().unwrap();
                    list.spaces
                        .get(some(list.spaces.len().max(1) as u64) as usize)
                        .map(|s| s.id)
                };
                let reach = [Reach::Private, Reach::Space][some(2) as usize];
                if let Some(space) = space {
                    match screen
                        .app
                        .start(space, format!("Listino {turn}"), reach)
                        .await
                    {
                        Ok(talk) => {
                            asked_in.insert(talk, space == north);
                            started += 1;
                            // Written at once, before the server has the conversation.
                            let message = screen
                                .app
                                .say(talk, format!("primo {turn}"), Some(talk))
                                .await;
                            sent.push((who, talk, message.unwrap(), turn));
                        }
                        Err(_) => refused_here += 1,
                    }
                }
            }
            1 => screen.app.network_back(),
            2 if turn.is_multiple_of(5) => {
                let long = "à".repeat(100_000);
                if let Some(talk) = screen.any_talk() {
                    match screen.app.say(talk, long, Some(talk)).await {
                        Ok(message) => sent.push((who, talk, message, turn)),
                        Err(_) => refused_here += 1,
                    }
                }
            }
            _ => {
                if let Some(talk) = screen.any_talk() {
                    match screen
                        .app
                        .say(talk, format!("messaggio {turn}"), Some(talk))
                        .await
                    {
                        Ok(message) => sent.push((who, talk, message, turn)),
                        Err(_) => refused_here += 1,
                    }
                }
            }
        }
        if turn % 97 == 40 && removed_at.is_none() {
            t.db.remove(north, sara).await.unwrap();
            removed_at = Some(Instant::now());
            removals += 1;
        }
        if removed_at.is_some_and(|at| at.elapsed() > Duration::from_secs(8)) {
            t.db.join(north, sara, Role::Member).await.unwrap();
            removed_at = None;
        }
        if turn % 131 == 70 {
            sqlx::query(
                "select pg_terminate_backend(pid) from pg_stat_activity
                 where datname = current_database() and query like 'LISTEN%'",
            )
            .execute(&mut admin)
            .await
            .unwrap();
            lost_listeners += 1;
        }
        if turn % 151 == 100 {
            // A process is replaced, as in a release.
            let at = some(2) as usize;
            processes[at] = Server::start(&t);
            servers.lock().unwrap()[at] = processes[at].address.clone();
            restarts += 1;
        }
        time::sleep(Duration::from_millis(50 + some(450))).await;
    }
    if removed_at.is_some() {
        t.db.join(north, sara, Role::Member).await.unwrap();
    }
    over.store(true, Ordering::Relaxed);
    let answers = answers.await.unwrap();
    faults.calm.store(true, Ordering::Relaxed);
    let calm = Instant::now();

    let people = [luca, sara];
    // What was written while the line was away leaves one message at a time: it is waited for as long as it goes on.
    let waiting = || {
        let pages = screens.iter().flat_map(|screen| {
            let pages = screen.pages.lock().unwrap();
            pages.values().cloned().collect::<Vec<_>>()
        });
        pages
            .map(|page| {
                let page = page.lock().unwrap();
                page.iter().filter(|m| m.state == State::Waiting).count()
            })
            .sum::<usize>()
    };
    let (mut least, mut since) = (waiting(), Instant::now());
    eprintln!("INTEROP messages still waiting on the devices when the faults ended: {least}");
    let mut wrong;
    loop {
        for screen in &screens {
            screen.app.network_back();
        }
        time::sleep(Duration::from_secs(2)).await;
        wrong = Vec::new();
        for (who, screen) in people.iter().zip(&screens) {
            wrong.extend(differs(&t, *who, screen).await);
        }
        let now = waiting();
        if now < least {
            (least, since) = (now, Instant::now());
        }
        if wrong.is_empty() || since.elapsed() > Duration::from_secs(120) {
            break;
        }
    }
    eprintln!(
        "INTEROP {} messages written, {started} conversations started, {answers} answers, {refused_here} refused by the device itself",
        sent.len()
    );
    eprintln!(
        "INTEROP {} connections, {} cuts, {} tunnels, {removals} removals, {lost_listeners} lost listeners, {restarts} restarts",
        faults.connections.load(Ordering::Relaxed),
        faults.cuts.load(Ordering::Relaxed),
        faults.tunnels.load(Ordering::Relaxed),
    );
    eprintln!(
        "INTEROP agreed after {:?}: {}",
        calm.elapsed(),
        wrong.is_empty()
    );
    for line in &wrong {
        eprintln!("INTEROP DIFF {line}");
    }
    // Every message written is once in the database, or was given back.
    let mut lost = 0;
    let mut returned = BTreeMap::new();
    for (who, screen) in screens.iter().enumerate() {
        for line in screen.wrong.lock().unwrap().iter().take(5) {
            eprintln!("INTEROP PAGE {who} {line}");
        }
        for back in screen.list.lock().unwrap().returned.clone() {
            *returned
                .entry((who, format!("{:?}", back.why)))
                .or_insert(0) += 1;
        }
    }
    eprintln!("INTEROP returned {returned:?}");
    // A removal takes away the team's conversations only: nothing of a personal space may come back.
    let (mut in_team, mut personal, mut never_started) = (0, 0, 0);
    for screen in &screens {
        let returned = screen.list.lock().unwrap().returned.clone();
        for back in returned {
            let kind: Option<String> = sqlx::query_scalar(
                "select s.kind from conversation c join space s on s.id = c.space_id where c.id = $1",
            )
            .bind(back.conversation.0)
            .fetch_optional(&mut admin)
            .await
            .unwrap();
            match (kind.as_deref(), asked_in.get(&back.conversation)) {
                (Some("team"), _) => in_team += 1,
                (None, Some(true)) => never_started += 1,
                _ => personal += 1,
            }
        }
    }
    eprintln!(
        "INTEROP returned: {in_team} in the team, {never_started} in a team conversation never started, {personal} elsewhere"
    );
    for (who, talk, message, turn) in &sent {
        let count: i64 = sqlx::query_scalar(
            "select count(*) from event where conversation_id = $1 and message_id = $2",
        )
        .bind(talk.0)
        .bind(message.0)
        .fetch_one(&mut admin)
        .await
        .unwrap();
        let given_back = screens[*who].list.lock().unwrap().returned.iter().any(|r| {
            matches!(r.asked, vera_protocol::Asked::Message { message: m, .. } if m == *message)
        });
        if count != 1 && !given_back {
            lost += 1;
            if lost <= 10 {
                eprintln!("INTEROP LOST screen {who} turn {turn}: {count} events, not given back");
            }
        }
    }
    eprintln!("INTEROP lost or doubled without a word: {lost}");
    let drawn_wrong: usize = screens.iter().map(|s| s.wrong.lock().unwrap().len()).sum();
    assert_eq!(wrong, Vec::<String>::new());
    assert_eq!((lost, personal, drawn_wrong), (0, 0, 0));
    let _ = admin.close().await;
    for screen in screens {
        let _ = std::fs::remove_dir_all(&screen.folder);
    }
    t.end().await;
}
