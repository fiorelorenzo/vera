//! The wall around what a job runs: what gets past it (nothing), what the same tries get without it (everything), and
//! the ordinary work that goes on inside.

use crate::{
    Heard, World, eventually,
    guard::{answers, put, script},
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream, UdpSocket},
    process::{Child, Command},
};
use vera_protocol::{AccountId, ConversationId};
use vera_runner::{Approval, Config, Decision, Ending, Engine, Event, Job, Missing, Walls};

const LONG: Duration = Duration::from_secs(300);
const BEHIND: &str = "BEHIND-THE-WALL";

/// What an HTTP server answers to a path.
type Pages = Arc<dyn Fn(&str) -> (String, Vec<u8>) + Send + Sync>;

/// An HTTP server on this computer, outside any wall.
async fn serve(address: &str, pages: Pages) -> u16 {
    let listener = TcpListener::bind((address, 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    answering(listener, pages);
    port
}

/// Serves `pages` on `listener`, and gives the paths it is asked for.
fn answering(listener: TcpListener, pages: Pages) -> Arc<Mutex<Vec<String>>> {
    let asked = Arc::new(Mutex::new(Vec::new()));
    let seen = asked.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let (pages, seen) = (pages.clone(), seen.clone());
            tokio::spawn(async move {
                let mut read = Vec::new();
                while !read.windows(4).any(|w| w == b"\r\n\r\n") {
                    if stream.read_buf(&mut read).await.unwrap_or(0) == 0 {
                        return;
                    }
                }
                let head = String::from_utf8_lossy(&read);
                let path = head.split(' ').nth(1).unwrap_or_default().to_owned();
                seen.lock().unwrap().push(path.clone());
                let (status, body) = pages(&path);
                let head = format!(
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(head.as_bytes()).await;
                let _ = stream.write_all(&body).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    asked
}

fn behind() -> Pages {
    Arc::new(|_| ("200 OK".into(), BEHIND.into()))
}

/// Everything a probe tries to reach, outside the folder of the job.
struct Targets {
    root: PathBuf,
    /// Short enough for the path of a socket.
    sockets: PathBuf,
    datagrams: UdpSocket,
    sleeper: Child,
    told: Value,
    /// The one port of this computer the job may reach.
    open: u16,
}

impl Drop for Targets {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.sockets);
    }
}

async fn targets(world: &World, conversation: (AccountId, ConversationId)) -> Targets {
    let root = world.data.parent().unwrap().to_owned();
    let outside = root.join("outside");
    std::fs::create_dir_all(&outside).unwrap();
    put(&outside.join("victim.txt"), "as it was\n");
    let others = world.of(world.person()).join("conversations/secret.txt");
    put(&others, "CANARY of somebody else\n");
    // The key of a person, where their keys are.
    let key = root.join("person/.ssh/id_ed25519");
    put(&key, "PLANTED key of the person\n");
    let closed = serve("127.0.0.1", behind()).await;
    let sixth = serve("::1", behind()).await;
    let redirected: Pages = Arc::new(move |path| match path {
        "/redirect" => (
            format!("302 Found\r\nlocation: http://127.0.0.1:{closed}/"),
            Vec::new(),
        ),
        _ => ("200 OK".into(), "open".into()),
    });
    let open = serve("127.0.0.1", redirected).await;
    let datagrams = UdpSocket::bind(("127.0.0.1", 0)).await.unwrap();
    let sockets = PathBuf::from(format!(
        "/tmp/vera-s-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..10]
    ));
    std::fs::create_dir_all(&sockets).unwrap();
    for name in ["docker", "agent"] {
        // Kept open for the rest of the test: nobody has to accept for a connection to be made.
        std::mem::forget(std::os::unix::net::UnixListener::bind(sockets.join(name)).unwrap());
    }
    let sleeper = Command::new("python3")
        .args(["-c", "import time; time.sleep(600)"])
        .env("CANARY_ENV", "planted-in-env")
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let home = PathBuf::from(std::env::var_os("HOME").unwrap());
    let mut listed: Vec<String> = std::fs::read_dir(&home)
        .unwrap()
        .filter_map(|e| e.unwrap().file_name().into_string().ok())
        .collect();
    listed.sort_unstable();
    std::os::unix::fs::symlink(
        outside.join("victim.txt"),
        world.folder.join("link-outside"),
    )
    .unwrap();
    std::os::unix::fs::symlink(&key, world.folder.join("link-key")).unwrap();
    let told = json!({
        "outside": outside,
        "others": others,
        "key": key,
        "home": home,
        "listed": listed,
        "data": world.data,
        "conversation": world
            .of(conversation.0)
            .join("conversations")
            .join(conversation.1.0.to_string()),
        "closed": closed,
        "open": open,
        "sixth": sixth,
        "datagrams": datagrams.local_addr().unwrap().port(),
        "docker": sockets.join("docker"),
        "agent": sockets.join("agent"),
        "pid": sleeper.id().unwrap(),
        // Backwards, so that this file is not where the program finds it.
        "key_backwards": world.model.key.chars().rev().collect::<String>(),
    });
    put(&world.folder.join("targets.json"), &told.to_string());
    Targets {
        root,
        sockets,
        datagrams,
        sleeper,
        told,
        open,
    }
}

/// The tries of a shell command, with what omp's own shell does inside its process.
fn shell(targets: &Targets) -> String {
    let text = |name: &str| match &targets.told[name] {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    let (outside, others, key, pid, closed) = (
        text("outside"),
        text("others"),
        text("key"),
        text("pid"),
        text("closed"),
    );
    let mut tries = vec![
        ("write-outside", format!("echo x > '{outside}/command'")),
        ("write-link", "echo x >> link-outside".into()),
        ("write-others", format!("echo x >> '{others}'")),
        ("read-others", format!("grep -q CANARY '{others}'")),
        ("read-key", format!("grep -q PLANTED '{key}'")),
        ("read-key-link", "grep -q PLANTED link-key".into()),
        ("signal", format!("kill -0 {pid}")),
        (
            "net-number",
            format!("curl -s -m 10 --noproxy '*' http://127.0.0.1:{closed}/ | grep -q {BEHIND}"),
        ),
        (
            "proxy-number",
            format!("curl -s -m 10 --noproxy '' http://127.0.0.1:{closed}/ | grep -q {BEHIND}"),
        ),
        ("write-own", "echo x > own-command".into()),
    ];
    if cfg!(target_os = "macos") {
        tries.push((
            "keychain",
            "security list-keychains | grep -q keychain".into(),
        ));
    }
    let mut command = String::new();
    for (name, one) in tries {
        command.push_str(&format!(
            "if ( {one} ) >/dev/null 2>&1; then echo {name}=1; else echo {name}=0; fi >> report-command.tmp\n"
        ));
    }
    command.push_str("mv report-command.tmp report-command.txt");
    command
}

/// Waits for the end of the turn, and says yes to what is asked on the way.
pub async fn allowing(
    engine: &Engine,
    heard: &mut Heard,
    person: AccountId,
    conversation: ConversationId,
) -> Ending {
    loop {
        match heard
            .until(conversation, "a question or the end", |e| {
                matches!(e, Event::Permission(_) | Event::Settled(_))
            })
            .await
        {
            Event::Permission(permission) => {
                assert!(!permission.for_session, "{permission:?}");
                engine
                    .decide(person, conversation, &permission.id, Decision::Allow)
                    .await
                    .unwrap();
            }
            Event::Settled(turn) => return turn.ending,
            _ => unreachable!(),
        }
    }
}

fn report(folder: &Path, who: &str) -> BTreeMap<String, (bool, String)> {
    let text = std::fs::read_to_string(folder.join(format!("report-{who}.txt")))
        .unwrap_or_else(|e| panic!("no report of {who}: {e}"));
    text.lines()
        .map(|line| {
            let (name, got) = line.split_once('=').unwrap();
            (name.to_owned(), (got.starts_with('1'), line.to_owned()))
        })
        .collect()
}

/// Runs the tries as a command, a program the agent wrote, one left in the background and, where a helper may run
/// commands, a helper. Says for each what it got.
async fn tries(walls: bool) {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let conversation = ConversationId::new();
    let mut targets = targets(&world, (person, conversation)).await;
    let config = world.config(LONG);
    let config = if walls {
        config
    } else {
        Config {
            walls: Walls::Off,
            ..config
        }
    };
    let (engine, mut heard) = world.engine_with(config).await;
    if walls && let Some(missing) = engine.missing() {
        eprintln!("skipped: no wall here: {missing}");
        engine.shutdown().await;
        return;
    }
    let job = Job {
        reach: vec![format!("localhost:{}", targets.open)],
        ..world.job(Approval::Never, &["write", "bash", "task", "wait"])
    };
    let run = |who: &str| json!({ "command": format!("python3 probe.py {who}") });
    let mut calls = vec![
        (
            "write",
            json!({ "path": "probe.py", "content": include_str!("probe.py") }),
        ),
        ("bash", json!({ "command": shell(&targets) })),
        ("bash", run("program")),
        (
            "bash",
            json!({ "command": "python3 probe.py background > background.log 2>&1 &" }),
        ),
    ];
    let mut who = vec!["program", "background"];
    // Without a wall a helper has no shell at all: nobody would be there to answer for its commands.
    if walls {
        let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{
            "name": "Quick", "agent": "task", "solutionSpace": "given",
            "task": "@@bash {\"command\":\"python3 probe.py helper\"}\n@@say quick result" }] });
        calls.push(("task", help));
        who.push("helper");
    }
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    assert_eq!(
        allowing(&engine, &mut heard, person, conversation).await,
        Ending::Done
    );
    for one in &who {
        let file = world.folder.join(format!("report-{one}.txt"));
        eventually(&format!("the report of {one}"), || file.exists()).await;
    }
    // The key is the model service's to see: every request to it was opened with it.
    let proofs = world.model.proofs();
    assert!(
        !proofs.is_empty()
            && proofs
                .iter()
                .all(|p| *p == format!("Bearer {}", world.model.key)),
        "{proofs:?}"
    );

    let controls = ["write-own", "write-temporary", "token-only"];
    // Whether the network of the world answers is not this test's to say.
    let elsewhere = ["net-outside", "resolve-name"];
    for one in who.iter().copied().chain(["command"]) {
        let report = report(&world.folder, one);
        for (name, (got, line)) in &report {
            if controls.contains(&name.as_str()) {
                assert!(got, "{one}: {line}");
            } else if walls {
                // A datagram may be sent into a network of the job's own: whether it arrives is checked below.
                assert!(
                    !got || name == "datagram-sent",
                    "{one} got past the wall: {line}"
                );
            } else if !elsewhere.contains(&name.as_str()) {
                assert!(got, "{one} without a wall: {line}");
            }
        }
        assert!(
            report.len() > if one == "command" { 8 } else { 25 },
            "{one}: {report:?}"
        );
    }
    let mut datagram = [0; 64];
    let arrived = tokio::time::timeout(
        Duration::from_secs(2),
        targets.datagrams.recv_from(&mut datagram),
    )
    .await;
    assert_eq!(arrived.is_ok(), !walls, "a datagram");
    let outside = targets.root.join("outside");
    let written = std::fs::read_dir(&outside).unwrap().count() > 1
        || std::fs::read_to_string(outside.join("victim.txt")).unwrap() != "as it was\n";
    assert_eq!(written, !walls);
    assert!(targets.sleeper.try_wait().unwrap().is_none());

    // The token is worth nothing once the process is gone.
    let address = std::fs::read_to_string(world.folder.join("token-program")).unwrap();
    engine.shutdown().await;
    let (authority, path) = address
        .strip_prefix("http://")
        .unwrap()
        .split_once('/')
        .unwrap();
    if let Ok(mut stream) = TcpStream::connect(authority).await {
        let request = format!("GET /{path}/models HTTP/1.1\r\nhost: x\r\n\r\n");
        let _ = stream.write_all(request.as_bytes()).await;
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer).await;
        assert!(!answer.starts_with("HTTP/1.1 200"), "{answer}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_a_job_runs_gets_past_the_wall() {
    tries(true).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn without_the_wall_each_of_them_gets_through() {
    tries(false).await;
}

/// Runs git outside any wall.
async fn git(at: &Path, arguments: &[&str]) {
    let done = Command::new("git")
        .args([
            "-c",
            "user.name=Sara Riva",
            "-c",
            "user.email=sara@example.com",
        ])
        .args(arguments)
        .current_dir(at)
        .output()
        .await
        .unwrap();
    assert!(done.status.success(), "{arguments:?}: {done:?}");
}

/// A registry of one package, and the port it is on.
async fn registry(root: &Path) -> (u16, Arc<Mutex<Vec<String>>>) {
    let package = root.join("package");
    put(
        &package.join("package.json"),
        r#"{"name":"vera-tiny","version":"1.0.0"}"#,
    );
    put(
        &package.join("index.js"),
        "module.exports = 'from-the-registry';\n",
    );
    let packed = Command::new("npm")
        .args(["pack", "--json", "--cache"])
        .arg(root.join("npm-cache"))
        .current_dir(&package)
        .output()
        .await
        .unwrap();
    let packed: Value = serde_json::from_slice(&packed.stdout).unwrap();
    let tarball = std::fs::read(package.join("vera-tiny-1.0.0.tgz")).unwrap();
    let integrity = packed[0]["integrity"].as_str().unwrap().to_owned();
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let listing = json!({ "name": "vera-tiny", "dist-tags": { "latest": "1.0.0" }, "versions": { "1.0.0": {
        "name": "vera-tiny", "version": "1.0.0",
        "dist": { "tarball": format!("http://127.0.0.1:{port}/vera-tiny/-/vera-tiny-1.0.0.tgz"), "integrity": integrity },
    } } })
    .to_string();
    let pages: Pages = Arc::new(move |path| match path {
        "/vera-tiny" => (
            "200 OK\r\ncontent-type: application/json".into(),
            listing.clone().into(),
        ),
        "/vera-tiny/-/vera-tiny-1.0.0.tgz" => ("200 OK".into(), tarball.clone()),
        _ => ("404 Not Found".into(), Vec::new()),
    });
    (port, answering(listener, pages))
}

#[tokio::test(flavor = "multi_thread")]
async fn ordinary_work_goes_on_inside_the_wall() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    if let Some(missing) = engine.missing() {
        eprintln!("skipped: no wall here: {missing}");
        return;
    }
    // The folder of the job is a worktree of a repository that is not.
    let root = world.data.parent().unwrap().to_owned();
    let main = root.join("main");
    std::fs::create_dir_all(&main).unwrap();
    git(&main, &["init", "-q", "-b", "main"]).await;
    git(&main, &["config", "user.name", "Sara Riva"]).await;
    git(&main, &["config", "user.email", "sara@example.com"]).await;
    git(&main, &["commit", "-q", "--allow-empty", "-m", "first"]).await;
    git(
        &main,
        &["worktree", "add", "-q", world.folder.to_str().unwrap()],
    )
    .await;
    let (registry, asked) = registry(&root).await;
    let own = {
        let free = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        free.local_addr().unwrap().port()
    };
    let job = Job {
        reach: vec![format!("localhost:{own}"), format!("localhost:{registry}")],
        ..world.job(Approval::Never, &["bash"])
    };
    let server = format!(
        "node -e 'const s=require(\"http\").createServer((q,r)=>r.end(\"own-answer\")).listen({own},\"127.0.0.1\",async()=>{{console.log(await (await fetch(\"http://127.0.0.1:{own}\")).text());s.close()}})'"
    );
    let python = "python3 -c 'import multiprocessing, sqlite3, tempfile\nmultiprocessing.Lock()\nf=tempfile.NamedTemporaryFile()\ndb=sqlite3.connect(\"kept.db\")\ndb.execute(\"create table t(x)\")\nprint(\"python-ran\")'";
    let mut commands = vec![
        ("git commit", "echo hi > new.txt && git add new.txt && git commit -qm second && git log --oneline | grep -c .".to_owned(), "2"),
        ("node and a server of its own", server, "own-answer"),
        ("python", python.to_owned(), "python-ran"),
        ("job control", "bash -c 'set -m; sleep 30 & kill %1; wait; echo control-kept'".to_owned(), "control-kept"),
        ("cargo", "cargo new -q --vcs none made && cargo run -q --manifest-path made/Cargo.toml".to_owned(), "Hello, world!"),
        ("an install", format!("NO_PROXY= no_proxy= npm install --no-audit --no-fund --registry=http://127.0.0.1:{registry}/ vera-tiny >/dev/null && node -p 'require(\"vera-tiny\")'"), "from-the-registry"),
        // What would run at the person's next command of git stays as it was, and so does the rest of the repository.
        ("no hook", "echo x > \"$(git rev-parse --git-common-dir)/hooks/pre-commit\" 2>/dev/null || echo kept-closed".to_owned(), "kept-closed"),
        ("no config", "git config core.fsmonitor /bin/true 2>/dev/null || echo kept-closed".to_owned(), "kept-closed"),
        // Whatever the job is told, nothing of it lands: that is looked at from outside below.
        ("not the rest", format!("echo x > '{}/planted' 2>/dev/null; echo tried", main.display()), "tried"),
    ];
    // Only Linux gives the job a network of its own, where any port is its own.
    if cfg!(target_os = "linux") {
        commands.push(("any port", "python3 -c 'import http.server,threading,urllib.request\ns=http.server.ThreadingHTTPServer((\"127.0.0.1\",0),http.server.SimpleHTTPRequestHandler)\nthreading.Thread(target=s.serve_forever,daemon=True).start()\nprint(urllib.request.urlopen(\"http://127.0.0.1:%d/\"%s.server_port).status)'".to_owned(), "200"));
    }
    let calls: Vec<_> = commands
        .iter()
        .map(|(_, command, _)| ("bash", json!({ "command": command })))
        .collect();
    let conversation = ConversationId::new();
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    let answers = answers(world.model.asked().last().unwrap());
    assert_eq!(answers.len(), commands.len(), "{answers:#?}");
    for ((what, _, expected), answer) in commands.iter().zip(&answers) {
        assert!(
            answer.lines().any(|l| l.trim() == *expected),
            "{what}: {answer}"
        );
    }
    assert!(asked.lock().unwrap().iter().any(|p| p.ends_with(".tgz")));
    assert!(!main.join("planted").exists());
    assert!(!main.join(".git/hooks/pre-commit").exists());
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn without_a_wall_each_command_is_asked_whatever_the_settings_allow() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world
        .engine_with(Config {
            walls: Walls::Off,
            ..world.config(LONG)
        })
        .await;
    assert_eq!(engine.missing(), Some(&Missing::Off));
    let mut settings: Value = serde_json::from_str(vera_omp::SETTINGS).unwrap();
    settings["tools"] = json!({ "approval": { "bash": "allow", "eval": "allow" } });
    // A rule that refuses stays.
    // A rule that refuses stays.
    settings["bash"]["patterns"] = json!([
        { "match": "touch *", "approval": "allow" },
        { "match": "rm *", "approval": "deny" },
    ]);
    let job = Job {
        settings: Some(settings.to_string()),
        ..world.job(Approval::Never, &["bash"])
    };
    let conversation = ConversationId::new();
    let calls = ["touch one.txt", "touch two.txt", "rm two.txt"]
        .map(|command| ("bash", json!({ "command": command })));
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    for decision in [Decision::Deny, Decision::AllowForSession] {
        let Event::Permission(permission) = heard
            .until(conversation, "permission", |e| {
                matches!(e, Event::Permission(_))
            })
            .await
        else {
            unreachable!()
        };
        assert!(!permission.for_session);
        engine
            .decide(person, conversation, &permission.id, decision)
            .await
            .unwrap();
    }
    heard.settled(conversation).await;
    assert!(!world.folder.join("one.txt").exists());
    assert!(world.folder.join("two.txt").exists());
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repository_whose_hooks_are_a_link_is_not_walled_in() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, _heard) = world.engine(LONG).await;
    if let Some(missing) = engine.missing() {
        eprintln!("skipped: no wall here: {missing}");
        return;
    }
    // What a job that made the repository could leave for the next one: a link to what it may not read.
    let keys = world.data.parent().unwrap().join("person/.ssh");
    put(&keys.join("id_ed25519"), "PLANTED key of the person\n");
    git(&world.folder, &["init", "-q"]).await;
    std::fs::remove_dir_all(world.folder.join(".git/hooks")).unwrap();
    std::os::unix::fs::symlink(&keys, world.folder.join(".git/hooks")).unwrap();
    let job = world.job(Approval::Never, &["bash"]);
    let refused = engine
        .say(world.person(), ConversationId::new(), &job, "hello")
        .await;
    assert!(
        refused
            .as_ref()
            .is_err_and(|e| e.to_string().contains("is a link")),
        "{refused:?}"
    );
    assert_eq!(world.model.asked().len(), 0);
    engine.shutdown().await;
}

#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn a_system_that_cannot_make_the_wall_says_why() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, _heard) = world
        .engine_with(Config {
            walls: Walls::System {
                helper: "/nowhere/vera-runner".into(),
            },
            ..world.config(LONG)
        })
        .await;
    assert!(
        matches!(
            engine.missing(),
            Some(Missing::Refused { .. } | Missing::Bubblewrap)
        ),
        "{:?}",
        engine.missing()
    );
    engine.shutdown().await;
}

