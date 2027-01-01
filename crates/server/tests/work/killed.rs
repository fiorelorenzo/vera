//! A runner killed at any moment, as by a loss of power, starts the next time: at its start, at a job's start, while it
//! joins and while it is removed. The moments are drawn from a seed, and what a power cut leaves half written is put
//! there between one start and the next.
//!
//! `VERA_KILLS` says how many kills each test makes, `VERA_SEED` which ones.

use crate::{
    fresh::Fresh,
    join::{Laptop, Running, approve, joined},
    kit::Server,
    model::Model,
    stage::{Screen, omp, with_agent},
};
use sqlx::ConnectOptions;
use std::{
    path::Path,
    process::Command,
    time::{Duration, Instant},
};
use vera_protocol::{AccountId, ConversationId};

fn number(name: &str, or: u64) -> u64 {
    std::env::var(name)
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(or)
}

/// Numbers that are the same for the same seed.
struct Draw(u64);

impl Draw {
    fn new() -> Self {
        let seed = number("VERA_SEED", 20_260_101);
        eprintln!("VERA_SEED={seed}");
        Self(seed | 1)
    }

    fn below(&mut self, most: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % most.max(1)
    }

    fn within(&mut self, most: Duration) -> Duration {
        Duration::from_micros(self.below(u64::try_from(most.as_micros()).unwrap()))
    }
}

fn files(below: &Path, into: &mut Vec<std::path::PathBuf>) {
    for entry in std::fs::read_dir(below).into_iter().flatten().flatten() {
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => files(&entry.path(), into),
            Ok(kind) if kind.is_file() => into.push(entry.path()),
            _ => {}
        }
    }
}

/// Cuts a file short, as a write that did not reach the disk does.
fn cut(file: &Path, draw: &mut Draw) {
    let Ok(open) = std::fs::OpenOptions::new().write(true).open(file) else {
        return;
    };
    let length = open.metadata().map(|found| found.len()).unwrap_or_default();
    let _ = open.set_len(draw.below(length.max(1)));
}

/// What a kill or a power cut can leave in the data folder: everything being written, and what locks it.
fn damage(data: &Path, draw: &mut Draw) {
    let mut all = Vec::new();
    files(data, &mut all);
    for file in &all {
        let within = file.strip_prefix(data).unwrap();
        let passing = file
            .extension()
            .is_some_and(|kind| kind == "new" || kind == "tmp" || kind == "part")
            || within.components().any(|part| {
                ["probe", "unpack", "run", "update"]
                    .iter()
                    .any(|p| part.as_os_str() == *p)
            });
        if passing && draw.below(2) == 0 {
            cut(file, draw);
        }
    }
    let half = |file: &Path, draw: &mut Draw| {
        if draw.below(4) == 0 {
            std::fs::write(file, &b"{\"ha"[..draw.below(4) as usize]).unwrap();
        }
    };
    for name in ["computer.new", "token.new", "probation.new"] {
        half(&data.join(name), draw);
    }
    // Natives whose unpacking did not end: nothing says they are whole.
    if draw.below(6) == 0 {
        let natives: Vec<_> = all
            .iter()
            .filter(|file| file.starts_with(data.join("natives")))
            .collect();
        if !natives.is_empty() {
            for file in &natives {
                if file.file_name().is_some_and(|name| name == ".whole") {
                    let _ = std::fs::remove_file(file);
                }
            }
            cut(natives[draw.below(natives.len() as u64) as usize], draw);
        }
    }
    let people = data.join("people");
    for person in std::fs::read_dir(people).into_iter().flatten().flatten() {
        let conversations = person.path().join("conversations");
        for one in std::fs::read_dir(conversations)
            .into_iter()
            .flatten()
            .flatten()
        {
            let conversation = one.path();
            for name in ["journal.new", "in-place.new", "copy.tmp", "returned.bundle"] {
                half(&conversation.join(name), draw);
            }
            let git = conversation.join("copy/.git");
            if git.is_dir() {
                for lock in ["index.lock", "HEAD.lock"] {
                    half(&git.join(lock), draw);
                }
            }
        }
    }
}

