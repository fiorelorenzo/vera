//! Whether the person is signed in on this device, and the way in and out: the same on the desktop and on the phone.
//! In an install of everything on the person's own machine they are let in with no account, through the server's
//! owner socket. Otherwise:
//!
//! Signing in happens in the system's browser. The app opens the server's page with the hash of a secret of its own,
//! and takes the code that comes back through its link only while it has asked for one: the code opens nothing without
//! the secret, so another app that catches the link gets nothing. The session is kept by the system's keychain, and the
//! copy of the conversations is named after the account, never after the token.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedRwLockReadGuard, RwLock, watch};
use ts_rs::TS;
use uuid::Uuid;
use vera_protocol::{
    APP_SCHEME, Account, AccountId, AgentId, Approve, Approved, ComputerId, DeviceKind,
    DeviceSession, Exchange, JoinAsking, JoinCode, Look, Made, NewAgent, NewLook, NewSession, Page,
    PermissionSettings, Permissions, Unshare,
};
#[cfg(unix)]
use vera_protocol::{EnterAsOwner, Owner as Person};

use crate::account::{Api, Failure};
use crate::models::Following;
use crate::standing::{Standing, Unfinished};
use crate::{Config, Connection, Device, Key, Problem, copy_name};

/// A sign-in that was asked for longer ago than this is given up.
const ASKED_FOR: Duration = Duration::from_secs(30 * 60);

/// What the system keeps for the app, under a name. The keychain of each system, in the app.
pub trait Vault: Send + Sync + 'static {
    fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String>;
    fn write(&self, name: &str, secret: &[u8]) -> Result<(), String>;
    fn erase(&self, name: &str) -> Result<(), String>;
}

/// What the page shows of the way in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "is", rename_all = "snake_case")]
#[ts(export)]
pub enum Access {
    SignedOut {
        note: Option<Note>,
    },
    /// The browser was opened, and the app waits for its link. A note says why the last one did not finish.
    Waiting {
        note: Option<Note>,
    },
    /// The link arrived, and the server is asked for the session.
    Entering,
    SignedIn,
    /// Signed in, but the copy of this device cannot be opened.
    Stopped {
        problem: Problem,
    },
}

/// Whether the person is let in on this device with no account, as in an install of everything on their own machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "is", rename_all = "snake_case")]
#[ts(export)]
pub enum Owner {
    /// Not that kind of device: they sign in with their account.
    Absent,
    /// It is, and the server of this machine does not answer yet.
    Starting,
    /// Nobody was let in yet: they say their name, filled in as the system knows it.
    New { suggested: String },
    /// One press lets them back in.
    Known { name: String },
}

/// Why the person is signed out, or still waiting, when it is not that they asked to be.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export, rename = "AccessNote")]
pub enum Note {
    /// The session was ended, from another device or by time, and the copy was erased.
    Ended,
    /// The same, with words that had not left: the copy is kept for the same account.
    Kept,
    /// The link came and the sign-in did not finish, for this reason.
    Offline,
    Expired,
    Later,
    Keychain,
    Failed,
}

/// The session, as the keychain keeps it.
#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Session {
    pub server: String,
    pub token: String,
    pub account: String,
}

impl Session {
    fn copy(&self) -> String {
        copy_name(&self.server, &self.account)
    }
}

/// A sign-in that was asked for and has not come back.
#[derive(Serialize, Deserialize)]
struct Asked {
    server: String,
    verifier: String,
    /// Seconds since 1970.
    at: u64,
}

const SESSION: &str = "session";
const ASKED: &str = "sign-in";
/// The names of the copies being erased: what could not be is done at the next start.
const ERASING: &str = "erase";
/// The names of the copies kept for their account, which is signed out.
const KEPT: &str = "kept";

/// How long after a refusal that the server did not confirm it is asked again.
const ASK_AGAIN: Duration = Duration::from_secs(30);

