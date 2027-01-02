//! What this device keeps between one command and the next: its settings, its session and the locks by which the
//! commands take their turn.

use std::collections::BTreeMap;
use std::fs::{File, OpenOptions, TryLockError};
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use vera_device::{Keychain, Vault};

use crate::Stop;

/// Where the session is kept in the keychain. Not the app's name: signing in here must never touch the app's session.
const KEYCHAIN: &str = "com.letsrebase.vera.line";
const SECRETS: &str = "secrets.json";
const SETTINGS: &str = "settings.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Settings {
    pub server: Option<String>,
    /// How the person's other devices call this one.
    pub name: String,
    /// Put before the title of every conversation started here.
    pub mark: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            server: None,
            name: "Agente di sviluppo".into(),
            mark: "[dev]".into(),
        }
    }
}

pub struct Home {
    pub folder: PathBuf,
    /// A folder was named: everything is kept in it, and the keychain is never touched.
    own: bool,
}

/// Where a program of this system keeps what is its own.
fn usual() -> Option<PathBuf> {
    let home = || std::env::var_os("HOME").map(PathBuf::from);
    if cfg!(target_os = "macos") {
        Some(home()?.join("Library/Application Support").join(KEYCHAIN))
    } else if cfg!(windows) {
        Some(PathBuf::from(std::env::var_os("APPDATA")?).join(KEYCHAIN))
    } else {
        let data = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
        Some(
            data.or_else(|| Some(home()?.join(".local/share")))?
                .join("vera-line"),
        )
    }
}

/// A file only its person reads.
fn private(options: &mut OpenOptions) -> &mut OpenOptions {
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(options, 0o600);
    options
}

/// The data of an install of Vera on this Mac, where its installer keeps it.
pub fn install() -> Option<PathBuf> {
    let home = PathBuf::from(std::env::var_os("HOME")?);
    cfg!(target_os = "macos").then(|| home.join("Library/Application Support/Vera"))
}

impl Home {
    pub fn open() -> Result<Self, Stop> {
        let named = std::env::var_os("VERA_LINE_HOME").map(PathBuf::from);
        let own = named.is_some();
        let folder = named
            .or_else(usual)
            .ok_or_else(|| Stop::failed("no folder to keep things in: set VERA_LINE_HOME"))?;
        let mut made = std::fs::DirBuilder::new();
        made.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut made, 0o700);
        made.create(&folder)?;
        Ok(Self { folder, own })
    }

    pub fn settings(&self) -> Result<Settings, Stop> {
        match std::fs::read(self.folder.join(SETTINGS)) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|error| Stop::failed(format!("{SETTINGS} cannot be read: {error}"))),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Settings::default()),
            Err(error) => Err(error.into()),
        }
    }

    pub fn keep(&self, settings: &Settings) -> Result<(), Stop> {
        let bytes = serde_json::to_vec_pretty(settings)?;
        replace(&self.folder.join(SETTINGS), &bytes)?;
        Ok(())
    }

    /// The copy of the conversations. `follow` has one of its own, so that it can go on while another command works.
    pub fn copy(&self, follow: bool) -> PathBuf {
        self.folder.join(if follow { "follow" } else { "copy" })
    }

    /// The keychain of the system when it can be written to, as for the app. Over SSH there is none to open: a file
    /// only this person reads takes its place, and once there is one it is the one used.
    pub fn vault(&self) -> Kept {
        let file = self.folder.join(SECRETS);
        if !self.own && !file.exists() {
            let keychain = Keychain::new(KEYCHAIN);
            let probe = keychain.write("probe", b"probe");
            if probe.and_then(|()| keychain.erase("probe")).is_ok() {
                return Kept::Keychain(keychain);
            }
        }
        Kept::File(file)
    }

    /// Waits for the turn to speak to the server: a second line of the same session puts the first one out.
    pub async fn turn(&self) -> Result<File, Stop> {
        let lock = self.lock("line.lock")?;
        loop {
            match lock.try_lock() {
                Ok(()) => return Ok(lock),
                Err(TryLockError::WouldBlock) => {
                    tokio::time::sleep(Duration::from_millis(50)).await
                }
                Err(TryLockError::Error(error)) => return Err(error.into()),
            }
        }
    }

    /// Two that follow would put each other out for ever.
    pub fn following(&self) -> Result<File, Stop> {
        let lock = self.lock("follow.lock")?;
        match lock.try_lock() {
            Ok(()) => Ok(lock),
            Err(TryLockError::WouldBlock) => Err(Stop::failed(
                "another `follow` is running here: wait for it, or end it",
            )),
            Err(TryLockError::Error(error)) => Err(error.into()),
        }
    }

    fn lock(&self, name: &str) -> io::Result<File> {
        private(OpenOptions::new().create(true).truncate(false).write(true))
            .open(self.folder.join(name))
    }
}

/// Writes a private file whole or not at all.
fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let next = path.with_extension(format!("{}.new", std::process::id()));
    let mut file =
        private(OpenOptions::new().create(true).truncate(true).write(true)).open(&next)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    std::fs::rename(next, path)
}

pub enum Kept {
    Keychain(Keychain),
    File(PathBuf),
}

type Secrets = BTreeMap<String, Vec<u8>>;

fn secrets(file: &Path) -> Result<Secrets, String> {
    match std::fs::read(file) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Secrets::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn change(file: &Path, change: impl FnOnce(&mut Secrets)) -> Result<(), String> {
    let mut held = secrets(file)?;
    change(&mut held);
    let bytes = serde_json::to_vec(&held).map_err(|error| error.to_string())?;
    replace(file, &bytes).map_err(|error| error.to_string())
}

impl Vault for Kept {
    fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        match self {
            Self::Keychain(keychain) => keychain.read(name),
            Self::File(file) => Ok(secrets(file)?.remove(name)),
        }
    }

    fn write(&self, name: &str, secret: &[u8]) -> Result<(), String> {
        match self {
            Self::Keychain(keychain) => keychain.write(name, secret),
            Self::File(file) => change(file, |held| {
                held.insert(name.into(), secret.into());
            }),
        }
    }

    fn erase(&self, name: &str) -> Result<(), String> {
        match self {
            Self::Keychain(keychain) => keychain.erase(name),
            Self::File(file) => change(file, |held| {
                held.remove(name);
            }),
        }
    }
}
