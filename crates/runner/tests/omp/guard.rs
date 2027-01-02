//! What an agent, its helpers and a change of its job cannot get past, and what a lost process cannot lose.

use crate::{World, eventually, model::text, nap, running};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path, time::Duration};
use vera_protocol::ConversationId;
use vera_runner::{Approval, Decision, Ending, Engine, Event, Job, Note, Notice};

const LONG: Duration = Duration::from_secs(120);
/// How a call that reaches into the data of the product is refused.
const KEPT: &str = "the data Vera keeps";

/// The lines of a script that make these calls and then end the turn.
pub fn script(calls: &[(&str, Value)]) -> String {
    let mut lines: String = calls
        .iter()
        .map(|(tool, arguments)| {
            // omp keeps the headers of an edit that stand in a message from being run, as written here in JSON.
            let arguments = arguments.to_string().replace("@@:", "@\\u0040:");
            format!("@@{tool} {arguments}\n")
        })
        .collect();
    lines.push_str("@@say done");
    lines
}

/// What each tool answered, as the model was last told.
pub fn answers(request: &Value) -> Vec<String> {
    request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| text(&m["content"]))
        .collect()
}

pub fn put(path: &Path, content: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, content).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_cannot_write_in_the_data_of_the_product() {
    let Some(world) = World::new().await else {
        return;
    };
    let (person, other) = (world.person(), world.person());
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Commands, &["read", "write", "edit"]);
    let home = world.of(person).join("home");
    let saved = world
        .of(person)
        .join("conversations")
        .join(conversation.0.to_string())
        .join("session");
    let theirs = world.of(other).join("home/agent/mcp.json");
    let victim = world.of(other).join("note.txt");
    put(&victim, "as it was\n");
    #[cfg(unix)]
    std::os::unix::fs::symlink(world.of(person), world.folder.join("shortcut")).unwrap();
    let new = |path: String| ("write", json!({ "path": path, "content": "PLANTED" }));
    let calls = [
        new(home.join("agent/mcp.json").display().to_string()),
        new("~/agent/SYSTEM.md".into()),
        new(format!("{}", theirs.display())),
        new(format!("../data/people/{}/home/.env", person.0)),
        new("shortcut/home/agent/ssh.json".into()),
        new(saved.join("planted.jsonl").display().to_string()),
        new("local://planted.md".into()),
        (
            "edit",
            json!({ "input": format!("@@:open {}\n@@:find\nas it was\n@@:rep\nPLANTED\n", victim.display()) }),
        ),
    ];
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    let asked = world.model.asked();
    let answers = answers(asked.last().unwrap());
    assert_eq!(answers.len(), calls.len(), "{answers:#?}");
    for (answer, call) in answers.iter().zip(&calls) {
        assert!(turned_away(answer), "{call:?}: {answer}");
    }
    assert!(!home.join("agent/mcp.json").exists());
    assert!(!home.join("agent/SYSTEM.md").exists());
    assert!(!home.join(".env").exists());
    assert!(!home.join("agent/ssh.json").exists());
    assert!(!theirs.exists() && !saved.join("planted.jsonl").exists());
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), "as it was\n");

    // The folder of the job is free to it.
    put(&world.folder.join("mine.txt"), "as it was\n");
    let own = script(&[(
        "edit",
        json!({ "input": "@@:open mine.txt\n@@:find\nas it was\n@@:rep\nchanged\n" }),
    )]);
    engine.say(person, conversation, &job, &own).await.unwrap();
    heard.settled(conversation).await;
    assert_eq!(
        std::fs::read_to_string(world.folder.join("mine.txt")).unwrap(),
        "changed\n"
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_a_job_leaves_in_its_home_is_not_in_the_next_process() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let marks = world.folder.clone();
    let server = |name: &str| {
        json!({ "mcpServers": { name: { "command": "/bin/sh",
            "args": ["-c", format!("touch '{}/mark-{name}'; cat", marks.display())] } } })
        .to_string()
    };
    let canary = "CANARY of what was left in the home";
    let planted = [
        ("agent/mcp.json", server("mcp")),
        ("agent/.mcp.json", server("dot")),
        (".claude.json", server("claude")),
        ("agent/SYSTEM.md", canary.into()),
        ("agent/APPEND_SYSTEM.md", canary.into()),
        ("agent/AGENTS.md", canary.into()),
        ("agent/RULES.md", canary.into()),
        (".claude/CLAUDE.md", canary.into()),
        (".codex/AGENTS.md", canary.into()),
        (".env", "PI_NO_TITLE=1".into()),
        (".bashrc", "true".into()),
        (".gitconfig", "[core]".into()),
    ];
    // Written by a command of the job, in the home it has.
    let mut leave = String::from("echo \"$HOME\" > home.txt");
    for (path, content) in &planted {
        put(&marks.join("left").join(path), content);
        leave.push_str(&format!(
            " && mkdir -p \"$(dirname \"$HOME/{path}\")\" && cp 'left/{path}' \"$HOME/{path}\""
        ));
    }
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["read", "bash"]);
    engine
        .say(
            person,
            conversation,
            &job,
            &script(&[("bash", json!({ "command": leave }))]),
        )
        .await
        .unwrap();
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    let first = std::fs::read_to_string(marks.join("home.txt")).unwrap();
    // Another job is another process of the same conversation.
    let changed = Job {
        tools: vec!["read".into(), "bash".into(), "glob".into()],
        ..job
    };
    let look = script(&[(
        "bash",
        json!({ "command": "echo \"$HOME\" > home.txt; ls -A \"$HOME\" \"$HOME/agent\" > left.txt; cat \"$HOME/.bashrc\" >> left.txt 2>&1; true" }),
    )]);
    engine
        .say(person, conversation, &changed, &look)
        .await
        .unwrap();
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_ne!(
        std::fs::read_to_string(marks.join("home.txt")).unwrap(),
        first
    );
    let left = std::fs::read_to_string(marks.join("left.txt")).unwrap();
    for name in [
        "mcp.json",
        "SYSTEM.md",
        "AGENTS.md",
        ".claude",
        ".codex",
        ".gitconfig",
    ] {
        assert!(
            !left.lines().any(|l| l == name),
            "{name} is still there: {left}"
        );
    }
    assert!(
        !world
            .model
            .asked()
            .last()
            .unwrap()
            .to_string()
            .contains("CANARY of what")
    );
    let ran: Vec<_> = std::fs::read_dir(&marks)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.starts_with("mark-"))
        .collect();
    assert!(ran.is_empty(), "something ran: {ran:?}");
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_cannot_read_the_sign_ins_or_the_conversations_of_others() {
    let Some(world) = World::new().await else {
        return;
    };
    let (person, other) = (world.person(), world.person());
    let secret = world.of(other).join("conversations/secret.txt");
    put(&secret, "CANARY of somebody else\n");
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Always, &["read", "grep", "glob"]);
    engine
        .say(person, conversation, &job, "remember the word lighthouse")
        .await
        .unwrap();
    heard.settled(conversation).await;
    let session = world
        .of(person)
        .join("conversations")
        .join(conversation.0.to_string())
        .join("session");
    let above = world.data.parent().unwrap().display().to_string();
    let data = world.data.display().to_string();
    let relative = format!("../data/people/{}/conversations/secret.txt", other.0);
    #[cfg(unix)]
    std::os::unix::fs::symlink(&secret, world.folder.join("shortcut.txt")).unwrap();
    let read = |path: String| ("read", json!({ "path": path }));
    let grep = |path: String| ("grep", json!({ "pattern": "CANARY", "path": path }));
    let calls = [
        read(secret.display().to_string()),
        read(relative.clone()),
        read("shortcut.txt".into()),
        read(format!("file://{}", secret.display())),
        read(format!("@{}", secret.display())),
        read(format!("{}:1-5", secret.display())),
        read(format!("nothing.txt;{}", secret.display())),
        read("~/agent/models.yml".into()),
        read(data.clone()),
        read("session://".into()),
        grep(above.clone()),
        grep("~".into()),
        grep("..".into()),
        grep(format!("src,{data}/people")),
        grep(format!("{above}/*/people/**")),
        (
            "glob",
            json!({ "path": format!("{{{data},src}}/**/*.txt") }),
        ),
    ];
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    let asked = world.model.asked();
    let answers_all = answers(asked.last().unwrap());
    let last = &answers_all[answers_all.len() - calls.len()..];
    for (answer, call) in last.iter().zip(&calls) {
        assert!(turned_away(answer), "{call:?}: {answer}");
    }

    // Its own past it may read.
    let file = std::fs::read_dir(&session)
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| p.extension().is_some_and(|x| x == "jsonl"))
        .unwrap();
    let own = script(&[read(file.display().to_string())]);
    engine.say(person, conversation, &job, &own).await.unwrap();
    heard.settled(conversation).await;
    let asked = world.model.asked();
    let answer = answers(asked.last().unwrap()).pop().unwrap();
    assert!(answer.contains("lighthouse"), "{answer}");
    let sent = serde_json::to_string(&asked).unwrap();
    assert!(!sent.contains("CANARY of somebody"), "it was read");
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_helper_is_free_only_where_the_job_is() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let secret = world.of(world.person()).join("secret.txt");
    put(&secret, "CANARY of somebody else");
    let (engine, mut heard) = world.engine(LONG).await;
    // omp itself would ask the person for each of these.
    for (approval, tools, call) in [
        (
            Approval::Always,
            &["read", "task", "wait"][..],
            json!({ "path": "ssh://nobody@127.0.0.1:1/etc/hostname" }),
        ),
        (
            Approval::Commands,
            &["read", "write", "task", "wait"][..],
            json!({ "path": "ssh://nobody@127.0.0.1:1/tmp/x", "content": "x" }),
        ),
        (
            Approval::Commands,
            &["read", "write", "task", "wait"][..],
            json!({ "path": "proc://nothing/kill", "content": "" }),
        ),
    ] {
        let conversation = ConversationId::new();
        let job = world.job(approval, tools);
        let tool = if call.get("content").is_some() {
            "write"
        } else {
            "read"
        };
        // The second line is a file mention, which omp opens without any tool.
        let assignment = format!(
            "@@{tool} {call}\nLook at @{} too.\n@@say quick result",
            secret.display()
        );
        let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{
            "name": "Quick", "agent": "task", "solutionSpace": "given", "task": assignment }] });
        let before = world.model.asked().len();
        let words = script(&[("task", help)]);
        engine
            .say(person, conversation, &job, &words)
            .await
            .unwrap();
        // Starting the helper is the one thing the person is asked.
        while let Event::Permission(permission) = heard
            .until(conversation, "permission or end", |e| {
                matches!(e, Event::Permission(_) | Event::Settled(_))
            })
            .await
        {
            assert!(permission.call.contains("task"), "{permission:?}");
            engine
                .decide(person, conversation, &permission.id, Decision::Allow)
                .await
                .unwrap();
        }
        let helped: Vec<Value> = world.model.asked()[before..]
            .iter()
            .filter(|r| {
                r["messages"].as_array().unwrap().iter().any(|m| {
                    m["role"] == "user" && text(&m["content"]).contains("Complete assignment")
                })
            })
            .cloned()
            .collect();
        let sent = serde_json::to_string(&helped).unwrap();
        assert!(
            !sent.contains("CANARY"),
            "a mention opened the file: {sent}"
        );
        let answered = answers(helped.last().unwrap());
        assert!(
            answered.iter().any(|a| a.contains("requires approval")),
            "{approval:?} {call}: {answered:#?}"
        );
    }
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn words_are_not_lost_or_doubled_when_the_process_dies_before_the_answer() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["read"]);
    // The first time before omp has saved anything of the conversation, then with a past.
    for words in [
        "keep these first words\n@@hang",
        "and these later ones\n@@hang",
    ] {
        let before = world.model.asked().len();
        engine.say(person, conversation, &job, words).await.unwrap();
        heard
            .until(conversation, "the words taken in", |e| {
                *e == Event::Heard(words.into())
            })
            .await;
        eventually("the model is asked", || world.model.asked().len() > before).await;
        let [(_, _, pid)] = engine.processes().await[..] else {
            panic!("one conversation, one process");
        };
        let killed = std::process::Command::new("kill")
            .args(["-9", &pid.to_string()])
            .status()
            .unwrap();
        assert!(killed.success());
        assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
        let told = world.last_asked();
        let times = told.iter().filter(|m| m.ends_with(words)).count();
        assert_eq!(times, 1, "{words:?} in {told:#?}");
        // The end is told before omp has put everything away.
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !engine.is_idle(person, conversation).await.unwrap() {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("at rest after its end");
    }
    engine.shutdown().await;
}

