//! The real omp in the wall, on a computer of each of two people, answering with their own plans through the server.
//! `VERA_OMP` names the omp of the pinned version: without it this does nothing, except in `ci`, where it fails. It
//! runs the `vera-runner` built beside `vera-server`: `cargo test --workspace` builds both.

use crate::world::{Person, World};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::Value;
use sqlx::ConnectOptions;
use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tokio::time;
use vera_database::FilePart;
use vera_protocol::{
    AgentId, Character, Colour, ConversationId, Ending, Fault, Figure, FileId, Look, MessageId,
    ModelChoice, ModelKind, ModelPick, ModelProfile, Notice, Reach, SpaceKind, What,
};

const PATIENCE: Duration = Duration::from_secs(60);

/// A computer of a person, with its runner.
struct Computer {
    root: PathBuf,
    runner: Child,
    /// What starts its runner again.
    token: String,
    address: String,
    omp: PathBuf,
}

impl Computer {
    async fn new(world: &World, person: &Person, omp: &Path) -> Self {
        let (_, token) = world
            .t
            .db
            .add_computer(person.account, "Portatile")
            .await
            .unwrap();
        let root = std::env::temp_dir().join(format!("vera-models-job-{}", uuid::Uuid::new_v4()));
        let (data, folder) = (root.join("data"), root.join("project"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&folder).unwrap();
        let address = world.server.address.clone();
        Self {
            runner: Self::run(&root, &address, &token, omp),
            root,
            token,
            address,
            omp: omp.to_owned(),
        }
    }

    /// The computer goes to sleep: its runner is gone until it wakes.
    fn sleep(&mut self) {
        self.runner.kill().unwrap();
        self.runner.wait().unwrap();
    }

    fn wake(&mut self) {
        self.runner = Self::run(&self.root, &self.address, &self.token, &self.omp);
    }

    fn run(root: &Path, address: &str, token: &str, omp: &Path) -> Child {
        let program = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-runner");
        assert!(
            program.is_file(),
            "no {}: build the workspace first",
            program.display()
        );
        let data = root.join("data").canonicalize().unwrap();
        let folder = root.join("project").canonicalize().unwrap();
        let mut runner = Command::new(program)
            .arg("run")
            .args(["--omp".as_ref(), omp.as_os_str()])
            .args(["--server", &format!("http://{address}")])
            .args(["--data".as_ref(), data.as_os_str()])
            .args(["--folder".as_ref(), folder.as_os_str()])
            .args(["--tools", "read", "--approval", "always"])
            .env("NO_COLOR", "1")
            .env("RUST_LOG", "info")
            .stdin(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        // The token of the computer, on its first line.
        std::io::Write::write_all(
            runner.stdin.as_mut().unwrap(),
            format!("{token}\n").as_bytes(),
        )
        .unwrap();
        let lines = BufReader::new(runner.stderr.take().unwrap()).lines();
        std::thread::spawn(move || {
            for line in lines.map_while(Result::ok) {
                eprintln!("runner: {line}");
            }
        });
        runner
    }

    /// Whether anything the runner keeps on disk holds `words`.
    fn keeps(&self, words: &str) -> bool {
        fn within(folder: &Path, words: &[u8]) -> bool {
            let entries = std::fs::read_dir(folder).into_iter().flatten().flatten();
            entries.map(|entry| entry.path()).any(|path| {
                if path.is_symlink() {
                    false
                } else if path.is_dir() {
                    within(&path, words)
                } else {
                    let bytes = std::fs::read(&path).unwrap_or_default();
                    bytes.windows(words.len()).any(|w| w == words)
                }
            })
        }
        within(&self.root, words.as_bytes())
    }
}

impl Drop for Computer {
    fn drop(&mut self) {
        let _ = self.runner.kill();
        let _ = self.runner.wait();
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// The person starts a conversation with an agent of theirs and says `text` to it. With `model`, as
/// `provider/model`, the agent has a choice of its own: that one of that account.
async fn say(
    world: &World,
    person: &Person,
    text: &str,
    model: Option<(&str, &str)>,
) -> ConversationId {
    let db = &world.t.db;
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent = db
        .add_agent(person.account, "Elia", Some(&look), None)
        .await
        .unwrap();
    if let Some((account, model)) = model {
        let (_, model) = model.split_once('/').unwrap();
        let pick = ModelPick {
            account: account.parse().unwrap(),
            model: model.to_owned(),
        };
        let choice = ModelChoice {
            profile: ModelProfile::Balanced,
            chains: [(ModelKind::Complex, vec![pick])].into(),
        };
        db.set_model_choice(person.account, Some(agent), &choice)
            .await
            .unwrap();
    }
    let spaces = db.spaces(person.account).await.unwrap();
    let own = spaces
        .iter()
        .find(|s| s.kind == SpaceKind::Personal)
        .unwrap();
    let conversation = ConversationId::new();
    db.start_with(
        person.account,
        conversation,
        own.id,
        "Il catalogo",
        Reach::Private,
        Some(agent),
    )
    .await
    .unwrap();
    db.say(person.account, conversation, MessageId::new(), text)
        .await
        .unwrap();
    conversation
}

/// What happened in the conversation, once `done` holds of it.
async fn until(
    world: &World,
    person: &Person,
    conversation: ConversationId,
    done: impl Fn(&[What]) -> bool,
) -> Vec<What> {
    let end = Instant::now() + PATIENCE;
    loop {
        let page = world
            .t
            .db
            .read(person.account, conversation, 0)
            .await
            .unwrap();
        let events: Vec<What> = page.events.into_iter().map(|event| event.what).collect();
        if done(&events) {
            return events;
        }
        assert!(Instant::now() < end, "never: {events:#?}");
        time::sleep(Duration::from_millis(100)).await;
    }
}

fn turned(events: &[What]) -> bool {
    events.iter().any(|e| matches!(e, What::Turn { .. }))
}

/// The turn ended well, and the agent said the words of the stand-in for `name`'s account.
fn answered(events: &[What], name: &str) {
    let hello = format!("hello from {name}");
    assert!(
        events
            .iter()
            .any(|e| matches!(e, What::Ended { text, .. } if text.starts_with(&hello))),
        "{events:#?}"
    );
    assert!(
        events.iter().any(|e| matches!(
            e,
            What::Turn {
                ending: Ending::Done,
                ..
            }
        )),
        "{events:#?}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn two_computers_answer_with_their_own_persons_plan_past_the_end_of_a_token() {
    let Some(omp) = std::env::var_os("VERA_OMP").map(PathBuf::from) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try omp through the server"
        );
        eprintln!("skipped: VERA_OMP does not name the pinned omp");
        return;
    };
    // A token that holds a few seconds, unless the server keeps it going.
    let world = World::with(&[("VERA_MODEL_TOKEN_SECONDS", "4")]).await;
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    world.connect(&sara, "sara", "anthropic").await;
    let (saras, lucas) = (
        Computer::new(&world, &sara, &omp).await,
        Computer::new(&world, &luca, &omp).await,
    );

    // Luca has no account: he is told, once, and his words wait for one.
    let waiting = say(&world, &luca, "Say hello", None).await;
    let told = |events: &[What]| {
        events.iter().any(|e| {
            matches!(
                e,
                What::Notice {
                    notice: Notice::NoAccount
                }
            )
        })
    };
    until(&world, &luca, waiting, told).await;
    world.connect(&luca, "luca", "anthropic").await;
    let events = until(&world, &luca, waiting, turned).await;
    answered(&events, "luca");
    let notices = events
        .iter()
        .filter(|e| matches!(e, What::Notice { .. }))
        .count();
    assert_eq!(notices, 1, "{events:#?}");

    // Sara's agent has a model of its own, and her answer takes far longer than her token holds.
    let account = world.accounts(&sara).await[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let chosen = world.model(&sara, &account, "haiku").await;
    // Silent for longer than many looks take, before the first word.
    world
        .set(serde_json::json!({ "thinkMs": 7000, "slowMs": 10_000 }))
        .await;
    let started = Instant::now();
    let long = say(
        &world,
        &sara,
        "Tell me at length",
        Some((&account, &chosen)),
    )
    .await;
    let events = until(&world, &sara, long, turned).await;
    assert!(
        started.elapsed() > Duration::from_secs(9),
        "the answer was not long"
    );
    answered(&events, "sara");
    assert!(
        events
            .iter()
            .any(|e| matches!(e, What::Turn { model: Some(model), .. } if *model == chosen)),
        "not the model of the agent: {events:#?}"
    );

    // Each computer was answered with its own person's plan, and keeps no token on disk.
    let bearers = world.bearers().await;
    assert_eq!(bearers.len(), 2, "a cut answer is asked again: {bearers:?}");
    for computer in [&saras, &lucas] {
        assert!(!computer.keeps("vera_run_"));
        for bearer in &bearers {
            assert!(!computer.keeps(bearer));
        }
    }

    drop((saras, lucas));
    world.end().await;
}

/// What the person sees of one turn: the one line of each model that passed to another, and what answered.
struct Seen {
    lines: Vec<(String, String, Option<Fault>)>,
    /// The texts of the answers that came whole or were cut.
    answers: Vec<String>,
    turns: Vec<(Ending, Option<String>)>,
    steps: usize,
    backs: Vec<String>,
}

fn seen(events: &[What]) -> Seen {
    let mut seen = Seen {
        lines: Vec::new(),
        answers: Vec::new(),
        turns: Vec::new(),
        steps: 0,
        backs: Vec::new(),
    };
    for event in events {
        match event {
            What::Notice {
                notice: Notice::FellBack { from, to, why, .. },
            } => seen.lines.push((from.clone(), to.clone(), *why)),
            What::Notice {
                notice: Notice::Back { to },
            } => seen.backs.push(to.clone()),
            // Where the wall counts what leaves it, as on Linux, the line of the network is said too.
            What::Notice {
                notice: Notice::Connected { .. },
            } => {}
            What::Notice { notice } => panic!("another line: {notice:?}"),
            What::Ended { text, .. } if !text.is_empty() => seen.answers.push(text.clone()),
            What::Turn { ending, model, .. } => seen.turns.push((*ending, model.clone())),
            What::Step { .. } => seen.steps += 1,
            _ => {}
        }
    }
    seen
}

/// One turn, with its read of a file and its answer by `who`, said once.
fn once(events: &[What], who: &str) -> Seen {
    let seen = seen(events);
    assert_eq!(seen.turns.len(), 1, "{events:#?}");
    assert_eq!(seen.turns[0].0, Ending::Done, "{events:#?}");
    assert_eq!(seen.steps, 1, "the tool ran again: {events:#?}");
    let last = seen.answers.last().unwrap();
    assert!(
        last.starts_with(&format!("hello from {who}")),
        "{events:#?}"
    );
    seen
}

/// A line that says the model of the account `from` passed to the one of `to`, by their places among the accounts.
fn line(said: &(String, String, Option<Fault>), from: &str, to: &str) {
    assert!(said.0.ends_with(from), "{said:?}");
    assert!(said.1.ends_with(to), "{said:?}");
}

/// Each way the first model can stop, in the middle of a turn that has read a file: the next goes on in the same turn,
/// with one line for each move, and the first answers again when it can.
#[tokio::test(flavor = "multi_thread")]
async fn whatever_stops_a_model_the_next_goes_on_in_the_same_turn() {
    let Some(omp) = std::env::var_os("VERA_OMP").map(PathBuf::from) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try omp through the server"
        );
        eprintln!("skipped: VERA_OMP does not name the pinned omp");
        return;
    };
    let world = World::new().await;
    let sara = world.person("Sara").await;
    // Two accounts of Claude and one of ChatGPT: the chain of a job goes through them in this order.
    world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sara-work", "anthropic").await;
    world.connect(&sara, "sara-gpt", "openai-codex").await;
    let computer = Computer::new(&world, &sara, &omp).await;
    std::fs::write(
        computer.root.join("project/note.txt"),
        "The catalogue goes out on Friday.",
    )
    .unwrap();
    let words = "@@read note.txt and say hello";
    let reset = async || {
        world
            .set(serde_json::json!({ "failing": {}, "thinkMs": 0, "slowMs": 0 }))
            .await;
        sqlx::raw_sql("update provider_account set limited_until = null, ends_at = null")
            .execute(&mut world.t.place.connect().await.unwrap())
            .await
            .unwrap();
    };
    // Calls that arrived, counted before the model begins to answer.
    let asked = async || {
        world.stand_in(serde_json::json!({})).await["asked"]
            .as_u64()
            .unwrap()
    };

    // A limit of the plan, until a time.
    world
        .set(serde_json::json!({ "failing": { "sara": { "status": 429, "mid": true } } }))
        .await;
    let conversation = say(&world, &sara, words, None).await;
    let events = until(&world, &sara, conversation, turned).await;
    let limited = once(&events, "sara-work");
    assert_eq!(limited.lines.len(), 1, "{events:#?}");
    line(&limited.lines[0], "(account 1)", "(account 2)");
    assert!(
        matches!(
            limited.lines[0].2,
            Some(Fault::Limited { back_at: Some(_) })
        ),
        "{events:#?}"
    );

    // A sign-in that ends while the file is read.
    reset().await;
    world.set(serde_json::json!({ "thinkMs": 3000 })).await;
    let before = asked().await;
    let conversation = say(&world, &sara, words, None).await;
    let end = Instant::now() + PATIENCE;
    while asked().await == before {
        assert!(Instant::now() < end, "the model was never asked");
        time::sleep(Duration::from_millis(100)).await;
    }
    world.set(serde_json::json!({ "thinkMs": 0 })).await;
    sqlx::raw_sql(
        "update provider_account set ends_at = now()
         where made_at = (select min(made_at) from provider_account)",
    )
    .execute(&mut world.t.place.connect().await.unwrap())
    .await
    .unwrap();
    let events = until(&world, &sara, conversation, turned).await;
    let ended = once(&events, "sara-work");
    assert_eq!(ended.lines.len(), 1, "{events:#?}");
    line(&ended.lines[0], "(account 1)", "(account 2)");
    assert_eq!(ended.lines[0].2, Some(Fault::Ended), "{events:#?}");

    // A provider that is down for both of its accounts: the other provider goes on.
    reset().await;
    world
        .set(serde_json::json!({ "failing": {
            "sara": { "status": 503, "mid": true },
            "sara-work": { "status": 503 },
        } }))
        .await;
    let conversation = say(&world, &sara, words, None).await;
    let events = until(&world, &sara, conversation, turned).await;
    let down = once(&events, "sara-gpt");
    assert_eq!(down.lines.len(), 2, "{events:#?}");
    line(&down.lines[0], "(account 1)", "(account 2)");
    assert!(down.lines[1].0.ends_with("(account 2)"), "{events:#?}");
    assert!(
        down.lines
            .iter()
            .all(|said| said.2 == Some(Fault::Unreachable)),
        "{events:#?}"
    );

    // A model that is not there any more.
    reset().await;
    world
        .set(serde_json::json!({ "failing": { "sara": { "status": 404, "mid": true } } }))
        .await;
    let conversation = say(&world, &sara, words, None).await;
    let events = until(&world, &sara, conversation, turned).await;
    let gone = once(&events, "sara-work");
    assert_eq!(gone.lines.len(), 1, "{events:#?}");
    assert_eq!(gone.lines[0].2, Some(Fault::Gone), "{events:#?}");

    // A limit that ends: the first answers the next turn, and says so.
    reset().await;
    world
        .set(serde_json::json!({ "failing": { "sara": { "status": 429, "retryAfter": 2 } } }))
        .await;
    let conversation = say(&world, &sara, "Say hello", None).await;
    let events = until(&world, &sara, conversation, turned).await;
    assert_eq!(seen(&events).lines.len(), 1, "{events:#?}");
    reset().await;
    time::sleep(Duration::from_secs(3)).await;
    world
        .t
        .db
        .say(sara.account, conversation, MessageId::new(), "Say it again")
        .await
        .unwrap();
    let both = |events: &[What]| seen(events).turns.len() == 2 && !seen(events).backs.is_empty();
    let events = until(&world, &sara, conversation, both).await;
    let back = seen(&events);
    assert!(
        back.answers.last().unwrap().starts_with("hello from sara"),
        "{events:#?}"
    );
    assert!(
        !back.answers.last().unwrap().starts_with("hello from sara-"),
        "{events:#?}"
    );
    assert_eq!(back.lines.len(), 1, "{events:#?}");
    assert!(back.backs[0].ends_with("(account 1)"), "{events:#?}");

    // An account removed while its answer is on the way.
    reset().await;
    world.set(serde_json::json!({ "slowMs": 8000 })).await;
    let conversation = say(&world, &sara, "Tell me at length", None).await;
    let writing = |events: &[What]| events.iter().any(|e| matches!(e, What::Began { .. }));
    until(&world, &sara, conversation, writing).await;
    time::sleep(Duration::from_secs(1)).await;
    world.set(serde_json::json!({ "slowMs": 0 })).await;
    let first = world.accounts(&sara).await[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let path = format!("/api/models/accounts/{first}");
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    let events = until(&world, &sara, conversation, turned).await;
    let removed = seen(&events);
    assert_eq!(removed.turns.len(), 1, "{events:#?}");
    assert_eq!(removed.turns[0].0, Ending::Done, "{events:#?}");
    assert!(
        removed
            .answers
            .last()
            .unwrap()
            .starts_with("hello from sara-work"),
        "{events:#?}"
    );
    assert_eq!(removed.lines.len(), 1, "{events:#?}");
    assert_eq!(removed.lines[0].2, Some(Fault::Removed), "{events:#?}");

    drop(computer);
    world.end().await;
}

/// A list that comes after the job started: the account's model is there for the next turn that needs a reserve.
#[tokio::test(flavor = "multi_thread")]
async fn a_reserve_listed_after_the_first_turn_takes_the_next_failure() {
    let Some(omp) = std::env::var_os("VERA_OMP").map(PathBuf::from) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try omp through the server"
        );
        eprintln!("skipped: VERA_OMP does not name the pinned omp");
        return;
    };
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sara-work", "anthropic").await;
    world
        .set(serde_json::json!({ "slowLists": { "sara-work": 9000 } }))
        .await;
    let computer = Computer::new(&world, &sara, &omp).await;

    let conversation = say(&world, &sara, "Say hello", None).await;
    let events = until(&world, &sara, conversation, turned).await;
    answered(&events, "sara");
    assert_eq!(seen(&events).lines, [], "{events:#?}");
    // The list is there by now.
    time::sleep(Duration::from_secs(8)).await;

    world
        .set(serde_json::json!({ "failing": { "sara": { "status": 503 } } }))
        .await;
    world
        .t
        .db
        .say(sara.account, conversation, MessageId::new(), "Say it again")
        .await
        .unwrap();
    let events = until(&world, &sara, conversation, |events| {
        seen(events).turns.len() == 2
    })
    .await;
    let seen = seen(&events);
    assert_eq!(seen.turns[1].0, Ending::Done, "{events:#?}");
    assert!(
        seen.answers
            .last()
            .unwrap()
            .starts_with("hello from sara-work"),
        "{events:#?}"
    );
    assert_eq!(seen.lines.len(), 1, "{events:#?}");
    assert_eq!(seen.lines[0].2, Some(Fault::Unreachable), "{events:#?}");

    drop(computer);
    world.end().await;
}

/// The lines of the conversation that say a limit stopped it.
fn limits(events: &[What]) -> usize {
    events
        .iter()
        .filter(|e| {
            matches!(
                e,
                What::Notice {
                    notice: Notice::Account {
                        fault: Fault::Limited { .. },
                        ..
                    }
                }
            )
        })
        .count()
}

fn turns(events: &[What]) -> usize {
    let turns = events.iter().filter(|e| matches!(e, What::Turn { .. }));
    turns.count()
}

async fn waits(world: &World, person: &Person, conversation: ConversationId) -> bool {
    let db = &world.t.db;
    let summary = db.summary(person.account, conversation).await.unwrap();
    summary.unwrap().resumes_at.is_some()
}

/// The hour a limit ends comes sooner, as if the hours had passed: omp gives up on a limit longer than five minutes, and
/// no test waits that long.
async fn hours_pass(world: &World) {
    let mut db = world.t.place.connect().await.unwrap();
    for query in [
        // Past the hour by more than the minute the jobs of one hour are spread over.
        "update conversation set resumes_at = now() - interval '2 minutes' where resumes_at is not null",
        "update provider_account set limited_until = now() + interval '2 seconds'",
        "update event set body = regexp_replace(body, '\"back_at\":[0-9]+', '\"back_at\":1')",
    ] {
        sqlx::raw_sql(query).execute(&mut db).await.unwrap();
    }
    time::sleep(Duration::from_secs(3)).await;
}

/// A plan at its limit and nothing to pass to: the job goes on by itself at the hour the plan restarts, also with the
/// computer asleep and the server restarted meanwhile, once, without running again what was done. Still limited, it says
/// the new hour. Words said while it waited go with it.
#[tokio::test(flavor = "multi_thread")]
async fn a_job_stopped_at_a_limit_goes_on_by_itself_when_the_plan_restarts() {
    let Some(omp) = std::env::var_os("VERA_OMP").map(PathBuf::from) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try omp through the server"
        );
        eprintln!("skipped: VERA_OMP does not name the pinned omp");
        return;
    };
    let mut world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    let mut computer = Computer::new(&world, &sara, &omp).await;
    std::fs::write(computer.root.join("project/note.txt"), "Friday.").unwrap();
    let limit = |mid: bool| serde_json::json!({ "failing": { "sara": { "status": 429, "retryAfter": 900, "mid": mid } } });

    // The limit comes after the file is read.
    world.set(limit(true)).await;
    let conversation = say(&world, &sara, "@@read note.txt and say hello", None).await;
    let stopped = |events: &[What]| turns(events) == 1 && limits(events) == 1;
    until(&world, &sara, conversation, stopped).await;
    assert!(waits(&world, &sara, conversation).await);
    world
        .t
        .db
        .say(sara.account, conversation, MessageId::new(), "Add the date")
        .await
        .unwrap();

    // Asleep, the server restarted, and the hour passes with the plan still at its limit.
    computer.sleep();
    let address = world.server.address.clone();
    world.server.process.kill().unwrap();
    world.server.process.wait().unwrap();
    world.server = world.service.server_at(&world.t, &[], &address);
    world.set(limit(false)).await;
    hours_pass(&world).await;
    computer.wake();
    let again = |events: &[What]| turns(events) == 2 && limits(events) == 2;
    until(&world, &sara, conversation, again).await;
    assert!(waits(&world, &sara, conversation).await);

    // At the next hour the plan answers.
    world.set(serde_json::json!({ "failing": {} })).await;
    hours_pass(&world).await;
    let answered = |events: &[What]| {
        events
            .iter()
            .any(|e| matches!(e, What::Ended { text, .. } if text.starts_with("hello from sara")))
    };
    let events = until(&world, &sara, conversation, |events| {
        answered(events) && turns(events) == 3
    })
    .await;
    let steps = events.iter().filter(|e| matches!(e, What::Step { .. }));
    assert_eq!(steps.count(), 1, "the file was read again: {events:#?}");
    assert!(!waits(&world, &sara, conversation).await);
    let calls = world.stand_in(serde_json::json!({})).await;
    let last = calls["calls"].as_array().unwrap().last().unwrap()["body"].clone();
    let last = last.as_str().unwrap();
    assert!(last.contains("Add the date"), "{last}");
    assert!(last.contains("go on with the work"), "{last}");

    // Once: nothing more is done at the looks that follow.
    time::sleep(Duration::from_secs(12)).await;
    let events = until(&world, &sara, conversation, |_| true).await;
    assert_eq!(turns(&events), 3, "{events:#?}");

    drop(computer);
    world.end().await;
}