pub struct Settings {
    /// Where the copies are kept.
    pub folder: PathBuf,
    /// The server this build signs in to, if it names one.
    pub server: Option<String>,
    /// How the person's other devices will call this one.
    pub name: String,
    pub kind: DeviceKind,
    /// A development build can be given a session by its environment: server and token.
    pub development: Option<(String, String)>,
    /// The owner socket of the server of this machine, in an install of everything on it: see `Owner`.
    pub owner: Option<PathBuf>,
}

pub struct Gate {
    settings: Settings,
    vault: Box<dyn Vault>,
    state: watch::Sender<Access>,
    /// Held for reading by whatever uses the device, and for writing only to open or close it.
    device: Arc<RwLock<Option<Device>>>,
    session: Mutex<Option<Session>>,
    standing: watch::Sender<Standing>,
    /// The sign-ins of model accounts that this device follows.
    pub(crate) following: Following,
    /// One change of who is signed in at a time.
    turn: tokio::sync::Mutex<()>,
}

/// The device of whoever is signed in, while it is used.
pub type Using = OwnedRwLockReadGuard<Option<Device>, Device>;

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.unwrap_or_default().as_secs()
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The secret of one sign-in: 32 random bytes in hexadecimal.
fn secret() -> Result<String, Failure> {
    let mut random = [0; 32];
    getrandom::fill(&mut random).map_err(|_| Failure::Failed)?;
    Ok(random.iter().map(|byte| format!("{byte:02x}")).collect())
}

/// The challenge of a secret: its SHA-256 in URL-safe base64.
fn challenge(verifier: &str) -> String {
    const SIGNS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut written = String::with_capacity(43);
    let (mut held, mut bits) = (0_u32, 0);
    for byte in Sha256::digest(verifier.as_bytes()) {
        held = (held << 8) | u32::from(byte);
        bits += 8;
        while bits >= 6 {
            bits -= 6;
            written.push(char::from(SIGNS[(held >> bits) as usize & 63]));
        }
    }
    if bits > 0 {
        written.push(char::from(SIGNS[(held << (6 - bits)) as usize & 63]));
    }
    written
}

/// The code a link carries, when it is the one of a sign-in.
fn code_of(link: &str) -> Option<String> {
    let url = Url::parse(link).ok()?;
    if url.scheme() != APP_SCHEME || url.host_str() != Some("signin") {
        return None;
    }
    let mut pairs = url.query_pairs();
    let code = pairs.find(|(name, _)| name == "code")?.1;
    Some(code.into_owned())
}

impl Gate {
    /// Opens the copy of whoever is signed in. It has to be called inside a Tokio runtime.
    pub async fn open(settings: Settings, vault: impl Vault) -> Arc<Self> {
        let gate = Arc::new(Self {
            settings,
            vault: Box::new(vault),
            state: watch::Sender::new(Access::SignedOut { note: None }),
            device: Arc::default(),
            session: Mutex::default(),
            standing: watch::Sender::default(),
            following: Following::default(),
            turn: tokio::sync::Mutex::default(),
        });
        let turn = gate.turn.lock().await;
        for name in gate.names(ERASING) {
            gate.erase(&name);
        }
        gate.count_kept();
        let kept = match &gate.settings.development {
            // With no account to name, the token tells the copies apart. Only its hash reaches disk and keychain.
            Some((server, token)) => Ok(Some(Session {
                server: server.clone(),
                token: token.clone(),
                account: token.clone(),
            })),
            None => gate.read::<Session>(SESSION),
        };
        match kept {
            // One whose copy could not all be erased is not entered again.
            Ok(Some(session)) if !gate.names(ERASING).contains(&session.copy()) => {
                gate.enter(session).await;
            }
            Ok(_) => {
                // Still waiting, if the system stopped the app while the browser was in front.
                if gate.asked().is_some() {
                    let waiting = Access::Waiting { note: None };
                    gate.state.send_replace(waiting);
                }
            }
            Err(_) => {
                let problem = Problem::Keychain;
                gate.state.send_replace(Access::Stopped { problem });
            }
        }
        drop(turn);
        gate
    }

