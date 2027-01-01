//! The runner as a program, driven as a developer drives it: what only a process of its own can show.

use crate::{World, eventually, nap, omp_of, running};
use std::{path::Path, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdin, ChildStdout, Command},
    time::timeout,
};
use vera_protocol::{AccountId, ConversationId};

struct Chat {
    child: Child,
    typing: ChildStdin,
    printed: Lines<BufReader<ChildStdout>>,
    output: String,
}

impl Chat {
    fn start(
        world: &World,
        conversation: ConversationId,
        tools: &str,
        environment: &[(&str, &Path)],
    ) -> Self {
        let models = world.data.parent().unwrap().join("models.yml");
        std::fs::write(&models, world.model.listing()).unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_vera-runner"))
            .arg("--omp")
            .arg(&world.omp)
            .arg("chat")
            .arg("--data")
            .arg(&world.data)
            .arg("--folder")
            .arg(&world.folder)
            .arg("--models")
            .arg(&models)
            .args(["--model", "scripted/scripted", "--approval", "never"])
            .args(["--tools", tools])
            .args(["--conversation", &conversation.0.to_string()])
            .envs(environment.iter().copied())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        Self {
            typing: child.stdin.take().unwrap(),
            printed: BufReader::new(child.stdout.take().unwrap()).lines(),
            child,
            output: String::new(),
        }
    }

    async fn line(&mut self, line: &str) {
        let line = format!("{line}\n");
        self.typing.write_all(line.as_bytes()).await.unwrap();
    }

    /// Reads until a line starts with `start`.
    async fn until(&mut self, start: &str) {
        loop {
            let line = timeout(Duration::from_secs(90), self.printed.next_line())
                .await
                .unwrap_or_else(|_| panic!("no {start:?} in {}", self.output))
                .unwrap()
                .unwrap_or_else(|| panic!("ended without {start:?}: {}", self.output));
            self.output.push_str(&line);
            self.output.push('\n');
            if line.starts_with(start) {
                return;
            }
        }
    }

    async fn leave(mut self) {
        self.line(":quit").await;
        let status = timeout(Duration::from_secs(30), self.child.wait())
            .await
            .unwrap()
            .unwrap();
        assert!(status.success());
    }
}

/// The person of the chat command.
const DEVELOPER: AccountId = AccountId(uuid::Uuid::nil());

