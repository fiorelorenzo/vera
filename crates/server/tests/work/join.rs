//! A computer joins with a code, as its person does it: the real `vera-runner join`, the server, a signed-in device
//! that types the code, and then the computer at work. Each runner here has a home and a data folder of its own, and no
//! service.

use crate::{
    fresh::Fresh,
    kit::{Server, program},
    model::Model,
    stage::{Folder, Screen, omp, until, with_agent},
};
use openidconnect::reqwest;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Read},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use vera_protocol::{Decision, JobFolder, Mode, Notice, Reach};

fn runner() -> PathBuf {
    let program = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-runner");
    assert!(
        program.exists(),
        "build the runner first: cargo build -p vera-runner"
    );
    program
}

/// A computer of the test's own: a home and a data folder nobody else uses.
pub struct Laptop {
    pub home: Folder,
    pub data: Folder,
    pub omp: PathBuf,
}

impl Laptop {
    pub fn new(omp: &Path) -> Self {
        Self {
            home: Folder::new("home"),
            data: Folder::new("joined"),
            omp: omp.into(),
        }
    }

    pub fn command(&self, words: &[&str]) -> Command {
        let mut command = self.command_without_omp(words);
        command.env("VERA_OMP", &self.omp);
        command
    }

    /// As a person types it, who has no omp to give.
    pub fn command_without_omp(&self, words: &[&str]) -> Command {
        let mut command = Command::new(runner());
        command
            .args(words)
            .env_remove("VERA_OMP")
            .env("HOME", &self.home.0)
            .env("VERA_DATA", &self.data.0)
            .env("LANG", "C")
            .env_remove("LC_ALL")
            .env_remove("LC_MESSAGES")
            .env("NO_COLOR", "1")
            .env("RUST_LOG", "info")
            .stdin(Stdio::null());
        command
    }

    /// A command run to its end: its exit code, and what it said on either output.
    pub fn run(&self, words: &[&str]) -> (i32, String) {
        let output = self.command(words).output().unwrap();
        let said = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        eprintln!("{words:?}: {said}");
        (output.status.code().unwrap_or(-1), said)
    }
}

/// A runner that runs, and what it has said.
pub struct Running {
    pub process: Child,
    said: Arc<Mutex<String>>,
}

