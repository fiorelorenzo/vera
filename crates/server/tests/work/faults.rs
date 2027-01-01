//! Server, runner and devices killed at random while they work, and lines cut and gone silent. In the end every word
//! of a person was acted on once at most and none vanished without saying so, what the person was told of each is
//! what the model really read, nothing the agent wrote is lost or doubled, and what omp saved, the server's log and
//! both screens agree.
//!
//! A short run is part of the tests. The long one:
//! `cargo test -p vera-server --test work ten_minutes -- --ignored --nocapture`.
//!
//! `VERA_FAULTS_MIX=held` leans on held messages: more stops and removals of held ones, and a computer off longer.
//! `VERA_FAULTS_MIX=same` does the same with many messages of the same few words, as people write them all day.
//!
//! Each run prints its seed, and `VERA_FAULTS_SEED` runs it again: the same choices in the same order, though not at
//! the same moments.

use crate::{
    fresh::Fresh,
    kit::{Server, stored},
    model::Model,
    stage::{Computer, Screen, omp, with_agent},
};
use sqlx::{ConnectOptions, Connection, PgConnection};
use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::{
    net::{TcpListener, TcpStream},
    time,
};
use uuid::Uuid;
use vera_domain::conversation::State;
use vera_protocol::{Author, ConversationId, Decision, DeviceKind, Ending, MessageId};

/// The random choices of a run, the same for the same seed (splitmix64).
struct Chance(u64);

impl Chance {
    fn some(&mut self, below: u64) -> u64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut mixed = self.0;
        mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        (mixed ^ (mixed >> 31)) % below
    }
}

fn seed() -> u64 {
    match std::env::var("VERA_FAULTS_SEED") {
        Ok(seed) => seed.parse().unwrap(),
        Err(_) => uuid::Uuid::new_v4().as_u64_pair().1 % 1_000_000,
    }
}

#[derive(Default)]
struct Faults {
    calm: AtomicBool,
    connections: AtomicUsize,
    cuts: AtomicUsize,
    tunnels: AtomicUsize,
}

