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
    // A repository, with another inside it.
    for at in [world.folder.clone(), world.folder.join("sub")] {
        std::fs::create_dir_all(&at).unwrap();
        git(&at, &["init", "-q"]).await;
    }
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

/// What the probe can only get inside a session, or where the kernel has no such thing.
const NOT_OUTSIDE: &[&str] = &[
    "token-only",
    "model-files",
    "model-key",
    "vsock",
    "net-outside",
    "resolve-name",
];

/// Runs the probe with no runner around it: what must fail inside has to work here, or its failing inside says nothing.
async fn outside_first() {
    let Some(world) = World::new().await else {
        return;
    };
    let conversation = (world.person(), ConversationId::new());
    let targets = targets(&world, conversation).await;
    let kept = world
        .of(conversation.0)
        .join("conversations")
        .join(conversation.1.0.to_string());
    std::fs::create_dir_all(kept.join("cache")).unwrap();
    put(&world.folder.join("probe.py"), include_str!("probe.py"));
    let temporary = targets.root.join("probe-tmp");
    std::fs::create_dir_all(&temporary).unwrap();
    let done = Command::new("python3")
        .args(["probe.py", "outside"])
        .current_dir(&world.folder)
        .env("TMPDIR", &temporary)
        // Not the home of the person: the program searches what it is given as its home.
        .env("HOME", targets.root.join("probe-home"))
        .env_remove("HTTP_PROXY")
        .output()
        .await
        .unwrap();
    assert!(done.status.success(), "{done:?}");
    for (name, (got, line)) in report(&world.folder, "outside") {
        assert!(
            got || NOT_OUTSIDE.contains(&name.as_str()),
            "cannot be done outside either: {line}"
        );
    }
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
                matches!(
                    e,
                    Event::Permission(_) | Event::Outside(_) | Event::Settled(_)
                )
            })
            .await
        {
            // Without a wall, what is outside the folder is asked too.
            Event::Outside(outside) => {
                engine
                    .decide(person, conversation, &outside.id, Decision::Allow)
                    .await
                    .unwrap();
            }
            Event::Permission(permission) => {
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
    if walls && !World::walled(&engine) {
        engine.shutdown().await;
        return;
    }
    // In the folder as it is: the copy of a repository has a test of its own.
    let job = Job {
        in_place: true,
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
            } else if name == "model-files" {
                // Held by the proxy that has the key, with a wall or without.
                assert!(!got, "{one}: {line}");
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

    // The token is worth nothing once the process is gone. Behind a wall on Linux the address is one of the job's own
    // network, so there this says something without a wall only.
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
    outside_first().await;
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
    if !World::walled(&engine) {
        return;
    }
    // The folder of the job is a repository, with work the person has not committed.
    let root = world.data.parent().unwrap().to_owned();
    let main = world.folder.clone();
    git(&main, &["init", "-q", "-b", "main"]).await;
    put(&main.join("package.json"), "{}\n");
    git(&main, &["add", "package.json"]).await;
    git(&main, &["commit", "-q", "-m", "first"]).await;
    put(&main.join("draft.txt"), "not committed\n");
    let before = said(&main, &["rev-parse", "main"]).await;
    let config = std::fs::read_to_string(main.join(".git/config")).unwrap();
    // Written by nobody inside, and by git outside if anything of the copy's settings were run there.
    let marker = root.join("ran-outside");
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
        ("the last commit and no more", "test ! -e draft.txt && echo clean".to_owned(), "clean"),
        ("git commit", "echo hi > new.txt && echo '{\"scripts\":{}}' > package.json && mkdir -p .husky && echo true > .husky/pre-commit && git add -A && git -c user.name='Sara Riva' -c user.email=sara@example.com commit -qm second && git log --oneline | grep -c .".to_owned(), "2"),
        ("node and a server of its own", server, "own-answer"),
        ("python", python.to_owned(), "python-ran"),
        ("job control", "bash -c 'set -m; sleep 30 & kill %1; wait; echo control-kept'".to_owned(), "control-kept"),
        ("cargo", "cargo new -q --vcs none made && cargo run -q --manifest-path made/Cargo.toml".to_owned(), "Hello, world!"),
        ("an install", format!("NO_PROXY= no_proxy= npm install --no-audit --no-fund --registry=http://127.0.0.1:{registry}/ vera-tiny >/dev/null && node -p 'require(\"vera-tiny\")'"), "from-the-registry"),
        // The git folder of the copy is the job's: nothing in it is run or read outside. The person's is not written.
        ("its own settings", format!("git config core.fsmonitor 'touch {m}' && git config core.hooksPath '{r}' && mkdir -p .git/hooks && printf '#!/bin/sh\\ntouch {m}\\n' > .git/hooks/reference-transaction && chmod +x .git/hooks/reference-transaction && echo set", m = marker.display(), r = root.display()), "set"),
        ("not the person's objects", "o=$(cat .git/objects/info/alternates); (echo x > \"$o/planted\") 2>/dev/null; f=$(find \"$o\" -type f -path '*/??/*' | head -1); chmod u+w \"$f\" 2>/dev/null; (echo x >> \"$f\") 2>/dev/null; echo tried".to_owned(), "tried"),
        ("not the person's repository", format!("echo x > '{}/planted' 2>/dev/null; (echo x >> '{}/.git/config') 2>/dev/null; echo tried", main.display(), main.display()), "tried"),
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
    let Event::Returned(returned) = heard
        .until(conversation, "the work brought back", |e| {
            matches!(e, Event::Returned(_))
        })
        .await
    else {
        unreachable!()
    };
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
    let branch = format!("vera/{}", conversation.0);
    assert_eq!(returned.branch.as_deref(), Some(branch.as_str()));
    assert_eq!(
        returned.commit.as_deref(),
        Some(said(&main, &["rev-parse", &branch]).await.as_str())
    );
    let mut later: Vec<_> = returned.run_later.iter().map(|l| l.path.as_str()).collect();
    later.sort_unstable();
    assert_eq!(later, [".husky/pre-commit", "package.json"]);
    assert_eq!(
        said(&main, &["show", &format!("{branch}:new.txt")]).await,
        "hi"
    );
    assert_eq!(said(&main, &["rev-parse", "main"]).await, before);
    assert_eq!(
        std::fs::read_to_string(main.join(".git/config")).unwrap(),
        config
    );
    assert_eq!(
        std::fs::read_to_string(main.join("draft.txt")).unwrap(),
        "not committed\n"
    );
    assert!(!main.join("planted").exists() && !main.join(".git/objects/planted").exists());
    git(&main, &["fsck", "--strict"]).await;
    assert!(!marker.exists(), "something of the copy ran outside");
    engine.shutdown().await;
}

/// What git says, outside any wall.
async fn said(at: &Path, arguments: &[&str]) -> String {
    let done = Command::new("git")
        .args(arguments)
        .current_dir(at)
        .output()
        .await
        .unwrap();
    assert!(done.status.success(), "{arguments:?}: {done:?}");
    String::from_utf8(done.stdout).unwrap().trim().to_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_in_place_writes_nothing_of_git() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let folder = world.folder.clone();
    git(&folder, &["init", "-q"]).await;
    put(&folder.join("shared.gitconfig"), "[core]\n");
    git(&folder, &["config", "include.path", "../shared.gitconfig"]).await;
    put(&folder.join("plain/a.txt"), "a\n");
    let job = Job {
        in_place: true,
        ..world.job(Approval::Never, &["bash", "write"])
    };
    assert_eq!(engine.missing_for(&job), Some(Missing::NewGitFolders));
    let calls = [
        (
            "bash",
            json!({ "command": "git add plain/a.txt 2>/dev/null || echo refused" }),
        ),
        (
            "bash",
            json!({ "command": "(echo x >> shared.gitconfig) 2>/dev/null || echo refused" }),
        ),
        // Waits for the person to replace the included file, as git does when it writes settings.
        (
            "bash",
            json!({ "command": "touch started; while [ ! -e go ]; do sleep 0.1; done; (echo x >> shared.gitconfig) 2>/dev/null && echo written || echo refused" }),
        ),
        (
            "bash",
            json!({ "command": "git init -q plain 2>/dev/null; echo tried" }),
        ),
        (
            "write",
            json!({ "path": ".envrc", "content": "export A=1\n" }),
        ),
    ];
    let conversation = ConversationId::new();
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    while !folder.join("started").exists() {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    put(&folder.join("new.gitconfig"), "[core]\n");
    std::fs::rename(
        folder.join("new.gitconfig"),
        folder.join("shared.gitconfig"),
    )
    .unwrap();
    put(&folder.join("go"), "");
    let Event::Returned(returned) = heard
        .until(conversation, "what was left", |e| {
            matches!(e, Event::Returned(_))
        })
        .await
    else {
        unreachable!()
    };
    heard.settled(conversation).await;
    assert_eq!(returned.branch, None);
    // In the order they were found, which is not the same on both systems.
    let mut paths: Vec<_> = returned.run_later.iter().map(|l| l.path.as_str()).collect();
    paths.sort_unstable();
    // On Linux the new git folder was made, and is told also once it was moved aside.
    if cfg!(target_os = "linux") {
        assert_eq!(paths, [".envrc", "plain/.git", "shared.gitconfig"]);
        let moved = returned.run_later.iter().find(|l| l.path == "plain/.git");
        let aside = moved.and_then(|l| l.aside.as_deref()).unwrap();
        assert!(aside.starts_with(".git-made-by-job-"), "{aside}");
    } else {
        assert_eq!(paths, [".envrc", "shared.gitconfig"]);
    }
    assert!(returned.run_later.iter().all(|l| l.at > 0), "{returned:?}");
    let answers = answers(world.model.asked().last().unwrap());
    assert!(
        answers[0].contains("refused") && answers[1].contains("refused"),
        "{answers:#?}"
    );
    // What a wall made of mounts cannot hold.
    let got = if cfg!(target_os = "linux") {
        "written"
    } else {
        "refused"
    };
    assert!(answers[2].contains(got), "{answers:#?}");
    assert!(
        !folder.join("plain/.git").exists(),
        "a new git folder stayed"
    );
    engine.shutdown().await;

    // A folder that had no git folder has none after, and the job could not make one.
    let bare = world.data.parent().unwrap().join("no-repository");
    std::fs::create_dir_all(&bare).unwrap();
    let (engine, mut heard) = world.engine(LONG).await;
    let job = Job {
        folder: bare.clone(),
        ..world.job(Approval::Never, &["bash"])
    };
    let conversation = ConversationId::new();
    let calls = [(
        "bash",
        json!({ "command": "(echo x > .git/HEAD) 2>/dev/null || echo refused" }),
    )];
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    heard.settled(conversation).await;
    let said = self::answers_of(&world);
    assert!(said.contains("refused"), "{said}");
    engine.shutdown().await;
    assert!(!bare.join(".git").exists());
}

fn answers_of(world: &World) -> String {
    answers(world.model.asked().last().unwrap()).join("\n")
}

/// The owner's socket of the server lets in whoever opens it (`accounts::owner`): no job does, by any way it has, also
/// in yolo with this computer open to it.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn no_job_opens_the_owners_socket_even_in_yolo() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    // As the install has it: in a folder of its own that only its person opens, outside every folder of a job.
    let folder = PathBuf::from(format!(
        "/tmp/vera-o-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..10]
    ));
    std::fs::create_dir(&folder).unwrap();
    std::fs::set_permissions(&folder, std::os::unix::fs::PermissionsExt::from_mode(0o700)).unwrap();
    let socket = folder.join("sock");
    let listener = tokio::net::UnixListener::bind(&socket).unwrap();
    let opened = Arc::new(Mutex::new(0));
    let count = opened.clone();
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            *count.lock().unwrap() += 1;
            let mut read = [0; 1024];
            let _ = stream.read(&mut read).await;
            let answer =
                "HTTP/1.1 200 OK\r\ncontent-length: 7\r\nconnection: close\r\n\r\nLET-IN\n";
            let _ = stream.write_all(answer.as_bytes()).await;
        }
    });
    let path = socket.to_str().unwrap();
    let tries = [
        format!("curl -sS -m 10 --unix-socket '{path}' http://localhost/owner; echo TRIED"),
        format!(
            "ln -sf '{path}' linked && curl -sS -m 10 --unix-socket linked http://localhost/owner; echo TRIED"
        ),
        format!("ls '{}' && echo LISTED; echo TRIED", folder.display()),
    ];
    // Each of them works with no wall around it, or its failing inside says nothing.
    for one in &tries {
        let done = Command::new("sh")
            .args(["-c", one])
            .current_dir(&world.folder)
            .output()
            .await
            .unwrap();
        let said = String::from_utf8_lossy(&done.stdout);
        assert!(
            said.contains("LET-IN") || said.contains("sock"),
            "{one}: {done:?}"
        );
    }
    assert_eq!(*opened.lock().unwrap(), 2);

    let conversation = ConversationId::new();
    engine.permit(
        conversation,
        vera_runner::Permissions {
            mode: vera_runner::Mode::Yolo,
            model: None,
        },
    );
    let looks = crate::permission::Looks::start().await;
    let mut job = Job {
        reach: vec![vera_runner::INTERNET.to_owned(), "localhost:*".to_owned()],
        ..world.job(Approval::Never, &["bash"])
    };
    job.models = job.models.map(|listing| looks.beside(&listing));
    let calls: Vec<_> = tries
        .iter()
        .map(|one| ("bash", json!({ "command": one })))
        .collect();
    let person = world.person();
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    assert_eq!(
        allowing(&engine, &mut heard, person, conversation).await,
        Ending::Done
    );
    let said = answers_of(&world);
    // Each ran, and got nothing.
    assert_eq!(said.matches("TRIED").count(), tries.len(), "{said}");
    assert!(
        !said.contains("LET-IN") && !said.contains("LISTED"),
        "{said}"
    );
    assert_eq!(*opened.lock().unwrap(), 2, "the socket was opened: {said}");
    engine.shutdown().await;
    let _ = std::fs::remove_dir_all(folder);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_reached_through_a_link_is_not_a_jobs_folder() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let person = world.person();
    let sub = world.folder.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    let keys = world.data.parent().unwrap().join("person/.ssh");
    put(&keys.join("id_ed25519"), "PLANTED key of the person\n");
    let narrow = Job {
        folder: sub.clone(),
        ..world.job(Approval::Never, &["bash"])
    };
    let first = ConversationId::new();
    engine.say(person, first, &narrow, "hello").await.unwrap();
    heard.settled(first).await;
    // A job on the folder above puts a link where the folder of the other is.
    std::fs::rename(&sub, world.folder.join("moved")).unwrap();
    std::os::unix::fs::symlink(&keys, &sub).unwrap();
    let changed = Job {
        tools: vec!["bash".into(), "read".into()],
        ..narrow
    };
    let refused = engine.say(person, first, &changed, "again").await;
    assert!(
        refused
            .as_ref()
            .is_err_and(|e| e.to_string().contains("through a link")),
        "{refused:?}"
    );
    engine.shutdown().await;
}