/// A plan at its limit and a key: the job stops, its line says where to let the key go on, and the key is asked only
/// after that yes.
#[tokio::test(flavor = "multi_thread")]
async fn a_key_answers_at_the_plans_limit_only_after_a_yes() {
    let Some(omp) = std::env::var_os("VERA_OMP").map(PathBuf::from) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try omp through the server"
        );
        eprintln!("skipped: VERA_OMP does not name the pinned omp");
        return;
    };
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sarapaid", "deepseek").await;
    world
        .set(serde_json::json!({ "failing": { "sara": { "status": 429, "retryAfter": 900 } } }))
        .await;
    let computer = Computer::new(&world, &sara, &omp).await;
    let paid = async || {
        let bearers = world.bearers().await;
        bearers.iter().any(|bearer| bearer.contains("sarapaid"))
    };

    let conversation = say(&world, &sara, "Say hello", None).await;
    let stopped = |events: &[What]| {
        turned(events)
            && events.iter().any(|e| {
                matches!(
                    e,
                    What::Notice {
                        notice: Notice::Account { paid_off: true, .. }
                    }
                )
            })
    };
    let events = until(&world, &sara, conversation, stopped).await;
    assert!(
        !events
            .iter()
            .any(|e| matches!(e, What::Ended { text, .. } if !text.is_empty())),
        "{events:#?}"
    );
    assert!(!paid().await, "the key was asked without a yes");

    // A yes for this job alone: it goes on with no words more, and her other jobs ask again.
    let path = format!("/api/models/jobs/{}/paid", conversation.0);
    let (status, said) = world
        .api(
            &sara.session,
            "POST",
            &path,
            Some(serde_json::json!({ "always": false })),
        )
        .await;
    assert_eq!(status, 204, "{said}");
    let went_on = |events: &[What]| {
        events.iter().any(
            |e| matches!(e, What::Ended { text, .. } if text.starts_with("hello from sarapaid")),
        )
    };
    until(&world, &sara, conversation, went_on).await;
    assert!(paid().await);
    assert!(!world.t.db.paid_goes_on(sara.account).await.unwrap());

    drop(computer);
    world.end().await;
}

