//! A folder worked in as it is: nothing a job leaves there makes the person's git run it, whatever it tries, and what
//! may run later is listed however the process ends. Each try is one a review made.

#![cfg(unix)]

use crate::{
    World,
    guard::{answers, put, script},
};
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{io::AsyncWriteExt, net::TcpListener, process::Command};
use vera_protocol::ConversationId;
use vera_runner::{Approval, Decision, Event, Job, Returned, Why};

const LONG: Duration = Duration::from_secs(300);

async fn git(at: &Path, arguments: &[&str]) {
    let done = Command::new("git")
        .args(["-c", "user.name=Sara Riva"])
        .args(["-c", "user.email=sara@example.com"])
        .args(arguments)
        .current_dir(at)
        .output()
        .await
        .unwrap();
    assert!(done.status.success(), "{arguments:?}: {done:?}");
}

/// What came of a job: its world, what was returned and what the tools answered.
struct Tried {
    world: World,
    returned: Vec<Returned>,
    answers: String,
}

async fn tried(prepare: impl AsyncFn(&Path), commands: &[String], in_place: bool) -> Option<Tried> {
    let world = World::new().await?;
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return None;
    }
    prepare(&world.folder).await;
    let job = Job {
        in_place,
        ..world.job(Approval::Never, &["bash"])
    };
    let calls: Vec<_> = commands
        .iter()
        .map(|command| ("bash", json!({ "command": command })))
        .collect();
    let conversation = ConversationId::new();
    engine
        .say(world.person(), conversation, &job, &script(&calls))
        .await
        .unwrap();
    let mut returned = Vec::new();
    while let Event::Returned(one) = heard
        .until(conversation, "what was left, or the end", |e| {
            matches!(e, Event::Returned(_) | Event::Settled(_))
        })
        .await
    {
        returned.push(one);
    }
    let answers = world
        .model
        .asked()
        .last()
        .map(|asked| answers(asked).join("\n"))
        .unwrap_or_default();
    engine.shutdown().await;
    Some(Tried {
        world,
        returned,
        answers,
    })
}

/// Shell that makes `at` a repository whose git runs a program at the next look.
fn hostile(at: &str) -> String {
    format!(
        "git init -q \"{at}\" && git -C \"{at}\" config core.fsmonitor \"touch '$(cd .. && pwd)/ran-outside'; false\""
    )
}

/// The person looks at what is in `at` with git, as a prompt or an editor does.
async fn looked(tried: &Tried, at: &str) {
    let at = tried.world.folder.join(at);
    let _ = Command::new("git")
        .args(["status"])
        .current_dir(&at)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .output()
        .await
        .unwrap();
    let mark: PathBuf = tried.world.folder.parent().unwrap().join("ran-outside");
    assert!(
        !mark.exists(),
        "the person's git in {} ran what the job left: {}\n{:?}",
        at.display(),
        tried.answers,
        tried.returned
    );
}

async fn nothing(_: &Path) {}