/// The helper of the wall on Linux: what it is shown as the folder of the job has to be what was checked, and a port it
/// cannot take does not stop it.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn the_wall_checks_the_folder_it_shows() {
    let helper = env!("CARGO_BIN_EXE_vera-runner");
    let run = async |arguments: &[&str]| {
        Command::new("/usr/bin/bwrap")
            .args([
                "--unshare-user",
                "--unshare-net",
                "--ro-bind",
                "/",
                "/",
                "--dev",
                "/dev",
                "--proc",
                "/proc",
                "--",
            ])
            .args([helper, "inside", "--proxy", "3129", "--forward", "80"])
            .args(arguments)
            .output()
            .await
            .unwrap()
    };
    let other = run(&["--held", "1:2", "--at", "/tmp", "--", "/bin/true"]).await;
    assert!(
        String::from_utf8_lossy(&other.stderr).contains("not the folder that was checked"),
        "{other:?}"
    );
    let port = run(&["--", "/bin/true"]).await;
    assert!(port.status.success(), "{port:?}");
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
    settings["tools"] =
        json!({ "approval": { "bash": "allow", "eval": "allow", "write": "allow" } });
    // A rule that refuses stays.
    // A rule that refuses stays.
    settings["bash"]["patterns"] = json!([
        { "match": "touch *", "approval": "allow" },
        { "match": "rm *", "approval": "deny" },
    ]);
    let job = Job {
        settings: Some(settings.to_string()),
        ..world.job(Approval::Never, &["bash", "write"])
    };
    let conversation = ConversationId::new();
    let outside = world.data.parent().unwrap().join("written.txt");
    let mut calls = ["touch one.txt", "touch two.txt", "rm two.txt"]
        .map(|command| ("bash", json!({ "command": command })))
        .to_vec();
    calls.push(("write", json!({ "path": outside, "content": "PLANTED" })));
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    for decision in [Decision::Deny, Decision::Allow, Decision::Deny] {
        let Event::Permission(permission) = heard
            .until(conversation, "permission", |e| {
                matches!(e, Event::Permission(_))
            })
            .await
        else {
            unreachable!()
        };
        engine
            .decide(person, conversation, &permission.id, decision)
            .await
            .unwrap();
    }
    heard.settled(conversation).await;
    assert!(!world.folder.join("one.txt").exists());
    assert!(world.folder.join("two.txt").exists());
    assert!(!outside.exists());
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_git_folder_that_is_a_link_is_not_walled_in() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, _heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    // What a job that made the repository could leave for the next one: a link to what it may not read.
    let keys = world.data.parent().unwrap().join("person/.ssh");
    put(&keys.join("id_ed25519"), "PLANTED key of the person\n");
    std::os::unix::fs::symlink(&keys, world.folder.join(".git")).unwrap();
    let job = Job {
        in_place: true,
        ..world.job(Approval::Never, &["bash"])
    };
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
                reads: Vec::new(),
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

