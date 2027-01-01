//! Whether the person is signed in on this device, and the way in and out: the same on the desktop and on the phone.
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
    APP_SCHEME, Account, AccountId, Approve, Approved, ComputerId, DeviceKind, DeviceSession,
    Exchange, JoinAsking, JoinCode, NewSession, Page, SessionId, SignedOut,
};

use crate::account::{Api, Failure};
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
    Failed,
}

/// The session, as the keychain keeps it.
#[derive(Clone, Serialize, Deserialize)]
struct Session {
    server: String,
    token: String,
    account: String,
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
}

pub struct Gate {
    settings: Settings,
    vault: Box<dyn Vault>,
    state: watch::Sender<Access>,
    /// Held for reading by whatever uses the device, and for writing only to open or close it.
    device: Arc<RwLock<Option<Device>>>,
    session: Mutex<Option<Session>>,
    /// One change of who is signed in at a time.
    turn: tokio::sync::Mutex<()>,
}

/// The device of whoever is signed in, while it is used.
pub type Using = OwnedRwLockReadGuard<Option<Device>, Device>;

fn now() -> u64 {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    since.unwrap_or_default().as_secs()
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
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
            turn: tokio::sync::Mutex::default(),
        });
        let turn = gate.turn.lock().await;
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
            Ok(Some(session)) => gate.enter(session).await,
            Ok(None) => {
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

    fn forget(&self, name: &str) {
        if let Err(error) = self.vault.erase(name) {
            tracing::error!(%error, "the keychain did not erase it");
        }
    }

    fn asked(&self) -> Option<Asked> {
        let asked: Asked = self.read(ASKED).ok().flatten()?;
        (now().saturating_sub(asked.at) < ASKED_FOR.as_secs()).then_some(asked)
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
            Some(asked) => asked,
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
        let Some(asked) = self.asked() else { return };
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
        let device = self.open_device(&session);
        let access = match &device {
            Ok(_) => Access::SignedIn,
            Err(problem) => Access::Stopped { problem: *problem },
        };
        let connection = device.as_ref().ok().map(Device::connection);
        *self.device.write().await = device.ok();
        *lock(&self.session) = Some(session.clone());
        self.state.send_replace(access);
        if let Some(mut connection) = connection {
            let gate = self.clone();
            tokio::spawn(async move {
                let refused = connection.wait_for(|now| *now == Connection::SignedOut);
                if refused.await.is_ok() {
                    gate.ended(&session.token).await;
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

    /// The server refuses the session of this token: it was ended from elsewhere, or by time. The copy is erased,
    /// unless words written here have not left: those are the person's and stay, for their next sign-in.
    async fn ended(&self, token: &str) {
        let _turn = self.turn.lock().await;
        let Some(session) = lock(&self.session).clone().filter(|s| s.token == token) else {
            return;
        };
        let keep = match self.device().await {
            Ok(device) => unsent(&device).await,
            Err(_) => true,
        };
        self.leave(&session, keep).await;
        let note = Some(if keep { Note::Kept } else { Note::Ended });
        self.state.send_replace(Access::SignedOut { note });
    }

    /// Closes the device and forgets the session, and unless `keep` the copy and its key.
    async fn leave(&self, session: &Session, keep: bool) {
        // Waits for whatever is using it.
        let device = self.device.write().await.take();
        if let Some(device) = device {
            device.close().await;
        }
        *lock(&self.session) = None;
        self.forget(SESSION);
        if keep {
            return;
        }
        let name = copy_name(&session.server, &session.account);
        for ending in ["", "-wal", "-shm", "-journal"] {
            let file = self.settings.folder.join(format!("{name}.db{ending}"));
            if let Err(error) = std::fs::remove_file(file)
                && error.kind() != std::io::ErrorKind::NotFound
            {
                tracing::error!(%error, "a file of the copy was not erased");
            }
        }
        self.forget(&name);
    }

    /// Asks the server as this device. A refused session ends here as everywhere.
    async fn ask<T: serde::de::DeserializeOwned>(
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

    /// Signs another device out, and gives the computers it had let in.
    pub async fn sign_out_device(&self, device: SessionId) -> Result<SignedOut, Failure> {
        let path = format!("/api/devices/{}", device.0);
        self.ask(Method::DELETE, &path, None::<&()>).await
    }

    pub async fn sign_out_others(&self) -> Result<SignedOut, Failure> {
        self.ask(Method::DELETE, "/api/devices", None::<&()>).await
    }

    pub async fn remove_computer(&self, computer: ComputerId) -> Result<(), Failure> {
        let session = lock(&self.session).clone().ok_or(Failure::SignedOut)?;
        let path = format!("/api/computers/{}", computer.0);
        let api = Api::new(&session.server)?;
        match api.tell(Method::DELETE, &path, &session.token).await {
            // Removed from somewhere else meanwhile.
            Err(Failure::Unknown) => Ok(()),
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
