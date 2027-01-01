//! The real omp in the wall, answering with a person's plan through the server. `VERA_OMP` names the omp of the pinned
//! version: without it this does nothing, except in `ci`, where it fails.

use crate::world::World;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::time;
use vera_protocol::ConversationId;
use vera_runner::{Approval, Config, Engine, Event, Job, Walls, model_listing};

/// The runner's program, which is the helper of the wall on Linux: built beside the server's.
fn helper() -> PathBuf {
    let runner = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-runner");
    assert!(
        !cfg!(target_os = "linux") || runner.is_file(),
        "no {}: build the workspace first",
        runner.display()
    );
    runner
}

fn holds(folder: &Path, words: &[&str]) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let Ok(entries) = std::fs::read_dir(folder) else {
        return found;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        match entry.file_type() {
            Ok(kind) if kind.is_dir() => found.extend(holds(&path, words)),
            Ok(kind) if kind.is_file() => {
                let bytes = std::fs::read(&path).unwrap_or_default();
                let has = |word: &&str| bytes.windows(word.len()).any(|w| w == word.as_bytes());
                if words.iter().any(has) {
                    found.push(path);
                }
            }
            _ => {}
        }
    }
    found
}

#[tokio::test(flavor = "multi_thread")]
async fn a_real_omp_in_the_wall_answers_with_the_persons_plan_and_holds_no_key_to_it() {
    let Some(omp) = std::env::var_os("VERA_OMP") else {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try omp through the server"
        );
        eprintln!("skipped: VERA_OMP does not name the pinned omp");
        return;
    };
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let model = world.model(&sara, &account, "haiku").await;

    // What the runner does: a token from the server, and the models of the job from it.
    let given = world.token(&sara).await;
    let token = given["token"].as_str().unwrap();
    let server = format!("http://{}", world.server.address);
    let models = model_listing(&server, &given.to_string()).unwrap().unwrap();

    let root = std::env::temp_dir().join(format!("vera-models-job-{}", uuid::Uuid::new_v4()));
    let (data, folder) = (root.join("data"), root.join("project"));
    std::fs::create_dir_all(&data).unwrap();
    std::fs::create_dir_all(&folder).unwrap();
    let (data, folder) = (data.canonicalize().unwrap(), folder.canonicalize().unwrap());
    let (engine, mut happened) = Engine::start(Config {
        omp: omp.into(),
        data: data.clone(),
        idle: Duration::from_secs(120),
        walls: Walls::System {
            helper: helper(),
            reads: Vec::new(),
        },
    })
    .await
    .unwrap();
    if std::env::var_os("VERA_REQUIRE_WALL").is_some() {
        assert!(engine.missing().is_none(), "{:?}", engine.missing());
    }
    let job = Job {
        folder,
        settings: None,
        models: Some(models),
        model: Some(model.clone()),
        tools: vec!["read".into()],
        reach: Vec::new(),
        branch: None,
        in_place: false,
        approval: Approval::Always,
    };
    let conversation = ConversationId::new();
    engine
        .say(sara.account, conversation, &job, "Say hello")
        .await
        .unwrap();
    let mut said = Vec::new();
    loop {
        let next = time::timeout(Duration::from_secs(120), happened.recv());
        match next.await.expect("no end of the turn").unwrap().event {
            Event::Settled(turn) => {
                assert_eq!(turn.model.as_deref(), Some(model.as_str()), "{said:?}");
                break;
            }
            event => said.push(event),
        }
    }
    assert!(
        said.contains(&Event::Said("hello from sara".into())),
        "{said:?}"
    );
    let bearer = world.bearers().await.pop().unwrap();

    // The person's access is nowhere on the runner's computer. Its token is only in what the runner itself
    // remembers of the job, which the wall keeps from the session.
    assert_eq!(holds(&data, &[&bearer]), Vec::<PathBuf>::new());
    let holding = holds(&data, &[token]);
    assert!(
        holding.iter().all(|file| file.ends_with("journal.json")),
        "{holding:?}"
    );
    // Taken back, the job asks nothing more.
    let calls = world.bearers().await.len();
    let path = format!("/api/models/tokens/{}", given["id"].as_str().unwrap());
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    engine
        .say(sara.account, conversation, &job, "Say hello again")
        .await
        .unwrap();
    loop {
        let next = time::timeout(Duration::from_secs(120), happened.recv());
        if let Event::Settled(_) = next.await.expect("no end of the turn").unwrap().event {
            break;
        }
    }
    assert_eq!(world.bearers().await.len(), calls);
    engine.shutdown().await;
    let _ = std::fs::remove_dir_all(&root);
    world.end().await;
}
