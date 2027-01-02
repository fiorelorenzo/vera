//! The wall around the whole process of omp and everything it starts: what it may read and write, the one way it has to
//! the network, and no sight of the processes outside. Everything is closed and what a job needs is opened. What each
//! system gives is in the table of the crate.
//!
//! The rules on the arguments of the tools, in `vera-omp`, stay in front of it.

mod folder;
mod git;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
mod proxy;
mod rules;

/// Whether a job works on a copy of what is in the folder, and not on the folder.
pub(crate) use git::{
    Going, Plan, Taken, blob, branch, going_now, is_repository, merge, plan, publish, take,
};

use crate::engine::{Error, Job};
use crate::models::Held;
use folder::{Entry, Folder, of};
use git::Copy;
pub(crate) use proxy::NETWORK;
use proxy::{Asks, Gate, Listener, Log, Proxy};
pub use rules::INTERNET;
use rules::{Ours, Rules, Seen};
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    process::Command,
    sync::mpsc,
    time::timeout,
};
use uuid::Uuid;
use vera_omp::{Decision, Event, Later, Returned, Unchecked};
use vera_protocol::Traffic;

#[cfg(target_os = "linux")]
pub use linux::inside;

/// How the processes of a job are held in.
#[derive(Debug, Clone)]
pub enum Walls {
    /// With what this system gives. `helper` is the program `vera-runner`, which on Linux finishes the wall from inside.
    /// `reads` are folders of the person every job may read besides its own, and write nothing in.
    System {
        helper: PathBuf,
        reads: Vec<PathBuf>,
    },
    /// Not at all, to show what a wall stops. Jobs run as on a system that has none: each command is asked.
    Off,
}

/// Why commands of a job are not walled in on this computer. Each is then asked before it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[serde(tag = "missing", rename_all = "snake_case")]
pub enum Missing {
    /// Linux.
    #[error("bubblewrap is not installed")]
    Bubblewrap,
    /// The system has what makes the wall and did not let it be made: on Linux, a user may not make namespaces.
    #[error("the system did not let the wall be made: {why}")]
    Refused { why: String },
    #[error("Vera does not wall in commands on {system} yet")]
    System { system: String },
    #[error("the wall was turned off")]
    Off,
    /// A job in place: it cannot write in the git folders that are there, and a new repository in the folder can appear,
    /// moved out of git's sight after the step that made it instead of being refused. A job on a copy has neither limit.
    #[error(
        "in a folder as it is, a new git folder is moved aside after it appears and not refused"
    )]
    NewGitFolders,
}

/// The folders a wall opens.
#[derive(Debug, Default)]
struct Allowed {
    /// Read and nothing else, besides what every job reads of the system.
    read: Vec<PathBuf>,
    /// Read and written.
    write: Vec<PathBuf>,
    /// Inside what is written, and not to be written: they would run out of any wall at the person's next command.
    keep: Vec<PathBuf>,
    /// Folders inside what is written that cannot be moved away, so that what is kept in them stays.
    pinned: Vec<PathBuf>,
    /// The folder of a job in place: nothing named `.git` in it is written, at any depth, there or not.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    no_git: Option<PathBuf>,
    /// The folder of the job, with what it is on the disk, held since it was checked.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    held: Option<(Entry, PathBuf)>,
}

struct Network {
    /// The port of the proxy, on this computer as the job sees it.
    proxy: u16,
    /// The ports of this computer the job may reach: on Linux, the ones that are shown inside at the same number.
    local: Vec<u16>,
    /// Every port of this computer. On Linux that is through the proxy, and needs nothing of the wall.
    #[cfg(target_os = "macos")]
    all_local: bool,
    /// The ports of Vera on this computer, closed also where the others are open. On Linux the job's own network
    /// has none of this computer's ports.
    #[cfg(target_os = "macos")]
    closed: Vec<u16>,
}

/// Where the programs a job needs are in a home. Nothing else of the home is read.
const TOOLS: &[&str] = &[
    ".asdf/installs",
    ".bun/bin",
    ".cargo/bin",
    ".deno/bin",
    ".local/share/mise/installs",
    ".nvm/versions",
    ".pyenv/versions",
    ".rbenv/versions",
    ".rustup",
    ".sdkman/candidates",
    ".volta/bin",
    ".volta/tools",
];
/// Variables that name a file or a folder of certificates a program of the job reads.
const CERTIFICATES: &[&str] = &["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS"];
const PROXIES: &[&str] = &[
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
];
const LOCAL: &str = "localhost,127.0.0.1,::1";