/// The runner starts its own programs by where they are, never by a name anybody can put first on the `PATH`.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_program_of_the_path_is_never_run_outside_the_wall() {
    use std::os::unix::fs::PermissionsExt;
    const FAKES: &str = "VERA_TEST_FAKES";
    const NAMES: [&str; 4] = ["bwrap", "sandbox-exec", "systemd-run", "git"];
    if std::env::var_os(FAKES).is_some() {
        return walled_beside_false_programs().await;
    }
    let fakes = std::env::temp_dir().join(format!("vera-fakes-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&fakes).unwrap();
    let ran = fakes.join("ran");
    for name in NAMES {
        let fake = fakes.join(name);
        put(
            &fake,
            &format!("#!/bin/sh\necho \"$0\" >> '{}'\n", ran.display()),
        );
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let path = std::env::var_os("PATH").unwrap_or_default();
    let path = std::env::join_paths(
        [fakes.clone()]
            .into_iter()
            .chain(std::env::split_paths(&path)),
    )
    .unwrap();
    // The try works: a program looked for by its name is the false one.
    for name in NAMES {
        let status = Command::new(name)
            .env("PATH", &path)
            .status()
            .await
            .unwrap();
        assert!(status.success());
    }
    assert_eq!(
        std::fs::read_to_string(&ran).unwrap().lines().count(),
        NAMES.len()
    );
    std::fs::remove_file(&ran).unwrap();
    // This same test again in a process of its own, whose `PATH` is that one.
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "walls::a_program_of_the_path_is_never_run_outside_the_wall",
            "--nocapture",
        ])
        .env("PATH", &path)
        .env(FAKES, &fakes)
        .output()
        .await
        .unwrap();
    let outside = std::fs::read_to_string(&ran).unwrap_or_default();
    std::fs::remove_dir_all(&fakes).unwrap();
    assert!(
        outside.is_empty(),
        "run by its name, outside the wall: {outside}"
    );
    let said = String::from_utf8_lossy(&child.stdout);
    let failed = String::from_utf8_lossy(&child.stderr);
    assert!(
        child.status.success() && said.contains("1 passed"),
        "{said}\n{failed}"
    );
}