impl Running {
    pub fn start(mut command: Command) -> Self {
        let mut process = command
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let said: Arc<Mutex<String>> = Arc::default();
        let outputs: [Box<dyn Read + Send>; 2] = [
            Box::new(process.stdout.take().unwrap()),
            Box::new(process.stderr.take().unwrap()),
        ];
        for output in outputs {
            let said = said.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(output).lines().map_while(Result::ok) {
                    eprintln!("runner: {line}");
                    said.lock().unwrap().push_str(&(line + "\n"));
                }
            });
        }
        Self { process, said }
    }

    pub fn said(&self) -> String {
        self.said.lock().unwrap().clone()
    }

    /// The code the runner shows for its person to type.
    pub async fn code(&self) -> String {
        let code = || {
            self.said().lines().map(str::trim).find_map(|line| {
                let (first, last) = line.split_once('-')?;
                let signs =
                    |part: &str| part.len() == 4 && part.bytes().all(|b| b.is_ascii_alphanumeric());
                (signs(first) && signs(last)).then(|| line.to_owned())
            })
        };
        until("a code", || code().is_some(), || self.said()).await;
        code().unwrap()
    }

    /// Waits for it to leave, and gives its exit code.
    pub async fn left(&mut self) -> i32 {
        let end = Instant::now() + Duration::from_secs(90);
        loop {
            if let Some(status) = self.process.try_wait().unwrap() {
                // The last lines are read by their own threads.
                tokio::time::sleep(Duration::from_millis(200)).await;
                return status.code().unwrap_or(-1);
            }
            assert!(Instant::now() < end, "it did not leave: {}", self.said());
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    pub fn running(&mut self) -> bool {
        self.process.try_wait().unwrap().is_none()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        // Asked to end, so that it ends what it started.
        if self.running() {
            let _ = Command::new("kill")
                .args(["-TERM", &self.process.id().to_string()])
                .status();
            let _ = self.process.wait();
        }
    }
}

/// A request of a signed-in device.
pub async fn api(server: &Server, path: &str, token: &str, body: Value) -> (u16, Value) {
    let answer = reqwest::Client::new()
        .post(format!("http://{}{path}", server.address))
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(body.to_string())
        .send()
        .await
        .unwrap();
    let status = answer.status().as_u16();
    let said = answer.text().await.unwrap();
    (status, serde_json::from_str(&said).unwrap_or(Value::Null))
}

/// What the device that types `code` is shown, and the request it says yes or no to.
async fn look(server: &Server, token: &str, code: &str) -> Value {
    let (status, seen) = api(server, "/api/join/look", token, json!({ "code": code })).await;
    assert_eq!(status, 200, "{code}");
    seen
}

pub async fn approve(server: &Server, token: &str, code: &str) -> Value {
    let seen = look(server, token, code).await;
    let request = json!({ "request": seen["request"] });
    let (status, _) = api(server, "/api/join/approve", token, request).await;
    assert_eq!(status, 200);
    seen
}

/// `join` of `computer` to `server`, with its code approved by `token`.
pub async fn joined(server: &Server, token: &str, computer: &Laptop, more: &[&str]) -> String {
    let address = format!("http://{}", server.address);
    let mut words = vec!["join", &address, "--no-service"];
    words.extend_from_slice(more);
    let mut joining = Running::start(computer.command(&words));
    let code = joining.code().await;
    approve(server, token, &code).await;
    assert_eq!(joining.left().await, 0, "{}", joining.said());
    joining.said()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_joins_with_a_code_runs_a_job_and_stops_when_removed_in_the_app() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    // A server that offers an older runner than this one, which is never taken.
    let mut command = program(&t);
    command
        .env("VERA_RUNNER_VERSION", "0.0.1")
        .env("VERA_RUNNER_DOWNLOADS", "http://127.0.0.1:9")
        .args(["serve", "--listen", "127.0.0.1:0"]);
    let server = Server::spawn(command);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    let other = Laptop::new(&omp);
    let models = studio.home.0.join("models.yml");
    std::fs::write(&models, model.listing()).unwrap();
    let address = format!("http://{}", server.address);

    // Two computers wait; the yes for one lets in that one and not the other.
    let mut first = Running::start(studio.command(&[
        "join",
        &address,
        "--no-service",
        "--name",
        "Server dello studio",
        "--models",
        models.to_str().unwrap(),
        "--model",
        "scripted/scripted",
    ]));
    let mut second = Running::start(other.command(&["join", &address, "--no-service"]));
    let (code, other_code) = (first.code().await, second.code().await);
    assert_ne!(code, other_code);
    let seen = approve(&server, &token, &code).await;
    assert_eq!(seen["name"], "Server dello studio");
    assert!(seen["system"].as_str().unwrap().contains('('), "{seen}");
    assert_eq!(first.left().await, 0, "{}", first.said());
    tokio::time::sleep(Duration::from_secs(7)).await;
    assert!(second.running(), "{}", second.said());
    assert!(!other.data.0.join("token").exists());
    // The person says no to the other one.
    let seen = look(&server, &token, &other_code).await;
    let request = json!({ "request": seen["request"] });
    let (status, _) = api(&server, "/api/join/refuse", &token, request).await;
    assert_eq!(status, 204);
    assert_eq!(second.left().await, 4, "{}", second.said());
    assert!(second.said().contains("refused"), "{}", second.said());

    let work = studio.home.0.join("Vera");
    assert!(work.is_dir());
    let secret = studio.data.0.join("token");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&secret).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // Connected already: nothing changes.
    let (exit, said) = studio.run(&["join", &address, "--no-service"]);
    assert_eq!(exit, 3, "{said}");

    // A folder the person lets the agents read, and the home, which they never get.
    let lists = studio.home.0.join("Listini");
    std::fs::create_dir(&lists).unwrap();
    std::fs::write(lists.join("listino.txt"), "prezzo: 12\n").unwrap();
    let (exit, said) = studio.run(&["folders", "add", lists.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    let (exit, said) = studio.run(&["folders", "work", studio.home.0.to_str().unwrap()]);
    assert_eq!(exit, 1, "{said}");

    let mut work_runner = Running::start(studio.command(&["work"]));
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let folders = |desk: &Screen| -> Vec<(String, bool)> {
        let team = desk.team.lock().unwrap();
        team.computers
            .iter()
            .filter_map(|computer| computer.machine.as_ref())
            .flat_map(|machine| &machine.folders)
            .map(|folder| (folder.path.clone(), folder.work))
            .collect()
    };
    let path = |folder: &Path| folder.canonicalize().unwrap().display().to_string();
    until(
        "the folders of the computer",
        || folders(&desk) == [(path(&work), true), (path(&lists), false)],
        || desk.team.lock().unwrap().clone(),
    )
    .await;
    {
        let team = desk.team.lock().unwrap();
        let machine = team.computers[0].machine.as_ref().unwrap();
        assert_eq!(machine.version, vera_runner::computer::update::VERSION);
        assert!(machine.free.is_some(), "{machine:?}");
    }
    assert!(
        work_runner.said().contains("not newer"),
        "{}",
        work_runner.said()
    );

    let talk = desk.start(agent).await;
    let listino = lists.join("listino.txt");
    let command = format!(
        "cat '{0}' > copia.txt; echo changed > '{0}'; echo done",
        listino.display()
    );
    let bash = json!({ "command": command, "i": "Working" });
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
    assert_eq!(
        std::fs::read_to_string(work.join("copia.txt")).unwrap(),
        "prezzo: 12\n"
    );
    assert_eq!(std::fs::read_to_string(&listino).unwrap(), "prezzo: 12\n");

    // A change of folders is taken by the runner that runs.
    let more = studio.home.0.join("Modelli");
    std::fs::create_dir(&more).unwrap();
    let (exit, said) = studio.run(&["folders", "add", more.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    until(
        "the new folder",
        || folders(&desk).contains(&(path(&more), false)),
        || desk.team.lock().unwrap().clone(),
    )
    .await;

    // Removed in the app: it stops by itself, forgets its token and leaves the person's files.
    let computer = t.db.computers(luca).await.unwrap()[0].id;
    let removed = Instant::now();
    assert!(t.db.remove_computer(luca, computer).await.unwrap());
    assert_eq!(work_runner.left().await, 0, "{}", work_runner.said());
    assert!(removed.elapsed() < Duration::from_secs(15));
    assert!(!secret.exists());
    assert!(work.join("copia.txt").exists() && listino.exists());
    let (exit, said) = studio.run(&["status"]);
    assert_eq!(exit, 9, "{said}");
    let (exit, said) = studio.run(&["remove"]);
    assert_eq!(exit, 0, "{said}");
    assert!(!studio.data.0.exists());
    assert!(work.join("copia.txt").exists() && listino.exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn leaving_takes_the_computer_off_the_server_or_says_it_could_not() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token, _) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    joined(&server, &token, &studio, &[]).await;
    assert_eq!(t.db.computers(luca).await.unwrap().len(), 1);
    let (exit, said) = studio.run(&["remove"]);
    assert_eq!(exit, 0, "{said}");
    assert!(t.db.computers(luca).await.unwrap().is_empty());
    assert!(!studio.data.0.exists());
    assert!(studio.home.0.join("Vera").is_dir());
    let (exit, said) = studio.run(&["status"]);
    assert_eq!(exit, 9, "{said}");

    // The server gone, the computer leaves all the same and says what is left.
    joined(&server, &token, &studio, &[]).await;
    drop(server);
    let (exit, said) = studio.run(&["remove"]);
    assert_eq!(exit, 10, "{said}");
    assert!(said.contains("remove this computer in Vera"), "{said}");
    assert!(!studio.data.0.exists());
}

/// What the computer keeps of being one.
fn record(computer: &Laptop) -> Value {
    let read = std::fs::read(computer.data.0.join("computer.json")).unwrap();
    serde_json::from_slice(&read).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_server_gets_nothing_of_the_first_and_every_folder_is_named() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let first = Server::start(&t);
    let second = Server::start(&t);
    let (_, token, _) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    let models = studio.home.0.join("models.yml");
    std::fs::write(&models, "{}").unwrap();
    joined(
        &first,
        &token,
        &studio,
        &["--models", models.to_str().unwrap(), "--model", "a/b"],
    )
    .await;
    let (chosen, lists) = (
        studio.home.0.join("Progetto"),
        studio.home.0.join("Listini"),
    );
    std::fs::create_dir(&chosen).unwrap();
    std::fs::create_dir(&lists).unwrap();
    let (exit, said) = studio.run(&["folders", "work", chosen.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    let (exit, said) = studio.run(&["folders", "add", lists.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");

    // Removed in Vera, as the runner finds out: the token goes and the rest is kept for the same server, which is
    // told of every folder it may use again.
    std::fs::remove_file(studio.data.0.join("token")).unwrap();
    let said = joined(&first, &token, &studio, &[]).await;
    let connected = said
        .lines()
        .find(|line| line.starts_with("Connected"))
        .unwrap();
    for folder in [&chosen, &lists] {
        let folder = folder.canonicalize().unwrap().display().to_string();
        assert!(connected.contains(&folder), "{connected}");
    }

    std::fs::remove_file(studio.data.0.join("token")).unwrap();
    let said = joined(&second, &token, &studio, &[]).await;
    let kept = record(&studio);
    assert_eq!(kept["reads"], json!([]), "{kept}");
    assert_eq!(kept["model"], Value::Null, "{kept}");
    assert_eq!(kept["models"], Value::Null, "{kept}");
    assert!(
        !kept["work"].as_str().unwrap().contains("Progetto"),
        "{kept}"
    );
    assert!(!said.contains("Listini"), "{said}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_computer_that_cannot_get_its_omp_waits_and_says_so() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token, _) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    joined(&server, &token, &studio, &[]).await;
    // It has no omp given, and cannot write its own.
    let mut kept = record(&studio);
    kept["omp"] = Value::Null;
    std::fs::write(studio.data.0.join("computer.json"), kept.to_string()).unwrap();
    let place = studio.data.0.join("omp");
    let _ = std::fs::remove_dir_all(&place);
    std::fs::write(&place, "in the way").unwrap();

    let mut work = Running::start(studio.command_without_omp(&["work"]));
    let machine = async || {
        t.db.computers(luca).await.unwrap()[0]
            .machine
            .clone()
            .and_then(|machine| machine.engine_missing)
    };
    let end = Instant::now() + Duration::from_secs(30);
    while machine().await.is_none() {
        assert!(work.running(), "it left: {}", work.said());
        assert!(Instant::now() < end, "never said: {}", work.said());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    // Once it can, it goes on by itself.
    std::fs::remove_file(&place).unwrap();
    let ready = place.join(vera_omp::VERSION);
    std::fs::create_dir_all(&ready).unwrap();
    std::fs::copy(&omp, ready.join("omp")).unwrap();
    let end = Instant::now() + Duration::from_secs(120);
    while !t.db.computers(luca).await.unwrap()[0].on || machine().await.is_some() {
        assert!(work.running(), "it left: {}", work.said());
        assert!(Instant::now() < end, "never on: {}", work.said());
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_works_in_the_folder_chosen_for_it_and_only_in_one_the_computer_shares() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    let models = studio.home.0.join("models.yml");
    std::fs::write(&models, model.listing()).unwrap();
    joined(
        &server,
        &token,
        &studio,
        &[
            "--models",
            models.to_str().unwrap(),
            "--model",
            "scripted/scripted",
        ],
    )
    .await;
    let folder = |name: &str| {
        let folder = studio.home.0.join(name);
        std::fs::create_dir(&folder).unwrap();
        folder.canonicalize().unwrap()
    };
    let (site, notes, private) = (folder("sito"), folder("Note"), folder("Personale"));
    let git = |words: &[&str]| {
        let output = Command::new("git")
            .arg("-C")
            .arg(&site)
            .args([
                "-c",
                "user.name=Luca Ferri",
                "-c",
                "user.email=luca@example.com",
            ])
            .args(words)
            .env("HOME", &studio.home.0)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {words:?}: {output:?}");
        String::from_utf8(output.stdout).unwrap()
    };
    git(&["init", "--quiet", "--initial-branch=main"]);
    std::fs::write(site.join("indice.html"), "<h1>Studio Nord</h1>\n").unwrap();
    let pages = site.join("pagine");
    std::fs::create_dir(&pages).unwrap();
    std::fs::write(pages.join("chi.html"), "<h2>Luca Ferri</h2>\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "--quiet", "-m", "pagina"]);

    let _work = Running::start(studio.command(&["work"]));
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    // Shared as the person says yes on the computer: told to the app at once, with no start again.
    for shared in [&site, &notes] {
        let (exit, said) = studio.run(&["folders", "share", shared.to_str().unwrap()]);
        assert_eq!(exit, 0, "{said}");
    }
    let told = || -> Vec<(String, bool)> {
        let team = desk.team.lock().unwrap();
        team.computers
            .iter()
            .filter_map(|computer| computer.machine.as_ref())
            .flat_map(|machine| &machine.folders)
            .map(|folder| (folder.path.clone(), folder.repository))
            .collect()
    };
    let path = |folder: &Path| folder.display().to_string();
    until(
        "the folders shared",
        || told().get(1..) == Some(&[(path(&site), true), (path(&notes), false)][..]),
        || desk.team.lock().unwrap().clone(),
    )
    .await;

    let computer = t.db.computers(luca).await.unwrap()[0].id;
    let job = async |chosen: &Path, said: String| {
        let space = desk.list.lock().unwrap().spaces[0].id;
        let folder = JobFolder {
            computer,
            path: path(chosen),
        };
        let talk = desk
            .app
            .start_job(
                space,
                "Il sito".into(),
                Reach::Private,
                agent,
                None,
                Some(folder),
            )
            .await
            .unwrap();
        desk.app.say(talk, said, None).await.unwrap();
        talk
    };
    let bash = |command: &str| json!({ "command": command, "i": "Working" });
    let finish = async |talk| {
        desk.until(talk, "asked", |s| !s.waiting().is_empty()).await;
        let request = desk.shown(talk).waiting()[0];
        desk.app
            .decide(talk, request, Decision::Allow)
            .await
            .unwrap();
        desk.until(talk, "done", |s| s.said("fatto")).await;
    };

    // A git project is worked on in a copy, and what was committed there comes back as a branch.
    let commit = "echo contatti > contatti.html && git add contatti.html \
        && git -c user.name=Vera -c user.email=vera@example.com commit -qm contatti";
    let talk = job(&site, format!("@@bash {}\n@@say fatto", bash(commit))).await;
    finish(talk).await;
    let branch = format!("vera/{}", talk.0);
    until(
        "the commit come back",
        || git(&["branch", "--list", &branch]).contains(&branch),
        || desk.shown(talk),
    )
    .await;
    assert_eq!(
        git(&["show", &format!("{branch}:contatti.html")]),
        "contatti\n"
    );
    assert!(
        !site.join("contatti.html").exists(),
        "the checkout is not touched"
    );

    // A folder inside the project: a copy of the whole of it, begun in that folder, with what is beside it at hand.
    let (exit, said) = studio.run(&["folders", "share", pages.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    let inside = "cat chi.html ../indice.html > insieme.html && git add insieme.html \\
        && git -c user.name=Vera -c user.email=vera@example.com commit -qm insieme";
    let talk = job(&pages, format!("@@bash {}\n@@say fatto", bash(inside))).await;
    finish(talk).await;
    let branch = format!("vera/{}", talk.0);
    until(
        "the commit of the part come back",
        || git(&["branch", "--list", &branch]).contains(&branch),
        || desk.shown(talk),
    )
    .await;
    assert_eq!(
        git(&["show", &format!("{branch}:pagine/insieme.html")]),
        "<h2>Luca Ferri</h2>\n<h1>Studio Nord</h1>\n"
    );
    assert!(
        !pages.join("insieme.html").exists(),
        "the checkout is not touched"
    );

    // Any other folder is written in directly.
    let talk = job(
        &notes,
        format!(
            "@@bash {}\n@@say fatto",
            bash("echo domani > promemoria.txt")
        ),
    )
    .await;
    finish(talk).await;
    assert_eq!(
        std::fs::read_to_string(notes.join("promemoria.txt")).unwrap(),
        "domani\n"
    );

    // One never shared, and one taken back: nothing is done, there or in the usual folder.
    let (exit, said) = studio.run(&["folders", "remove", notes.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    for refused in [&private, &notes] {
        let write = bash("echo qui > intruso.txt");
        let talk = job(refused, format!("@@bash {write}\n@@say fatto")).await;
        let not_shared = |s: &crate::stage::Shown| {
            s.work.iter().any(|work| {
                matches!(
                    &work.did,
                    vera_domain::conversation::Did::Notice {
                        notice: Notice::NotShared { folder }
                    } if refused.file_name() == Some(folder.as_ref())
                )
            })
        };
        desk.until(talk, "told it is not shared", not_shared).await;
        assert!(desk.shown(talk).waiting().is_empty());
        assert!(!refused.join("intruso.txt").exists());
        assert!(!studio.home.0.join("Vera/intruso.txt").exists());
    }

    // A chat begins with no folder, in the usual one, and takes one later: the next words work there.
    let (exit, said) = studio.run(&["folders", "share", notes.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    let talk = desk.app.chat(agent).await.unwrap();
    let here = async |said: &str, turn: &str| {
        let text = format!("@@bash {}\n@@say {turn}", bash(said));
        desk.app.say(talk, text, None).await.unwrap();
        desk.until(talk, "asked", |s| !s.waiting().is_empty()).await;
        let request = desk.shown(talk).waiting()[0];
        desk.app
            .decide(talk, request, Decision::Allow)
            .await
            .unwrap();
    };
    here("echo uno > dove.txt", "uno").await;
    desk.until(talk, "done", |s| s.said("uno")).await;
    assert!(studio.home.0.join("Vera/dove.txt").exists());
    let chosen = JobFolder {
        computer,
        path: path(&notes),
    };
    // A card left open when the folder changes is withdrawn: its yes would be for another place.
    let old = format!(
        "@@bash {}\n@@say vecchio",
        bash("echo vecchio > vecchio.txt")
    );
    desk.app.say(talk, old, None).await.unwrap();
    desk.until(talk, "asked", |s| !s.waiting().is_empty()).await;
    desk.app
        .set_folder(talk, Some(chosen.clone()))
        .await
        .unwrap();
    desk.until(talk, "card withdrawn", |s| s.waiting().is_empty())
        .await;
    // And what was let by there is not let by here: the mode goes back to the person's own, which asks.
    desk.app.set_folder(talk, None).await.unwrap();
    desk.app.set_mode(talk, Mode::Yolo).await.unwrap();
    desk.app.set_folder(talk, Some(chosen)).await.unwrap();
    here("echo due > dove.txt", "due").await;
    desk.until(talk, "done", |s| s.said("due")).await;
    assert_eq!(
        std::fs::read_to_string(notes.join("dove.txt")).unwrap(),
        "due\n"
    );
    for there in [&notes, &studio.home.0.join("Vera")] {
        assert!(!there.join("vecchio.txt").exists());
    }

    // Taken back from the app while a command is at work there: it stops, says so, and the computer drops the folder.
    here(
        "echo via > via.txt; sleep 60; echo tardi > tardi.txt",
        "tre",
    )
    .await;
    until(
        "the command at work",
        || notes.join("via.txt").exists(),
        || desk.shown(talk),
    )
    .await;
    assert!(t.db.unshare(luca, computer, &path(&notes)).await.unwrap());
    let cut = |s: &crate::stage::Shown| {
        s.work.iter().any(|work| {
            matches!(
                &work.did,
                vera_domain::conversation::Did::Notice {
                    notice: Notice::NotShared { folder }
                } if notes.file_name() == Some(folder.as_ref())
            )
        })
    };
    desk.until(talk, "told it is not shared", cut).await;
    until(
        "the folder dropped by the computer",
        || !studio.run(&["folders"]).1.contains(&path(&notes)),
        || studio.run(&["folders"]),
    )
    .await;
    assert!(!notes.join("tardi.txt").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_folder_taken_back_is_gone_while_the_work_that_used_it_goes_on_elsewhere() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    // After a notice of the runner it makes again the call that was cut.
    model.again();
    let server = Server::start(&t);
    let (_, token, agent) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    let models = studio.home.0.join("models.yml");
    std::fs::write(&models, model.listing()).unwrap();
    joined(
        &server,
        &token,
        &studio,
        &[
            "--models",
            models.to_str().unwrap(),
            "--model",
            "scripted/scripted",
        ],
    )
    .await;
    let old = studio.home.0.join("Vera");
    let new = studio.home.0.join("Progetto");
    std::fs::create_dir(&new).unwrap();
    let _work = Running::start(studio.command(&["work"]));
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;

    // A command that is at work for longer than the test waits, and one after it.
    let talk = desk.start(agent).await;
    let bash = |command: &str| json!({ "command": command, "i": "Working" });
    let long = bash("pwd >> started.txt; sleep 40; pwd >> late.txt");
    let next = bash("pwd >> where.txt");
    desk.app
        .say(
            talk,
            format!("@@bash {long}\n@@bash {next}\n@@say fatto"),
            None,
        )
        .await
        .unwrap();
    desk.until(talk, "asked", |s| !s.waiting().is_empty()).await;
    let first = desk.shown(talk).waiting()[0];
    desk.app.decide(talk, first, Decision::Allow).await.unwrap();
    until(
        "the command at work",
        || old.join("started.txt").exists(),
        || desk.shown(talk),
    )
    .await;

    let changed = Instant::now();
    let (exit, said) = studio.run(&["folders", "work", new.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    // The command was cut, and the work goes on: the next one is asked for, in the new folder.
    let again = |s: &crate::stage::Shown| s.waiting().iter().any(|&request| request != first);
    desk.until(talk, "asked for the next command", again).await;
    assert!(
        changed.elapsed() < Duration::from_secs(30),
        "{:?}",
        changed.elapsed()
    );
    let request = desk.shown(talk).waiting()[0];
    desk.app
        .decide(talk, request, Decision::Allow)
        .await
        .unwrap();
    until(
        "the command in the new folder",
        || new.join("where.txt").exists(),
        || desk.shown(talk),
    )
    .await;
    assert!(!old.join("late.txt").exists() && !old.join("where.txt").exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_or_a_disk_that_is_not_there_is_waited_for_and_said() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token, _) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    let models = studio.home.0.join("models.yml");
    std::fs::write(&models, "{}").unwrap();
    joined(
        &server,
        &token,
        &studio,
        &["--models", models.to_str().unwrap(), "--model", "a/b"],
    )
    .await;
    let disk = studio.home.0.join("disco");
    let project = disk.join("Progetto");
    std::fs::create_dir_all(&project).unwrap();
    let (exit, said) = studio.run(&["folders", "work", project.to_str().unwrap()]);
    assert_eq!(exit, 0, "{said}");
    std::fs::remove_file(&models).unwrap();
    let unplugged = studio.home.0.join("staccato");
    std::fs::rename(&disk, &unplugged).unwrap();

    let mut work = Running::start(studio.command(&["work"]));
    let computer = async || t.db.computers(luca).await.unwrap().remove(0);
    let end = Instant::now() + Duration::from_secs(60);
    for (named, mended) in [("Progetto", &unplugged), ("models.yml", &models)] {
        loop {
            let now = computer().await;
            assert!(work.running(), "it left: {}", work.said());
            assert!(Instant::now() < end, "never said {named}: {}", work.said());
            let lacks = now.machine.and_then(|machine| machine.engine_missing);
            if !now.on && lacks.is_some_and(|why| why.contains(named)) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        // Not made where the disk is to come back.
        assert_eq!(disk.exists(), mended == &models);
        if mended == &models {
            std::fs::write(&models, "{}").unwrap();
        } else {
            std::fs::rename(&unplugged, &disk).unwrap();
        }
    }
    loop {
        let now = computer().await;
        if now.on && now.machine.is_some_and(|m| m.engine_missing.is_none()) {
            break;
        }
        assert!(work.running(), "it left: {}", work.said());
        assert!(Instant::now() < end, "never on: {}", work.said());
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_that_fails_says_why_to_the_server() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token, _) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    joined(&server, &token, &studio, &[]).await;
    // Something in the data that the runner cannot read or throw away.
    let _ = std::fs::remove_dir_all(studio.data.0.join("people"));
    std::fs::write(studio.data.0.join("people"), "in the way").unwrap();
    let mut work = Running::start(studio.command(&["work"]));
    assert_eq!(work.left().await, 1, "{}", work.said());
    let computer = t.db.computers(luca).await.unwrap().remove(0);
    let lacks = computer.machine.and_then(|machine| machine.engine_missing);
    assert!(lacks.is_some(), "{}", work.said());
}

/// What a runner killed in the middle of a trial leaves: the new one, which holds the data until it ends.
#[tokio::test(flavor = "multi_thread")]
async fn a_trial_nobody_waits_for_any_more_ends_by_itself() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (_, token, _) = with_agent(&t, "Luca").await;
    let studio = Laptop::new(&omp);
    joined(&server, &token, &studio, &[]).await;
    drop(server);
    let mut trial = Running::start(studio.command(&["work", "--trial"]));
    assert_eq!(trial.left().await, 1, "{}", trial.said());
}

/// Answers every request with this status and body.
async fn stand_in(status: &'static str, body: &'static str) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let mut read = [0; 4096];
            let _ = stream.read(&mut read).await;
            let answer = format!(
                "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(answer.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });
    address
}

#[tokio::test(flavor = "multi_thread")]
async fn a_join_that_cannot_happen_says_why_and_changes_nothing() {
    let computer = Laptop::new(Path::new("/nowhere/omp"));
    // Bound and never listening: whoever calls is turned away, and the port stays ours. One looked up and let go was
    // given again to a stand-in below.
    let silent = tokio::net::TcpSocket::new_v4().unwrap();
    silent.bind("127.0.0.1:0".parse().unwrap()).unwrap();
    let nothing = format!("http://{}", silent.local_addr().unwrap());
    let other = stand_in("404 Not Found", "").await;
    let newer = stand_in("200 OK", r#"{"version":"9.0.0","protocol":999}"#).await;
    for (server, exit, said) in [
        ("http://vera.example.com", 1, "not the address"),
        (nothing.as_str(), 6, "does not answer"),
        (other.as_str(), 1, "not a Vera server"),
        (newer.as_str(), 7, "newer than this runner"),
    ] {
        let (code, out) = computer.run(&["join", server, "--no-service"]);
        assert_eq!(code, exit, "{server}: {out}");
        assert!(out.contains(said), "{server}: {out}");
        assert!(!computer.data.0.join("token").exists());
        assert!(!computer.home.0.join("Vera").exists());
    }
}

/// What a device's keychain keeps, in memory.
#[derive(Default)]
struct Kept(Mutex<std::collections::HashMap<String, Vec<u8>>>);

impl vera_device::Vault for Kept {
    fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.lock().unwrap().get(name).cloned())
    }
    fn write(&self, name: &str, secret: &[u8]) -> Result<(), String> {
        self.0.lock().unwrap().insert(name.into(), secret.into());
        Ok(())
    }
    fn erase(&self, name: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(name);
        Ok(())
    }
}

/// The runner that comes with an app, here with a home of its own, its engine given and no service.
#[cfg(unix)]
fn beside_the_app(computer: &Laptop) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let script = computer.home.0.join("vera-runner-beside");
    let pid = computer.home.0.join("pid");
    let text = format!(
        "#!/bin/sh\nexport HOME='{}' VERA_OMP='{}'\nif [ \"$1\" = join ]; then\n  echo $$ > '{}'\n  exec '{}' \"$@\" --no-service\nfi\nexec '{}' \"$@\"\n",
        computer.home.0.display(),
        computer.omp.display(),
        pid.display(),
        runner().display(),
        runner().display(),
    );
    std::fs::write(&script, text).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    script
}

/// Where the connection stands once `wanted` holds of it.
async fn stands(
    connect: &mut vera_device::Connect,
    wanted: impl Fn(&vera_device::Connecting) -> bool,
) -> vera_device::Connecting {
    let mut last = None;
    let found = tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            let now = connect.next().await.expect("the connection ended");
            if wanted(&now) {
                return now;
            }
            last = Some(now);
        }
    })
    .await;
    found.unwrap_or_else(|_| panic!("still {last:?}"))
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn the_app_connects_the_computer_it_runs_on_only_after_a_yes() {
    use vera_device::{Connecting, Gate, Here, Runner, Settings};
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let server = Server::spawn({
        let mut command = program(&t);
        command.args(["serve", "--listen", "127.0.0.1:0"]);
        command
    });
    let (luca, token, _) = with_agent(&t, "Luca").await;
    let computer = Laptop::new(&omp);
    let address = format!("http://{}", server.address);
    let folder = Folder::new("app");
    let settings = Settings {
        folder: folder.0.clone(),
        server: Some(address.clone()),
        name: "Portatile".into(),
        kind: vera_protocol::DeviceKind::Desktop,
        development: Some((address, token)),
        owner: None,
    };
    let gate = Gate::open(settings, Kept::default()).await;
    let beside = Runner {
        supervisor: None,
        program: beside_the_app(&computer),
        data: Some(computer.data.0.clone()),
    };
    assert_eq!(beside.here().await, Some(Here::NotConnected));

    // Given up before the yes, the runner is gone and nothing was let in.
    let mut connect = gate.connect_here(&beside, "en").unwrap();
    stands(&mut connect, |now| matches!(now, Connecting::Asking { .. })).await;
    let pid = std::fs::read_to_string(computer.home.0.join("pid")).unwrap();
    let pid = pid.trim().to_owned();
    drop(connect);
    let gone = || {
        !Command::new("kill")
            .args(["-0", &pid])
            .status()
            .unwrap()
            .success()
    };
    until("the runner that was given up to end", gone, String::new).await;

    // A no says so to the runner.
    let mut connect = gate.connect_here(&beside, "en").unwrap();
    let asked = stands(&mut connect, |now| matches!(now, Connecting::Asking { .. })).await;
    let Connecting::Asking { asking } = asked else {
        unreachable!("the state that was waited for")
    };
    gate.refuse_computer(asking.request).await.unwrap();
    stands(&mut connect, |now| matches!(now, Connecting::Refused)).await;
    assert!(connect.next().await.is_none(), "nothing after the end");
    assert!(t.db.computers(luca).await.unwrap().is_empty());

    let mut connect = gate.connect_here(&beside, "en").unwrap();
    let asked = stands(&mut connect, |now| matches!(now, Connecting::Asking { .. })).await;
    let Connecting::Asking { asking } = asked else {
        unreachable!("the state that was waited for")
    };
    assert_eq!(asking.address, "127.0.0.1");
    assert!(
        t.db.computers(luca).await.unwrap().is_empty(),
        "before the yes"
    );
    gate.approve_computer(asking.request).await.unwrap();
    let done = stands(&mut connect, |now| {
        matches!(now, Connecting::Done { .. } | Connecting::Failed { .. })
    })
    .await;
    assert!(matches!(done, Connecting::Done { .. }), "{done:?}");
    assert_eq!(t.db.computers(luca).await.unwrap().len(), 1);
    assert_eq!(beside.here().await, Some(Here::Connected));
}