/// Starts the runner and waits until the server has it. It says how long that took.
async fn comes_on(
    t: &Fresh,
    account: AccountId,
    computer: &Laptop,
    what: &str,
) -> (Running, Duration) {
    let began = Instant::now();
    let before = seen(t).await;
    let mut work = Running::start(computer.command(&["work"]));
    loop {
        let on = t.db.computers(account).await.unwrap().iter().any(|c| c.on);
        if on && seen(t).await != before {
            return (work, began.elapsed());
        }
        assert!(work.running(), "{what}: it left: {}", work.said());
        assert!(
            began.elapsed() < Duration::from_secs(60),
            "{what}: never on: {}",
            work.said()
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

/// When a computer was last given a line: a new one each time a runner connects.
async fn seen(t: &Fresh) -> Vec<uuid::Uuid> {
    let mut db = t.place.connect().await.unwrap();
    sqlx::query_scalar("select line from computer where line is not null")
        .fetch_all(&mut db)
        .await
        .unwrap()
}

fn kill(mut work: Running, what: &str) {
    assert!(work.running(), "{what}: it left by itself: {}", work.said());
    work.process.kill().unwrap();
    work.process.wait().unwrap();
}

fn repository(at: &Path) {
    std::fs::create_dir_all(at).unwrap();
    std::fs::write(at.join("README.md"), "prova\n").unwrap();
    for words in [
        &["init", "-q", "-b", "main"][..],
        &["add", "-A"],
        &["commit", "-qm", "first"],
    ] {
        let done = Command::new("git")
            .args([
                "-c",
                "user.name=Sara Riva",
                "-c",
                "user.email=sara@example.com",
            ])
            .args(words)
            .current_dir(at)
            .status()
            .unwrap();
        assert!(done.success());
    }
}

/// What the runner remembers of its conversations, for a failure to be read.
fn kept(data: &Path) -> String {
    let mut all = Vec::new();
    files(data, &mut all);
    all.iter()
        .filter(|file| {
            file.extension()
                .is_some_and(|kind| kind == "json" || kind == "jsonl")
                && !file.starts_with(data.join("natives"))
        })
        .map(|file| {
            let text = std::fs::read_to_string(file).unwrap_or_default();
            let short: Vec<_> = text
                .lines()
                .map(|line| line.chars().take(600).collect::<String>())
                .collect();
            format!("== {}\n{}\n", file.display(), short.join("\n"))
        })
        .collect()
}

/// The conversation answers a message said now.
async fn answers(desk: &Screen, talk: ConversationId, word: &str, work: &Running, data: &Path) {
    desk.app
        .say(talk, format!("@@say {word}"), None)
        .await
        .unwrap();
    // Long enough for a computer that is doing much else.
    let end = Instant::now() + Duration::from_secs(120);
    while !desk.shown(talk).said(word) {
        assert!(
            Instant::now() < end,
            "no answer {word}: {:#?}\n{}\n{}",
            desk.shown(talk),
            work.said(),
            kept(data)
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runner_killed_at_any_moment_of_its_start_or_of_a_jobs_starts_again() {
    let Some(omp) = omp() else { return };
    let kills = number("VERA_KILLS", 24);
    let mut draw = Draw::new();
    let t = Fresh::new().await;
    let model = Model::start().await;
    // A notice of the runner, after a start, is not what the model answers.
    model.again();
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    let models = studio.home.0.join("models.yml");
    std::fs::write(&models, model.listing()).unwrap();
    let more = [
        "--models",
        models.to_str().unwrap(),
        "--model",
        "scripted/scripted",
    ];
    joined(&server, &token, &studio, &more).await;
    let project = studio.home.0.join("Progetto");
    repository(&project);
    let (exit, said) = studio.run(&["folders", "work", project.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    let (work, start) = comes_on(&t, luca, &studio, "the first start").await;
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let talk = desk.start(agent).await;
    answers(&desk, talk, "zero", &work, &studio.data.0).await;
    kill(work, "the first");

    for at in 1..=kills {
        let what = format!("kill {at} of {kills}");
        if draw.below(2) == 0 {
            damage(&studio.data.0, &mut draw);
        }
        // Half of them while it starts, half while a job does.
        if draw.below(2) == 0 {
            let work = Running::start(studio.command(&["work"]));
            tokio::time::sleep(draw.within(start * 5 / 4)).await;
            kill(work, &what);
        } else {
            let (work, _) = comes_on(&t, luca, &studio, &what).await;
            let more = if draw.below(2) == 0 {
                desk.start(agent).await
            } else {
                talk
            };
            desk.app
                .say(more, format!("@@say k{at}"), None)
                .await
                .unwrap();
            tokio::time::sleep(draw.within(Duration::from_millis(1500))).await;
            kill(work, &what);
        }
        if at % 8 == 0 || at == kills {
            let (work, _) = comes_on(&t, luca, &studio, &what).await;
            answers(&desk, talk, &format!("fine{at}"), &work, &studio.data.0).await;
            kill(work, &what);
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_join_or_a_removal_killed_at_any_moment_can_be_done_again() {
    let Some(omp) = omp() else { return };
    let kills = number("VERA_KILLS", 24).div_ceil(8);
    let mut draw = Draw::new();
    // A server counts the tries to join from one address and stops them: a new one every few.
    let serve = async || {
        let t = Fresh::new().await;
        let server = Server::start(&t);
        let (luca, token, _) = with_agent(&t, "Luca").await;
        let address = format!("http://{}", server.address);
        (t, server, luca, token, address)
    };
    let mut served = serve().await;
    let began = Instant::now();
    joined(&served.1, &served.3, &Laptop::new(&omp), &[]).await;
    let whole = began.elapsed();

    for at in 1..=kills {
        if at % 4 == 0 {
            served = serve().await;
        }
        let (t, server, luca, token, address) =
            (&served.0, &served.1, served.2, &served.3, &served.4);
        let what = format!("join killed {at} of {kills}");
        let studio = Laptop::new(&omp);
        let mut joining = Running::start(studio.command(&["join", address, "--no-service"]));
        let after = draw.within(whole * 5 / 4);
        let began = Instant::now();
        let mut approved = false;
        while began.elapsed() < after && joining.running() {
            if !approved && draw.below(3) == 0 {
                let code = joining.said().lines().map(str::trim).find_map(|line| {
                    let (first, last) = line.split_once('-')?;
                    (first.len() == 4 && last.len() == 4).then(|| line.to_owned())
                });
                if let Some(code) = code {
                    approve(server, token, &code).await;
                    approved = true;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        if joining.running() {
            kill(joining, &what);
        }
        damage(&studio.data.0, &mut draw);
        // Again, as its person would: it joins, or it is connected already.
        let mut joining = Running::start(studio.command(&["join", address, "--no-service"]));
        let end = Instant::now() + Duration::from_secs(60);
        let mut approved = false;
        while joining.running() {
            let code = joining.said().lines().map(str::trim).find_map(|line| {
                let (first, last) = line.split_once('-')?;
                (first.len() == 4 && last.len() == 4).then(|| line.to_owned())
            });
            if !approved && let Some(code) = code {
                approve(server, token, &code).await;
                approved = true;
            }
            assert!(Instant::now() < end, "{what}: {}", joining.said());
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        let exit = joining.left().await;
        assert!(exit == 0 || exit == 3, "{what}: {exit}: {}", joining.said());
        let (work, _) = comes_on(t, luca, &studio, &what).await;
        drop(work);

        let what = format!("removal killed {at} of {kills}");
        let mut removing = studio.command(&["remove"]).spawn().unwrap();
        tokio::time::sleep(draw.within(Duration::from_millis(60))).await;
        let _ = removing.kill();
        let _ = removing.wait();
        let (exit, said) = studio.run(&["remove"]);
        // Done, or it was done already.
        assert!(exit == 0 || exit == 9, "{what}: {exit}: {said}");
        assert!(!studio.data.0.join("token").exists(), "{what}: {said}");
    }
}