    /// Where the way in stands, now and after every change.
    pub fn access(&self) -> watch::Receiver<Access> {
        self.state.subscribe()
    }

    /// The device of whoever is signed in.
    pub async fn device(&self) -> Result<Using, Problem> {
        let device = self.device.clone().read_owned().await;
        OwnedRwLockReadGuard::try_map(device, Option::as_ref).map_err(|_| Problem::SignedOut)
    }

    fn read<T: for<'a> Deserialize<'a>>(&self, name: &str) -> Result<Option<T>, Failure> {
        let kept = self.vault.read(name).map_err(|error| {
            tracing::error!(%error, "the keychain did not answer");
            Failure::Keychain
        })?;
        // One that cannot be read is one of a version that wrote it otherwise: signed out.
        Ok(kept.and_then(|bytes| serde_json::from_slice(&bytes).ok()))
    }

    fn write(&self, name: &str, value: &impl Serialize) -> Result<(), Failure> {
        let bytes = serde_json::to_vec(value).map_err(|_| Failure::Failed)?;
        self.vault.write(name, &bytes).map_err(|error| {
            tracing::error!(%error, "the keychain did not keep it");
            Failure::Keychain
        })
    }

    /// False when the keychain did not erase it.
    fn forget(&self, name: &str) -> bool {
        let erased = self.vault.erase(name);
        if let Err(error) = &erased {
            tracing::error!(%error, "the keychain did not erase it");
        }
        erased.is_ok()
    }

    fn asked(&self) -> Option<Asked> {
        let asked: Asked = self.read(ASKED).ok().flatten()?;
        (now().saturating_sub(asked.at) < ASKED_FOR.as_secs()).then_some(asked)
    }

    fn names(&self, list: &str) -> Vec<String> {
        self.read(list).ok().flatten().unwrap_or_default()
    }

    /// Puts a name in a list or takes it out. False when the keychain did not keep that.
    fn list(&self, list: &str, name: &str, there: bool) -> bool {
        let mut names = self.names(list);
        let was = names.iter().any(|held| held == name);
        if was == there {
            return true;
        }
        if there {
            names.push(name.into());
        } else {
            names.retain(|held| held != name);
        }
        self.write(list, &names).is_ok()
    }

    /// Where the person stands with what they asked, now and after every change.
    pub fn standing(&self) -> watch::Receiver<Standing> {
        self.standing.subscribe()
    }

    pub(crate) fn session(&self) -> Option<Session> {
        lock(&self.session).clone()
    }

    fn count_kept(&self) {
        let current = self.session().map(|session| session.copy());
        let kept = self.names(KEPT);
        let others = kept.iter().filter(|name| current.as_ref() != Some(name));
        let kept = u32::try_from(others.count()).unwrap_or(u32::MAX);
        self.standing.send_modify(|standing| standing.kept = kept);
    }

    /// Changes what is pending for the account of `session`, if it is still the one signed in, and keeps it.
    pub(crate) fn change(&self, session: &Session, change: impl FnOnce(&mut Vec<Unfinished>)) {
        if self.session().is_none_or(|now| now.token != session.token) {
            return;
        }
        self.standing
            .send_modify(|standing| change(&mut standing.pending));
        let name = format!("pending-{}", session.copy());
        let pending = self.standing.borrow().pending.clone();
        if pending.is_empty() {
            self.forget(&name);
        } else {
            let _ = self.write(&name, &pending);
        }
    }

