//! What a job changed: seen by its person, commented and changed again, brought into their project and published.

use crate::{
    fresh::Fresh,
    kit::Server,
    model::Model,
    stage::{Computer, Folder, Screen, Shown, omp, until, with_agent},
};
use serde_json::json;
use std::{
    path::Path,
    process::Command,
    time::{Duration, Instant},
};
use vera_domain::conversation::Did;
use vera_protocol::{Ask, ConversationId, Decision, FileState, Grounds, LineKind, Notice, Review};

fn call(tool: &str, arguments: serde_json::Value) -> String {
    format!("@@{tool} {arguments}")
}

fn bash(command: &str) -> String {
    call("bash", json!({ "command": command, "i": "Working" }))
}

fn write(path: &str, content: &str) -> String {
    call(
        "write",
        json!({ "path": path, "content": content, "i": "Working" }),
    )
}

fn git(at: &Path, arguments: &[&str]) -> String {
    let out = Command::new("git")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .args(["-C", at.to_str().unwrap()])
        .args([
            "-c",
            "user.name=Sara Riva",
            "-c",
            "user.email=sara@example.com",
        ])
        .args(arguments)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {arguments:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// A project of Studio Nord, with a check that fails until the booking hour is read in Rome.
fn project(at: &Path) {
    git(at, &["init", "-q", "-b", "main"]);
    std::fs::write(
        at.join("prenota.sh"),
        "#!/bin/sh\n# legge l'ora\nora=$1\necho \"$ora UTC\"\n",
    )
    .unwrap();
    std::fs::write(at.join("check.sh"), "grep -q Rome prenota.sh\n").unwrap();
    git(at, &["add", "."]);
    git(at, &["commit", "-q", "-m", "first"]);
}

/// The last turn of a conversation ends and its list of changes is here, as the server holds it.
async fn reviewed(
    screen: &Screen,
    talk: ConversationId,
    what: &str,
    holds: impl Fn(&Review) -> bool,
) -> Review {
    let end = Instant::now() + crate::stage::PATIENCE;
    loop {
        let found = screen.app.review(talk).await.unwrap();
        if let Some(review) = found.as_ref().and_then(|f| f.review.clone())
            && holds(&review)
        {
            return review;
        }
        assert!(
            Instant::now() < end,
            "never: {what}\n{found:#?}\n{:#?}",
            screen.shown(talk)
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// Says yes to every command until the conversation has had `turns` of them: with no model to judge a command, auto and
/// yolo ask.
async fn allowed(screen: &Screen, talk: ConversationId, turns: usize) {
    let end = Instant::now() + crate::stage::PATIENCE;
    let mut said = Vec::new();
    loop {
        let shown = screen.shown(talk);
        if shown.turns() == turns {
            return;
        }
        for request in shown.waiting() {
            if !said.contains(&request) {
                screen
                    .app
                    .decide(talk, request, Decision::Allow)
                    .await
                    .unwrap();
                said.push(request);
            }
        }
        assert!(Instant::now() < end, "never {turns} turns\n{shown:#?}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

fn notice(shown: &Shown, is: impl Fn(&Notice) -> bool) -> bool {
    shown
        .work
        .iter()
        .any(|w| matches!(&w.did, Did::Notice { notice } if is(notice)))
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_is_seen_commented_brought_into_the_project_and_published() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    // In auto, and judged by nobody: only what leaves is asked.
    let mode = vera_protocol::Permissions {
        mode: vera_protocol::Mode::Yolo,
    };
    t.db.set_permission_defaults(luca, &mode).await.unwrap();
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.tools = "read,glob,grep,edit,write,bash,ask,task,wait,describe_changes,answer_comment,open_pull_request";
    project(&computer.folder.0);
    let remote = Folder::new("remote");
    git(&remote.0, &["init", "-q", "--bare"]);
    git(
        &computer.folder.0,
        &["remote", "add", "origin", remote.0.to_str().unwrap()],
    );
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let talk = desk.start(agent).await;

    // The agent changes the project: a file, a new one, one it does not commit, its description and a check.
    let description = json!({
        "summary": "L'orario della visita ora è quello di Roma.",
        "parts": [{ "title": "Orario", "why": "Le 15 venivano salvate come 14.", "files": ["prenota.sh"] }],
    });
    let work = [
        write(
            "prenota.sh",
            "#!/bin/sh\n# legge l'ora\nora=$1\necho \"$ora Europe/Rome\"\n",
        ),
        write("note.txt", "Chiedere a Luca Ferri.\n"),
        bash("sh check.sh"),
        // The identity is said here: a computer may have none of its own.
        bash("git add prenota.sh && git -c user.name='Sara Riva' -c user.email=sara@example.com commit -q -m orario"),
        call("describe_changes", description),
        "@@say fatto".into(),
    ]
    .join("\n");
    desk.app.say(talk, work, None).await.unwrap();
    allowed(&desk, talk, 1).await;
    let review = reviewed(&desk, talk, "the changes", |r| r.described.is_some()).await;
    let files: Vec<_> = review
        .files
        .iter()
        .map(|f| (f.path.as_str(), f.state, f.added, f.removed))
        .collect();
    assert_eq!(
        files,
        [("prenota.sh", FileState::Changed, Some(1), Some(1)),]
    );
    // What no commit holds is apart, and not part of what is brought in.
    let unsaved: Vec<_> = review
        .unsaved
        .iter()
        .map(|f| (f.path.as_str(), f.state, f.added))
        .collect();
    assert_eq!(unsaved, [("note.txt", FileState::Added, Some(1))]);
    let described = review.described.as_ref().unwrap();
    assert_eq!(described.parts[0].files, ["prenota.sh"]);
    let branch = review.branch.clone().unwrap();
    assert_eq!(
        (branch.commits, branch.ahead, branch.into.as_deref()),
        (1, 1, Some("main"))
    );
    let shown = desk.shown(talk);
    assert!(
        shown.work.iter().any(|w| matches!(
            w.did,
            Did::Changed {
                files: 2,
                added: 2,
                removed: 1
            }
        )),
        "{shown:#?}"
    );
    // The check's outcome is its step's.
    assert!(shown.work.iter().any(|w| matches!(
        &w.did,
        Did::Step { input, result: Some(result), .. } if input.contains("check.sh") && result.ok
    )));

    // A file is looked at: the difference comes from the computer.
    let diff = desk
        .app
        .review_file(talk, "prenota.sh".into(), false, false)
        .await
        .unwrap()
        .expect("the computer is on");
    let lines: Vec<_> = diff.hunks[0]
        .lines
        .iter()
        .filter(|l| l.kind != LineKind::Same)
        .map(|l| (l.kind, l.text.as_str()))
        .collect();
    assert_eq!(
        lines,
        [
            (LineKind::Removed, "echo \"$ora UTC\""),
            (LineKind::Added, "echo \"$ora Europe/Rome\""),
        ]
    );
    assert!(
        desk.app
            .review_file(talk, "check.sh".into(), false, false)
            .await
            .unwrap()
            .is_none(),
        "a file that was not changed is not read"
    );

    // A comment on the line: the agent changes it again and answers under it.
    let comment = "prenota.sh:4 [#a1b2]\n> echo \"$ora Europe/Rome\"\nScrivi anche il paese.";
    let again = [
        comment.to_owned(),
        write(
            "prenota.sh",
            "#!/bin/sh\n# legge l'ora\nora=$1\necho \"$ora Europe/Rome, Italia\"\n",
        ),
        bash("git -c user.name='Sara Riva' -c user.email=sara@example.com commit -q -am paese"),
        call(
            "answer_comment",
            json!({ "id": "a1b2", "answer": "Aggiunto il paese." }),
        ),
        "@@say aggiornato".into(),
    ]
    .join("\n");
    desk.app.say(talk, again, None).await.unwrap();
    allowed(&desk, talk, 2).await;
    desk.until(talk, "the comment answered", |s| {
        s.work.iter().any(|w| {
            matches!(
                &w.did,
                Did::Step { tool, input, .. } if tool == "answer_comment" && input.contains("a1b2")
            )
        })
    })
    .await;
    let review = reviewed(&desk, talk, "two commits", |r| {
        r.branch.as_ref().is_some_and(|b| b.commits == 2)
    })
    .await;
    let seen = review.branch.clone().unwrap();
    // The difference of before is not shown for the one of now.
    let diff = desk
        .app
        .review_file(talk, "prenota.sh".into(), true, false)
        .await
        .unwrap()
        .unwrap();
    assert!(
        diff.hunks[0]
            .lines
            .iter()
            .any(|l| l.text.ends_with("Italia\""))
    );
    // The two commits change the same line: they go as one, which the list shows whole.
    assert_eq!((seen.ahead, seen.squashed), (1, true));

    // Brought into the project: the person's branch holds the commits.
    desk.app
        .merge(talk, seen.commit.unwrap(), "main".into())
        .await
        .unwrap();
    desk.until(talk, "merged", |s| {
        notice(
            s,
            |n| matches!(n, Notice::Merged { into, .. } if into == "main"),
        )
    })
    .await;
    assert!(
        std::fs::read_to_string(computer.folder.0.join("prenota.sh"))
            .unwrap()
            .contains("Italia")
    );
    reviewed(&desk, talk, "nothing left to bring in", |r| {
        r.branch.as_ref().is_some_and(|b| b.ahead == 0)
    })
    .await;

    // Published only after a yes, though the conversation is in yolo.
    let publish = [
        call(
            "open_pull_request",
            json!({ "title": "Orario di Roma", "body": "Le visite si salvano con l'ora di Roma." }),
        ),
        "@@say pubblicato".into(),
    ]
    .join("\n");
    desk.app.say(talk, publish, None).await.unwrap();
    desk.until(talk, "asked before publishing", |s| !s.waiting().is_empty())
        .await;
    assert_eq!(git(&remote.0, &["for-each-ref"]), "");
    let shown = desk.shown(talk);
    let request = shown.waiting()[0];
    assert!(shown.work.iter().any(|w| matches!(
        &w.did,
        Did::Request { ask: Ask::Permission { input, .. }, .. } if input.contains("Orario di Roma")
    )));
    // The card says where it goes.
    assert!(shown.work.iter().any(|w| matches!(
        &w.did,
        Did::Request { ask: Ask::Permission { why: Some(Grounds::Publishes(to)), .. }, .. }
            if to.address == remote.0.display().to_string()
                && to.repository.is_none()
                && !to.messages.is_empty()
    )));
    desk.app
        .decide(talk, request, Decision::Allow)
        .await
        .unwrap();
    desk.until(talk, "published", |s| {
        notice(s, |n| matches!(n, Notice::Published { .. })) && s.turns() == 3
    })
    .await;
    let pushed = git(&remote.0, &["for-each-ref", "--format=%(refname)"]);
    assert!(pushed.starts_with("refs/heads/vera/"), "{pushed}");

    // With the computer off, the list is what was last known, and no file is read.
    computer.stop();
    until(
        "the computer off",
        || desk.team.lock().unwrap().computers.iter().all(|c| !c.on),
        || desk.team.lock().unwrap().clone(),
    )
    .await;
    let known = desk.app.review(talk).await.unwrap().unwrap();
    assert!(known.review.is_some() && known.at.is_some());
    // Nothing of a file stays on the server past its minute.
    tokio::time::sleep(Duration::from_secs(70)).await;
    assert!(
        desk.app
            .review_file(talk, "prenota.sh".into(), false, false)
            .await
            .unwrap()
            .is_none()
    );
    drop(computer);
    t.end().await;
}