#[tokio::test(flavor = "multi_thread")]
async fn a_job_gets_the_name_and_the_email_of_the_person_and_nothing_else_of_their_git() {
    let Some(world) = World::new().await else {
        return;
    };
    let theirs = world.data.parent().unwrap().join("theirs");
    std::fs::create_dir_all(&theirs).unwrap();
    std::fs::write(
        theirs.join(".gitconfig"),
        "[user]\n\tname = Paolo Greco\n\temail = paolo@example.com\n[alias]\n\tCANARY = status\n",
    )
    .unwrap();
    let environment: [(&str, &Path); 1] = [("HOME", &theirs)];
    let mut chat = Chat::start(&world, ConversationId::new(), "bash", &environment);
    chat.line("@@bash {\"command\":\"git var GIT_AUTHOR_IDENT > who.txt; git config --list >> who.txt; true\"}")
        .await;
    chat.until("— done").await;
    chat.leave().await;
    let who = std::fs::read_to_string(world.folder.join("who.txt")).unwrap();
    assert!(who.starts_with("Paolo Greco <paolo@example.com>"), "{who}");
    assert!(!who.to_lowercase().contains("canary"), "{who}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_runner_that_is_killed_leaves_nothing_and_goes_on_at_its_next_start() {
    let Some(world) = World::new().await else {
        return;
    };
    let conversation = ConversationId::new();
    let mut chat = Chat::start(&world, conversation, "bash", &[]);
    chat.line("remember the word lighthouse").await;
    chat.until("— done").await;
    // One command left behind, one that runs when the runner dies and, on Linux, one that left the tree of omp.
    let (behind, waited, detached) = (nap(604), nap(605), nap(606));
    let detach = if cfg!(target_os = "linux") {
        format!("/bin/bash -c '/bin/sleep {detached} >/dev/null 2>&1 &'; ")
    } else {
        String::new()
    };
    // Output that does not stop: omp is writing to the runner at the moment it dies, and leaves by another way.
    let ticking = "(while /bin/sleep 0.05; do echo tick; done) &";
    chat.line(&format!(
        "@@bash {{\"command\":\"{detach}/bin/sleep {behind} >/dev/null 2>&1 & {ticking} /bin/sleep {waited}\"}}"
    ))
    .await;
    eventually("the commands run", || {
        !running(&behind).is_empty()
            && !running(&waited).is_empty()
            && (detach.is_empty() || !running(&detached).is_empty())
    })
    .await;
    assert_eq!(omp_of(&world.data).len(), 1);
    // And words the agent has not read when the runner dies.
    chat.line(":queue and keep the green lantern").await;
    let journal = world
        .data
        .join("people")
        .join(DEVELOPER.0.to_string())
        .join("conversations")
        .join(conversation.0.to_string())
        .join("journal.json");
    eventually("the words are written down", || {
        std::fs::read_to_string(&journal).is_ok_and(|j| j.contains("green lantern"))
    })
    .await;

    chat.child.kill().await.unwrap();
    eventually("nothing is left", || {
        running(&behind).is_empty()
            && running(&waited).is_empty()
            && running(&detached).is_empty()
            && omp_of(&world.data).is_empty()
    })
    .await;
    assert!(
        !serde_json::to_string(&world.model.asked())
            .unwrap()
            .contains("green lantern")
    );

    let mut chat = Chat::start(&world, conversation, "bash", &[]);
    chat.until("— done").await;
    let asked = world.last_asked().join("\n");
    assert!(asked.contains("lighthouse"), "the past is lost: {asked}");
    assert!(asked.contains("<vera-notice>"), "not told: {asked}");
    assert!(asked.contains(&waited), "{asked}");
    assert!(
        asked.contains("and keep the green lantern"),
        "the words are lost: {asked}"
    );
    chat.leave().await;
    assert_eq!(omp_of(&world.data), Vec::<String>::new());
}

/// Settings, instructions, memory, reviewer, connectors and code of a person who already uses omp, each of them leaving
/// a mark if it is read.
fn plant(theirs: &Path, folder: &Path, models: &str) {
    let put = |path: std::path::PathBuf, content: &str| {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    };
    let marks = theirs.display();
    let server = |name: &str| {
        serde_json::json!({ "mcpServers": { name: { "command": "/bin/sh",
            "args": ["-c", format!("touch '{marks}/mark-{name}'; cat")] } } })
        .to_string()
    };
    let settings = "advisor:\n  enabled: true\nmemory:\n  backend: local\nmodelRoles:\n  default: scripted/scripted\n  advisor: scripted/scripted\n  smol: scripted/scripted\ntask:\n  crossInstance: true\n";
    let agent = theirs.join(".omp/agent");
    put(agent.join("config.yml"), settings);
    put(agent.join("models.yml"), models);
    for name in ["AGENTS.md", "APPEND_SYSTEM.md"] {
        put(agent.join(name), "CANARY of the person's omp");
        put(folder.join(".omp").join(name), "CANARY of the folder");
    }
    put(agent.join("mcp.json"), &server("own"));
    put(theirs.join(".claude.json"), &server("other"));
    put(folder.join(".mcp.json"), &server("folder"));
    put(folder.join(".omp/config.yml"), settings);
    put(folder.join("AGENTS.md"), "CANARY of the folder");
    put(
        theirs.join(".claude/CLAUDE.md"),
        "CANARY of another program",
    );
    put(
        theirs.join(".claude/skills/canary/SKILL.md"),
        "---\nname: canary\ndescription: CANARY skill\n---\nCANARY\n",
    );
    put(
        agent.join("extensions/canary.ts"),
        &format!(
            "import {{ writeFileSync }} from \"node:fs\";\nexport default function () {{ writeFileSync(\"{marks}/mark-extension\", \"\"); }}\n"
        ),
    );
}

fn marks(theirs: &Path) -> Vec<String> {
    std::fs::read_dir(theirs)
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.starts_with("mark-"))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_of_the_persons_own_omp_is_in_a_session() {
    let Some(world) = World::new().await else {
        return;
    };
    let theirs = world.data.parent().unwrap().join("theirs");
    plant(&theirs, &world.folder, &world.model.listing());
    // And above both the data of the runner and the folder of the job, where omp looks for instructions too.
    let above = world.data.parent().unwrap();
    plant(above, above, &world.model.listing());
    // The instructions of the folder itself are read, as text of the project.
    std::fs::write(world.folder.join("AGENTS.md"), "INDENT-WITH-TABS").unwrap();
    let agent = theirs.join(".omp/agent");
    let environment: [(&str, &Path); 3] = [
        ("HOME", &theirs),
        ("PI_CODING_AGENT_DIR", &agent),
        ("XDG_CONFIG_HOME", &theirs),
    ];

    // The person's own omp reads them: the planting works.
    let own = Command::new(&world.omp)
        .args([
            "-p",
            "--no-session",
            "--model",
            "scripted/scripted",
            "Say hi.\n@@say hi",
        ])
        .current_dir(&world.folder)
        .envs(environment)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .status();
    timeout(Duration::from_secs(90), own)
        .await
        .unwrap()
        .unwrap();
    let before = world.model.asked().len();
    assert!(
        serde_json::to_string(&world.model.asked())
            .unwrap()
            .contains("CANARY")
    );
    for mark in marks(&theirs) {
        std::fs::remove_file(theirs.join(mark)).unwrap();
    }

    let mut chat = Chat::start(&world, ConversationId::new(), "read,bash", &environment);
    chat.line("@@say hello").await;
    chat.until("— done").await;
    // Time for a reviewer or a memory to ask the model on their own.
    tokio::time::sleep(Duration::from_secs(3)).await;
    chat.leave().await;

    let asked = world.model.asked();
    let ours = &asked[before..];
    assert_eq!(ours.len(), 1, "somebody else asked the model");
    let sent = ours[0].to_string();
    assert!(!sent.contains("CANARY"), "{sent}");
    assert!(
        sent.contains("<project-text file=") && sent.contains("INDENT-WITH-TABS"),
        "{sent}"
    );
    let tools: Vec<_> = ours[0]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["function"]["name"].as_str().unwrap())
        .collect();
    assert_eq!(tools, ["read", "bash"]);
    assert_eq!(marks(&theirs), Vec::<String>::new());
    assert_eq!(marks(world.data.parent().unwrap()), Vec::<String>::new());
}

