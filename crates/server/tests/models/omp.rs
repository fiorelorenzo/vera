//! The real omp in the wall, on a computer of each of two people, answering with their own plans through the server.
//! `VERA_OMP` names the omp of the pinned version: without it this does nothing, except in `ci`, where it fails. It
//! runs the `vera-runner` built beside `vera-server`: `cargo test --workspace` builds both.

use crate::world::{Person, World};
use sqlx::ConnectOptions;
use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use tokio::time;
use vera_protocol::{
    Colour, ComputerId, ConversationId, Ending, Eyes, Look, Mark, MessageId, Notice, Reach, Shape,
    SpaceKind, What,
};

const PATIENCE: Duration = Duration::from_secs(60);

/// A computer of a person, with its runner.
struct Computer {
    id: ComputerId,
    root: PathBuf,
    runner: Child,
}

impl Computer {
    async fn new(world: &World, person: &Person, omp: &Path) -> Self {
        let program = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-runner");
        assert!(
            program.is_file(),
            "no {}: build the workspace first",
            program.display()
        );
        let (id, token) = world
            .t
            .db
            .add_computer(person.account, "Portatile")
            .await
            .unwrap();
        let root = std::env::temp_dir().join(format!("vera-models-job-{}", uuid::Uuid::new_v4()));
        let (data, folder) = (root.join("data"), root.join("project"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&folder).unwrap();
        let (data, folder) = (data.canonicalize().unwrap(), folder.canonicalize().unwrap());
        let mut runner = Command::new(program)
            .arg("run")
            .args(["--omp".as_ref(), omp.as_os_str()])
            .args(["--server", &format!("http://{}", world.server.address)])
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
        Self { id, root, runner }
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

/// The person starts a conversation with an agent of theirs and says `text` to it.
async fn say(world: &World, person: &Person, text: &str, model: Option<&str>) -> ConversationId {
    let db = &world.t.db;
    let look = Look {
        colour: Colour::Coral,
        shape: Shape::Circle,
        mark: Mark::Eyes(Eyes::Two),
    };
    let agent = db
        .add_agent(person.account, "Elia", &look, None)
        .await
        .unwrap();
    if let Some(model) = model {
        sqlx::query("update agent set model = $2 where id = $1")
            .bind(agent.0)
            .bind(model)
            .execute(&mut world.t.place.connect().await.unwrap())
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
    world.set(serde_json::json!({ "slowMs": 10_000 })).await;
    let started = Instant::now();
    let long = say(&world, &sara, "Tell me at length", Some(&chosen)).await;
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

    // A computer taken away has its tokens taken back at once.
    let tokens = || async {
        sqlx::query_scalar::<_, i64>("select count(*) from runner_token where computer_id = $1")
            .bind(saras.id.0)
            .fetch_one(&mut world.t.place.connect().await.unwrap())
            .await
            .unwrap()
    };
    assert!(tokens().await > 0);
    assert!(
        world
            .t
            .db
            .remove_computer(sara.account, saras.id)
            .await
            .unwrap()
    );
    assert_eq!(tokens().await, 0);
    drop((saras, lucas));
    world.end().await;
}