    /// The address to open in the system's browser, in the app's language and theme. Asking again while waiting gives
    /// the address of the same sign-in.
    pub async fn sign_in(&self, language: &str, theme: &str) -> Result<String, Failure> {
        let _turn = self.turn.lock().await;
        if matches!(*self.state.borrow(), Access::SignedIn | Access::Entering) {
            return Err(Failure::Failed);
        }
        let waiting = self
            .asked()
            .filter(|_| matches!(*self.state.borrow(), Access::Waiting { .. }));
        let asked = match waiting {
            Some(mut asked) => {
                // The time to come back starts over with the browser.
                asked.at = now();
                self.write(ASKED, &asked)?;
                asked
            }
            None => {
                let server = self.settings.server.clone().ok_or(Failure::NoServer)?;
                Api::new(&server)?.reachable().await?;
                let asked = Asked {
                    server,
                    verifier: secret()?,
                    at: now(),
                };
                self.write(ASKED, &asked)?;
                asked
            }
        };
        let mut url = Api::new(&asked.server)?.url("/signin");
        url.query_pairs_mut()
            .append_pair("challenge", &challenge(&asked.verifier))
            .append_pair("lang", language)
            .append_pair("theme", theme);
        self.state.send_replace(Access::Waiting { note: None });
        Ok(url.into())
    }

    /// Whether the person is let in here with no account. `suggested` is their full name as the system knows it, asked
    /// for only the first time.
    pub async fn owner(&self, suggested: impl FnOnce() -> String) -> Owner {
        #[cfg(unix)]
        if let Some(socket) = &self.settings.owner {
            let asked = async {
                let api = Api::owner(socket)?;
                api.ask::<Person>(Method::GET, "/owner", None, None::<&()>)
                    .await
            };
            return match asked.await {
                Ok(Person { name: Some(name) }) => Owner::Known { name },
                Ok(Person { name: None }) => Owner::New {
                    suggested: suggested(),
                },
                Err(_) => Owner::Starting,
            };
        }
        Owner::Absent
    }

    /// Lets the person of this machine in with no account, with `name` the first time: see `Owner`.
    #[cfg(unix)]
    pub async fn enter_as_owner(
        self: &Arc<Self>,
        name: Option<&str>,
        language: &str,
    ) -> Result<(), Failure> {
        let _turn = self.turn.lock().await;
        if matches!(*self.state.borrow(), Access::SignedIn | Access::Entering) {
            return Ok(());
        }
        let (Some(socket), Some(server)) = (&self.settings.owner, &self.settings.server) else {
            return Err(Failure::NoServer);
        };
        let body = EnterAsOwner {
            name: name.map(Into::into),
            device: self.settings.name.clone(),
            language: language.into(),
        };
        let given: NewSession = Api::owner(socket)?
            .ask(Method::POST, "/owner/session", None, Some(&body))
            .await?;
        let session = Session {
            server: server.clone(),
            token: given.token,
            account: account_name(given.account),
        };
        self.write(SESSION, &session)?;
        // A sign-in in the browser asked for before is not waited for any more.
        self.forget(ASKED);
        self.enter(session).await;
        Ok(())
    }

    #[cfg(not(unix))]
    pub async fn enter_as_owner(self: &Arc<Self>, _: Option<&str>, _: &str) -> Result<(), Failure> {
        Err(Failure::NoServer)
    }

    /// Whether this device is the machine the person's server runs on, as `Owner` says: there their press to enter is
    /// also their yes to this computer working for them.
    pub(crate) fn own_machine(&self) -> bool {
        self.settings.owner.is_some()
    }

    /// The address of a sign-in whose answer the page brings to `back`, for a program on the server's own machine.
    /// Nothing when the page does not take it, as that of a server not started for development.
    pub async fn sign_in_back(&self, address: &str, back: &str) -> Result<Option<String>, Failure> {
        let mut url = Url::parse(address).map_err(|_| Failure::Failed)?;
        url.query_pairs_mut()
            .append_pair("back", back)
            .append_pair("name", &self.settings.name);
        let server = url.origin().ascii_serialization();
        let page = Api::new(&server)?.page(&url).await?;
        Ok(page.contains("data-back=").then(|| url.into()))
    }

    /// Gives up the sign-in that was asked for: its link, if it still comes, opens nothing.
    pub async fn cancel(&self) {
        let _turn = self.turn.lock().await;
        if matches!(*self.state.borrow(), Access::SignedIn) {
            return;
        }
        self.forget(ASKED);
        self.state.send_replace(Access::SignedOut { note: None });
    }

