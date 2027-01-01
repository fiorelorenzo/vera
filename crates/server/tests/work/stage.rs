//! What the tests of the whole path stand on: a runner of their own, and screens that hold what a person would see.

use crate::{fresh::Fresh, kit, model::Model};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use vera_device::{Change, Config, Device, Key, Listing, Team, WorkChange, WorkState};
use vera_domain::conversation::{Did, Message, Work};
use vera_protocol::{
    AccountId, AgentId, Character, Colour, ConversationId, Figure, Look, Mode, Permissions, Reach,
};

/// Long enough for a busy machine and omp starting several times; a test that waits it out has failed.
pub const PATIENCE: Duration = Duration::from_secs(60);

pub fn omp() -> Option<PathBuf> {
    let found = std::env::var_os("VERA_OMP").map(PathBuf::from);
    if found.is_none() {
        assert!(
            std::env::var_os("CI").is_none(),
            "VERA_OMP is not set: ci has to try the whole path with omp {}",
            vera_omp::VERSION
        );
        eprintln!("skipped: VERA_OMP does not name omp {}", vera_omp::VERSION);
    }
    found
}

/// Waits until `holds`, or fails saying what never happened and what `seen` then holds.
pub async fn until<T: std::fmt::Debug>(
    what: &str,
    mut holds: impl FnMut() -> bool,
    seen: impl Fn() -> T,
) {
    let end = Instant::now() + PATIENCE;
    while !holds() {
        assert!(Instant::now() < end, "never: {what}\n{:#?}", seen());
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

/// A folder of a test, gone with it.
pub struct Folder(pub PathBuf);

impl Folder {
    pub fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("vera-work-{name}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        // As the runner sees it: on macOS the temporary folder is behind a link.
        Self(path.canonicalize().unwrap())
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A computer of a person: its token, what it keeps, the folder its jobs work in, and its runner while one runs.
pub struct Computer {
    pub id: vera_protocol::ComputerId,
    pub token: String,
    pub data: Folder,
    pub folder: Folder,
    /// The tools its jobs are given.
    pub tools: &'static str,
    models: PathBuf,
    omp: PathBuf,
    pub runner: Option<Child>,
}

impl Computer {
    pub async fn new(t: &Fresh, account: AccountId, model: &Model, omp: &Path) -> Self {
        let (id, token) = t.db.add_computer(account, "Portatile").await.unwrap();
        let data = Folder::new("data");
        let models = data.0.with_extension("yml");
        std::fs::write(&models, model.listing()).unwrap();
        Self {
            id,
            token,
            data,
            folder: Folder::new("project"),
            tools: "read,glob,grep,write,bash,ask,task,wait",
            models,
            omp: omp.into(),
            runner: None,
        }
    }

    /// Starts the runner for the server at `address`.
    pub fn run(&mut self, address: &str) {
        let program = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-runner");
        assert!(
            program.exists(),
            "build the runner first: cargo build -p vera-runner"
        );
        let token = self.data.0.join("token");
        std::fs::write(&token, &self.token).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&token, std::os::unix::fs::PermissionsExt::from_mode(0o600))
            .unwrap();
        let mut runner = Command::new(program)
            .arg("run")
            .args(["--omp".as_ref(), self.omp.as_os_str()])
            .args(["--server", &format!("http://{address}")])
            .args(["--data".as_ref(), self.data.0.as_os_str()])
            .args(["--folder".as_ref(), self.folder.0.as_os_str()])
            .args(["--models".as_ref(), self.models.as_os_str()])
            .args(["--model", "scripted/scripted"])
            .args(["--tools", self.tools])
            .args(["--approval", "commands", "--idle", "5"])
            .env("NO_COLOR", "1")
            .env("RUST_LOG", "info")
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(runner.stderr.take().unwrap()).lines();
        std::thread::spawn(move || {
            for line in lines.map_while(Result::ok) {
                eprintln!("runner: {line}");
            }
        });
        self.runner = Some(runner);
    }

    /// Stops the runner as an update or a shutdown of the computer does, and waits for it.
    pub fn stop(&mut self) {
        if let Some(mut runner) = self.runner.take() {
            let asked = Command::new("kill")
                .args(["-TERM", &runner.id().to_string()])
                .status();
            assert!(asked.is_ok_and(|status| status.success()));
            let _ = runner.wait();
        }
    }

    /// Ends the runner as a power cut would.
    pub fn kill(&mut self) {
        if let Some(mut runner) = self.runner.take() {
            let _ = runner.kill();
            let _ = runner.wait();
        }
    }
}

impl Drop for Computer {
    fn drop(&mut self) {
        self.kill();
        let _ = std::fs::remove_file(&self.models);
    }
}

/// A conversation as a screen holds it.
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Shown {
    pub messages: Vec<Message>,
    pub work: Vec<Work>,
    pub state: WorkState,
}

impl Shown {
    /// The requests that wait for the person.
    pub fn waiting(&self) -> Vec<vera_protocol::RequestId> {
        self.work
            .iter()
            .filter_map(|work| match &work.did {
                Did::Request {
                    request,
                    closed: None,
                    ..
                } => Some(*request),
                _ => None,
            })
            .collect()
    }

    pub fn said(&self, text: &str) -> bool {
        self.messages.iter().any(|m| m.text == text)
    }

    pub fn turns(&self) -> usize {
        self.work
            .iter()
            .filter(|w| matches!(w.did, Did::Turn { .. }))
            .count()
    }

    pub fn working(&self) -> bool {
        self.state
            .now
            .as_ref()
            .is_some_and(|now| now.progress.working)
    }
}

pub type Page = Arc<Mutex<Shown>>;

/// The app of a person on one device.
pub struct Screen {
    pub app: Arc<Device>,
    pub list: Arc<Mutex<Listing>>,
    pub team: Arc<Mutex<Team>>,
    pages: Mutex<HashMap<ConversationId, Page>>,
    server: String,
    name: String,
    token: String,
    pub folder: Folder,
}

impl Screen {
    pub fn new(address: &str, name: &str, token: &str) -> Self {
        Self::open(address, name, token, Folder::new("device"))
    }

    fn open(address: &str, name: &str, token: &str, folder: Folder) -> Self {
        let app = Arc::new(
            Device::open(Config {
                folder: folder.0.clone(),
                server: format!("http://{address}"),
                account: name.into(),
                token: token.into(),
                key: Key::new([7; 32]),
            })
            .unwrap(),
        );
        let list: Arc<Mutex<Listing>> = Arc::default();
        let team: Arc<Mutex<Team>> = Arc::default();
        let mut listings = app.list();
        let into = list.clone();
        tokio::spawn(async move {
            while let Some(listing) = listings.recv().await {
                *into.lock().unwrap() = listing;
            }
        });
        let mut teams = app.team();
        let into = team.clone();
        tokio::spawn(async move {
            while let Some(one) = teams.recv().await {
                *into.lock().unwrap() = one;
            }
        });
        Self {
            app,
            list,
            team,
            pages: Mutex::default(),
            server: address.into(),
            name: name.into(),
            token: token.into(),
            folder,
        }
    }

    /// Closes the app and opens it again, on what it kept.
    pub async fn restart(self) -> Self {
        let Self {
            app,
            server,
            name,
            token,
            folder,
            ..
        } = self;
        // Every watcher holds nothing of the device: this is the last handle.
        Arc::into_inner(app).unwrap().close().await;
        Self::open(&server, &name, &token, folder)
    }

    /// The conversation on the screen, watched from the first time it is asked for.
    pub fn page(&self, id: ConversationId) -> Page {
        self.pages
            .lock()
            .unwrap()
            .entry(id)
            .or_insert_with(|| {
                let page: Page = Arc::default();
                let mut messages = self.app.conversation(id);
                let mut work = self.app.work(id);
                let drawn = page.clone();
                // One hand draws both, so that a screen never shows a turn over without its words: the device sends
                // the messages of a change before its work, and they are two channels.
                tokio::spawn(async move {
                    loop {
                        let (said, done) = tokio::select! {
                            Some(group) = messages.recv() => (vec![group], None),
                            Some(group) = work.recv() => {
                                // What was sent before this is there by now.
                                let before = std::iter::from_fn(|| messages.try_recv().ok()).collect();
                                (before, Some(group))
                            }
                            else => break,
                        };
                        let mut page = drawn.lock().unwrap();
                        for change in said.into_iter().flatten() {
                            match change {
                                Change::From { from, messages } => {
                                    page.messages.truncate(from as usize);
                                    page.messages.extend(messages);
                                }
                                Change::Grew { message, text } => {
                                    let grown = page.messages.iter_mut().find(|m| m.id == message);
                                    grown.unwrap().text.push_str(&text);
                                }
                                Change::Unreadable => panic!("the conversation cannot be read"),
                            }
                        }
                        for change in done.into_iter().flatten() {
                            match change {
                                WorkChange::From { from, work } => {
                                    page.work.truncate(from as usize);
                                    page.work.extend(work);
                                }
                                WorkChange::Set { at, work } => page.work[at as usize] = work,
                                WorkChange::Earlier { work } => drop(page.work.splice(0..0, work)),
                                WorkChange::State { state } => page.state = state,
                            }
                        }
                    }
                });
                page
            })
            .clone()
    }

    pub fn shown(&self, id: ConversationId) -> Shown {
        self.page(id).lock().unwrap().clone()
    }

    /// Waits until the conversation on this screen is so.
    pub async fn until(&self, id: ConversationId, what: &str, holds: impl Fn(&Shown) -> bool) {
        let page = self.page(id);
        until(
            &format!("{}: {what}", self.name),
            || holds(&page.lock().unwrap()),
            || page.lock().unwrap().clone(),
        )
        .await;
    }

    /// Waits until the person's spaces, the agent and a computer that is on are here.
    pub async fn ready(&self) {
        until(
            "the agent and the computer",
            || {
                let team = self.team.lock().unwrap();
                !self.list.lock().unwrap().spaces.is_empty()
                    && !team.agents.is_empty()
                    && team.computers.iter().any(|c| c.on)
            },
            || self.team.lock().unwrap().clone(),
        )
        .await;
    }

    /// Starts a private conversation with the agent in the person's own space.
    pub async fn start(&self, agent: AgentId) -> ConversationId {
        let space = self.list.lock().unwrap().spaces[0].id;
        self.app
            .start_with(space, "Il catalogo".into(), Reach::Private, agent)
            .await
            .unwrap()
    }
}

/// A way to the server that can be cut, as a phone that loses its network.
pub struct Line {
    pub address: String,
    open: tokio::sync::watch::Sender<bool>,
}

impl Line {
    pub async fn new(server: &str) -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap().to_string();
        let (open, held) = tokio::sync::watch::channel(true);
        let server = server.to_owned();
        tokio::spawn(async move {
            while let Ok((mut near, _)) = listener.accept().await {
                let (server, mut held) = (server.clone(), held.clone());
                tokio::spawn(async move {
                    if !*held.borrow_and_update() {
                        return;
                    }
                    let Ok(mut far) = tokio::net::TcpStream::connect(&server).await else {
                        return;
                    };
                    tokio::select! {
                        _ = tokio::io::copy_bidirectional(&mut near, &mut far) => {}
                        _ = held.changed() => {}
                    }
                });
            }
        });
        Self { address, open }
    }

    pub fn cut(&self) {
        self.open.send_replace(false);
    }

    pub fn mend(&self) {
        self.open.send_replace(true);
    }
}

/// A person with an agent of their own, who wants to be asked: these tests answer cards. What auto and yolo do is
/// tried with the engine.
pub async fn with_agent(t: &Fresh, name: &str) -> (AccountId, String, AgentId) {
    let (account, token) = kit::person(t, name).await;
    let ask = Permissions {
        mode: Mode::Ask,
        model: None,
    };
    t.db.set_permission_defaults(account, &ask).await.unwrap();
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent =
        t.db.add_agent(account, "Elia", Some(&look), None)
            .await
            .unwrap();
    (account, token, agent)
}