/// A picture of one dot.
const DOT: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

/// The agent gets a job whose words come with a picture.
async fn show(world: &World, person: &Person, agent: AgentId) -> ConversationId {
    let db = &world.t.db;
    let spaces = db.spaces(person.account).await.unwrap();
    let own = spaces
        .iter()
        .find(|s| s.kind == SpaceKind::Personal)
        .unwrap();
    let conversation = ConversationId::new();
    db.start_with(
        person.account,
        conversation,
        own.id,
        "La foto",
        Reach::Private,
        Some(agent),
    )
    .await
    .unwrap();
    let bytes = BASE64_STANDARD.decode(DOT).unwrap();
    let file = FileId::new();
    let part = FilePart {
        file,
        name: "image.png",
        total: bytes.len() as u64,
        from: 0,
        bytes: &bytes,
    };
    db.upload(person.account, conversation, part).await.unwrap();
    db.words(
        person.account,
        conversation,
        MessageId::new(),
        "Guarda la foto",
        &[file],
        false,
    )
    .await
    .unwrap();
    conversation
}

/// The bodies of the model calls made with `account`'s sign-in.
async fn bodies(world: &World, account: &str) -> Vec<String> {
    let seen = world.stand_in(serde_json::json!({})).await;
    let calls = seen["calls"].as_array().unwrap().iter();
    calls
        .filter(|c| c["account"] == account)
        .map(|c| c["body"].as_str().unwrap().to_owned())
        .collect()
}