    /// A link of the app's own arrived, from anybody: it counts only as the answer to what this app asked.
    pub async fn link(self: &Arc<Self>, link: &str) {
        let Some(code) = code_of(link) else { return };
        let _turn = self.turn.lock().await;
        if matches!(*self.state.borrow(), Access::SignedIn) {
            return;
        }
        let Some(asked) = self.asked() else {
            // Nothing was asked, or it was too long ago: whoever is waiting is told.
            if matches!(*self.state.borrow(), Access::Waiting { .. }) {
                let note = Some(match self.read::<Asked>(ASKED) {
                    Err(_) => Note::Keychain,
                    Ok(_) => Note::Expired,
                });
                self.state.send_replace(Access::Waiting { note });
            }
            return;
        };
        self.state.send_replace(Access::Entering);
        match self.exchange(&asked, code).await {
            Ok(session) => {
                self.forget(ASKED);
                self.enter(session).await;
            }
            // What was asked for is still asked for: anybody can send a link, and a wrong one must not spend it.
            Err(failure) => {
                let note = Some(match failure {
                    Failure::Offline => Note::Offline,
                    Failure::Expired => Note::Expired,
                    Failure::Later => Note::Later,
                    Failure::Keychain => Note::Keychain,
                    _ => Note::Failed,
                });
                self.state.send_replace(Access::Waiting { note });
            }
        }
    }

    async fn exchange(&self, asked: &Asked, code: String) -> Result<Session, Failure> {
        let api = Api::new(&asked.server)?;
        let body = Exchange {
            code,
            verifier: asked.verifier.clone(),
            name: self.settings.name.clone(),
            kind: self.settings.kind,
        };
        let given: NewSession = api
            .ask(Method::POST, "/api/session", None, Some(&body))
            .await?;
        let session = Session {
            server: asked.server.clone(),
            token: given.token,
            account: account_name(given.account),
        };
        self.write(SESSION, &session)?;
        Ok(session)
    }

    /// Opens the copy of the session's account and connects. Called with the turn held.
    async fn enter(self: &Arc<Self>, session: Session) {
        let name = session.copy();
        // A copy of this account that was being erased has to be gone before a new one takes its name.
        let old = self.names(ERASING).contains(&name);
        let device = if old && !self.erase_files(&name) {
            Err(Problem::Storage)
        } else if !self.list(ERASING, &name, false) {
            // Still listed, the next start would erase what is about to be written.
            Err(Problem::Keychain)
        } else {
            self.open_device(&session)
        };
        self.list(KEPT, &name, false);
        let access = match &device {
            Ok(_) => Access::SignedIn,
            Err(problem) => Access::Stopped { problem: *problem },
        };
        let connection = device.as_ref().ok().map(Device::connection);
        *self.device.write().await = device.ok();
        *lock(&self.session) = Some(session.clone());
        let mut pending: Vec<Unfinished> = self
            .read(&format!("pending-{name}"))
            .ok()
            .flatten()
            .unwrap_or_default();
        // What was being asked when the app was closed has no answer: it is not known to be done.
        for held in pending.iter_mut().filter(|held| held.running) {
            held.running = false;
            held.failed = Some(Failure::Failed);
        }
        self.standing
            .send_modify(|standing| standing.pending = pending);
        self.count_kept();
        self.state.send_replace(access);
        if let Some(mut connection) = connection {
            // A sign-in begun before the app was closed is followed again, and caught if the browser comes back now.
            let (gate, mut line) = (self.clone(), connection.clone());
            tokio::spawn(async move {
                if line
                    .wait_for(|now| *now == Connection::Online)
                    .await
                    .is_ok()
                {
                    // The page asks again when it shows them.
                    let _ = gate.resume_model_sign_ins().await;
                }
            });
            let gate = self.clone();
            tokio::spawn(async move {
                // The line says the session is refused; the server is then asked, and only its own words end it.
                while connection
                    .wait_for(|now| *now == Connection::SignedOut)
                    .await
                    .is_ok()
                    && !gate.ended(&session.token).await
                {
                    tokio::time::sleep(ASK_AGAIN).await;
                    let Ok(device) = gate.device().await else {
                        break;
                    };
                    device.network_back();
                    drop(device);
                    if connection.changed().await.is_err() {
                        break;
                    }
                }
            });
        }
    }