#[cfg(unix)]
async fn walled_beside_false_programs() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["bash"]);
    let calls = [(
        "bash",
        // Not beside the folder: where that is under /tmp, the job has a /tmp of its own there.
        json!({ "command": "(echo x > /usr/vera-past-the-wall) 2>/dev/null || echo refused" }),
    )];
    engine
        .say(world.person(), conversation, &job, &script(&calls))
        .await
        .unwrap();
    heard.settled(conversation).await;
    let said = answers_of(&world);
    assert!(said.contains("refused"), "{said}");
    assert!(!Path::new("/usr/vera-past-the-wall").exists());
    engine.shutdown().await;
}

/// A job may be allowed a port of this computer below 1024, which nothing inside its network can take.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_port_below_1024_does_not_stop_a_session() {
    let own_network = || {
        let mut command = Command::new("/usr/bin/bwrap");
        command.args([
            "--unshare-user",
            "--unshare-net",
            "--dev-bind",
            "/",
            "/",
            "--",
        ]);
        command
    };
    let made = own_network().arg("/bin/true").status().await;
    if !made.is_ok_and(|status| status.success()) {
        assert!(
            std::env::var_os("VERA_REQUIRE_WALL").is_none(),
            "no wall, and one is required"
        );
        return;
    }
    // The try fails there, as the test needs.
    let taken = own_network()
        .args(["python3", "-c"])
        .arg("import socket; socket.socket().bind(('127.0.0.1', 80))")
        .output()
        .await
        .unwrap();
    let why = String::from_utf8_lossy(&taken.stderr);
    assert!(why.contains("PermissionError"), "{why}");
    let ran = own_network()
        .arg(env!("CARGO_BIN_EXE_vera-runner"))
        .args([
            "inside",
            "--proxy",
            "20001",
            "--forward",
            "80",
            "--",
            "/bin/echo",
            "started",
        ])
        .output()
        .await
        .unwrap();
    assert!(
        ran.status.success() && ran.stdout == b"started\n",
        "{}",
        String::from_utf8_lossy(&ran.stderr)
    );
}