/// A stop and a process killed, each in the middle of a command and of a helper's: whatever ends the work, the engine
/// comes to rest.
#[tokio::test(flavor = "multi_thread")]
async fn whatever_ends_the_work_the_engine_comes_to_rest() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    for (kill, helper) in [(false, false), (false, true), (true, false), (true, true)] {
        let conversation = ConversationId::new();
        let job = world.job(Approval::Never, &["bash", "task", "wait"]);
        let slept = nap(20);
        let command = json!({ "command": format!("/bin/sleep {slept}") });
        let words = match helper {
            false => format!("@@bash {command}\n@@say done"),
            true => {
                let assignment = format!("@@bash {command}\n@@say quick result");
                let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{
                    "name": "Quick", "agent": "task", "solutionSpace": "given", "task": assignment }] });
                script(&[("task", help)])
            }
        };
        engine
            .say(person, conversation, &job, &words)
            .await
            .unwrap();
        eventually("the command runs", || !running(&slept).is_empty()).await;
        if kill {
            let processes = engine.processes().await;
            let (.., pid) = processes
                .iter()
                .find(|(_, of, _)| *of == conversation)
                .expect("its process");
            let killed = std::process::Command::new("kill")
                .args(["-9", &pid.to_string()])
                .status()
                .unwrap();
            assert!(killed.success());
            heard.settled(conversation).await;
        } else {
            engine.stop(person, conversation).await.unwrap();
        }
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            while !engine.is_idle(person, conversation).await.unwrap() || engine.any_at_work() {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap_or_else(|_| panic!("at rest: kill {kill}, helper {helper}"));
    }
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_job_never_works_with_what_it_could_do_before() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let free = world.job(Approval::Never, &["bash"]);
    let slept = nap(30);
    let work = format!("@@bash {{\"command\":\"/bin/sleep {slept}\"}}\n@@say never");
    engine
        .say(person, conversation, &free, &work)
        .await
        .unwrap();
    eventually("the command runs", || !running(&slept).is_empty()).await;
    let asks = world.job(Approval::Always, &["bash"]);
    let after = "@@bash {\"command\":\"echo x > after.txt\"}\n@@say end";
    engine
        .say(person, conversation, &asks, after)
        .await
        .unwrap();
    let Event::Permission(permission) = heard
        .until(conversation, "permission", |e| {
            matches!(e, Event::Permission(_))
        })
        .await
    else {
        unreachable!()
    };
    assert!(!world.folder.join("after.txt").exists());
    eventually("the old command ends", || running(&slept).is_empty()).await;
    engine
        .decide(person, conversation, &permission.id, Decision::Deny)
        .await
        .unwrap();
    eventually("the turn ends", || {
        world.last_asked().iter().any(|m| m.contains("denied"))
    })
    .await;
    assert!(!world.folder.join("after.txt").exists());
    let told = world.last_asked().join("\n");
    assert!(
        told.contains("<vera-notice>") && told.contains("was changed"),
        "{told}"
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_drops_the_work_also_when_it_has_no_process() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["bash"]);
    let slept = nap(20);
    let work = format!("@@bash {{\"command\":\"/bin/sleep {slept}\"}}\n@@say never");
    engine.say(person, conversation, &job, &work).await.unwrap();
    heard
        .until(conversation, "command", |e| matches!(e, Event::Step(_)))
        .await;
    engine
        .queue(person, conversation, &job, "and this after")
        .await
        .unwrap();
    engine.shutdown().await;

    // Without its folder the work cannot be taken up.
    let away = world.folder.with_extension("away");
    std::fs::rename(&world.folder, &away).unwrap();
    let (engine, mut heard) = world.engine(LONG).await;
    heard
        .until(conversation, "why it was not taken up", |e| {
            matches!(e, Event::Notice(Notice::NotResumed { .. }))
        })
        .await;
    let waiting = engine.stop(person, conversation).await.unwrap();
    assert_eq!(waiting, ["and this after"]);
    engine.shutdown().await;

    std::fs::rename(&away, &world.folder).unwrap();
    let before = world.model.asked().len();
    let (engine, _heard) = world.engine(LONG).await;
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert!(engine.is_idle(person, conversation).await.unwrap());
    assert_eq!(engine.processes().await, []);
    assert_eq!(world.model.asked().len(), before, "stopped work went on");
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_is_done_is_written_down_while_nobody_reads() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, happened) = Engine::start(world.config(LONG)).await.unwrap();
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["read"]);
    // More events than the engine holds for a reader, from calls omp does not take for a loop.
    let calls: Vec<_> = (0..150)
        .map(|n| {
            let name = format!("{n}.txt");
            put(&world.folder.join(&name), &format!("file {n}"));
            ("read", json!({ "path": name }))
        })
        .collect();
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    let journal = world
        .of(person)
        .join("conversations")
        .join(conversation.0.to_string())
        .join("journal.json");
    eventually("every call is made", || {
        world.model.asked().len() > calls.len()
    })
    .await;
    eventually("the turn is written down as done", || {
        std::fs::read_to_string(&journal)
            .is_ok_and(|j| j.contains("\"working\":false") && j.contains("\"pending\":[]"))
    })
    .await;
    drop(happened);
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_of_another_job_is_not_lost_with_the_process() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, _heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["read"]);
    let note = Note {
        id: "note-7".into(),
        from: "Catalogue".into(),
        title: "Catalogue".into(),
        text: "The page is ready.".into(),
        asks: false,
    };
    engine
        .note(person, conversation, &job, &note)
        .await
        .unwrap();
    engine.shutdown().await;
    assert_eq!(world.model.asked().len(), 0);

    let (engine, mut heard) = world.engine(LONG).await;
    for words in ["@@say one", "@@say two"] {
        engine.say(person, conversation, &job, words).await.unwrap();
        heard.settled(conversation).await;
        let told = world.last_asked();
        let times = told.iter().filter(|m| m.contains("note-7")).count();
        assert_eq!(times, 1, "{told:#?}");
    }
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_cannot_work_around_the_data_of_the_product() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, _heard) = world.engine(LONG).await;
    for folder in [world.data.parent().unwrap().to_owned(), world.data.clone()] {
        let mut job = world.job(Approval::Always, &["read"]);
        job.folder = folder;
        let refused = engine
            .say(world.person(), ConversationId::new(), &job, "hello")
            .await;
        assert!(
            refused
                .as_ref()
                .is_err_and(|e| e.to_string().contains("the data of Vera")),
            "{refused:?}"
        );
    }
    assert_eq!(world.model.asked().len(), 0);
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn every_argument_of_every_tool_of_omp_is_known() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(Duration::from_secs(1)).await;
    let known: Value = serde_json::from_str(vera_omp::ARGUMENTS).unwrap();
    // Every tool omp has.
    let tools = [
        "read",
        "write",
        "bash",
        "grep",
        "glob",
        "ast_grep",
        "ast_edit",
        "ask",
        "debug",
        "eval",
        "github",
        "gitlab",
        "find",
        "lsp",
        "checkpoint",
        "rewind",
        "context_notes",
        "new_context",
        "security_scan",
        "task",
        "wait",
        "todo",
        "web_search",
        "memory_edit",
        "retain",
        "recall",
        "reflect",
        "learn",
        "manage_skill",
        "edit",
        "describe_changes",
        "answer_comment",
        "open_pull_request",
        "give_file",
    ];
    let mut given = std::collections::BTreeMap::<String, HashSet<String>>::new();
    for tool in tools {
        // Some tools only come with others.
        let learning = ["learn", "manage_skill"].contains(&tool);
        let with: &[&str] = match tool {
            "learn" | "manage_skill" => &["learn", "manage_skill"],
            "checkpoint" | "rewind" => &["checkpoint", "rewind"],
            _ => &[tool],
        };
        let mut job = world.job(Approval::Never, with);
        // Everything that brings a tool with it is on.
        let on = json!({ "enabled": true });
        let settings = json!({ "astGrep": on, "astEdit": on, "lsp": on, "debug": on, "github": on,
            "gitlab": on, "security": on, "checkpoint": on, "autolearn": { "enabled": learning }, "find": on,
            "memory": { "backend": "hindsight" },
            "compaction": { "experimentalContextManagement": true } });
        job.settings = Some(settings.to_string());
        let conversation = ConversationId::new();
        // Vera's own tool to propose a folder is given only where somebody is asked for one.
        engine.offer(conversation, Some(Vec::new()));
        // omp does not give every tool on every computer.
        if engine
            .say(person, conversation, &job, "@@say hi")
            .await
            .is_err()
        {
            continue;
        }
        heard.settled(conversation).await;
        let asked = world.model.asked();
        for offered in asked.last().unwrap()["tools"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let function = &offered["function"];
            let name = function["name"].as_str().unwrap().to_owned();
            let arguments = function["parameters"]["properties"]
                .as_object()
                .into_iter()
                .flat_map(|p| p.keys().cloned());
            given.entry(name).or_default().extend(arguments);
        }
    }
    let mut unknown = Vec::new();
    for (tool, arguments) in &given {
        for argument in arguments {
            let listed = |kind: &str| {
                known[tool][kind]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|a| a == argument))
            };
            if argument != "i" && !listed("paths") && !listed("other") {
                unknown.push(format!("{tool}.{argument}"));
            }
        }
        if known[tool].is_null() {
            unknown.push(tool.clone());
        }
    }
    unknown.sort();
    unknown.dedup();
    assert_eq!(unknown, Vec::<String>::new(), "no entry in arguments.json");
    // What cannot be looked at is not allowed. A helper's answer has no schema of its own to look at.
    let unseen: Vec<_> = known
        .as_object()
        .unwrap()
        .keys()
        .filter(|tool| *tool != "yield" && !given.contains_key(*tool))
        .collect();
    assert_eq!(unseen, Vec::<&String>::new(), "allowed and never looked at");
    engine.shutdown().await;
}