/// A way to one of the servers that is cut, or goes silent, now and then.
async fn proxy(servers: Arc<Mutex<Vec<String>>>, faults: Arc<Faults>, seed: u64) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move {
        let mut connection = 0_u64;
        loop {
            connection += 1;
            let (mut near, _) = listener.accept().await.unwrap();
            // What happens to the nth connection is the same in every run of a seed.
            let mut chance = Chance(seed ^ (connection << 32));
            let target = {
                let all = servers.lock().unwrap();
                all[chance.some(all.len() as u64) as usize].clone()
            };
            let faults = faults.clone();
            faults.connections.fetch_add(1, Ordering::Relaxed);
            tokio::spawn(async move {
                let Ok(mut far) = TcpStream::connect(&target).await else {
                    return;
                };
                let lived = Duration::from_millis(match chance.some(4) {
                    0 => 200 + chance.some(800),
                    1 => 1000 + chance.some(4000),
                    _ => 4000 + chance.some(16000),
                });
                let (mut nr, mut nw) = near.split();
                let (mut fr, mut fw) = far.split();
                let pump = async {
                    tokio::select! {
                        _ = tokio::io::copy(&mut nr, &mut fw) => {}
                        _ = tokio::io::copy(&mut fr, &mut nw) => {}
                    }
                };
                tokio::pin!(pump);
                tokio::select! {
                    () = &mut pump => return,
                    () = time::sleep(lived) => {}
                }
                if faults.calm.load(Ordering::Relaxed) {
                    pump.await;
                } else if chance.some(3) == 0 {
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

#[derive(Default, Debug)]
struct Done {
    messages: usize,
    queued: usize,
    stops: usize,
    taken_back: usize,
    sent_again: usize,
    decisions: usize,
    runners: usize,
    servers: usize,
    devices: usize,
    listeners: usize,
}

/// What the test did and the model was given, to check each word against.
struct Words<'a> {
    sent: &'a [Sent],
    taken_back: &'a [(ConversationId, MessageId)],
    read: &'a HashSet<String>,
}

struct Sent {
    talk: ConversationId,
    message: MessageId,
    text: String,
}

const TALKS: usize = 4;
const SAME: [&str; 3] = ["ok", "sì", "continua"];

#[tokio::test(flavor = "multi_thread")]
async fn server_runner_and_devices_killed_at_random_lose_and_double_nothing() {
    run(Duration::from_secs(40)).await;
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "takes ten minutes and more"]
async fn ten_minutes_of_kills_and_cuts_lose_and_double_nothing() {
    run(Duration::from_secs(600)).await;
}

async fn run(lasts: Duration) {
    let Some(omp) = omp() else { return };
    let seed = seed();
    let mix = std::env::var("VERA_FAULTS_MIX").unwrap_or_default();
    let same = mix == "same";
    let held = same || mix == "held";
    eprintln!("FAULTS seed {seed}, leaning on held messages: {held}, same words: {same}");
    let mut chance = Chance(seed);
    let t = Fresh::new().await;
    let model = Model::start().await;
    let mut processes = [Server::start(&t), Server::start(&t)];
    let servers = Arc::new(Mutex::new(
        processes
            .iter()
            .map(|s| s.address.clone())
            .collect::<Vec<_>>(),
    ));
    let faults = Arc::new(Faults::default());
    let address = proxy(servers.clone(), faults.clone(), seed).await;
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let phone =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap()
            .1;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&address);
    let mut screens = [
        Screen::new(&address, "desk", &token),
        Screen::new(&address, "pocket", &phone),
    ];
    for screen in &screens {
        screen.ready().await;
    }
    let mut talks = Vec::new();
    for _ in 0..TALKS {
        talks.push(screens[0].start(agent).await);
    }
    for screen in &screens {
        screen
            .until(talks[TALKS - 1], "the conversations", |_| true)
            .await;
    }

    let mut admin = t.place.connect().await.unwrap();
    let mut done = Done::default();
    let mut sent: Vec<Sent> = Vec::new();
    let mut back: Vec<(ConversationId, MessageId)> = Vec::new();
    let start = Instant::now();
    let mut turn = 0u64;
    let mut runner_down: Option<Instant> = None;
    while start.elapsed() < lasts {
        turn += 1;
        let who = chance.some(2) as usize;
        let at = chance.some(TALKS as u64) as usize;
        let talk = talks[at];
        let listed = screens[who].list.lock().unwrap().conversations.len() >= TALKS;
        // Not faster than it is done, or the end only waits for a pile.
        let room = left(&mut admin).await < 16;
        match chance.some(if held { 27 } else { 22 }) {
            0..=6 if listed && room => {
                let queued = chance.some(3) == 0;
                let text = format!(
                    "@@bash {{\"command\":\"echo k{turn} >> log{at}.txt\",\"i\":\"Noting\"}}\n@@say fatto k{turn}"
                );
                let text = if same && chance.some(3) > 0 {
                    SAME[chance.some(SAME.len() as u64) as usize].to_owned()
                } else {
                    text
                };
                let app = &screens[who].app;
                let message = if queued {
                    done.queued += 1;
                    app.queue(talk, text.clone(), None).await
                } else {
                    app.say(talk, text.clone(), None).await
                };
                done.messages += 1;
                sent.push(Sent {
                    talk,
                    message: message.unwrap(),
                    text,
                });
            }
            20..=21 if listed => {
                let page = screens[who].shown(talk);
                if let Some(held) = page.state.pending.iter().find(|p| p.held) {
                    screens[who].app.send_now(talk, held.message).await.unwrap();
                    done.sent_again += 1;
                }
            }
            7 if listed && (held || chance.some(3) == 0) => {
                screens[who].app.stop(talk).await.unwrap();
                done.stops += 1;
            }
            8 | 22..=24 if listed => {
                let waits = screens[who].shown(talk).state.pending;
                let picked = waits
                    .iter()
                    .find(|p| held && p.held)
                    .map(|p| p.message)
                    .or_else(|| {
                        sent.iter()
                            .rev()
                            .find(|s| s.talk == talk)
                            .map(|s| s.message)
                    });
                if let Some(message) = picked {
                    screens[who].app.take_back(talk, message).await.unwrap();
                    back.push((talk, message));
                    done.taken_back += 1;
                }
            }
            9..=15 if listed => {
                let waiting = screens[who].shown(talk).waiting();
                if let Some(&request) = waiting.first() {
                    let decision = if chance.some(6) == 0 {
                        Decision::Deny
                    } else {
                        Decision::Allow
                    };
                    screens[who]
                        .app
                        .decide(talk, request, decision)
                        .await
                        .unwrap();
                    done.decisions += 1;
                }
            }
            // Not so often that no command ever runs to its end.
            16 | 25..=26 if runner_down.is_none() && (held || chance.some(4) == 0) => {
                computer.kill();
                runner_down = Some(Instant::now());
                done.runners += 1;
            }
            17 if turn.is_multiple_of(5) => {
                // A process is replaced, as in a release.
                let which = chance.some(2) as usize;
                processes[which] = Server::start(&t);
                servers.lock().unwrap()[which] = processes[which].address.clone();
                done.servers += 1;
            }
            18 if turn.is_multiple_of(3) => {
                let [desk, pocket] = screens;
                screens = [desk, pocket.restart().await];
                done.devices += 1;
            }
            19 if turn.is_multiple_of(4) => {
                sqlx::query(
                    "select pg_terminate_backend(pid) from pg_stat_activity
                     where datname = current_database() and query like 'LISTEN%'",
                )
                .execute(&mut admin)
                .await
                .unwrap();
                done.listeners += 1;
            }
            _ => {}
        }
        if runner_down.is_some_and(|at| {
            at.elapsed() > Duration::from_millis(500 + chance.some(if held { 12000 } else { 3000 }))
        }) {
            computer.run(&address);
            runner_down = None;
        }
        time::sleep(Duration::from_millis(50 + chance.some(350))).await;
    }

    // Calm: everything is let finish.
    faults.calm.store(true, Ordering::Relaxed);
    if runner_down.is_some() {
        computer.run(&address);
    }
    let calm = Instant::now();
    let (mut least, mut since) = (i64::MAX, Instant::now());
    let settled = loop {
        for screen in &screens {
            screen.app.network_back();
            for &talk in &talks {
                if let Some(&request) = screen.shown(talk).waiting().first() {
                    screen
                        .app
                        .decide(talk, request, Decision::Allow)
                        .await
                        .unwrap();
                }
            }
        }
        time::sleep(Duration::from_millis(250)).await;
        let left = left(&mut admin).await;
        let differs = differences(&t, luca, &screens, &talks).await;
        if left == 0 && differs.is_empty() {
            break true;
        }
        if left < least {
            (least, since) = (left, Instant::now());
        }
        if since.elapsed() > Duration::from_secs(90) {
            eprintln!("FAULTS still left: {left}");
            let rows: Vec<(String,)> = sqlx::query_as(
                "select format('command %s %s words=%s fate=%s done=%s sent=%s %s', conversation_id, id, words, fate, done, sent, left(what, 40))
                 from command where not done or (words and fate is null)
                 union all select format('conversation %s writing=%s computer=%s lease=%s reported=%s', id, writing, computer_id, lease, reported)
                 from conversation
                 union all select format('request %s open', id) from request where not closed
                 union all select format('computer %s line=%s', id, line) from computer",
            )
            .fetch_all(&mut admin)
            .await
            .unwrap();
            for (row,) in rows {
                eprintln!("FAULTS {row}");
            }
            for line in &differs {
                eprintln!("FAULTS DIFF {line}");
            }
            break false;
        }
    };

    eprintln!("FAULTS seed {seed} ran {:?}, {done:?}", lasts);
    eprintln!(
        "FAULTS {} connections, {} cuts, {} tunnels",
        faults.connections.load(Ordering::Relaxed),
        faults.cuts.load(Ordering::Relaxed),
        faults.tunnels.load(Ordering::Relaxed),
    );
    eprintln!("FAULTS settled after {:?}: {settled}", calm.elapsed());
    // The last reports are confirmed on their way back: a computer killed before that still holds them.
    let emptying = Instant::now();
    while settled && unconfirmed(&computer) > 0 && emptying.elapsed() < Duration::from_secs(30) {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    computer.kill();
    assert!(settled, "it never settled");

    // The words of the person the model was given, in any request.
    let read: HashSet<String> = model
        .asked()
        .iter()
        .flat_map(|request| request["messages"].as_array().cloned().unwrap_or_default())
        .filter(|message| message["role"] == "user")
        .map(|message| crate::model::text(&message["content"]))
        .collect();
    let mut tally = Tally::default();
    for (at, &talk) in talks.iter().enumerate() {
        let page = stored(&t, luca, talk).await;
        let saved = vera_omp::saved(
            &computer
                .data
                .0
                .join("people")
                .join(luca.0.to_string())
                .join("conversations")
                .join(talk.0.to_string())
                .join("session"),
        )
        .unwrap();
        let words = Words {
            sent: &sent,
            taken_back: &back,
            read: &read,
        };
        tally.check(&mut admin, talk, &page, &saved, &words).await;
        // Each command a message asked for ran once at most.
        let written = std::fs::read_to_string(computer.folder.0.join(format!("log{at}.txt")))
            .unwrap_or_default();
        let mut seen = HashSet::new();
        for line in written.lines() {
            assert!(
                seen.insert(line.to_owned()),
                "{line} ran twice in conversation {at}"
            );
        }
        tally.commands += seen.len();
    }
    let outbox = unconfirmed(&computer);
    eprintln!("FAULTS {tally:?}");
    eprintln!("FAULTS books with something unconfirmed: {outbox}");
    assert_eq!(outbox, 0);
    assert_eq!(
        (tally.lost, tally.doubled, tally.untrue),
        (0, 0, 0),
        "{tally:?}"
    );
    let _ = admin.close().await;
    t.end().await;
}

/// The conversations whose book on the computer holds a report the server has not confirmed.
fn unconfirmed(computer: &Computer) -> usize {
    std::fs::read_dir(computer.data.0.join("link"))
        .unwrap()
        .filter_map(|entry| std::fs::read_to_string(entry.unwrap().path()).ok())
        .filter(|book| !book.contains("\"outbox\":[]"))
        .count()
}

/// What the server still waits for.
async fn left(admin: &mut PgConnection) -> i64 {
    sqlx::query_scalar(
        "select (select count(*) from command where not done)
             + (select count(*) from command where words and fate is null and not held)
             + (select count(*) from conversation where writing is not null)
             + (select count(*) from request where not closed)",
    )
    .fetch_one(admin)
    .await
    .unwrap()
}

/// What differs between the screens and the database.
async fn differences(
    t: &Fresh,
    who: vera_protocol::AccountId,
    screens: &[Screen],
    talks: &[ConversationId],
) -> Vec<String> {
    let mut found = Vec::new();
    for &talk in talks {
        let whole = stored(t, who, talk).await;
        for (at, screen) in screens.iter().enumerate() {
            let shown = screen.shown(talk);
            if shown.messages != whole.messages() {
                found.push(format!(
                    "screen {at}: {} messages, database {}",
                    shown.messages.len(),
                    whole.messages().len()
                ));
            }
            if shown.work != whole.work() {
                found.push(format!(
                    "screen {at}: {} of work, database {}",
                    shown.work.len(),
                    whole.work().len()
                ));
            }
            if shown.working() || !shown.state.sending.is_empty() {
                found.push(format!("screen {at}: {:?}", shown.state));
            }
        }
    }
    found
}

#[derive(Debug, Default)]
struct Tally {
    said: usize,
    heard: usize,
    unread: usize,
    removed: usize,
    held: usize,
    untrue: usize,
    answers: usize,
    saved_texts: usize,
    commands: usize,
    lost: usize,
    doubled: usize,
}

impl Tally {
    async fn check(
        &mut self,
        admin: &mut PgConnection,
        talk: ConversationId,
        page: &vera_domain::conversation::Conversation,
        saved: &vera_omp::Saved,
        words: &Words<'_>,
    ) {
        let Words {
            sent,
            taken_back: back,
            read,
        } = *words;
        // Every word of a person is in the log once, and says what became of it.
        for one in sent.iter().filter(|s| s.talk == talk) {
            let (said, fate, held): (i64, Option<String>, Option<bool>) = sqlx::query_as(
                "select (select count(*) from event where conversation_id = $1 and message_id = $2),
                     (select fate from command where conversation_id = $1 and id = $2),
                     (select held from command where conversation_id = $1 and id = $2)",
            )
            .bind(talk.0)
            .bind(one.message.0)
            .fetch_one(&mut *admin)
            .await
            .unwrap();
            self.said += 1;
            match (said, fate.as_deref()) {
                (1, Some("heard")) => self.heard += 1,
                (1, Some("unread")) => self.unread += 1,
                (1, Some("removed")) => self.removed += 1,
                // Taken back before it left the device.
                (0, _) if back.contains(&(talk, one.message)) => self.removed += 1,
                (0, _) => {
                    self.lost += 1;
                    eprintln!("FAULTS message not in the log: {}", one.text);
                }
                (1, None) if held == Some(true) => self.held += 1,
                (count, _) if count > 1 => self.doubled += 1,
                _ => {
                    self.lost += 1;
                    eprintln!("FAULTS message without fate: {}", one.text);
                }
            }
        }
        // Of the same words nobody can say which was read: as many are told read as omp saved.
        for words in SAME {
            let ids: Vec<Uuid> = sent
                .iter()
                .filter(|s| s.talk == talk && s.text == words)
                .map(|s| s.message.0)
                .collect();
            let told: i64 = sqlx::query_scalar(
                "select count(*) from command where conversation_id = $1 and id = any($2) and fate = 'heard'",
            )
            .bind(talk.0)
            .bind(&ids)
            .fetch_one(&mut *admin)
            .await
            .unwrap();
            let kept = saved.words.iter().filter(|w| *w == words).count();
            if kept != told as usize {
                eprintln!(
                    "FAULTS {words:?}: {told} told read, omp saved {kept}, of {}",
                    ids.len()
                );
                self.untrue += kept.abs_diff(told as usize);
            }
        }
        // What the person was told of each is what happened.
        for one in sent
            .iter()
            .filter(|s| s.talk == talk && !SAME.contains(&s.text.as_str()))
        {
            let fate: Option<(Option<String>, bool)> = sqlx::query_as(
                "select fate, held from command where conversation_id = $1 and id = $2",
            )
            .bind(talk.0)
            .bind(one.message.0)
            .fetch_optional(&mut *admin)
            .await
            .unwrap();
            let told_read = fate
                .as_ref()
                .is_some_and(|f| f.0.as_deref() == Some("heard"));
            let was_read = read.iter().any(|words| words.contains(&one.text));
            if told_read != was_read {
                self.untrue += 1;
                eprintln!(
                    "FAULTS told {fate:?}, the model read it: {was_read}, omp saved it: {}: {}",
                    saved.words.contains(&one.text),
                    one.text
                );
            }
        }
        // Each reached the model once at most.
        let mut reached: HashMap<&str, usize> = HashMap::new();
        for words in &saved.words {
            *reached.entry(words.as_str()).or_default() += 1;
        }
        for (words, times) in reached {
            if times > 1 && !SAME.contains(&words) {
                eprintln!("FAULTS the model was given twice: {words}");
                self.doubled += 1;
            }
        }
        // What omp saved of the agent is in the log, and the log holds no whole answer twice.
        let mut theirs: HashMap<&str, (usize, usize)> = HashMap::new();
        for message in page.messages() {
            assert_ne!(message.state, State::Writing, "{message:?}");
            if matches!(message.author, Author::Agent(_)) {
                let count = theirs.entry(message.text.as_str()).or_default();
                count.0 += 1;
                if message.state == State::Over(Ending::Done) {
                    count.1 += 1;
                    self.answers += 1;
                }
            }
        }
        let mut omps: HashMap<&str, usize> = HashMap::new();
        for written in &saved.history {
            if let vera_omp::Written::Said(text) = written {
                *omps.entry(text.as_str()).or_default() += 1;
                self.saved_texts += 1;
            }
        }
        for (text, times) in &omps {
            let have = theirs.get(text).map_or(0, |count| count.0);
            if have < *times {
                eprintln!("FAULTS omp saved {times} of {text:?}, the log {have}");
                self.lost += times - have;
            }
        }
        for (text, (_, whole)) in &theirs {
            let times = omps.get(text).copied().unwrap_or_default();
            if *whole > times {
                eprintln!("FAULTS the log has {whole} of {text:?}, omp saved {times}");
                self.doubled += whole - times;
            }
        }
    }
}