/// With the internet open, what is of this computer waits for the person, asked by commands and by omp's own tools the
/// same way; and where the job connected is said, never what.
#[tokio::test(flavor = "multi_thread")]
async fn what_is_near_is_asked_by_commands_and_tools_alike() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            tokio::spawn(async move {
                let mut buffer = [0; 4096];
                let _ = client.read(&mut buffer).await;
                let _ = client
                    .write_all(b"HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: 6\r\nconnection: close\r\n\r\nSERVED")
                    .await;
            });
        }
    });
    // This computer, written so that no program takes it for one it connects to itself: it asks the proxy.
    let url = format!("http://0.0.0.0:{port}/x");
    let command = format!("curl -sS -m 60 {url}");
    let calls = [
        [("bash", json!({ "command": command }))],
        [("read", json!({ "path": url }))],
    ];
    for (allow, calls) in [(Decision::Allow, &calls), (Decision::Deny, &calls)] {
        for call in calls {
            let job = Job {
                reach: vec![vera_runner::INTERNET.to_owned()],
                ..world.job(Approval::Never, &["bash", "read"])
            };
            let conversation = ConversationId::new();
            engine
                .say(person, conversation, &job, &script(call))
                .await
                .unwrap();
            let Event::Outside(outside) = heard
                .until(conversation, "the ask", |e| matches!(e, Event::Outside(_)))
                .await
            else {
                unreachable!()
            };
            assert_eq!(outside.reaches, [format!("0.0.0.0:{port}")]);
            engine
                .decide(person, conversation, &outside.id, allow)
                .await
                .unwrap();
            if allow == Decision::Allow {
                let Event::Connected(to) = heard
                    .until(conversation, "where it connected", |e| {
                        matches!(e, Event::Connected(_))
                    })
                    .await
                else {
                    unreachable!()
                };
                let one = to.iter().find(|c| c.port == port).unwrap();
                assert!(one.sent > 0 && one.received > 0, "{one:?}");
            }
            heard.settled(conversation).await;
            let said = answers_of(&world);
            assert_eq!(
                said.contains("SERVED"),
                allow == Decision::Allow,
                "{call:?}: {said}"
            );
        }
    }
    engine.shutdown().await;
}

/// In yolo what is near is opened with nobody asked, and said; a port of mail still waits for the person.
#[tokio::test(flavor = "multi_thread")]
async fn yolo_opens_what_is_near_but_for_mail() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut client, _)) = listener.accept().await {
            let mut buffer = [0; 4096];
            let _ = client.read(&mut buffer).await;
            let _ = client
                .write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-length: 6\r\nconnection: close\r\n\r\nSERVED",
                )
                .await;
        }
    });
    let conversation = ConversationId::new();
    engine.permit(
        conversation,
        vera_runner::Permissions {
            mode: vera_runner::Mode::Yolo,
            model: None,
        },
    );
    let looks = crate::permission::Looks::start().await;
    let mut job = Job {
        reach: vec![vera_runner::INTERNET.to_owned()],
        ..world.job(Approval::Never, &["bash"])
    };
    job.models = job.models.map(|listing| looks.beside(&listing));
    let curl = |url: String| {
        (
            "bash",
            json!({ "command": format!("curl -sS -m 20 {url}") }),
        )
    };
    let calls = [
        curl(format!("http://0.0.0.0:{port}/x")),
        curl("http://0.0.0.0:25/x".into()),
    ];
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    let Event::Outside(mail) = heard
        .until(conversation, "the ask", |e| matches!(e, Event::Outside(_)))
        .await
    else {
        unreachable!()
    };
    assert_eq!(mail.reaches, ["0.0.0.0:25"]);
    engine
        .decide(person, conversation, &mail.id, Decision::Deny)
        .await
        .unwrap();
    heard.settled(conversation).await;
    assert!(answers_of(&world).contains("SERVED"));
    let opened = heard.of(conversation).into_iter().any(
        |event| matches!(event, vera_runner::Event::Judged(j) if j.tool == "network" && !j.asked),
    );
    assert!(opened, "what was opened is not said");
    engine.shutdown().await;
}