    fn open_device(&self, session: &Session) -> Result<Device, Problem> {
        let name = copy_name(&session.server, &session.account);
        let key = self.key(&name).map_err(|error| {
            tracing::error!(%error, "the keychain did not give the key");
            Problem::Keychain
        })?;
        let config = Config {
            folder: self.settings.folder.clone(),
            server: session.server.clone(),
            account: session.account.clone(),
            token: session.token.clone(),
            key,
        };
        Device::open(config).map_err(|error| {
            tracing::error!(%error, "the core of the device did not start");
            Problem::from(&error)
        })
    }

    /// The key of the copy of this name, made the first time it is asked for. Only when there is none: a keychain that
    /// is locked must not get a second key over the first.
    fn key(&self, name: &str) -> Result<Key, String> {
        if let Some(secret) = self.vault.read(name)? {
            let bytes = secret.as_slice().try_into().map_err(|_| "not a key")?;
            return Ok(Key::new(bytes));
        }
        // A copy whose key is gone is read by nobody again: it begins anew, from the server.
        if !self.erase_files(name) {
            return Err("the copy that lost its key was not erased".into());
        }
        let key = Key::generate().map_err(|error| error.to_string())?;
        self.vault.write(name, key.as_bytes())?;
        Ok(key)
    }

    /// Signs this device out because its person asked: the server ends the session, and the copy is erased.
    pub async fn sign_out(&self) {
        let _turn = self.turn.lock().await;
        let Some(session) = lock(&self.session).clone() else {
            return;
        };
        // Without a line the server keeps the session listed, and this device keeps nothing to use it with.
        if let Ok(api) = Api::new(&session.server)
            && let Err(failure) = api
                .tell(Method::DELETE, "/api/session", &session.token)
                .await
        {
            tracing::warn!("the server was not told of the sign-out: {failure}");
        }
        self.leave(&session, false).await;
        self.state.send_replace(Access::SignedOut { note: None });
    }

    /// The line refused the session of this token. When the server says itself that it is over, ended from elsewhere
    /// or by time, the copy is erased, unless words written here have not left: those are the person's and stay, for
    /// their next sign-in. False when the server did not say so.
    pub(crate) async fn ended(&self, token: &str) -> bool {
        let Some(session) = self.session().filter(|s| s.token == token) else {
            return true;
        };
        let Ok(api) = Api::new(&session.server) else {
            return false;
        };
        let asked = api
            .ask::<Account>(Method::GET, "/api/account", Some(token), None::<&()>)
            .await;
        if !matches!(asked, Err(Failure::SignedOut)) {
            return false;
        }
        let _turn = self.turn.lock().await;
        if self.session().is_none_or(|now| now.token != token) {
            return true;
        }
        let keep = match self.device().await {
            Ok(device) => unsent(&device).await,
            // A copy that does not open cannot be read by its person either.
            Err(_) => false,
        };
        self.leave(&session, keep).await;
        let note = Some(if keep { Note::Kept } else { Note::Ended });
        self.state.send_replace(Access::SignedOut { note });
        true
    }

    /// Closes the device and forgets the session, and unless `keep` the copy and its key.
    async fn leave(&self, session: &Session, keep: bool) {
        // Waits for whatever is using it.
        let device = self.device.write().await.take();
        if let Some(device) = device {
            device.close().await;
        }
        *lock(&self.session) = None;
        self.following.clear();
        self.standing
            .send_modify(|standing| standing.pending.clear());
        let name = session.copy();
        if keep {
            self.list(KEPT, &name, true);
            if !self.forget(SESSION) {
                tracing::error!("the session stays until the server refuses it");
            }
        } else {
            self.forget(&format!("pending-{name}"));
            self.erase(&name);
        }
        self.count_kept();
    }