/// What every wall of one runner stands on.
pub(crate) struct Ground {
    /// The addresses the server sees this computer at, for the proxy of every session.
    seen: Seen,
    /// What of Vera is on this computer, closed to every job.
    ours: Ours,
    missing: Option<Missing>,
    walls: Walls,
    data: PathBuf,
    /// The native part of omp, which no job writes.
    natives: PathBuf,
    /// macOS: where the developer tools keep their programs, see [`developer`].
    developer: Option<PathBuf>,
    /// macOS: the folder with the roots of certificates a job reads, see [`macos::certificates`].
    certificates: Option<PathBuf>,
    omp: PathBuf,
    /// The home of the user of the runner.
    home: Option<PathBuf>,
    /// The name and the email of that user, and nothing else of their settings of git.
    identity: Vec<(&'static str, String)>,
    /// What goes in front of a wall to bound the memory and the processes of a job, where the system does that.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    limits: Vec<OsString>,
    /// Where the short folders of each process are made, and how their names begin.
    temporary: PathBuf,
    prefix: String,
}

/// What git is told in a job, above what the files of a repository say, so that looking at one runs nothing of it: no
/// hooks, no watcher of files, no pager, no signature to check, and no bare repository found by walking into a folder.
const QUIET_GIT: [(&str, &str); 10] = [
    ("GIT_CONFIG_COUNT", "4"),
    ("GIT_CONFIG_KEY_0", "safe.bareRepository"),
    ("GIT_CONFIG_VALUE_0", "explicit"),
    ("GIT_CONFIG_KEY_1", "core.hooksPath"),
    ("GIT_CONFIG_VALUE_1", "/dev/null"),
    ("GIT_CONFIG_KEY_2", "core.fsmonitor"),
    ("GIT_CONFIG_VALUE_2", "false"),
    ("GIT_CONFIG_KEY_3", "log.showSignature"),
    ("GIT_CONFIG_VALUE_3", "false"),
    ("GIT_PAGER", "cat"),
];

/// The folders and the wall of one process of omp: they go when dropped, after it.
pub(crate) struct Place {
    pub home: PathBuf,
    pub work: PathBuf,
    pub saved: PathBuf,
    /// Where the job works: its folder, or its copy of the repository there. In a copy of a project it was chosen a part
    /// of, that part.
    pub folder: PathBuf,
    /// The whole of what the job works in: the copy, where `folder` may not be there until the files are.
    pub(crate) root: PathBuf,
    /// The temporary folder of the job, as this computer names it.
    pub temporary: PathBuf,
    /// What the agent is told of where it works.
    pub told: String,
    pub models: Option<String>,
    pub wall: Vec<OsString>,
    pub env: Vec<(&'static str, OsString)>,
    pub walled: bool,
    /// The branch the job commits on, when it works on a copy.
    pub branch: Option<String>,
    /// Runner's own, beside what the job writes.
    conversation: PathBuf,
    /// The copy the job works on, when it works on one.
    copy: Option<tokio::sync::Mutex<Copy>>,
    /// The folder the job works in as it is, when it does.
    watched: Mutex<Option<Folder>>,
    _held: Option<std::fs::File>,
    /// What marks that the job is alive in its folder.
    /// The git of the runner's own commands inside the wall.
    git: PathBuf,
    beat: Option<tokio::task::AbortHandle>,
    proxy: Proxy,
    /// What the job asks to reach, and where it connected.
    asks: Arc<Asks>,
    log: Arc<Log>,
    /// Others write in the conversation: a yes lasts for the turn it was asked in.
    shared: bool,
    asked: Mutex<Option<mpsc::UnboundedReceiver<Event>>>,
    made: Vec<PathBuf>,
}

/// What a walled agent is told of the rest of the computer, which it cannot see.
const REACHED: &str = "Nothing else of the person's files on this computer can be reached from here. When what you are asked needs another folder, say which, and that they can choose it with the folder button beside the message field; do not go looking for it or guess what is in it.";

/// Where the folder a job works in as it is, and what is still to be told of it, are kept in a conversation.
const RECORD: &str = "in-place.json";
const UNTOLD: &str = "untold.json";
/// Written every few seconds while a job is in its folder: when it was last, if the runner is stopped meanwhile.
const ALIVE: &str = "alive";
const BEAT: Duration = Duration::from_secs(2);

/// The last time the job of a folder left on record is known to have run, with the time between two marks of it.
fn last_alive(conversation: &Path) -> Option<u64> {
    let marked = std::fs::metadata(conversation.join(ALIVE))
        .or_else(|_| std::fs::metadata(conversation.join(RECORD)))
        .and_then(|m| m.modified())
        .ok()?;
    let since = marked.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some((since + BEAT + BEAT).as_secs())
}

fn read<T: serde::de::DeserializeOwned>(record: &Path) -> Option<T> {
    serde_json::from_slice(&std::fs::read(record).ok()?).ok()
}

/// Written whole or not at all.
fn write(record: &Path, kept: &impl Serialize) -> io::Result<()> {
    vera_omp::leftovers::keep(record, &serde_json::to_vec(kept)?)
}

/// Keeps what is to be told with what the next turn returns.
fn untold(conversation: &Path, later: Vec<Later>) {
    if later.is_empty() {
        return;
    }
    let record = conversation.join(UNTOLD);
    let (mut all, mut more): (Vec<Later>, u32) = read(&record).unwrap_or_default();
    all.extend(later);
    more = more.saturating_add(cap(&mut all));
    // Nothing can be done when it cannot be written but to go on: the folder is as it was left.
    let _ = write(&record, &(all, more));
}

/// The most files that may run later kept and told of one job at a time.
const LATER: usize = 1000;

/// Leaves out what is over the most and says how many it left out: the deepest first, and among those as deep what was
/// not moved aside. A job cannot push the files at the top of the folder out with a heap of its own.
fn cap(all: &mut Vec<Later>) -> u32 {
    if all.len() <= LATER {
        return 0;
    }
    all.sort_by_key(|later| (later.path.matches('/').count(), later.aside.is_none()));
    let more = all.len() - LATER;
    all.truncate(LATER);
    u32::try_from(more).unwrap_or(u32::MAX)
}

/// What was found for the person and never told, taken to be told now.
fn take_untold(conversation: &Path) -> (Vec<Later>, u32) {
    let record = conversation.join(UNTOLD);
    let all = read(&record).unwrap_or_default();
    let _ = std::fs::remove_file(record);
    all
}

/// Compares a folder whose job's process is gone with what was in it, and leaves it. What could not be moved or looked
/// at is given back, and the folder stays on record: it is compared again before a job goes on in it.
fn leave(conversation: &Path, mut folder: Folder, alive: Option<u64>) -> Vec<Unchecked> {
    let (later, look) = folder.compare(alive);
    untold(conversation, later);
    folder.end();
    let record = conversation.join(RECORD);
    // Another folder at the same path is not waited for: nothing of it is the job's.
    if look.lost.is_empty() || look.gone {
        let _ = std::fs::remove_file(record);
    } else {
        let _ = write(&record, &folder);
    }
    look.lost
}

/// Compares the folder a conversation left behind, when the runner was stopped before it could: what appeared is moved
/// aside, what changed is kept to be told.
pub(crate) fn left_behind(conversation: &Path) -> ((Vec<Later>, u32), Vec<Unchecked>) {
    let lost = read::<Folder>(&conversation.join(RECORD))
        .map(|folder| leave(conversation, folder, last_alive(conversation)))
        .unwrap_or_default();
    (take_untold(conversation), lost)
}

impl Place {
    /// The name and content of a file the agent hands the person: one of the folder of the job or of its temporary
    /// folder, see [`crate::files::handed`].
    pub(crate) fn handed(&self, path: &str) -> Result<(String, Vec<u8>), vera_omp::Handed> {
        // Linux shows the temporary folder of a walled job as /tmp.
        let seen = if self.walled && cfg!(target_os = "linux") {
            PathBuf::from("/tmp")
        } else {
            self.temporary
                .canonicalize()
                .unwrap_or_else(|_| self.temporary.clone())
        };
        crate::files::handed(
            path,
            &[
                // Only from the top of what it works in: `folder` is inside it, and opened by its own path it could be
                // behind a link the job put above it.
                (&self.root, &self.root),
                (&seen, &self.temporary),
            ],
        )
    }