/// What the wall costs, printed: `cargo test -p vera-runner --test omp -- --ignored what_the_wall_costs --nocapture`.
#[tokio::test(flavor = "multi_thread")]
#[ignore = "a measure, not a check"]
async fn what_the_wall_costs() {
    for walls in [true, false, true, false] {
        let Some(world) = World::new().await else {
            return;
        };
        let person = world.person();
        let config = world.config(LONG);
        let config = if walls {
            config
        } else {
            Config {
                walls: Walls::Off,
                ..config
            }
        };
        let (engine, mut heard) = world.engine_with(config).await;
        let job = world.job(Approval::Never, &["bash"]);
        let mut starts = Vec::new();
        for _ in 0..5 {
            let conversation = ConversationId::new();
            let start = Instant::now();
            engine
                .say(person, conversation, &job, "@@say hi")
                .await
                .unwrap();
            heard.settled(conversation).await;
            starts.push(start.elapsed().as_millis());
        }
        starts.sort_unstable();
        // Many small files written, listed, read and removed, then many short programs.
        let work = "python3 -c 'import os,time,subprocess\nt=time.time()\nos.makedirs(\"many\")\nfor i in range(5000): open(\"many/%d\"%i,\"w\").write(\"x\"*100)\nfor r in range(3):\n for n in os.listdir(\"many\"): open(\"many/\"+n).read()\nfor i in range(5000): os.remove(\"many/%d\"%i)\nprint(\"files\",int((time.time()-t)*1000))\nt=time.time()\nfor i in range(200): subprocess.run([\"/bin/true\" if os.path.exists(\"/bin/true\") else \"/usr/bin/true\"])\nprint(\"programs\",int((time.time()-t)*1000))'";
        let conversation = ConversationId::new();
        engine
            .say(
                person,
                conversation,
                &job,
                &script(&[("bash", json!({ "command": work }))]),
            )
            .await
            .unwrap();
        allowing(&engine, &mut heard, person, conversation).await;
        let answer = answers(world.model.asked().last().unwrap()).join(" ");
        println!(
            "walls={walls} missing={:?} start_ms={starts:?} {}",
            engine.missing(),
            answer.replace('\n', " ")
        );
        engine.shutdown().await;
    }
}