    fn erase_files(&self, name: &str) -> bool {
        let mut all = true;
        for ending in ["", "-wal", "-shm", "-journal"] {
            let file = self.settings.folder.join(format!("{name}.db{ending}"));
            if let Err(error) = std::fs::remove_file(file)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                tracing::error!(%error, "a file of the copy was not erased");
                all = false;
            }
        }
        all
    }

    /// Erases a copy: its files, then its key, then the session that opened it. What cannot go now stays listed and
    /// goes at the next start, and the key stays while a file does. True once nothing is left.
    fn erase(&self, name: &str) -> bool {
        self.list(ERASING, name, true);
        if !self.erase_files(name) {
            return false;
        }
        let key = self.forget(name);
        let session = match self.read::<Session>(SESSION) {
            Ok(Some(session)) if session.copy() == name => self.forget(SESSION),
            Ok(_) => true,
            Err(_) => false,
        };
        key && session && self.list(KEPT, name, false) && self.list(ERASING, name, false)
    }

    /// Erases what is kept for other accounts, words that never left included.
    /// False when something could not go now: it goes at the next start.
    pub async fn erase_kept(&self) -> bool {
        let _turn = self.turn.lock().await;
        let current = self.session().map(|session| session.copy());
        let mut all = true;
        for name in self.names(KEPT) {
            if current.as_ref() != Some(&name) {
                self.forget(&format!("pending-{name}"));
                all &= self.erase(&name);
            }
        }
        self.count_kept();
        all
    }

    /// Asks the server as this device. A refused session ends here as everywhere.
    pub(crate) async fn ask<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        body: Option<&impl Serialize>,
    ) -> Result<T, Failure> {
        let session = lock(&self.session).clone().ok_or(Failure::SignedOut)?;
        let api = Api::new(&session.server)?;
        let answer = api.ask(method, path, Some(&session.token), body).await;
        if matches!(answer, Err(Failure::SignedOut)) {
            self.ended(&session.token).await;
        }
        answer
    }

    /// The same, for what has nothing to read in its answer.
    pub(crate) async fn done(
        &self,
        method: Method,
        path: &str,
        body: Option<&impl Serialize>,
    ) -> Result<(), Failure> {
        let session = lock(&self.session).clone().ok_or(Failure::SignedOut)?;
        let api = Api::new(&session.server)?;
        let done = match body {
            Some(body) => api.hand(method, path, &session.token, body).await,
            None => api.tell(method, path, &session.token).await,
        };
        if matches!(done, Err(Failure::SignedOut)) {
            self.ended(&session.token).await;
        }
        done
    }

    pub async fn account(&self) -> Result<Account, Failure> {
        self.ask(Method::GET, "/api/account", None::<&()>).await
    }

    /// Where the person is signed in: this device first, then the one used last.
    pub async fn devices(&self) -> Result<Vec<DeviceSession>, Failure> {
        let mut devices: Vec<DeviceSession> =
            self.ask(Method::GET, "/api/devices", None::<&()>).await?;
        devices.sort_by_key(|device| !device.current);
        Ok(devices)
    }

    /// What new conversations take, and the models that can decide in auto.
    pub async fn permissions(&self) -> Result<PermissionSettings, Failure> {
        self.ask(Method::GET, "/api/permissions", None::<&()>).await
    }

    pub async fn set_permissions(&self, defaults: &Permissions) -> Result<(), Failure> {
        let session = self.session().ok_or(Failure::SignedOut)?;
        let api = Api::new(&session.server)?;
        match api
            .hand(Method::PUT, "/api/permissions", &session.token, defaults)
            .await
        {
            Err(Failure::SignedOut) => {
                self.ended(&session.token).await;
                Err(Failure::SignedOut)
            }
            done => done,
        }
    }

    /// The computer that shows this code.
    pub async fn look_computer(&self, code: &str) -> Result<JoinAsking, Failure> {
        let body = JoinCode { code: code.into() };
        self.ask(Method::POST, "/api/join/look", Some(&body)).await
    }

    /// Lets in the computer that was looked at, and gives its name.
    pub async fn approve_computer(&self, request: Uuid) -> Result<Approved, Failure> {
        let body = Approve { request };
        self.ask(Method::POST, "/api/join/approve", Some(&body))
            .await
    }

    /// Says no to the computer that was looked at: it is told at once that it was not let in.
    /// "It was not me", to a request to come back into the account by mail.
    pub async fn stop_way_back(&self) -> Result<(), Failure> {
        let session = self.session().ok_or(Failure::SignedOut)?;
        let api = Api::new(&session.server)?;
        let answer = api
            .hand(Method::DELETE, "/api/way-back", &session.token, &())
            .await;
        if matches!(answer, Err(Failure::SignedOut)) {
            self.ended(&session.token).await;
        }
        answer
    }

    /// Takes back a folder one of the person's computers shares.
    pub async fn unshare_folder(
        &self,
        computer: ComputerId,
        folder: String,
    ) -> Result<(), Failure> {
        let body = Unshare { folder };
        let path = format!("/api/computers/{}/unshare", computer.0);
        self.done(Method::POST, &path, Some(&body)).await
    }

    pub async fn refuse_computer(&self, request: Uuid) -> Result<(), Failure> {
        // One that is gone may have been let in from another device: that is not "refused".
        let body = Approve { request };
        self.done(Method::POST, "/api/join/refuse", Some(&body))
            .await
    }

    /// Makes an agent of the person's own.
    pub async fn create_agent(&self, name: String, look: Look) -> Result<AgentId, Failure> {
        let body = NewAgent { name, look };
        let made: Made = self.ask(Method::POST, "/api/agents", Some(&body)).await?;
        Ok(made.id)
    }

    /// Changes how an agent looks.
    pub async fn change_look(&self, agent: AgentId, look: Look) -> Result<(), Failure> {
        let path = format!("/api/agents/{}/look", agent.0);
        self.done(Method::PUT, &path, Some(&NewLook { look })).await
    }

    /// The page of the server where the ways of signing in are changed, in the app's language and theme.
    pub async fn ways_page(&self, language: &str, theme: &str) -> Result<String, Failure> {
        let page: Page = self.ask(Method::POST, "/api/pages", None::<&()>).await?;
        let mut url = Url::parse(&page.url).map_err(|_| Failure::Failed)?;
        let session = lock(&self.session).clone().ok_or(Failure::SignedOut)?;
        // An address of another place would be opened as ours.
        if url.origin() != Api::new(&session.server)?.url("/").origin() {
            return Err(Failure::Failed);
        }
        url.query_pairs_mut()
            .append_pair("lang", language)
            .append_pair("theme", theme);
        Ok(url.into())
    }
}

fn account_name(account: AccountId) -> String {
    account.0.to_string()
}

/// Whether words written on this device have not left it.
async fn unsent(device: &Device) -> bool {
    let listed = device.list().recv().await;
    let waiting = listed.is_none_or(|list| {
        list.conversations.iter().any(|c| c.unsent > 0) || !list.returned.is_empty()
    });
    waiting
        || device
            .drafts()
            .await
            .map_or(true, |drafts| !drafts.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_challenge_of_a_secret_is_its_hash_in_base64_for_addresses() {
        // The example of RFC 7636, appendix B.
        assert_eq!(
            challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn only_the_link_of_a_sign_in_has_a_code() {
        let of = |link| code_of(link);
        assert_eq!(
            of("com.letsrebase.vera://signin?code=abc"),
            Some("abc".into())
        );
        for other in [
            "com.letsrebase.vera://signin",
            "com.letsrebase.vera://account?code=abc",
            "https://signin?code=abc",
            "vera://signin?code=abc",
        ] {
            assert_eq!(of(other), None, "{other}");
        }
    }
}