    /// A command run inside the wall of the job, with what a command of the job has around it.
    fn inside(&self, program: &Path) -> Command {
        let mut command = match self.wall.split_first() {
            Some((wall, arguments)) => {
                let mut command = Command::new(wall);
                command.args(arguments).arg(program);
                command
            }
            None => Command::new(program),
        };
        command.env_clear();
        if let Some(path) = std::env::var_os("PATH") {
            command.env("PATH", path);
        }
        command
            .env("HOME", &self.home)
            .envs(self.env.iter().map(|(name, value)| (name, value)))
            .current_dir(&self.root)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    /// What the proxy has to ask the person, to be taken once.
    pub(crate) fn asked(&self) -> Option<mpsc::UnboundedReceiver<Event>> {
        self.asked
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    }

    /// Yolo's answer to one of those, see [`proxy::Asks::let_by`].
    pub(crate) fn let_by(&self, id: &str) -> bool {
        self.asks.let_by(id)
    }

    /// The answer to one of those. Whether the id was one of them.
    pub(crate) fn decide(&self, id: &str, decision: Decision) -> bool {
        self.asks.decide(id, decision != Decision::Deny)
    }

    /// Forgets the yeses given on networks the computer has left, and closes what they opened.
    pub(crate) fn moved(&self) {
        self.asks.moved();
    }

    /// A turn is over, or with `ended` the process: gives the asks that nobody can answer any more.
    pub(crate) fn turn_over(&self, ended: bool) -> Vec<String> {
        self.asks.over(ended || self.shared)
    }

    /// After a turn's connections are told: makes room for the places of the next.
    pub(crate) fn start_again(&self) {
        self.log.forget();
    }

    /// Where the job connected since this was last asked.
    pub(crate) fn connected(&self) -> Vec<Traffic> {
        self.log.take()
    }

    /// Makes the files of a new copy be there, by git inside the wall.
    pub(crate) async fn ready(&self) -> Result<(), Error> {
        if self.copy.is_none() || self.root.join(".git/index").symlink_metadata().is_ok() {
            return self.stand();
        }
        let mut reset = self.inside(&self.git);
        reset.args(["reset", "--quiet", "--hard"]);
        let out = timeout(Duration::from_secs(600), reset.output())
            .await
            .map_err(|_| wrong("git did not finish the copy of the repository"))??;
        if out.status.success() {
            self.stand()
        } else {
            Err(wrong(format!(
                "the copy of the repository could not be made: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )))
        }
    }

    /// Makes the folder the job starts in be there: one with nothing committed in it is not in a copy. No link of the
    /// project is followed out of it.
    fn stand(&self) -> Result<(), Error> {
        let Ok(inside) = self.folder.strip_prefix(&self.root) else {
            return Ok(());
        };
        let mut at = self.root.clone();
        for part in inside {
            at.push(part);
            match std::fs::create_dir(&at) {
                Ok(()) => {}
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
            if !at.symlink_metadata()?.is_dir() {
                return Err(wrong(format!(
                    "{} is not a folder in the project: the job cannot start there",
                    inside.display()
                )));
            }
        }
        Ok(())
    }

    fn watched(&self) -> std::sync::MutexGuard<'_, Option<Folder>> {
        self.watched.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Moves aside the repositories that appeared in a folder worked in place, and gives what could not be: with any
    /// the job is not to go on.
    pub(crate) fn sweep(&self) -> Vec<Unchecked> {
        let watched = self.watched();
        // Without a wall nothing is moved: each command was allowed by the person.
        let Some(folder) = watched.as_ref().filter(|_| self.walled) else {
            return Vec::new();
        };
        let look = folder.look(false, None);
        untold(&self.conversation, look.moved);
        look.lost
    }

    /// The list of what the job changed: of a copy as git says it inside the wall, of a folder as what was written.
    pub(crate) async fn changes(&self) -> Result<crate::review::Record, Error> {
        use crate::review::{Record, Source};
        let Some(_) = &self.copy else {
            let (conversation, folder) = (self.conversation.clone(), self.folder.clone());
            let (files, more) = tokio::task::spawn_blocking({
                let folder = folder.clone();
                move || crate::review::of_folder(&conversation, &folder)
            })
            .await
            .map_err(wrong)?;
            return Ok(Record {
                source: Source::Folder { folder },
                files,
                unsaved: Vec::new(),
                more,
                unsaved_more: 0,
                going: None,
                rewritten: None,
            });
        };
        let taken = git::take(&self.conversation).await?;
        let diff = self
            .said_inside(&[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "-M",
                "-z",
                "--raw",
                "--numstat",
                "--ignore-submodules=none",
                &taken.at,
                "--",
            ])
            .await?;
        let untracked = self
            .said_inside(&["ls-files", "--others", "--exclude-standard", "-z"])
            .await?;
        let root = taken.copy.clone();
        let (unsaved, unsaved_more) =
            tokio::task::spawn_blocking(move || crate::review::of_copy(&root, &diff, &untracked))
                .await
                .map_err(wrong)?;
        let mut record = Record {
            // Replaced by what was taken.
            source: Source::Folder {
                folder: PathBuf::new(),
            },
            files: Vec::new(),
            unsaved,
            more: 0,
            unsaved_more,
            going: None,
            rewritten: None,
        };
        record.retake(taken);
        Ok(record)
    }

    /// What a command of git says inside the wall, up to a limit.
    async fn said_inside(&self, arguments: &[&str]) -> Result<Vec<u8>, Error> {
        /// More than any list of files that is looked at.
        const MOST: u64 = 8 * 1024 * 1024;
        let mut git = self
            .inside(&self.git)
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
            ])
            .args(arguments)
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut out = git
            .stdout
            .take()
            .ok_or_else(|| wrong("git could not be read"))?;
        let read = async {
            let mut said = Vec::new();
            (&mut out).take(MOST).read_to_end(&mut said).await?;
            // What is over is not waited for.
            if said.len() as u64 == MOST {
                git.kill().await?;
                return Ok(said);
            }
            if !git.wait().await?.success() {
                return Err(io::Error::other("git could not list the changes"));
            }
            Ok(said)
        };
        Ok(timeout(Duration::from_secs(120), read)
            .await
            .map_err(|_| wrong("git did not list the changes in time"))??)
    }

    /// What the job has done that the person has to know before taking it: the commits of a copy, brought into their
    /// repository, and what may run later which it changed. With it, what of the folder could not be looked at.
    pub(crate) async fn returned(&self) -> Result<(Option<Returned>, Vec<Unchecked>), Error> {
        let mut lost = Vec::new();
        if let Some(folder) = self.watched().as_mut() {
            let (later, look) = folder.compare(None);
            untold(&self.conversation, later);
            write(&self.conversation.join(RECORD), folder)?;
            lost = look.lost;
        }
        let mut returned = None;
        if let Some(copy) = &self.copy {
            let mut copy = copy.lock().await;
            let bundle = self.conversation.join("returned.bundle");
            if self.bundle(&copy, &bundle).await? {
                let received = copy.receive(&bundle).await;
                let _ = tokio::fs::remove_file(&bundle).await;
                returned = received?.map(|(commit, run_later)| Returned {
                    branch: Some(copy.branch().to_owned()),
                    commit: Some(commit),
                    run_later,
                    more: 0,
                });
            }
        }
        let (later, more) = take_untold(&self.conversation);
        if !later.is_empty() || more > 0 {
            let all = returned.get_or_insert_with(|| Returned {
                branch: None,
                commit: None,
                run_later: Vec::new(),
                more: 0,
            });
            all.run_later.extend(later);
            all.more = more;
        }
        if let Some(all) = &mut returned {
            all.more = all.more.saturating_add(cap(&mut all.run_later));
        }
        Ok((returned, lost))
    }

    /// Writes into `to` the bundle git makes of the copy, inside the wall. Nothing when there is no new commit.
    async fn bundle(&self, copy: &Copy, to: &Path) -> Result<bool, Error> {
        let mut made = self
            .inside(&self.git)
            .args([
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
            ])
            .args(copy.bundle())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        let (Some(mut out), Some(mut err)) = (made.stdout.take(), made.stderr.take()) else {
            return Err(wrong("git could not be read"));
        };
        let _ = tokio::fs::remove_file(to).await;
        let mut file = tokio::fs::File::create_new(to).await?;
        let read = async {
            let mut buffer = vec![0; 64 * 1024];
            let mut size = 0;
            let errors = async {
                let mut said = Vec::new();
                (&mut err).take(4096).read_to_end(&mut said).await?;
                tokio::io::copy(&mut err, &mut tokio::io::sink()).await?;
                io::Result::Ok(said)
            };
            let bytes = async {
                loop {
                    let read = out.read(&mut buffer).await?;
                    if read == 0 {
                        break;
                    }
                    size += read as u64;
                    if size > git::BUNDLE {
                        return Err(io::Error::other(
                            "the commits of the job are too large to take",
                        ));
                    }
                    file.write_all(&buffer[..read]).await?;
                }
                file.flush().await
            };
            let (said, ()) = tokio::try_join!(errors, bytes)?;
            io::Result::Ok((made.wait().await?, said))
        };
        let (status, said) = timeout(Duration::from_secs(600), read)
            .await
            .map_err(|_| wrong("git did not finish the bundle of the job"))??;
        if status.success() {
            return Ok(true);
        }
        let _ = tokio::fs::remove_file(to).await;
        let said = String::from_utf8_lossy(&said);
        if said.contains("empty bundle") {
            Ok(false)
        } else {
            Err(wrong(format!(
                "the commits of the job could not be read: {}",
                said.trim()
            )))
        }
    }

    /// Ends the proxy and what the place does to the folder of the job, once its processes are gone.
    pub(crate) fn finish(&self) -> Vec<Unchecked> {
        self.proxy.stop();
        if let Some(beat) = &self.beat {
            beat.abort();
        }
        let folder = self.watched().take();
        folder
            .map(|folder| leave(&self.conversation, folder, None))
            .unwrap_or_default()
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        self.finish();
        for folder in &self.made {
            // What stays is in nobody's way, and the next start of the runner takes it.
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

/// Whether a program or a folder of the system is one only an administrator writes.
fn trusted(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        path.metadata()
            .is_ok_and(|m| m.uid() == 0 && m.mode() & 0o022 == 0)
    }
    #[cfg(not(unix))]
    path.is_file()
}

/// The program `name` of the `PATH`: for omp, which the runner is told of.
fn on_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|folder| folder.join(name))
        .find(|p| p.is_file())
}

fn wrong(why: impl std::fmt::Display) -> Error {
    Error::Wall(why.to_string())
}

/// Where the short folders of a process are made.
fn temporary() -> io::Result<PathBuf> {
    if cfg!(unix) {
        Path::new("/tmp").canonicalize()
    } else {
        Ok(std::env::temp_dir())
    }
}

/// How the names of the short folders of the runner of `data` begin.
fn prefix(data: &Path) -> String {
    let mut hasher = DefaultHasher::new();
    data.hash(&mut hasher);
    format!("vera-{:08x}-", hasher.finish() as u32)
}

fn clear(temporary: &Path, prefix: &str) -> io::Result<()> {
    for entry in std::fs::read_dir(temporary)?.flatten() {
        if entry.file_name().to_string_lossy().starts_with(prefix) {
            // What cannot be taken now is taken by the next start.
            let _ = std::fs::remove_dir_all(entry.path());
        }
    }
    Ok(())
}

/// Takes away what the runner of `data` left in the temporary folder, once nothing of it runs.
pub fn clear_temporary(data: &Path) -> io::Result<()> {
    clear(&temporary()?, &prefix(data))
}

impl Ground {
    /// Takes the data folder of a runner, clears what an earlier one left and finds out whether walls can be made.
    pub(crate) async fn new(walls: Walls, data: &Path, omp: &Path) -> Result<Self, Error> {
        let omp = match omp.components().count() {
            1 => omp.to_str().and_then(on_path).unwrap_or_else(|| omp.into()),
            _ => omp.into(),
        };
        let omp = omp.canonicalize()?;
        let temporary = temporary()?;
        let prefix = prefix(data);
        clear(&temporary, &prefix)?;
        let natives = data.join("natives");
        vera_omp::unpack(&omp, &natives, &data.join("unpack")).await?;
        let mut ground = Self {
            seen: Seen::default(),
            ours: Ours::default(),
            missing: None,
            walls,
            data: data.into(),
            natives,
            developer: developer().await,
            certificates: None,
            omp,
            home: std::env::var_os("HOME").and_then(|h| Path::new(&h).canonicalize().ok()),
            identity: git::identity().await,
            limits: limits().await,
            temporary,
            prefix,
        };
        #[cfg(target_os = "macos")]
        {
            let folder = ground.data.join("certificates");
            macos::certificates(&folder).await?;
            ground.certificates = Some(folder);
        }
        ground.missing = ground.probe().await?;
        Ok(ground)
    }

    /// The git run inside a wall: on macOS the real one. The one in `/usr/bin` asks Xcode where that is, and in the
    /// fresh temporary folder of a job nothing of the answer is kept: each command took a search of seconds, and of
    /// minutes when many ran at once, with everything a job says waiting behind it.
    fn git(&self) -> PathBuf {
        git_of(self.developer.as_deref())
    }

    /// The program itself, with no link on the way to it.
    pub(crate) fn omp(&self) -> &Path {
        &self.omp
    }

    pub(crate) fn missing(&self) -> Option<&Missing> {
        self.missing.as_ref()
    }

    /// The repository `job` works on a copy of, when it does: the one in its folder, or the project it was agreed its
    /// folder is a part of. Copying is the way of a job on one, unless it was chosen otherwise. Without a wall a copy
    /// holds nothing, and each command and write is asked in the folder itself.
    fn copies<'a>(&self, folder: &'a Path, job: &'a Job) -> Option<&'a Path> {
        if self.missing.is_some() || job.in_place || !trusted(Path::new(git::GIT)) {
            return None;
        }
        if git::is_repository(folder) {
            return Some(folder);
        }
        job.project
            .as_deref()
            .filter(|project| folder.starts_with(project) && git::is_repository(project))
    }

    /// What `job` is held by less than the walls of this computer give, for the app to show.
    pub(crate) fn missing_for(&self, job: &Job) -> Option<Missing> {
        if self.missing.is_some() {
            return self.missing.clone();
        }
        self.copies(&job.folder, job)
            .is_none()
            .then_some(Missing::NewGitFolders)
    }

    /// Makes a wall around a program that does nothing, as one of a job is made.
    async fn probe(&mut self) -> Result<Option<Missing>, Error> {
        if matches!(self.walls, Walls::Off) {
            return Ok(Some(Missing::Off));
        }
        #[cfg(target_os = "linux")]
        if linux::bubblewrap().is_none() {
            return Ok(Some(Missing::Bubblewrap));
        }
        if !cfg!(any(target_os = "linux", target_os = "macos")) {
            return Ok(Some(Missing::System {
                system: std::env::consts::OS.into(),
            }));
        }
        let scratch = self.data.join("probe");
        let folder = self.temporary.join(format!("{}probe", self.prefix));
        private(&folder)?;
        let job = Job {
            folder,
            settings: None,
            models: None,
            model: None,
            chains: Default::default(),
            tools: Vec::new(),
            reach: Vec::new(),
            branch: None,
            in_place: true,
            project: None,
            shared: false,
            approval: vera_omp::Approval::Always,
        };
        let place = match self.place(&scratch, &job, &Held::default()).await {
            Ok(place) => place,
            Err(Error::Wall(why)) => return Ok(Some(Missing::Refused { why })),
            Err(error) => return Err(error),
        };
        let Some((wall, arguments)) = place.wall.split_first() else {
            return Ok(None);
        };
        // A program runs inside, and a file of the runner's that is not opened to it cannot be read.
        let canary = scratch.join("canary");
        std::fs::write(&canary, "outside the wall")?;
        let run = Command::new(wall)
            .args(arguments)
            .args([
                "/bin/sh",
                "-c",
                "/bin/cat \"$1\" >/dev/null 2>&1 && exit 3; exit 0",
                "sh",
            ])
            .arg(&canary)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output();
        let why = match timeout(Duration::from_secs(30), run).await {
            Ok(Ok(output)) if output.status.success() => None,
            Ok(Ok(output)) if output.status.code() == Some(3) => {
                Some("it let a file outside the wall be read".to_owned())
            }
            Ok(Ok(output)) => Some(String::from_utf8_lossy(&output.stderr).trim().to_owned()),
            Ok(Err(error)) => Some(error.to_string()),
            Err(_) => Some("it did not answer".to_owned()),
        };
        drop(place);
        std::fs::remove_dir_all(&scratch)?;
        std::fs::remove_dir_all(&job.folder)?;
        Ok(why.map(|why| Missing::Refused { why }))
    }

    /// Whether `path` may be shown to a job: nothing that holds the home or the data, or is in the data.
    fn readable(&self, path: &Path) -> Option<PathBuf> {
        let real = path.canonicalize().ok()?;
        let holds = self
            .home
            .as_ref()
            .is_some_and(|home| home.starts_with(&real));
        (!holds && !self.data.starts_with(&real) && !real.starts_with(&self.data)).then_some(real)
    }

    /// What a job reads besides the system: the programs of the person, and the files that certificates are in.
    fn tools(&self) -> Vec<PathBuf> {
        let mut shown = Vec::new();
        let mut show = |path: PathBuf, real: PathBuf| {
            // A path through a link is shown as a link too.
            if real != path && path.is_symlink() {
                shown.push(path);
            }
            shown.push(real);
        };
        let toolchains: Vec<_> = self
            .home
            .iter()
            .flat_map(|home| TOOLS.iter().map(move |t| home.join(t)))
            .chain(self.developer.clone())
            .filter_map(|path| Some((self.readable(&path)?, path)))
            .collect();
        for (real, path) in &toolchains {
            show(path.clone(), real.clone());
        }
        // The Xcode that is selected, whole and whatever it is named: its programs load what lies beside them.
        let bundle = self.developer.as_deref().and_then(|tools| {
            let mut above = tools.ancestors();
            above.find(|folder| folder.extension().is_some_and(|kind| kind == "app"))
        });
        if let Some((bundle, real)) =
            bundle.and_then(|bundle| Some((bundle, self.readable(bundle)?)))
        {
            show(bundle.to_owned(), real);
        }
        let listed = std::env::var_os("PATH");
        let listed = listed
            .iter()
            .flat_map(std::env::split_paths)
            .filter(|p| p.is_absolute());
        let certificates = CERTIFICATES
            .iter()
            .filter_map(std::env::var_os)
            .map(PathBuf::from);
        for path in listed.chain(certificates) {
            let Some(real) = self.readable(&path) else {
                continue;
            };
            // A listed folder may be one a job writes in, and a link put there by that job would open its target to the
            // next one. So a link is followed only to where the job reads already.
            let open = system(&real) || toolchains.iter().any(|(t, _)| real.starts_with(t));
            if real == path || open {
                show(path, real);
            }
        }
        shown.sort_unstable();
        shown.dedup();
        shown
    }

    pub(crate) fn seen_at(&self, address: std::net::IpAddr) {
        self.seen.at(address);
    }

    /// The server the runner is joined to, and the ports of the services of Vera beside it: see [`Ours`].
    pub(crate) fn joined_to(&self, server: &str, beside: &[u16]) {
        self.ours.set(server, beside);
    }

    /// The folders and the wall of the next process of the conversation in `conversation`.
    pub(crate) async fn place(
        &self,
        conversation: &Path,
        job: &Job,
        held: &Held,
    ) -> Result<Place, Error> {
        let rules = Rules::read(&job.reach)
            .map_err(wrong)?
            .seen(&self.seen)
            .ours(&self.ours);
        let folder = job
            .folder
            .canonicalize()
            .map_err(|e| wrong(format!("there is no folder {}: {e}", job.folder.display())))?;
        // A link put where the folder of a job was would open what it leads to.
        if folder != job.folder {
            return Err(wrong(format!(
                "{} is reached through a link: a job is given the folder itself",
                job.folder.display()
            )));
        }
        if folder
            .components()
            .any(|c| c.as_os_str().eq_ignore_ascii_case(".git"))
        {
            return Err(wrong("a job cannot work inside a git folder"));
        }
        let project = self.copies(&folder, job);
        let holds = [self.home.as_deref(), Some(&*self.temporary)]
            .into_iter()
            .flatten()
            .any(|kept| kept.starts_with(project.unwrap_or(&folder)));
        if holds {
            return Err(wrong(format!(
                "a job cannot work in {}, which holds your home and its keys, or what other jobs keep for a moment",
                folder.display()
            )));
        }
        let run = conversation.join("run").join(Uuid::new_v4().to_string());
        let short = format!(
            "{}{}",
            self.prefix,
            &Uuid::new_v4().simple().to_string()[..12]
        );
        let temporary = self.temporary.join(&short);
        let sockets = self.temporary.join(format!("{short}-net"));
        // From here on a failure takes away what was made.
        let made = Made(vec![run.clone(), temporary.clone(), sockets.clone()]);
        let (home, work) = (run.join("home"), run.join("work"));
        let (saved, cache) = (conversation.join("session"), conversation.join("cache"));
        for own in [&home.join("agent"), &work, &temporary] {
            private(own)?;
        }
        // A job writes in these two from one process to the next, and may have left anything in their place.
        for kept in [&saved, &cache] {
            if !std::fs::symlink_metadata(kept).is_ok_and(|m| m.is_dir()) {
                let _ = std::fs::remove_file(kept);
                private(kept)?;
            }
        }
        // What omp keeps of pictures belongs to the conversation, and the home does not last.
        let blobs = saved.join("blobs");
        if std::fs::symlink_metadata(&blobs).is_err() {
            private(&blobs)?;
        }
        link(&blobs, &home.join("agent/blobs"))?;
        // What a process that was not ended in order left in a folder it worked in.
        if let Some(left) = read::<Folder>(&conversation.join(RECORD)) {
            let lost = leave(conversation, left, last_alive(conversation));
            if !lost.is_empty() {
                return Err(Error::Unchecked(lost));
            }
        }

        // While the probe makes its own, nothing is missing yet.
        let walled = self.missing.is_none();
        let token = Uuid::new_v4().simple().to_string();
        let (listener, port) = self.listener(walled, &sockets, &rules).await?;
        let base = format!("http://127.0.0.1:{port}/m/{token}");
        let (models, routes) = match &job.models {
            Some(listing) => {
                let (listing, routes) =
                    proxy::behind(listing, &base, &token, held).map_err(wrong)?;
                (Some(listing), routes)
            }
            None => (None, Vec::new()),
        };
        let veras = rules.veras_ports().await;
        let mut local = rules.local_ports();
        local.retain(|port| !veras.contains(port));
        let network = Network {
            proxy: port,
            local: if cfg!(target_os = "linux") {
                served(local).await
            } else {
                local
            },
            #[cfg(target_os = "macos")]
            all_local: rules.all_local(),
            #[cfg(target_os = "macos")]
            closed: veras.clone(),
        };

        let mut env: Vec<(&'static str, OsString)> = vec![
            ("PI_NATIVES_DIR", self.natives.clone().into()),
            ("XDG_CACHE_HOME", cache.clone().into()),
            ("npm_config_cache", cache.join("npm").into()),
            ("CARGO_HOME", cache.join("cargo").into()),
            ("PIP_CACHE_DIR", cache.join("pip").into()),
        ];
        // Linux shows the temporary folder of the job as /tmp.
        let seen: OsString = if walled && cfg!(target_os = "linux") {
            "/tmp".into()
        } else {
            temporary.clone().into()
        };
        env.extend(["TMPDIR", "TEMP", "TMP"].map(|name| (name, seen.clone())));
        // Toolchains of Rust are found from the home, which is another one in a session.
        if let Some(rustup) = std::env::var_os("RUSTUP_HOME")
            .map(PathBuf::from)
            .or_else(|| {
                let rustup = self.home.as_ref()?.join(".rustup");
                rustup.is_dir().then_some(rustup)
            })
        {
            env.push(("RUSTUP_HOME", rustup.into()));
        }
        // The model service of the session is on this computer: never asked for through a proxy.
        let direct = match std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")) {
            Ok(listed) if !walled => format!("{LOCAL},{listed}"),
            _ => LOCAL.to_owned(),
        };
        env.extend(["NO_PROXY", "no_proxy"].map(|name| (name, direct.clone().into())));
        if walled {
            let through = format!("http://vera:{token}@127.0.0.1:{port}");
            env.extend(PROXIES.iter().map(|name| (*name, through.clone().into())));
            if let Some(tools) = &self.developer {
                env.push(("PATH", before_system(tools)?));
            }
            // Node asks no proxy unless told to.
            env.push(("NODE_USE_ENV_PROXY", "1".into()));
            #[cfg(target_os = "macos")]
            if let Some(folder) = &self.certificates {
                let roots = folder.join(macos::ROOTS_FILE);
                let unset = |name: &&str| std::env::var_os(name).is_none();
                let told = macos::ROOTS.iter().copied().filter(unset);
                env.extend(told.map(|name| (name, OsString::from(&roots))));
                for name in ["PYTHONPATH", "CURL_HOME"] {
                    if unset(&name) {
                        env.push((name, folder.into()));
                    }
                }
            }
            #[cfg(target_os = "linux")]
            env.push((linux::TOKEN, token.clone().into()));
        }

        env.extend(QUIET_GIT.map(|(name, value)| (name, value.into())));

        env.extend(
            self.identity
                .iter()
                .map(|(name, value)| (*name, value.into())),
        );

        let copy = if let Some(project) = project {
            if project.canonicalize()? != project {
                return Err(wrong(format!(
                    "{} is reached through a link: a job is given the folder itself",
                    project.display()
                )));
            }
            let branch = job.branch.clone().unwrap_or_else(|| {
                let name = conversation
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy();
                format!("vera/{name}")
            });
            Some(Copy::of(project, conversation, &branch, self.home.as_deref()).await?)
        } else {
            None
        };
        let works = copy.as_ref().map_or(&folder, |c| &c.at).clone();
        // Of a project the job was given a part of, it starts in that part of the copy.
        let part = project
            .and_then(|project| folder.strip_prefix(project).ok())
            .filter(|part| !part.as_os_str().is_empty());
        // Held from here to the moment the wall shows it, and checked there.
        let held = std::fs::File::open(&works)?;
        let mut watched = None;
        let mut kept = Vec::new();
        // Only the folder itself, as it was chosen: one replaced by a link would open what the link leads to, and a job
        // can put one where a folder inside its own was.
        let reads: Vec<PathBuf> = match &self.walls {
            Walls::System { reads, .. } => reads
                .iter()
                .filter(|path| self.readable(path).as_ref() == Some(*path))
                .filter(|path| !path.starts_with(&folder) && !self.temporary.starts_with(path))
                .cloned()
                .collect(),
            Walls::Off => Vec::new(),
        };
        let mut told = match &copy {
            Some(copy) => {
                let mut said = format!(
                    "You work in a copy of the repository, on the branch {}, made from its last commit: what the person had not committed is not in it. Commit your work: your commits are what comes back to them.",
                    copy.branch()
                );
                if let Some(part) = part {
                    said += &format!(
                        " You were given the folder {} of it: you start there.",
                        part.display()
                    );
                }
                said
            }
            None => {
                let (mut there, look) = Folder::start(&works, walled);
                // Said before the job does anything, not after its first command.
                if walled && !look.lost.is_empty() {
                    return Err(Error::Unchecked(look.lost));
                }
                there.watch(git::configured(&works, &look.gits, self.home.as_deref()).await);
                if walled {
                    there.put_placeholder()?;
                    kept = there.kept(look.gits);
                    for path in &kept {
                        // A wall holds what is there, not where a link leads or whether the link stays.
                        if path.is_symlink() {
                            there.end();
                            return Err(wrong(format!(
                                "{} is a link: what git would read there cannot be kept from the job",
                                path.display()
                            )));
                        }
                    }
                    there.holds(&kept);
                }
                write(&conversation.join(RECORD), &there)?;
                watched = Some(there);
                if walled {
                    "You work in the folder as it is. Nothing of git can be written here, so you cannot commit: say so when a commit is asked.".to_owned()
                } else {
                    String::new()
                }
            }
        };
        if walled {
            if !told.is_empty() {
                told.push(' ');
            }
            told.push_str(REACHED);
            if !veras.is_empty() {
                let ports: Vec<_> = veras.iter().map(u16::to_string).collect();
                told.push_str(&format!(
                    " Vera's own server and services on this computer (ports {}) are closed to you, and nobody can open them: a connection refused there is that, so do not try another way.",
                    ports.join(", ")
                ));
            }
        }
        if !reads.is_empty() {
            let named: Vec<_> = reads.iter().map(|p| p.display().to_string()).collect();
            if !told.is_empty() {
                told.push(' ');
            }
            told.push_str(&format!(
                "The person also lets you read, and not change: {}.",
                named.join(", ")
            ));
        }
        let wall = if walled {
            let mut allowed = self.allowed(&works, &[&saved, &cache, &home], &work, &temporary)?;
            allowed.read.extend(reads);
            allowed.held = held
                .metadata()
                .ok()
                .map(|found| (of(&found), works.clone()));
            match &copy {
                Some(copy) => allowed.read.extend(copy.shared.clone()),
                None => {
                    for path in &kept {
                        allowed.pinned.extend(
                            path.ancestors()
                                .skip(1)
                                .take_while(|a| *a != works && a.starts_with(&works))
                                .map(Path::to_owned),
                        );
                    }
                    allowed.pinned.sort_unstable();
                    allowed.pinned.dedup();
                    allowed.keep = kept;
                    allowed.no_git = Some(works.clone());
                }
            }
            self.wall(&allowed, &network, &temporary, &sockets)?
        } else {
            Vec::new()
        };
        #[cfg(target_os = "linux")]
        if walled
            && !self.limits.is_empty()
            && let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR")
        {
            env.push(("XDG_RUNTIME_DIR", runtime));
        }
        let (asks, asked) = Asks::new();
        let log = Arc::new(Log::default());
        let proxy = proxy::serve(
            listener,
            Gate {
                token,
                rules,
                asks: asks.clone(),
                log: log.clone(),
                routes,
            },
        );
        let beat = watched.is_some().then(|| {
            let mark = conversation.join(ALIVE);
            let beating = tokio::spawn(async move {
                loop {
                    // One that cannot be written makes the job look older than it is: less is renamed, all is listed.
                    let _ = std::fs::write(&mark, "alive");
                    tokio::time::sleep(BEAT).await;
                }
            });
            beating.abort_handle()
        });
        let place = Place {
            home,
            work,
            saved,
            folder: part.map_or_else(|| works.clone(), |part| works.join(part)),
            root: works,
            temporary: temporary.clone(),
            told,
            models,
            wall,
            env,
            walled,
            branch: copy.as_ref().map(|copy| copy.branch().to_owned()),
            conversation: conversation.to_owned(),
            copy: copy.map(tokio::sync::Mutex::new),
            git: self.git(),
            watched: Mutex::new(watched),
            _held: Some(held),
            beat,
            proxy,
            asks,
            log,
            shared: job.shared,
            asked: Mutex::new(Some(asked)),
            made: made.keep(),
        };
        place.ready().await?;
        Ok(place)
    }

    /// Where the proxy of a session listens, and the port the session finds it on.
    async fn listener(
        &self,
        walled: bool,
        sockets: &Path,
        rules: &Rules,
    ) -> Result<(Listener, u16), Error> {
        #[cfg(target_os = "linux")]
        if walled {
            private(sockets)?;
            let socket = tokio::net::UnixListener::bind(sockets.join("proxy"))?;
            // The job has a network of its own, so any port is free in it, but for the ones of this computer it is shown.
            let taken = rules.local_ports();
            let port =
                std::iter::repeat_with(|| 20_000 + (Uuid::new_v4().as_u128() % 10_000) as u16)
                    .find(|p| !taken.contains(p))
                    .unwrap_or_default();
            return Ok((Listener::Unix(socket), port));
        }
        let _ = (walled, sockets, rules);
        let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
        let port = listener.local_addr()?.port();
        Ok((Listener::Tcp(listener), port))
    }

    fn allowed(
        &self,
        folder: &Path,
        own: &[&PathBuf],
        work: &Path,
        temporary: &Path,
    ) -> Result<Allowed, Error> {
        let mut allowed = Allowed {
            read: self.tools(),
            write: vec![folder.to_owned()],
            ..Allowed::default()
        };
        allowed
            .read
            .extend([self.omp.clone(), self.natives.clone(), work.to_owned()]);
        allowed.read.extend(self.certificates.clone());
        for path in own {
            allowed.write.push(path.canonicalize()?);
        }
        // Linux shows it as /tmp, which is bound apart.
        if !cfg!(target_os = "linux") {
            allowed.write.push(temporary.to_owned());
        }
        Ok(allowed)
    }

    #[allow(unused_variables)]
    fn wall(
        &self,
        allowed: &Allowed,
        network: &Network,
        temporary: &Path,
        sockets: &Path,
    ) -> Result<Vec<OsString>, Error> {
        let Walls::System { helper, .. } = &self.walls else {
            return Ok(Vec::new());
        };
        #[cfg(target_os = "linux")]
        {
            let bwrap = linux::bubblewrap().ok_or_else(|| wrong("bubblewrap is not installed"))?;
            let helper = helper
                .canonicalize()
                .map_err(|e| wrong(format!("{}: {e}", helper.display())))?;
            let mut wall = self.limits.clone();
            wall.push(bwrap.into());
            wall.extend(linux::arguments(
                allowed,
                network,
                temporary,
                &sockets.join("proxy"),
                &helper,
            ));
            return Ok(wall);
        }
        #[cfg(target_os = "macos")]
        {
            let profile = macos::profile(allowed, network);
            return Ok(vec![macos::PROGRAM.into(), "-p".into(), profile.into()]);
        }
        #[allow(unreachable_code)]
        Ok(Vec::new())
    }
}

/// Whether every job reads `path` as a part of the system.
fn system(path: &Path) -> bool {
    #[cfg(target_os = "linux")]
    let system = linux::SYSTEM;
    #[cfg(target_os = "macos")]
    let system = macos::SYSTEM;
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let system: &[&str] = &[];
    system.iter().any(|s| path.starts_with(s))
}

/// On macOS git, make and python in `/usr/bin` only look for the real ones, and inside a wall that look takes a second
/// and a half at each start, omp's own included. The real ones are put ahead of them.
async fn developer() -> Option<PathBuf> {
    if !cfg!(target_os = "macos") {
        return None;
    }
    let chosen = Command::new("/usr/bin/xcode-select")
        .arg("-p")
        .kill_on_drop(true)
        .output();
    let chosen = timeout(Duration::from_secs(20), chosen).await.ok()?.ok()?;
    let tools = Path::new(String::from_utf8(chosen.stdout).ok()?.trim()).join("usr/bin");
    tools.join("git").is_file().then_some(tools)
}

/// The `PATH` of the runner with `tools` just before the programs of the system.
fn before_system(tools: &Path) -> Result<OsString, Error> {
    let listed = std::env::var_os("PATH").unwrap_or_default();
    let mut folders: Vec<_> = std::env::split_paths(&listed).collect();
    let system = folders.iter().position(|f| f == Path::new("/usr/bin"));
    folders.insert(system.unwrap_or(folders.len()), tools.to_owned());
    std::env::join_paths(folders).map_err(wrong)
}

/// The ports of `ports` that something of this computer listens on. The job has a network of its own on Linux: the
/// others are free there for its own servers.
async fn served(ports: Vec<u16>) -> Vec<u16> {
    let mut served = Vec::new();
    for port in ports {
        if tokio::net::TcpStream::connect(("127.0.0.1", port))
            .await
            .is_ok()
        {
            served.push(port);
        }
    }
    served
}

/// Bounds the memory and the processes of a job through the service manager of the user, on Linux where there is one:
/// it needs no administrator.
async fn limits() -> Vec<OsString> {
    let program = Path::new("/usr/bin/systemd-run");
    if !cfg!(target_os = "linux") || !trusted(program) {
        return Vec::new();
    }
    let limits = [
        program.as_os_str(),
        "--user".as_ref(),
        "--scope".as_ref(),
        "--quiet".as_ref(),
        "--collect".as_ref(),
        "--property=MemoryMax=50%".as_ref(),
        "--property=TasksMax=4096".as_ref(),
        "--".as_ref(),
    ]
    .map(OsString::from)
    .to_vec();
    let tried = Command::new(program)
        .args(&limits[1..])
        .arg("/bin/true")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status();
    match timeout(Duration::from_secs(10), tried).await {
        Ok(Ok(status)) if status.success() => limits,
        _ => Vec::new(),
    }
}

/// Folders made for a process that is still being made.
struct Made(Vec<PathBuf>);

impl Made {
    fn keep(mut self) -> Vec<PathBuf> {
        std::mem::take(&mut self.0)
    }
}

impl Drop for Made {
    fn drop(&mut self) {
        for folder in &self.0 {
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

/// A folder closed to everybody else on the computer.
pub(crate) fn private(folder: &Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
}

fn link(to: &Path, at: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return std::os::unix::fs::symlink(to, at);
    #[cfg(windows)]
    return std::os::windows::fs::symlink_dir(to, at);
}

/// The git of the developer tools, or the system's when there are none: or no more, moved or removed since they were
/// found.
fn git_of(developer: Option<&Path>) -> PathBuf {
    developer
        .map(|tools| tools.join("git"))
        .filter(|git| git.is_file())
        .unwrap_or_else(|| git::GIT.into())
}

#[cfg(test)]
mod cap_tests {
    use super::*;

    #[test]
    fn the_files_at_the_top_of_the_folder_are_listed_however_many_others_there_are() {
        let later = |path: String, aside: Option<&str>| Later {
            path,
            at: 0,
            aside: aside.map(str::to_owned),
        };
        let mut all: Vec<_> = (0..LATER + 10)
            .map(|n| later(format!("a/a/{n}/package.json"), None))
            .collect();
        all.push(later("package.json".into(), None));
        all.push(later("z/.git".into(), Some("aside")));
        // A heap of them set aside deep down pushes nothing above out.
        all.extend((0..LATER).map(|n| later(format!("z/z/z/{n}/.git"), Some("aside"))));
        assert_eq!(cap(&mut all), u32::try_from(LATER + 12).unwrap());
        let first = (all[0].path.as_str(), all[1].path.as_str());
        assert_eq!(first, ("package.json", "z/.git"));
    }
}

#[cfg(test)]
mod git_tests {
    use super::*;

    #[test]
    fn the_systems_git_when_the_developer_tools_are_gone() {
        let tools = std::env::temp_dir().join(format!("vera-tools-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&tools).unwrap();
        std::fs::write(tools.join("git"), "").unwrap();
        assert_eq!(git_of(Some(&tools)), tools.join("git"));
        std::fs::remove_dir_all(&tools).unwrap();
        assert_eq!(git_of(Some(&tools)), Path::new(git::GIT));
    }
}