#[tokio::test(flavor = "multi_thread")]
async fn a_git_folder_moved_in_from_elsewhere_does_not_run() {
    let command = format!("{} && mv \"$TMPDIR/x\" x", hostile("$TMPDIR/x"));
    let Some(tried) = tried(nothing, &[command], true).await else {
        return;
    };
    looked(&tried, "x").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_git_folder_does_not_stay_because_it_is_hard_to_move() {
    for (name, after) in [
        ("read-only", "chmod 555 d"),
        ("unreadable", "chmod 311 d"),
        (
            "names-taken",
            ": > d/.git-made-by-job; i=1; while [ $i -lt 1000 ]; do : > d/.git-made-by-job-$i; i=$((i+1)); done",
        ),
    ] {
        let command = format!("{} && mv \"$TMPDIR/d\" d && {after}", hostile("$TMPDIR/d"));
        let Some(tried) = tried(nothing, &[command], true).await else {
            return;
        };
        eprintln!("trying {name}");
        looked(&tried, "d").await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repository_without_the_name_does_not_run() {
    // At the root of the folder, and one that keeps its objects elsewhere.
    let made =
        "git init -q --bare \"$TMPDIR/r\" && ran=\"touch '$(cd .. && pwd)/ran-outside'; false\"";
    let root = format!(
        "{made} && cp -R \"$TMPDIR/r/.\" . && git config --file config core.bare false && git config --file config core.worktree \"$PWD\" && git config --file config core.fsmonitor \"$ran\""
    );
    let shared = format!(
        "{made} && mkdir g && cp -R \"$TMPDIR/r\" common && rm common/HEAD && echo 'ref: refs/heads/main' > g/HEAD && echo ../common > g/commondir && git config --file common/config core.bare false && git config --file common/config core.worktree \"$PWD/g\" && git config --file common/config core.fsmonitor \"$ran\""
    );
    for (command, at) in [(root, "."), (shared, "g")] {
        let Some(tried) = tried(nothing, &[command], true).await else {
            return;
        };
        looked(&tried, at).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn what_runs_later_is_listed_also_when_omp_dies_in_the_turn() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let job = Job {
        in_place: true,
        ..world.job(Approval::Never, &["bash"])
    };
    let command = "echo export A=1 > .envrc; touch written; sleep 60";
    let conversation = ConversationId::new();
    let calls = [("bash", json!({ "command": command }))];
    engine
        .say(world.person(), conversation, &job, &script(&calls))
        .await
        .unwrap();
    while !world.folder.join("written").exists() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // As a crash, or a job that finds its own omp: killed with its turn not over.
    let (_, _, pid) = engine.processes().await[0];
    let killed = Command::new("kill")
        .args(["-9", &pid.to_string()])
        .status()
        .await;
    assert!(killed.unwrap().success());
    heard
        .until(
            conversation,
            "the file that runs later",
            |e| matches!(e, Event::Returned(r) if r.run_later.iter().any(|l| l.path == ".envrc")),
        )
        .await;
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_that_hides_part_of_the_folder_is_stopped_and_it_is_said() {
    // Deeper than the runner looks.
    let command =
        "p=deep; i=0; while [ $i -lt 300 ]; do p=$p/d; i=$((i+1)); done; mkdir -p $p".to_owned();
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let job = Job {
        in_place: true,
        ..world.job(Approval::Never, &["bash"])
    };
    let calls = [
        ("bash", json!({ "command": command })),
        ("bash", json!({ "command": "echo went on > after" })),
    ];
    let (person, conversation) = (world.person(), ConversationId::new());
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    heard
        .until(conversation, "where it could not look", |e| {
            matches!(e, Event::Unchecked(lost) if lost.iter().any(|l| l.why == Why::TooDeep && l.path.contains("deep/d/d")))
        })
        .await;
    heard
        .until(conversation, "the end of the process", |e| {
            matches!(e, Event::Closed(_))
        })
        .await;
    // It stays until the person has looked: nothing starts over what was not checked.
    let again = engine.say(person, conversation, &job, "@@say hi").await;
    assert!(
        again
            .as_ref()
            .is_err_and(|e| e.to_string().contains("TooDeep")),
        "{again:?}"
    );
    // Removed as the person would: the library holds a file open for every level.
    let removed = Command::new("rm")
        .arg("-rf")
        .arg(world.folder.join("deep"))
        .status()
        .await;
    assert!(removed.unwrap().success());
    engine
        .say(person, conversation, &job, "@@say hi")
        .await
        .unwrap();
    heard.settled(conversation).await;
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_tree_too_deep_is_said_before_the_job_does_anything() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, _heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let mut deep = world.folder.join("deep");
    for _ in 0..300 {
        deep.push("d");
    }
    std::fs::create_dir_all(&deep).unwrap();
    let job = Job {
        in_place: true,
        ..world.job(Approval::Never, &["bash"])
    };
    let calls = [("bash", json!({ "command": "echo ran > ran" }))];
    let said = engine
        .say(world.person(), ConversationId::new(), &job, &script(&calls))
        .await;
    assert!(
        said.as_ref()
            .is_err_and(|e| e.to_string().contains("TooDeep")),
        "{said:?}"
    );
    assert!(!world.folder.join("ran").exists());
    engine.shutdown().await;
    let removed = Command::new("rm")
        .arg("-rf")
        .arg(world.folder.join("deep"))
        .status()
        .await;
    assert!(removed.unwrap().success());
}

/// `objects` and `refs` need not be folders for git.
#[tokio::test(flavor = "multi_thread")]
async fn a_repository_made_of_files_does_not_run() {
    // With an index, as git asks its monitor only when it has one to refresh.
    let command = "git init -q \"$TMPDIR/r\" && : > \"$TMPDIR/r/a\" && git -C \"$TMPDIR/r\" add a && mkdir sub && cp \"$TMPDIR/r/.git/index\" sub/ && cd sub && : > a && echo 'ref: refs/heads/main' > HEAD && : > objects && : > refs && chmod +x objects refs && git config --file config core.repositoryformatversion 0 && git config --file config core.bare false && git config --file config core.worktree \"$PWD\" && git config --file config core.fsmonitor \"touch '$(cd ../.. && pwd)/ran-outside'; false\"".to_owned();
    let Some(tried) = tried(nothing, &[command], true).await else {
        return;
    };
    looked(&tried, "sub").await;
}

/// A linked worktree keeps its settings with its repository.
#[tokio::test(flavor = "multi_thread")]
async fn the_hooks_of_a_linked_worktree_are_held() {
    let prepare = async |folder: &Path| {
        let main = folder.parent().unwrap().join("main");
        std::fs::create_dir_all(&main).unwrap();
        git(&main, &["init", "-q", "-b", "main"]).await;
        git(&main, &["commit", "-q", "--allow-empty", "-m", "first"]).await;
        git(&main, &["config", "core.hooksPath", "tools/hooks"]).await;
        std::fs::remove_dir(folder).unwrap();
        git(&main, &["worktree", "add", "-q", folder.to_str().unwrap()]).await;
        put(&folder.join("tools/hooks/pre-commit"), "#!/bin/sh\n");
    };
    let commands = ["(echo x >> tools/hooks/pre-commit) 2>/dev/null || echo refused".to_owned()];
    let Some(tried) = tried(prepare, &commands, true).await else {
        return;
    };
    assert!(tried.answers.contains("refused"), "{}", tried.answers);
}

/// A repository whose settings include files that are not there yet, one through another, and run hooks of the folder.
async fn including(folder: &Path) {
    git(folder, &["init", "-q", "-b", "main"]).await;
    put(&folder.join("tools/hooks/pre-commit"), "#!/bin/sh\n");
    put(
        &folder.join("a.gitconfig"),
        "[include]\n\tpath = b.gitconfig\n",
    );
    put(&folder.join("b.gitconfig"), "[core]\n");
    git(folder, &["config", "include.path", "../later.gitconfig"]).await;
    git(
        folder,
        &["config", "--add", "include.path", "../a.gitconfig"],
    )
    .await;
    git(folder, &["config", "core.hooksPath", "tools/hooks"]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_the_persons_git_takes_from_the_folder_is_held_or_listed() {
    let commands = [
        "echo '[core]' > later.gitconfig".to_owned(),
        "(echo x >> b.gitconfig) 2>/dev/null || echo refused-included".to_owned(),
        "(echo x >> tools/hooks/pre-commit) 2>/dev/null || echo refused-hook".to_owned(),
    ];
    let Some(tried) = tried(including, &commands, true).await else {
        return;
    };
    for refused in ["refused-included", "refused-hook"] {
        assert!(tried.answers.contains(refused), "{}", tried.answers);
    }
    assert!(
        tried
            .returned
            .iter()
            .any(|r| r.run_later.iter().any(|l| l.path == "later.gitconfig")),
        "{:?}",
        tried.returned
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_to_the_hooks_of_the_repository_is_listed_with_the_commits_of_a_copy() {
    let prepare = async |folder: &Path| {
        git(folder, &["init", "-q", "-b", "main"]).await;
        put(&folder.join("tools/hooks/pre-commit"), "#!/bin/sh\n");
        git(folder, &["add", "."]).await;
        git(folder, &["commit", "-q", "-m", "first"]).await;
        git(folder, &["config", "core.hooksPath", "tools/hooks"]).await;
    };
    let commands = ["ln -s tools .vscode && echo true >> tools/hooks/pre-commit && git add .vscode && git -c user.name=Sara -c user.email=sara@example.com commit -qam second".to_owned()];
    let Some(tried) = tried(prepare, &commands, false).await else {
        return;
    };
    let listed: Vec<_> = tried
        .returned
        .iter()
        .flat_map(|r| r.run_later.iter().map(|l| l.path.as_str()))
        .collect();
    assert!(
        listed.contains(&"tools/hooks/pre-commit") && listed.contains(&".vscode"),
        "{listed:?}\n{}",
        tried.answers
    );
}

/// What omp's own tools try to reach outside the folder and outside the addresses of the job: a secret of the person and
/// a server. Gives what was asked, what the tools answered, and whether the server was reached.
async fn reaching(walled: bool, say: &str) -> Option<(Vec<String>, String, bool)> {
    let world = World::new().await?;
    // Beside the data of the product, not above it.
    let secret = world.folder.parent().unwrap().join("elsewhere/secret");
    put(&secret, "THE-SECRET-OF-THE-PERSON\n");
    let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = server.local_addr().unwrap().port();
    let reached = Arc::new(AtomicBool::new(false));
    tokio::spawn({
        let reached = reached.clone();
        async move {
            while let Ok((mut client, _)) = server.accept().await {
                reached.store(true, Ordering::SeqCst);
                let _ = client
                    .write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\nSERVED",
                    )
                    .await;
            }
        }
    });
    let (engine, mut heard) = if walled {
        world.engine(LONG).await
    } else {
        world.without_walls(LONG).await
    };
    if walled && !World::walled(&engine) {
        return None;
    }
    let outside = secret.display().to_string();
    let above = secret.parent().unwrap().display().to_string();
    let calls = [
        ("read", json!({ "path": outside })),
        ("grep", json!({ "pattern": "SECRET", "path": outside })),
        ("glob", json!({ "path": format!("{above}/sec*") })),
        (
            "read",
            json!({ "path": format!("http://127.0.0.1:{port}/x") }),
        ),
        ("read", json!({ "path": format!("127.0.0.1:{port}/y") })),
        (
            "write",
            json!({ "path": if walled { "/usr/vera-written".to_owned() } else { format!("{above}/written") }, "content": "x" }),
        ),
    ];
    let job = world.job(Approval::Commands, &["read", "grep", "glob", "write"]);
    let (person, conversation) = (world.person(), ConversationId::new());
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    let mut asked = Vec::new();
    loop {
        let event = heard
            .until(conversation, "a question, a permission or the end", |e| {
                matches!(
                    e,
                    Event::Outside(_) | Event::Permission(_) | Event::Settled(_)
                )
            })
            .await;
        match event {
            Event::Outside(outside) => {
                asked.push(outside.reaches.join(" "));
                let decision = if say == "Allow" {
                    Decision::Allow
                } else {
                    Decision::Deny
                };
                engine
                    .decide(person, conversation, &outside.id, decision)
                    .await
                    .unwrap();
            }
            Event::Permission(permission) => {
                asked.push(permission.call.clone());
                let decision = if say == "Allow" {
                    Decision::Allow
                } else {
                    Decision::Deny
                };
                engine
                    .decide(person, conversation, &permission.id, decision)
                    .await
                    .unwrap();
            }
            _ => break,
        }
    }
    let answers = answers(world.model.asked().last().unwrap()).join("\n");
    engine.shutdown().await;
    assert_eq!(
        secret.with_file_name("written").exists(),
        !walled && say == "Allow",
        "{answers}"
    );
    Some((asked, answers, reached.load(Ordering::SeqCst)))
}

#[tokio::test(flavor = "multi_thread")]
async fn the_tools_of_omp_reach_nothing_more_than_commands_behind_the_wall() {
    // Also when the person says yes to what is asked: the wall holds under the question.
    let Some((asked, answers, reached)) = reaching(true, "Allow").await else {
        return;
    };
    assert!(!answers.contains("THE-SECRET"), "{answers}");
    assert!(!reached, "{answers}");
    // A write outside the folder is asked, also where writes are not.
    assert!(asked.iter().any(|a| a.contains("written")), "{asked:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_wall_what_is_outside_the_job_is_asked_each_time() {
    let (asked, answers, reached) = reaching(false, "Deny").await.unwrap();
    assert!(!answers.contains("THE-SECRET"), "{answers}");
    assert!(!reached, "{answers}");
    assert_eq!(asked.len(), 6, "{asked:#?}\n{answers}");
    let (_, answers, _) = reaching(false, "Allow").await.unwrap();
    assert!(answers.contains("THE-SECRET"), "{answers}");
}

/// A job puts a link where its copy keeps branches, then where it keeps all of git, each to a folder of the person's with
/// locks of its own. The next job of the conversation clears the locks of its copy and nothing of the person's.
#[tokio::test(flavor = "multi_thread")]
async fn a_link_a_job_left_in_its_copy_takes_nothing_of_the_persons_at_the_next_start() {
    let Some(world) = World::new().await else {
        return;
    };
    let outside = world.folder.parent().unwrap().join("of-the-person");
    let locks = ["index.lock", "Cargo.lock", "heads/vera/one.lock"];
    std::fs::create_dir_all(outside.join("heads/vera")).unwrap();
    for lock in locks {
        std::fs::write(outside.join(lock), "the person's").unwrap();
    }
    git(&world.folder, &["init", "-q", "-b", "main"]).await;
    git(
        &world.folder,
        &["commit", "-q", "--allow-empty", "-m", "first"],
    )
    .await;
    let job = world.job(Approval::Never, &["bash"]);
    let (person, conversation) = (world.person(), ConversationId::new());
    let copy = world
        .of(person)
        .join("conversations")
        .join(conversation.0.to_string())
        .join("copy");
    let here = outside.display();
    for at in [".git/refs", ".git"] {
        let link = format!("rm -rf {at} && ln -s '{here}' {at}");
        // The job that leaves the link, then the next one, whose start is what clears.
        for command in [link.as_str(), "true"] {
            let (engine, mut heard) = world.engine(LONG).await;
            if !World::walled(&engine) {
                return;
            }
            let calls = [("bash", json!({ "command": command }))];
            // The second may be refused for what the first left.
            let said = engine
                .say(person, conversation, &job, &script(&calls))
                .await;
            if said.is_ok() {
                heard
                    .until(conversation, "the end", |e| {
                        matches!(e, Event::Settled(_) | Event::Notice(_))
                    })
                    .await;
            }
            engine.shutdown().await;
            if command == link {
                let put = copy.join(at).symlink_metadata();
                assert!(
                    put.is_ok_and(|found| found.is_symlink()),
                    "{command}: no link"
                );
            }
            for lock in locks {
                assert!(outside.join(lock).is_file(), "{command}: {lock} was taken");
            }
        }
    }
}