/// An agent of the person whose jobs go through `chain`, each place a model as the choices page offers it.
async fn chosen(world: &World, person: &Person, chain: &[&Value]) -> AgentId {
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent = world
        .t
        .db
        .add_agent(person.account, "Elia", Some(&look), None)
        .await
        .unwrap();
    let picks: Vec<&Value> = chain.iter().map(|model| &model["pick"]).collect();
    let path = format!("/api/models/choices?agent={}", agent.0);
    let chains = if picks.is_empty() {
        serde_json::json!({})
    } else {
        serde_json::json!({ "complex": picks })
    };
    let body = serde_json::json!({ "profile": "balanced", "chains": chains });
    let (status, said) = world.api(&person.session, "PUT", &path, Some(body)).await;
    assert_eq!(status, 200, "{said}");
    agent
}

/// The row of the jobs of an agent on the choices page.
async fn jobs_of(world: &World, person: &Person, agent: AgentId) -> (Value, Vec<Value>) {
    let path = format!("/api/models/choices?agent={}", agent.0);
    let (status, said) = world.api(&person.session, "GET", &path, None).await;
    assert_eq!(status, 200, "{said}");
    let rows = said["rows"].as_array().unwrap();
    let row = rows.iter().find(|row| row["kind"] == "complex").unwrap();
    (row.clone(), said["offered"].as_array().unwrap().clone())
}