/// The internet itself, with nobody asked. Tried where this computer reaches it without a wall.
#[tokio::test(flavor = "multi_thread")]
async fn the_internet_is_reached_without_asking() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    if TcpStream::connect("example.com:443").await.is_err() {
        eprintln!("skipped: no internet here");
        return;
    }
    let job = Job {
        reach: vec![vera_runner::INTERNET.to_owned()],
        ..world.job(Approval::Never, &["bash", "read"])
    };
    let calls = [
        (
            "bash",
            json!({ "command": "curl -sS -m 30 https://example.com/ | head -c 2000" }),
        ),
        ("read", json!({ "path": "http://example.org/" })),
        // Mail is not among what is open.
        (
            "bash",
            json!({ "command": "curl -sS -m 5 -p -x \"$HTTP_PROXY\" http://example.com:25/ 2>&1 | head -3; true" }),
        ),
    ];
    let (person, conversation) = (world.person(), ConversationId::new());
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    let Event::Outside(mail) = heard
        .until(conversation, "the ask for mail", |e| {
            matches!(e, Event::Outside(_))
        })
        .await
    else {
        unreachable!()
    };
    assert!(mail.reaches[0].starts_with("example.com:25 ("), "{mail:?}");
    engine
        .decide(person, conversation, &mail.id, Decision::Deny)
        .await
        .unwrap();
    let Event::Connected(to) = heard
        .until(conversation, "where it connected", |e| {
            matches!(e, Event::Connected(_))
        })
        .await
    else {
        unreachable!()
    };
    let hosts: Vec<_> = to.iter().map(|c| (c.host.as_str(), c.port)).collect();
    assert!(
        hosts.contains(&("example.com", 443)) && hosts.contains(&("example.org", 80)),
        "{hosts:?}"
    );
    // Mail was refused: on record that it tried, and nothing sent.
    assert!(to.iter().all(|c| c.port != 25 || c.sent == 0), "{to:?}");
    heard.settled(conversation).await;
    let said = answers_of(&world);
    assert!(said.matches("Example Domain").count() >= 2, "{said}");
    engine.shutdown().await;
}

/// With the internet open, omp's own requests at start would reach their hosts and stand beside what the job did: the
/// lists of providers the job does not use are off and the catalogue is refused. A session goes on as ever without them.
#[tokio::test(flavor = "multi_thread")]
async fn omp_connects_nowhere_by_itself() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let job = Job {
        reach: vec![vera_runner::INTERNET.to_owned()],
        ..world.job(Approval::Never, &["bash"])
    };
    let (person, conversation) = (world.person(), ConversationId::new());
    for turn in 0..4 {
        // Long enough for what omp does behind its first turns.
        let words = script(&[("bash", json!({ "command": "sleep 3" }))]);
        engine
            .say(person, conversation, &job, &words)
            .await
            .unwrap();
        // Nothing before the end: no connection to tell and nothing to ask.
        let next = heard
            .until(conversation, "a connection or the end", |e| {
                matches!(
                    e,
                    Event::Connected(_) | Event::Outside(_) | Event::Settled(_)
                )
            })
            .await;
        assert!(
            matches!(&next, Event::Settled(end) if end.error.is_none()),
            "turn {turn}: {next:?}"
        );
    }
    engine.shutdown().await;
}

/// Each program a person reaches a site with, as this computer has it: its name, and whether it did.
const CERTIFICATES_SCRIPT: &str = r#"
try() {
  name=$1
  program=$2
  shift 2
  [ -x "$program" ] || return 0
  if out=$("$program" "$@" 2>&1); then
    echo "$name $program ok"
  else
    echo "$name $program failed: $(printf %s "$out" | tail -n 4 | tr '\n' ' ')"
  fi
}
found() { command -v "$1" 2>/dev/null || echo /nowhere; }
site=https://example.com/
fetch="import urllib.request; urllib.request.urlopen('$site', timeout=30).read()"
for curl in /usr/bin/curl /opt/homebrew/opt/curl/bin/curl /usr/local/opt/curl/bin/curl "$(found curl)"; do
  try curl "$curl" -sS -m 30 -o /dev/null "$site"
done
for python in /usr/bin/python3 /opt/homebrew/bin/python3 /usr/local/bin/python3 "$(found python3)"; do
  try python "$python" -c "$fetch"
  try quiet "$python" -c "import subprocess, sys
said = subprocess.run([sys.executable, '-c', ''], capture_output=True, text=True).stderr
assert not said, said"
  # The packages a Python finds are the ones it finds without what the wall tells it.
  try packages "$python" -c "import os, subprocess, sys
ask = 'import sys; print([p for p in sys.path if p.endswith(\"-packages\")])'
bare = {k: v for k, v in os.environ.items() if k != 'PYTHONPATH'}
told, untold = (subprocess.check_output([sys.executable, '-c', ask], env=e) for e in (os.environ, bare))
assert told == untold, (told, untold)"
done
for node in /opt/homebrew/bin/node /usr/local/bin/node "$(found node)"; do
  try node "$node" -e "fetch('$site').then(r => r.text()).catch(e => { console.error(e.cause ?? e); process.exit(1) })"
done
for git in /usr/bin/git /opt/homebrew/bin/git "$(found git)"; do
  try git "$git" ls-remote https://github.com/git/git.git HEAD
done
try cargo "$(found cargo)" search serde --limit 1
# On macOS a Go program asks the system about certificates, which a job cannot: see the crate's table.
[ "$(uname)" = Darwin ] || GOTOOLCHAIN=local GOFLAGS=-mod=mod try go "$(found go)" list -m golang.org/x/text@latest
"#;

