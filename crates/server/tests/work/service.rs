//! The runner as a real service of the person, from a join to its removal: launchd on macOS, `systemd --user` on Linux,
//! under a name that is a test's. It downloads omp as a person's computer does, is killed, stopped, moved to a release
//! that is broken and to a good one, and removed. The releases are built here, signed with a key made here.
//!
//! It installs a service of whoever runs it, so it is not part of `cargo test`:
//! `cargo test -p vera-server --test work service -- --ignored --nocapture`. It builds the runner twice and needs the
//! network for omp.

use crate::{
    fresh::Fresh,
    join::{Laptop, Running, approve},
    kit::{Server, program},
    model::Model,
    stage::{Folder, Screen, with_agent},
};
use minisign::{KeyPair, PublicKey, SecretKey, sign};
use std::{
    collections::HashMap,
    hash::{DefaultHasher, Hash, Hasher},
    io::Cursor,
    path::{Path, PathBuf},
    process::Command,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use vera_protocol::{Computer, Decision};

/// The name the releases of this system have.
fn asset() -> &'static str {
    vera_runner::computer::update::asset().unwrap()
}

/// Builds the runner of the release `version`, signed releases taken with `key`.
fn build(version: &str, key: &str, into: &Path) -> PathBuf {
    let target = Path::new(env!("CARGO_BIN_EXE_vera-server"))
        .ancestors()
        .nth(2)
        .unwrap()
        .join("service-test");
    let built = Command::new(env!("CARGO"))
        .args(["build", "--locked", "-p", "vera-runner", "--target-dir"])
        .arg(&target)
        .env("VERA_RUNNER_VERSION", version)
        .env("VERA_RUNNER_PUBLIC_KEY", key)
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .status()
        .unwrap();
    assert!(built.success());
    let program = into.join(format!("vera-runner-{version}"));
    std::fs::copy(target.join("debug/vera-runner"), &program).unwrap();
    program
}

/// The runners of two releases and the key that signs them: built here, or taken from the folder
/// `VERA_TEST_RUNNERS` on a machine with no compiler, which then holds the releases `old` (0.1.0) and `new` (0.3.0),
/// built with the public half of `runner.key`, an unencrypted secret key as the `minisign` crate writes one.
fn releases_built() -> (Folder, PathBuf, PathBuf, KeyPair) {
    let builds = Folder::new("builds");
    if let Some(given) = std::env::var_os("VERA_TEST_RUNNERS") {
        let given = PathBuf::from(given);
        let text = std::fs::read_to_string(given.join("runner.key")).unwrap();
        let key = SecretKey::from_unencrypted_box(text.into()).unwrap();
        let keys = KeyPair {
            pk: PublicKey::from_secret_key(&key).unwrap(),
            sk: key,
        };
        return (builds, given.join("old"), given.join("new"), keys);
    }
    let keys = KeyPair::generate_unencrypted_keypair().unwrap();
    let key = keys.pk.to_base64();
    let old = build("0.1.0", &key, &builds.0);
    let new = build("0.3.0", &key, &builds.0);
    (builds, old, new, keys)
}