/// A picture and a model that cannot see: the choices say it and name one that can; with that one the real omp sends
/// the picture. A reserve or a first choice that cannot see gets what omp makes of it, and the conversation says so.
#[tokio::test(flavor = "multi_thread")]
async fn a_picture_reaches_a_model_that_sees_and_one_that_cannot_is_said() {
    let Some(omp) = std::env::var_os("VERA_OMP").map(PathBuf::from) else {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try omp through the server"
        );
        eprintln!("skipped: VERA_OMP does not name the pinned omp");
        return;
    };
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sarakey", "deepseek").await;
    let _computer = Computer::new(&world, &sara, &omp).await;

    // The choices say what each model takes, as omp's catalogue has it.
    let none = chosen(&world, &sara, &[]).await;
    let (_, offered) = jobs_of(&world, &sara, none).await;
    let blind = offered
        .iter()
        .find(|m| m["provider"] == "deepseek" && m["images"] == false)
        .unwrap_or_else(|| panic!("{offered:#?}"));
    let agent = chosen(&world, &sara, &[blind]).await;
    let (row, _) = jobs_of(&world, &sara, agent).await;
    assert_eq!(row["unseeing"]["model"]["pick"], blind["pick"], "{row:#}");
    let instead = &row["unseeing"]["instead"];
    assert_eq!(instead["model"]["images"], true, "{row:#}");
    assert_eq!(instead["model"]["provider"], "anthropic", "{row:#}");
    let seeing = instead["model"].clone();

    // The one press: the chain the server gave, and the picture goes to that model.
    let path = format!("/api/models/choices?agent={}", agent.0);
    let body =
        serde_json::json!({ "profile": "balanced", "chains": { "complex": instead["chain"] } });
    let (status, said) = world.api(&sara.session, "PUT", &path, Some(body)).await;
    assert_eq!(status, 200, "{said}");
    let conversation = show(&world, &sara, agent).await;
    let events = until(&world, &sara, conversation, turned).await;
    answered(&events, "sara");
    let sent = bodies(&world, "sara").await;
    assert!(
        sent.iter().any(|body| body.contains("\"type\":\"image\"")),
        "{sent:#?}"
    );
    assert!(bodies(&world, "sarakey").await.is_empty());

    // A model that cannot see, with one in its chain that can: omp has that one describe the picture.
    let agent = chosen(&world, &sara, &[blind, &seeing]).await;
    let conversation = show(&world, &sara, agent).await;
    let events = until(&world, &sara, conversation, turned).await;
    answered(&events, "sarakey");
    let sent = bodies(&world, "sarakey").await;
    assert!(
        sent.iter()
            .any(|body| body.contains("<image") && body.contains("hello from sara")),
        "{sent:#?}"
    );
    assert!(
        !sent.iter().any(|body| body.contains("image_url")),
        "{sent:#?}"
    );

    // The reserve takes over and cannot see: one line says both.
    world
        .set(serde_json::json!({ "failing": { "sara": { "status": 503 } } }))
        .await;
    let agent = chosen(&world, &sara, &[&seeing, blind]).await;
    let before = bodies(&world, "sarakey").await.len();
    let conversation = show(&world, &sara, agent).await;
    let events = until(&world, &sara, conversation, turned).await;
    answered(&events, "sarakey");
    assert!(
        events.iter().any(|e| matches!(
            e,
            What::Notice {
                notice: Notice::FellBack { unseeing: true, .. }
            }
        )),
        "{events:#?}"
    );
    let sent = bodies(&world, "sarakey").await.split_off(before);
    assert!(sent.iter().any(|body| body.contains("<image")), "{sent:#?}");
    assert!(
        !sent.iter().any(|body| body.contains("image_url")),
        "{sent:#?}"
    );

    world.end().await;
}