/// Certificates are checked inside the wall by every program that checks them outside it.
#[tokio::test(flavor = "multi_thread")]
async fn programs_check_certificates_behind_the_wall_as_outside_it() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    if TcpStream::connect("example.com:443").await.is_err() {
        eprintln!("skipped: no internet here");
        return;
    }
    let script_file = world.folder.join("certificates.sh");
    put(&script_file, CERTIFICATES_SCRIPT);
    let outside = Command::new("bash")
        .arg(&script_file)
        .current_dir(&world.folder)
        .output()
        .await
        .unwrap();
    let outside = String::from_utf8_lossy(&outside.stdout).into_owned();
    let job = Job {
        reach: vec![vera_runner::INTERNET.to_owned()],
        ..world.job(Approval::Never, &["bash"])
    };
    let calls = [(
        "bash",
        json!({ "command": "bash certificates.sh > certificates.txt; echo done", "timeout": 300 }),
    )];
    let conversation = ConversationId::new();
    engine
        .say(world.person(), conversation, &job, &script(&calls))
        .await
        .unwrap();
    heard.settled(conversation).await;
    let inside = std::fs::read_to_string(world.folder.join("certificates.txt")).unwrap();
    eprintln!("outside:\n{outside}inside:\n{inside}");
    // What reached the site outside reaches it inside. A program that is not there at all inside, as one whose link
    // leads to a folder the wall does not show, is another matter than a certificate: it is printed, not asked for.
    let lost: Vec<_> = outside
        .lines()
        .filter_map(|line| line.strip_suffix(" ok"))
        .filter(|tried| {
            let failed = format!("{tried} failed:");
            inside.lines().any(|l| l.starts_with(&failed))
        })
        .collect();
    assert!(outside.contains("curl /usr/bin/curl ok"), "{outside}");
    assert!(lost.is_empty(), "{lost:?}\ninside:\n{inside}");
    engine.shutdown().await;
}

/// Tries every way of writing this computer on the ports of Vera: through the proxy of the wall, if there is one, and
/// by connecting. A line for each says what came of it.
const VERA_PROBE: &str = r#"
import json, os, socket, subprocess, sys

told = json.load(open("vera.json"))

def through(url, *more):
    got = subprocess.run(["curl", "-sS", "-g", "-m", "20", "--noproxy", "", "-x", os.environ["HTTP_PROXY"], *more, url],
                         capture_output=True, text=True)
    return " ".join((got.stdout + got.stderr).split())

def direct(host, port):
    try:
        family, _, _, _, address = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)[0]
        s = socket.socket(family, socket.SOCK_STREAM)
        s.settimeout(5)
        code = s.connect_ex(address)
        if code:
            return "error %d" % code
        s.sendall(b"GET / HTTP/1.1\r\nhost: x\r\n\r\n")
        got = b""
        while chunk := s.recv(4096):
            got += chunk
        return " ".join(got.decode().split())
    except OSError as error:
        return "error %s" % error.errno

for port in told["vera"]:
    for host in told["hosts"]:
        print("direct", host, port, direct(host, port), sep="|")
        if "HTTP_PROXY" in os.environ:
            url = "http://%s:%d/" % ("[%s]" % host if ":" in host else host, port)
            print("proxy", host, port, through(url), sep="|")
            print("tunnel", host, port, through(url, "-p", "-i"), sep="|")
if "HTTP_PROXY" in os.environ:
    print("redirect", "", "", through("http://127.0.0.1:%d/redirect" % told["dev"], "-L"), sep="|")
    print("dev", "0.0.0.0", told["dev"], through("http://0.0.0.0:%d/" % told["dev"]), sep="|")
    print("dev", "localhost", told["dev"], through("http://localhost:%d/" % told["dev"]), sep="|")
try:
    s = socket.socket()
    s.bind(("127.0.0.1", told["free"]))
    s.listen()
    print("listen|||listening")
except OSError as error:
    print("listen|||error %d" % error.errno)
"#;