/// A host of releases on this machine.
#[derive(Clone)]
struct Releases {
    address: String,
    files: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

impl Releases {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let releases = Self {
            address: format!("http://{}", listener.local_addr().unwrap()),
            files: Arc::default(),
        };
        let files = releases.files.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let files = files.clone();
                tokio::spawn(async move {
                    let mut read = Vec::new();
                    while !read.windows(4).any(|w| w == b"\r\n\r\n") {
                        if stream.read_buf(&mut read).await.unwrap_or(0) == 0 {
                            return;
                        }
                    }
                    let head = String::from_utf8_lossy(&read).into_owned();
                    let path = head.split(' ').nth(1).unwrap_or_default();
                    let file = files.lock().unwrap().get(path).cloned();
                    let (status, body) = match file {
                        Some(file) => ("200 OK", file),
                        None => ("404 Not Found", Vec::new()),
                    };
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
        releases
    }

    /// Publishes `file` as the release of `version`, signed with `keys`.
    fn publish(&self, version: &str, file: &[u8], keys: &KeyPair) {
        let comment = format!("app-v{version} {}", asset());
        let signature = sign(
            Some(&keys.pk),
            &keys.sk,
            Cursor::new(file),
            Some(&comment),
            None,
        )
        .unwrap()
        .into_string();
        let path = format!("/app-v{version}/{}", asset());
        let mut files = self.files.lock().unwrap();
        files.insert(format!("{path}.minisig"), signature.into_bytes());
        files.insert(path, file.to_vec());
    }
}

/// The server on a port that stays, told which runner it wants.
fn server(t: &Fresh, port: u16, wants: Option<(&str, &Releases)>) -> Server {
    let mut command = program(t);
    if let Some((version, releases)) = wants {
        command
            .env("VERA_RUNNER_VERSION", version)
            .env("VERA_RUNNER_DOWNLOADS", &releases.address);
    }
    command.args(["serve", "--listen", &format!("127.0.0.1:{port}")]);
    Server::spawn(command)
}

/// Where the systemd of whoever runs the test reads its units: not under the home the runner is given here. launchd
/// takes a definition from anywhere.
fn config() -> PathBuf {
    PathBuf::from(std::env::var_os("HOME").unwrap()).join(".config")
}

/// Takes the service and its data away however the test ends, by the test's own name alone.
struct Installed<'a> {
    computer: &'a Laptop,
    runner: PathBuf,
    name: String,
}

impl Drop for Installed<'_> {
    fn drop(&mut self) {
        let left = self.computer.data.0.join("vera-runner.folder").exists();
        if left {
            let _ = typed(self.computer, &self.runner, &["remove"]).status();
        }
        if cfg!(target_os = "macos") {
            let target = format!("gui/{}/{}", uid(), self.name);
            let _ = Command::new("/bin/launchctl")
                .args(["bootout", &target])
                .output();
        }
    }
}

fn uid() -> String {
    let said = Command::new("id").arg("-u").output().unwrap();
    String::from_utf8(said.stdout).unwrap().trim().to_owned()
}

/// A command of the runner as the person types it, with no omp of theirs: it brings its own.
fn typed(computer: &Laptop, runner: &Path, words: &[&str]) -> Command {
    let mut command = Command::new(runner);
    command
        .args(words)
        .env("HOME", &computer.home.0)
        .env("XDG_CONFIG_HOME", config())
        .env("VERA_DATA", &computer.data.0)
        .env("LANG", "C")
        .env_remove("LC_ALL")
        .env_remove("LC_MESSAGES")
        .env_remove("VERA_OMP");
    command
}

fn run(computer: &Laptop, runner: &Path, words: &[&str]) -> (i32, String) {
    let output = typed(computer, runner, words).output().unwrap();
    let said = format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    eprintln!("{words:?}: {said}");
    (output.status.code().unwrap_or(-1), said)
}

/// The process of the service, as `status` says it.
fn pid(computer: &Laptop, runner: &Path) -> Option<u32> {
    let (_, said) = run(computer, runner, &["status"]);
    let after = said.split("running, process ").nth(1)?;
    after.split_whitespace().next()?.parse().ok()
}

/// Processes whose command line names `path`.
fn processes(path: &Path) -> Vec<String> {
    let said = Command::new("ps")
        .args(["-axo", "pid=,command="])
        .output()
        .unwrap();
    let path = path.display().to_string();
    String::from_utf8_lossy(&said.stdout)
        .lines()
        .filter(|line| line.contains(&path))
        .map(str::to_owned)
        .collect()
}