/// The one press keeps a chain that is then the person's own: it spends nothing they did not choose, today or after
/// their yes to what is paid by use is taken back, and it drops none of their places.
#[tokio::test(flavor = "multi_thread")]
async fn the_chain_of_the_press_keeps_what_was_chosen_and_spends_nothing_else() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    // A plan with no model that takes pictures, before one that sees, and two keys.
    world.connect(&sara, "saradevin", "devin").await;
    world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sarakey", "deepseek").await;
    world.connect(&sara, "sarapaid", "openai").await;
    let yes = async |on: bool| {
        let body = serde_json::json!({ "on": on });
        let (status, said) = world
            .api(&sara.session, "PUT", "/api/models/choices/paid", Some(body))
            .await;
        assert_eq!(status, 200, "{said}");
    };
    let paid = |row: &Value| {
        let chain = row["chain"].as_array().unwrap();
        chain.iter().filter(|m| m["by_use"] == true).count()
    };
    let keep = async |agent: AgentId, chain: &Value| {
        let path = format!("/api/models/choices?agent={}", agent.0);
        let body = serde_json::json!({ "profile": "balanced", "chains": { "complex": chain } });
        let (status, said) = world.api(&sara.session, "PUT", &path, Some(body)).await;
        assert_eq!(status, 200, "{said}");
    };

    // With the yes on, what the profile takes has keys in it: the press keeps none of them.
    yes(true).await;
    let agent = chosen(&world, &sara, &[]).await;
    let (row, offered) = jobs_of(&world, &sara, agent).await;
    assert!(paid(&row) > 0, "{row:#}");
    let instead = &row["unseeing"]["instead"];
    assert_eq!(instead["model"]["by_use"], false, "{row:#}");
    keep(agent, &instead["chain"]).await;
    yes(false).await;
    let (row, _) = jobs_of(&world, &sara, agent).await;
    assert_eq!(paid(&row), 0, "{row:#}");

    // A place chosen by hand stays, also while its account cannot answer.
    let of = |provider: &str, images: bool| {
        offered
            .iter()
            .find(|m| m["provider"] == provider && m["images"] == images)
            .unwrap_or_else(|| panic!("{provider}: {offered:#?}"))
    };
    let (blind, dear) = (of("deepseek", false), of("openai", true));
    let agent = chosen(&world, &sara, &[blind, dear]).await;
    sqlx::raw_sql("update provider_account set ends_at = now() where provider = 'openai'")
        .execute(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap();
    let (row, _) = jobs_of(&world, &sara, agent).await;
    let chain = row["unseeing"]["instead"]["chain"].as_array().unwrap();
    assert_eq!(
        row["unseeing"]["instead"]["model"]["by_use"], false,
        "{row:#}"
    );
    assert_eq!(
        chain[1..],
        [blind["pick"].clone(), dear["pick"].clone()],
        "{row:#}"
    );

    world.end().await;
}