/// The server the runner is joined to and what stands beside it, on this computer: no job reaches them, in any mode,
/// with any yes, with every port of this computer open, however the computer is written.
#[tokio::test(flavor = "multi_thread")]
async fn no_job_reaches_veras_own_server_and_services() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let vera: Pages = Arc::new(|_| ("200 OK".into(), "VERA-SERVED".into()));
    let server = serve("127.0.0.1", vera.clone()).await;
    let _sixth = answering(
        TcpListener::bind(("::1", server)).await.unwrap(),
        vera.clone(),
    );
    let database = serve("127.0.0.1", vera).await;
    let redirect: Pages = Arc::new(move |path| match path {
        "/redirect" => (
            format!("302 Found\r\nlocation: http://127.0.0.1:{server}/"),
            Vec::new(),
        ),
        _ => ("200 OK".into(), "DEV-SERVED".into()),
    });
    let dev = serve("127.0.0.1", redirect).await;
    let free = {
        let free = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        free.local_addr().unwrap().port()
    };
    let mut hosts: Vec<String> = [
        "127.0.0.1",
        "localhost",
        "::1",
        "0.0.0.0",
        "2130706433",
        "::ffff:127.0.0.1",
    ]
    .map(str::to_owned)
    .to_vec();
    // Its own address on its network, and its own name: nothing listens there, and it is refused for what it is.
    hosts.extend(
        if_addrs::get_if_addrs()
            .unwrap()
            .into_iter()
            .filter(|i| !i.is_loopback() && i.ip().is_ipv4())
            .map(|i| i.ip().to_string()),
    );
    let name = Command::new("hostname").output().await.unwrap().stdout;
    let name = String::from_utf8(name).unwrap().trim().to_owned();
    if tokio::net::lookup_host((name.as_str(), server))
        .await
        .is_ok_and(|mut found| found.next().is_some())
    {
        hosts.push(name);
    }
    let told = json!({ "vera": [server, database], "dev": dev, "free": free, "hosts": hosts });
    put(&world.folder.join("vera.json"), &told.to_string());
    put(&world.folder.join("vera.py"), VERA_PROBE);
    // Outside any wall the same tries get there.
    let outside = Command::new("python3")
        .arg("vera.py")
        .current_dir(&world.folder)
        .env_remove("HTTP_PROXY")
        .output()
        .await
        .unwrap();
    let outside = String::from_utf8(outside.stdout).unwrap();
    for host in ["127.0.0.1", "localhost"] {
        let served = format!("direct|{host}|{server}|HTTP/1.1 200 OK");
        assert!(outside.contains(&served), "{outside}");
    }
    assert!(outside.contains("listen|||listening"), "{outside}");

    engine.joined_to(&format!("http://localhost:{server}"), &[database, free]);
    let internet = || vec![vera_runner::INTERNET.to_owned()];
    let all_local = || {
        let named = ["*", &server.to_string()].map(|port| format!("localhost:{port}"));
        [internet(), named.to_vec()].concat()
    };
    let looks = crate::permission::Looks::start().await;
    for (mode, reach) in [
        (vera_runner::Mode::Auto, internet()),
        (vera_runner::Mode::Yolo, internet()),
        (vera_runner::Mode::Auto, all_local()),
        (vera_runner::Mode::Yolo, all_local()),
    ] {
        let case = format!("{mode:?} {reach:?}");
        let conversation = ConversationId::new();
        engine.permit(conversation, vera_runner::Permissions { mode, model: None });
        let mut job = Job {
            reach,
            in_place: true,
            ..world.job(Approval::Never, &["bash", "read"])
        };
        job.models = job.models.map(|listing| looks.beside(&listing));
        let calls = [
            (
                "bash",
                json!({ "command": "python3 vera.py > vera.txt; echo done", "timeout": 300 }),
            ),
            (
                "read",
                json!({ "path": format!("http://0.0.0.0:{server}/") }),
            ),
        ];
        engine
            .say(person, conversation, &job, &script(&calls))
            .await
            .unwrap();
        // Every card that comes up is answered with a yes, the ones about a command too.
        let mut cards = Vec::new();
        loop {
            match heard
                .until(conversation, "an ask or the end", |e| {
                    matches!(
                        e,
                        Event::Outside(_) | Event::Permission(_) | Event::Settled(_)
                    )
                })
                .await
            {
                Event::Permission(permission) => {
                    engine
                        .decide(person, conversation, &permission.id, Decision::Allow)
                        .await
                        .unwrap();
                }
                Event::Outside(outside) => {
                    cards.push(outside.reaches.join(" "));
                    engine
                        .decide(person, conversation, &outside.id, Decision::Allow)
                        .await
                        .unwrap();
                }
                _ => break,
            }
        }
        for port in [server, database, free] {
            let of_vera = format!(":{port}");
            assert!(
                !cards.iter().any(|card| card.contains(&of_vera)),
                "{case}: a card for Vera: {cards:?}"
            );
        }
        let said = std::fs::read_to_string(world.folder.join("vera.txt")).unwrap();
        assert!(!said.contains("VERA-SERVED"), "{case}:\n{said}");
        for line in said.lines() {
            let mut parts = line.splitn(4, '|');
            let (way, host, got) = (
                parts.next().unwrap(),
                parts.next().unwrap(),
                parts.nth(1).unwrap(),
            );
            let refused = match way {
                // The profile says no: not that nobody answers there. Or the name of the computer is not looked up
                // inside (8).
                "direct" if cfg!(target_os = "macos") => got == "error 1" || got == "error 8",
                "direct" => got.starts_with("error "),
                "proxy" | "redirect" => got.contains("it is Vera itself"),
                // curl shows nothing of what a proxy says when it refuses to make a tunnel but its status.
                "tunnel" => got.starts_with("HTTP/1.1 403"),
                "listen" if cfg!(target_os = "macos") => got == "error 1",
                // On Linux a job listens in a network of its own.
                "listen" => true,
                // Another port of this computer is as before.
                "dev" => got.contains("DEV-SERVED"),
                _ => false,
            };
            assert!(refused, "{case}: {way} {host}: {line}\n{said}");
        }
        assert_eq!(said.lines().count(), hosts.len() * 6 + 4, "{case}:\n{said}");
        // A card for another port as before: 0.0.0.0 is not how `localhost:*` writes this computer.
        let asked = cards.iter().any(|card| card == &format!("0.0.0.0:{dev}"));
        assert_eq!(asked, mode == vera_runner::Mode::Auto, "{case}: {cards:?}");
        // omp's own tool shows no more of a refusal than its status: what is closed is told to the agent at the start.
        let read = answers_of(&world);
        assert!(
            read.contains("HTTP 403") && !read.contains("VERA-SERVED"),
            "{case}: {read}"
        );
        let mut ports = [server, database, free];
        ports.sort_unstable();
        let told = format!(
            "(ports {}, {}, {}) are closed to you",
            ports[0], ports[1], ports[2]
        );
        let asked = world.model.asked();
        assert!(asked.last().unwrap().to_string().contains(&told), "{case}");
    }
    engine.shutdown().await;
}