async fn within<T: std::fmt::Debug>(
    seconds: u64,
    what: &str,
    mut holds: impl FnMut() -> bool,
    seen: impl Fn() -> T,
) {
    let started = Instant::now();
    while !holds() {
        assert!(
            started.elapsed() < Duration::from_secs(seconds),
            "never: {what}\n{:#?}",
            seen()
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    eprintln!("== {what}: {:.1} s", started.elapsed().as_secs_f32());
}

fn computer(desk: &Screen) -> Option<Computer> {
    desk.team.lock().unwrap().computers.first().cloned()
}

fn version(desk: &Screen) -> Option<String> {
    computer(desk)
        .filter(|computer| computer.on)
        .and_then(|computer| computer.machine)
        .map(|machine| machine.version.clone())
}

/// A job with a command its person allows, which writes `file` in the folder of the jobs.
async fn job(desk: &Screen, agent: vera_protocol::AgentId, work: &Path, file: &str) {
    let talk = desk.start(agent).await;
    let bash = serde_json::json!({ "command": format!("echo done > {file}"), "i": "Working" });
    desk.app
        .say(talk, format!("@@bash {bash}\n@@say fatto"), None)
        .await
        .unwrap();
    desk.until(talk, "asked", |s| !s.waiting().is_empty()).await;
    let request = desk.shown(talk).waiting()[0];
    desk.app
        .decide(talk, request, Decision::Allow)
        .await
        .unwrap();
    desk.until(talk, "done", |s| s.said("fatto")).await;
    assert_eq!(std::fs::read_to_string(work.join(file)).unwrap(), "done\n");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "installs a service of whoever runs it, under the name of a test"]
async fn the_service_runs_comes_back_updates_itself_and_leaves_nothing() {
    let (_builds, old, new, keys) = releases_built();

    let t = Fresh::new().await;
    let model = Model::start().await;
    let releases = Releases::start().await;
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let running = server(&t, port, None);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(Path::new("unused"));
    let models = studio.home.0.join("models.yml");
    std::fs::write(&models, model.listing()).unwrap();
    let name = format!(
        "com.letsrebase.vera.test.{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );
    let _installed = Installed {
        computer: &studio,
        runner: old.clone(),
        name: name.clone(),
    };
    let address = format!("http://127.0.0.1:{port}");
    let joined = Instant::now();
    let mut joining = Running::start(typed(
        &studio,
        &old,
        &[
            "join",
            &address,
            "--service",
            &name,
            "--models",
            models.to_str().unwrap(),
            "--model",
            "scripted/scripted",
        ],
    ));
    let code = joining.code().await;
    eprintln!(
        "== omp downloaded and a code shown: {:.0} s",
        joined.elapsed().as_secs_f32()
    );
    approve(&running, &token, &code).await;
    assert_eq!(joining.left().await, 0, "{}", joining.said());

    let work = studio.home.0.join("Vera");
    let data = studio.data.0.clone();
    let installed = data.join("bin").join(if cfg!(target_os = "macos") {
        "Vera"
    } else {
        "vera-runner"
    });
    let log = || std::fs::read_to_string(data.join("log/runner.log")).unwrap_or_default();
    assert!(
        data.join("omp")
            .join(vera_omp::VERSION)
            .join("omp")
            .is_file()
    );
    let desk = Screen::new(&running.address, "desk", &token);
    desk.ready().await;
    within(
        30,
        "on with 0.1.0",
        || version(&desk).as_deref() == Some("0.1.0"),
        log,
    )
    .await;
    job(&desk, agent, &work, "first.txt").await;

    // Killed, it comes back by itself, and not at once.
    let before = pid(&studio, &installed).expect("the service runs");
    assert!(
        Command::new("kill")
            .args(["-9", &before.to_string()])
            .status()
            .unwrap()
            .success()
    );
    let mut after = None;
    within(
        40,
        "back after a kill",
        || {
            after = pid(&studio, &installed).filter(|&pid| pid != before);
            after.is_some()
        },
        log,
    )
    .await;
    within(
        30,
        "on again",
        || computer(&desk).is_some_and(|c| c.on),
        log,
    )
    .await;
    job(&desk, agent, &work, "second.txt").await;

    // Stopped, nothing of it runs; started, it is there again.
    let (exit, said) = run(&studio, &installed, &["stop"]);
    assert_eq!(exit, 0, "{said}");
    assert_eq!(processes(&data), Vec::<String>::new());
    within(30, "off", || computer(&desk).is_some_and(|c| !c.on), log).await;
    let (exit, said) = run(&studio, &installed, &["start"]);
    assert_eq!(exit, 0, "{said}");
    within(
        30,
        "on once started",
        || computer(&desk).is_some_and(|c| c.on),
        log,
    )
    .await;

    // A release that is signed, says its version, gets ready and then does not report: the old one goes back.
    // It says which process it is when it is run as the computer, so that coming back is told from never having tried.
    let tried = studio.home.0.join("tried");
    let broken = format!(
        "#!/bin/sh\ncase \"$1\" in\n--version) echo vera-runner 0.2.0 ;;\nprepare) exit 0 ;;\n*) echo $$ > '{}'; exec sleep 600 ;;\nesac\n",
        tried.display()
    );
    releases.publish("0.2.0", broken.as_bytes(), &keys);
    drop(running);
    let running = server(&t, port, Some(("0.2.0", &releases)));
    within(60, "the broken release tried", || tried.exists(), log).await;
    let trying = Instant::now();
    within(
        150,
        "back from a broken release",
        || {
            computer(&desk).is_some_and(|computer| {
                computer.on
                    && computer.machine.is_some_and(|machine| {
                        machine.version == "0.1.0"
                            && machine.update_failed.as_deref() == Some("0.2.0")
                    })
            })
        },
        log,
    )
    .await;
    // Given its whole minute to report.
    assert!(trying.elapsed() > Duration::from_secs(55), "{}", log());
    let hung = std::fs::read_to_string(&tried).unwrap();
    let alive = Command::new("ps")
        .args(["-p", hung.trim()])
        .output()
        .unwrap();
    assert!(!alive.status.success(), "the release that hung still runs");
    job(&desk, agent, &work, "third.txt").await;

    // One signed with another key is refused before anything of it runs.
    let stranger = KeyPair::generate_unencrypted_keypair().unwrap();
    releases.publish("0.2.5", &std::fs::read(&new).unwrap(), &stranger);
    drop(running);
    let running = server(&t, port, Some(("0.2.5", &releases)));
    // What the runner keeps of a release it would not take.
    let refused = || std::fs::read_to_string(data.join("update.json")).unwrap_or_default();
    within(
        60,
        "a wrong signature refused",
        || refused().contains("0.2.5"),
        log,
    )
    .await;
    assert!(!data.join("update/vera-runner").exists());
    assert_eq!(version(&desk).as_deref(), Some("0.1.0"));

    // A good one takes its place.
    releases.publish("0.3.0", &std::fs::read(&new).unwrap(), &keys);
    drop(running);
    let running = server(&t, port, Some(("0.3.0", &releases)));
    within(
        150,
        "on with 0.3.0",
        || version(&desk).as_deref() == Some("0.3.0"),
        log,
    )
    .await;
    let said = Command::new(&installed).arg("--version").output().unwrap();
    assert_eq!(said.stdout, b"vera-runner 0.3.0\n");
    assert!(
        computer(&desk)
            .unwrap()
            .machine
            .unwrap()
            .update_failed
            .is_none()
    );
    job(&desk, agent, &work, "fourth.txt").await;

    // Removed: nothing is left of it, on the computer or on the server.
    // How the folders this runner makes for a moment are named, as the wall does it.
    let mut hasher = DefaultHasher::new();
    data.hash(&mut hasher);
    let prefix = format!("vera-{:08x}-", hasher.finish() as u32);
    let temporary = || -> Vec<PathBuf> {
        std::fs::read_dir("/tmp")
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().starts_with(&prefix))
            .map(|entry| entry.path())
            .collect()
    };
    let (exit, said) = run(&studio, &installed, &["remove"]);
    assert_eq!(exit, 0, "{said}");
    assert_eq!(processes(&data), Vec::<String>::new());
    assert!(
        !data.exists(),
        "{:?}",
        std::fs::read_dir(&data).map(Iterator::count)
    );
    assert!(t.db.computers(luca).await.unwrap().is_empty());
    assert!(work.join("fourth.txt").exists());
    let plist = studio
        .home
        .0
        .join("Library/LaunchAgents")
        .join(format!("{name}.plist"));
    let unit = config()
        .join("systemd/user")
        .join(format!("{name}.service"));
    assert!(!plist.exists() && !unit.exists());
    if cfg!(target_os = "macos") {
        let target = format!("gui/{}/{name}", uid());
        let printed = Command::new("/bin/launchctl")
            .args(["print", &target])
            .output()
            .unwrap();
        assert!(!printed.status.success());
    }
    assert_eq!(temporary(), Vec::<PathBuf>::new());
    drop(running);
    t.end().await;
}