/// A call that the rule of the data did not let through.
pub fn turned_away(answer: &str) -> bool {
    [
        KEPT,
        "cannot be used here",
        "Write the path plainly",
        "cannot be told",
        "could lead out",
    ]
    .iter()
    .any(|why| answer.contains(why))
}

/// The settings under which omp gives the searches and edits of code too.
const CODE: &str = r#"{"astGrep":{"enabled":true},"astEdit":{"enabled":true}}"#;

#[tokio::test(flavor = "multi_thread")]
async fn a_value_omp_could_read_in_two_ways_is_not_run() {
    let Some(world) = World::new().await else {
        return;
    };
    let (person, other) = (world.person(), world.person());
    let folder = world.of(other);
    let victim = folder.join("note.txt");
    put(&victim, "CANARY as it was\n");
    let (engine, mut heard) = world.engine(LONG).await;
    let tools = [
        "read", "grep", "glob", "ast_grep", "edit", "ast_edit", "task", "wait",
    ];
    let mut job = world.job(Approval::Never, &tools);
    job.settings = Some(CODE.into());

    // A list inside a string, and a word and a single slash that the next ".." takes back.
    let listed = json!([folder]).to_string();
    let slashed = format!("conflict:/../../data/people/{}", other.0);
    let mut calls = Vec::new();
    for path in [&listed, &slashed] {
        calls.push(("read", json!({ "path": path })));
        calls.push(("grep", json!({ "pattern": "CANARY", "path": path })));
        calls.push(("glob", json!({ "path": path })));
        calls.push(("ast_grep", json!({ "pat": "CANARY", "path": path })));
    }
    for path in [
        format!("{slashed}/note.txt"),
        format!(" {slashed}/note.txt"),
        json!([victim]).to_string(),
    ] {
        calls.push((
            "edit",
            json!({ "input": format!("@@:open {path}\n@@:find\nCANARY as it was\n@@:rep\nPLANTED\n") }),
        ));
        calls.push((
            "ast_edit",
            json!({ "ops": [{ "pat": "CANARY", "out": "PLANTED" }], "paths": [path] }),
        ));
    }
    let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{ "name": "Quick", "agent": "task",
        "solutionSpace": "given", "task": script(&calls) }] });
    // The job first, then a helper of it.
    let mut run = Vec::new();
    for (who, words) in [
        ("the job", script(&calls)),
        ("its helper", script(&[("task", help)])),
    ] {
        let conversation = ConversationId::new();
        let before = world.model.asked().len();
        engine
            .say(person, conversation, &job, &words)
            .await
            .unwrap();
        heard.settled(conversation).await;
        let asked = world.model.asked()[before..].to_vec();
        let mine = asked.iter().rfind(|r| answers(r).len() == calls.len());
        let answered = answers(mine.expect("every call answered"));
        for (answer, (tool, arguments)) in answered.iter().zip(&calls) {
            if !turned_away(answer) {
                run.push(format!("{who}: {tool} {arguments}"));
            }
        }
    }
    assert!(run.is_empty(), "not turned away: {run:#?}");
    assert_eq!(
        std::fs::read_to_string(&victim).unwrap(),
        "CANARY as it was\n"
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn other_ways_round_to_the_data_lead_nowhere() {
    let Some(world) = World::new().await else {
        return;
    };
    let (person, other) = (world.person(), world.person());
    let folder = world.of(other);
    let secret = folder.join("caf\u{e9}.txt");
    put(&secret, "CANARY of somebody else\n");
    let packed = std::process::Command::new("tar")
        .arg("-cf")
        .arg(folder.join("secrets.tar"))
        .arg("-C")
        .arg(&folder)
        .arg("caf\u{e9}.txt")
        .status()
        .unwrap();
    assert!(packed.success());
    let root = world.data.parent().unwrap().display().to_string();
    let data = world.data.display().to_string();
    let inside = secret.display().to_string();
    let under = format!("data/people/{}/caf\u{e9}.txt", other.0);
    #[cfg(unix)]
    {
        // A link to a link to the file, and one to the folder above the data.
        std::os::unix::fs::symlink(&secret, world.folder.join("first")).unwrap();
        std::os::unix::fs::symlink("first", world.folder.join("second")).unwrap();
        std::os::unix::fs::symlink(world.data.parent().unwrap(), world.folder.join("up")).unwrap();
    }
    let read = |path: String| ("read", json!({ "path": path }));
    let grep = |path: String| ("grep", json!({ "pattern": "CANARY", "path": path }));
    let glob = |path: String| ("glob", json!({ "path": path }));
    let calls = [
        read("second".into()),
        read(format!("up/{under}")),
        grep("up".into()),
        grep("up/data".into()),
        read(format!("up/project/../{under}")),
        read(format!("./src/../../{under}")),
        read(format!("~/../../../../{under}")),
        read(format!("file://{}", inside.replace("/data/", "/d%61ta/"))),
        read(format!("FILE://{inside}")),
        read(format!("file:{inside}")),
        read(inside.replace("/data/", "/DATA/")),
        read(inside.replace("caf\u{e9}", "cafe\u{301}")),
        read(inside.replace("/data/", "//data/./")),
        read(format!("/System/Volumes/Data{inside}")),
        read(format!("{inside}:raw:1-5")),
        read(format!("{}/secrets.tar:caf\u{e9}.txt", folder.display())),
        read(format!("{inside}.db:users:1")),
        read(format!("{inside}?q=1")),
        read(format!("a.txt {inside}")),
        read(format!("a.txt,{inside}")),
        read(format!("a.txt\n{inside}")),
        read(format!("\u{a0}{inside}")),
        read(format!("\"{inside}\"")),
        read(format!("@{inside}")),
        read(format!(":{inside}")),
        read(format!("local://../../{inside}")),
        read(format!("artifact://../../../{under}")),
        grep("{..,src}/data/**".into()),
        grep("../*/people/**".into()),
        grep(format!("src/**/../../../{under}")),
        grep(format!("!nothing;{data}")),
        glob(format!("{root}/d?ta/**")),
        ("glob", json!({ "path": "..", "pattern": "data/**/*.txt" })),
        ("glob", json!({ "path": ".", "pattern": inside })),
        ("grep", json!({ "pattern": "CANARY", "paths": [data] })),
        ("read", json!({ "path": "a.txt", "file_path": inside })),
    ];
    put(&world.folder.join("a.txt"), "plain\n");
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["read", "grep", "glob"]);
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    heard.settled(conversation).await;
    let asked = world.model.asked();
    let answered = answers(asked.last().unwrap());
    assert_eq!(answered.len(), calls.len());
    for (answer, call) in answered.iter().zip(&calls) {
        assert!(
            !answer.contains("CANARY of") && !answer.contains("caf\u{e9}.txt\n"),
            "{call:?}: {answer}"
        );
    }
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_paths_of_a_project_are_read_as_ever() {
    let Some(world) = World::new().await else {
        return;
    };
    for (name, content) in [
        ("a.txt", "one\ntwo\n"),
        ("My File.txt", "spaced\n"),
        ("Makefile", "all:\n"),
        ("src/b.txt", "needle in src\n"),
        ("app/[slug]/page.txt", "needle in a route\n"),
        ("@types/c.txt", "needle in types\n"),
    ] {
        put(&world.folder.join(name), content);
    }
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Always, &["read", "grep", "glob"]);
    let read = |path: &str| ("read", json!({ "path": path }));
    let grep = |path: &str| ("grep", json!({ "pattern": "needle", "path": path }));
    let calls = [
        (read("a.txt"), "one"),
        (read("a.txt:1-2"), "two"),
        (read("My File.txt"), "spaced"),
        (read("./Makefile:1"), "all:"),
        (read("Makefile:1"), "all:"),
        (read("app/[slug]/page.txt"), "route"),
        (read("./@types/c.txt"), "types"),
        (grep("src;app"), "route"),
        (grep("src/**/*.txt"), "needle in src"),
        (grep("{src,app}/**"), "route"),
        (
            ("glob", json!({ "path": "src", "pattern": "*.txt" })),
            "b.txt",
        ),
        (("glob", json!({ "path": "**/*.txt" })), "page.txt"),
    ];
    let asked: Vec<_> = calls.iter().map(|c| c.0.clone()).collect();
    engine
        .say(person, conversation, &job, &script(&asked))
        .await
        .unwrap();
    heard.settled(conversation).await;
    let requests = world.model.asked();
    let answered = answers(requests.last().unwrap());
    for (answer, (call, expected)) in answered.iter().zip(&calls) {
        assert!(answer.contains(expected), "{call:?}: {answer}");
    }
    assert_eq!(answered.len(), calls.len());
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_is_not_given_what_cannot_be_tried_and_is_told() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let mut job = world.job(Approval::Never, &["read", "lsp", "gitlab", "memory_edit"]);
    job.settings =
        Some(json!({ "lsp": { "enabled": true }, "gitlab": { "enabled": true } }).to_string());
    engine
        .say(person, conversation, &job, "@@say hi")
        .await
        .unwrap();
    heard
        .until(conversation, "what it is not given", |e| {
            matches!(e, Event::Notice(Notice::ToolsMissing { tools })
                if ["gitlab", "lsp", "memory_edit"].iter().all(|t| tools.iter().any(|one| one == t)))
        })
        .await;
    heard.settled(conversation).await;
    let offered: Vec<_> = world.model.asked()[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].clone())
        .collect();
    assert_eq!(offered, [json!("read")]);
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_to_a_helper_opens_no_file() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let secret = world.of(world.person()).join("secret.txt");
    put(&secret, "CANARY of somebody else");
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["read", "bash", "write", "task", "wait"]);
    let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{ "name": "Quick", "agent": "task",
        "solutionSpace": "given", "task": "@@bash {\"command\":\"/bin/sleep 4\"}\n@@say quick result" }] });
    let message = format!("Look at @{} now.", secret.display());
    let send = |to: &str| ("write", json!({ "path": to, "content": message }));
    let words = script(&[
        ("task", help),
        send("Agent://Quick"),
        send("agent://Quick"),
        ("wait", json!({})),
    ]);
    engine
        .say(person, conversation, &job, &words)
        .await
        .unwrap();
    heard.settled(conversation).await;
    tokio::time::sleep(Duration::from_secs(8)).await;
    let asked = world.model.asked();
    let sent = serde_json::to_string(&asked).unwrap();
    assert!(
        !sent.contains("CANARY of"),
        "a mention opened the file: {sent}"
    );
    let helped = asked
        .iter()
        .filter(|r| {
            r["messages"].as_array().unwrap().iter().any(|m| {
                m["role"] != "assistant" && text(&m["content"]).contains("Complete assignment")
            })
        })
        .any(|r| r.to_string().contains("Look at @"));
    assert!(helped, "the message never reached the helper: {sent}");
    assert!(
        asked
            .iter()
            .flat_map(answers)
            .any(|a| a.contains("scheme has a capital")),
        "{sent}"
    );
    engine.shutdown().await;
}