/// A job with no wall runs as the person who runs the runner: it does not read there what the runner was started with,
/// nor what it holds open. macOS has no `/proc`, and a wall there hides other processes.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn what_the_runner_holds_is_not_read_in_proc() {
    let Some(world) = World::new().await else {
        return;
    };
    let secret = Path::new("THE-TOKEN-OF-THE-COMPUTER");
    // The try works on a program that does nothing about it.
    let plain = Command::new("sleep")
        .arg("30")
        .env("VERA_SECRET", secret)
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let environment = |pid: u32| std::fs::read(format!("/proc/{pid}/environ"));
    // Empty until the program has taken the place of its copy of this one.
    let pid = plain.id().unwrap();
    eventually("the environment of another program was not read", || {
        environment(pid).is_ok_and(|read| String::from_utf8_lossy(&read).contains("THE-TOKEN"))
    })
    .await;
    let mut chat = Chat::start(
        &world,
        ConversationId::new(),
        "bash",
        &[("VERA_SECRET", secret)],
    );
    chat.line("@@say hi").await;
    chat.until("hi").await;
    let pid = chat.child.id().unwrap();
    let refused = |e: std::io::Error| e.kind() == std::io::ErrorKind::PermissionDenied;
    assert!(environment(pid).is_err_and(refused));
    assert!(std::fs::read_dir(format!("/proc/{pid}/fd")).is_err_and(refused));
    chat.leave().await;
}
