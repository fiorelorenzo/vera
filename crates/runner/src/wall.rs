//! The wall around the whole process of omp and everything it starts: what it may read and write, the one way it has to
//! the network, and no sight of the processes outside. Everything is closed and what a job needs is opened. What each
//! system gives is in the table of the crate.
//!
//! The rules on the arguments of the tools, in `vera-omp`, stay in front of it.

mod git;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
mod proxy;
mod rules;

use crate::engine::{Error, Job};
use git::{Copy, Entry, Survey};
use proxy::{Gate, Listener, Proxy};
use rules::Rules;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    process::Command,
    time::timeout,
};
use uuid::Uuid;
use vera_omp::{Later, Returned};

#[cfg(target_os = "linux")]
pub use linux::inside;

/// How the processes of a job are held in.
#[derive(Debug, Clone)]
pub enum Walls {
    /// With what this system gives. `helper` is the program `vera-runner`, which on Linux finishes the wall from inside.
    System { helper: PathBuf },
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
    /// Linux, a job in place: it cannot write in the git folders that are there, and a new one deeper in the folder is
    /// moved out of git's sight after each step instead of being refused. A job on a copy has neither limit.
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
    missing: Option<Missing>,
    walls: Walls,
    data: PathBuf,
    /// The native part of omp, which no job writes.
    natives: PathBuf,
    /// macOS: where the developer tools keep their programs, see [`developer`].
    developer: Option<PathBuf>,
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

/// The folders and the wall of one process of omp: they go when dropped, after it.
pub(crate) struct Place {
    pub home: PathBuf,
    pub work: PathBuf,
    pub saved: PathBuf,
    /// Where the job works: its folder, or its copy of the repository there.
    pub folder: PathBuf,
    /// What the agent is told of where it works.
    pub told: String,
    pub models: Option<String>,
    pub wall: Vec<OsString>,
    pub env: Vec<(&'static str, OsString)>,
    pub walled: bool,
    /// Runner's own, beside what the job writes.
    conversation: PathBuf,
    watched: tokio::sync::Mutex<Watched>,
    /// What is still to be undone in a folder worked in place.
    left: Mutex<Option<InPlace>>,
    /// Git folders moved aside and not yet told.
    moved: Mutex<Vec<Later>>,
    _held: Option<std::fs::File>,
    proxy: Proxy,
    made: Vec<PathBuf>,
}

/// How what the job does to git and to the files that run later is followed.
enum Watched {
    Copy(Box<Copy>),
    Folder(Survey),
}

/// A folder a job works in as it is, behind a wall: what of git is in it when the process starts.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct InPlace {
    folder: PathBuf,
    known: Vec<Entry>,
    /// The empty `.git` the runner put at the root of a folder that had none.
    put: Option<Entry>,
}

impl InPlace {
    /// Moves aside what appeared, on the system that cannot refuse it.
    fn sweep(&self) -> Vec<Later> {
        if cfg!(target_os = "linux") {
            git::sweep(&self.folder, &self.known)
        } else {
            Vec::new()
        }
    }

    /// Gives what it moved aside.
    fn end(&self) -> Vec<Later> {
        let moved = self.sweep();
        if let Some(put) = self.put {
            let mut shown = shown();
            let others = shown.get_mut(&put).map(|n| {
                *n = n.saturating_sub(1);
                *n
            });
            // Another job in the same folder may still be behind a wall that shows it.
            if others.is_none_or(|n| n == 0) {
                shown.remove(&put);
                let root = self.folder.join(".git");
                if git::entry(&root) == Some(put) {
                    // Only an empty one goes.
                    let _ = std::fs::remove_dir(root);
                }
            }
        }
        moved
    }
}

/// The empty `.git` folders the runner put at the root of folders, with how many jobs each is shown to.
fn shown() -> std::sync::MutexGuard<'static, BTreeMap<Entry, usize>> {
    static SHOWN: Mutex<BTreeMap<Entry, usize>> = Mutex::new(BTreeMap::new());
    SHOWN.lock().unwrap_or_else(PoisonError::into_inner)
}

fn read_moved(record: &Path) -> Vec<Later> {
    std::fs::read(record)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

/// Keeps what was moved aside, to be told with what the next turn returns.
fn keep_moved(conversation: &Path, moved: Vec<Later>) {
    if moved.is_empty() {
        return;
    }
    let record = conversation.join("moved.json");
    let mut all = read_moved(&record);
    all.extend(moved);
    if let Ok(bytes) = serde_json::to_vec(&all) {
        let _ = std::fs::write(record, bytes);
    }
}

impl Place {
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
            .current_dir(&self.folder)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        command
    }

    /// Makes the files of a new copy be there, by git inside the wall.
    pub(crate) async fn ready(&self) -> Result<(), Error> {
        if !matches!(*self.watched.lock().await, Watched::Copy(_))
            || self.folder.join(".git/index").symlink_metadata().is_ok()
        {
            return Ok(());
        }
        let out = self
            .inside(Path::new(git::GIT))
            .args(["reset", "--quiet", "--hard"])
            .output()
            .await?;
        if out.status.success() {
            Ok(())
        } else {
            Err(wrong(format!(
                "the copy of the repository could not be made: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            )))
        }
    }

    /// Moves aside the git folders that appeared in a folder worked in place.
    pub(crate) fn sweep(&self) {
        let left = self.left.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(left) = left.as_ref() {
            let moved = left.sweep();
            self.moved
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .extend(moved);
        }
    }

    /// What the job has done that the person has to know before taking it: the commits of a copy, brought into their
    /// repository, and the files that run later which it changed.
    pub(crate) async fn returned(&self) -> Result<Option<Returned>, Error> {
        self.sweep();
        // What was moved as the last process of this conversation ended is told now.
        let record = self.conversation.join("moved.json");
        let mut moved = read_moved(&record);
        let _ = std::fs::remove_file(&record);
        moved.append(&mut self.moved.lock().unwrap_or_else(PoisonError::into_inner));
        let mut watched = self.watched.lock().await;
        let returned = match &mut *watched {
            Watched::Copy(copy) => {
                let bundle = self.conversation.join("returned.bundle");
                if !self.bundle(copy, &bundle).await? {
                    None
                } else {
                    let received = copy.receive(&bundle).await;
                    let _ = tokio::fs::remove_file(&bundle).await;
                    received?.map(|(commit, run_later)| Returned {
                        branch: Some(copy.branch().to_owned()),
                        commit: Some(commit),
                        run_later,
                    })
                }
            }
            Watched::Folder(before) => {
                let mut now = git::survey(&self.folder);
                now.track(&self.folder, before.included.clone());
                let mut run_later = before.changed(&now);
                *before = now;
                run_later.extend(moved);
                (!run_later.is_empty()).then_some(Returned {
                    branch: None,
                    commit: None,
                    run_later,
                })
            }
        };
        Ok(returned)
    }

    /// Writes into `to` the bundle git makes of the copy, inside the wall. Nothing when there is no new commit.
    async fn bundle(&self, copy: &Copy, to: &Path) -> Result<bool, Error> {
        let mut made = self
            .inside(Path::new(git::GIT))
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
    pub(crate) fn finish(&self) {
        self.proxy.stop();
        let left = self
            .left
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take();
        if let Some(left) = left {
            let mut moved =
                std::mem::take(&mut *self.moved.lock().unwrap_or_else(PoisonError::into_inner));
            moved.extend(left.end());
            keep_moved(&self.conversation, moved);
            let _ = std::fs::remove_file(self.conversation.join("in-place.json"));
        }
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

impl Ground {
    /// Takes the data folder of a runner, clears what an earlier one left and finds out whether walls can be made.
    pub(crate) async fn new(walls: Walls, data: &Path, omp: &Path) -> Result<Self, Error> {
        let omp = match omp.components().count() {
            1 => omp.to_str().and_then(on_path).unwrap_or_else(|| omp.into()),
            _ => omp.into(),
        };
        let omp = omp.canonicalize()?;
        let temporary = if cfg!(unix) {
            Path::new("/tmp").canonicalize()?
        } else {
            std::env::temp_dir()
        };
        let mut hasher = DefaultHasher::new();
        data.hash(&mut hasher);
        let prefix = format!("vera-{:08x}-", hasher.finish() as u32);
        for entry in std::fs::read_dir(&temporary)?.flatten() {
            if entry.file_name().to_string_lossy().starts_with(&prefix) {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
        let natives = data.join("natives");
        vera_omp::unpack(&omp, &natives, &data.join("unpack")).await?;
        let mut ground = Self {
            missing: None,
            walls,
            data: data.into(),
            natives,
            developer: developer().await,
            omp,
            home: std::env::var_os("HOME").and_then(|h| Path::new(&h).canonicalize().ok()),
            identity: git::identity().await,
            limits: limits().await,
            temporary,
            prefix,
        };
        ground.missing = ground.probe().await?;
        Ok(ground)
    }

    /// The program itself, with no link on the way to it.
    pub(crate) fn omp(&self) -> &Path {
        &self.omp
    }

    pub(crate) fn missing(&self) -> Option<&Missing> {
        self.missing.as_ref()
    }

    /// Whether `job` works on a copy of the repository in its folder: the way of a job on one, unless it was chosen
    /// otherwise. Without a wall a copy holds nothing, and each command and write is asked in the folder itself.
    fn copies(&self, folder: &Path, job: &Job) -> bool {
        self.missing.is_none()
            && !job.in_place
            && trusted(Path::new(git::GIT))
            && git::is_repository(folder)
    }

    /// What `job` is held by less than the walls of this computer give, for the app to show.
    pub(crate) fn missing_for(&self, job: &Job) -> Option<Missing> {
        if self.missing.is_some() {
            return self.missing.clone();
        }
        (cfg!(target_os = "linux") && !self.copies(&job.folder, job))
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
            tools: Vec::new(),
            reach: Vec::new(),
            branch: None,
            in_place: true,
            approval: vera_omp::Approval::Always,
        };
        let place = match self.place(&scratch, &job).await {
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

    /// The folders and the wall of the next process of the conversation in `conversation`.
    pub(crate) async fn place(&self, conversation: &Path, job: &Job) -> Result<Place, Error> {
        let rules = Rules::read(&job.reach).map_err(wrong)?;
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
        let holds = [self.home.as_deref(), Some(&*self.temporary)]
            .into_iter()
            .flatten()
            .any(|kept| kept.starts_with(&folder));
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
        let record = conversation.join("in-place.json");
        if let Ok(bytes) = std::fs::read(&record) {
            if let Ok(left) = serde_json::from_slice::<InPlace>(&bytes) {
                keep_moved(conversation, left.end());
            }
            std::fs::remove_file(&record)?;
        }

        // While the probe makes its own, nothing is missing yet.
        let walled = self.missing.is_none();
        let token = Uuid::new_v4().simple().to_string();
        let (listener, port) = self.listener(walled, &sockets, &rules).await?;
        let base = format!("http://127.0.0.1:{port}/m/{token}");
        let (models, routes) = match &job.models {
            Some(listing) => {
                let (listing, routes) = proxy::behind(listing, &base, &token).map_err(wrong)?;
                (Some(listing), routes)
            }
            None => (None, Vec::new()),
        };
        let network = Network {
            proxy: port,
            local: if cfg!(target_os = "linux") {
                served(rules.local_ports()).await
            } else {
                rules.local_ports()
            },
            #[cfg(target_os = "macos")]
            all_local: rules.all_local(),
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
            #[cfg(target_os = "linux")]
            env.push((linux::TOKEN, token.clone().into()));
        }

        env.extend(
            self.identity
                .iter()
                .map(|(name, value)| (*name, value.into())),
        );

        let copy = if self.copies(&folder, job) {
            let branch = job.branch.clone().unwrap_or_else(|| {
                let name = conversation
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy();
                format!("vera/{name}")
            });
            Some(Copy::of(&folder, conversation, &branch).await?)
        } else {
            None
        };
        let works = copy.as_ref().map_or(&folder, |c| &c.at).clone();
        // Held from here to the moment the wall shows it, and checked there.
        let held = std::fs::File::open(&works)?;
        let mut left = None;
        let (watched, told) = match &copy {
            Some(copy) => (
                Watched::Copy(Box::new(copy.clone())),
                format!(
                    "You work in a copy of the repository, on the branch {}, made from its last commit: what the person had not committed is not in it. Commit your work: your commits are what comes back to them.",
                    copy.branch()
                ),
            ),
            None => {
                let mut survey = git::survey(&works);
                survey.follow(&works).await;
                (
                    Watched::Folder(survey),
                    if walled {
                        "You work in the folder as it is. Nothing of git can be written here, so you cannot commit: say so when a commit is asked.".to_owned()
                    } else {
                        String::new()
                    },
                )
            }
        };
        let wall = if walled {
            let mut allowed = self.allowed(&works, &[&saved, &cache, &home], &work, &temporary)?;
            allowed.held = git::entry(&works).map(|entry| (entry, works.clone()));
            match (&copy, &watched) {
                (Some(copy), _) => allowed.read.extend(copy.shared.clone()),
                (None, Watched::Folder(survey)) => {
                    let mut in_place = InPlace {
                        folder: works.clone(),
                        known: Vec::new(),
                        put: None,
                    };
                    let mut kept: Vec<_> = survey.gits.clone();
                    // Most prompts and editors look at the root first: there is always one there that is not the job's.
                    let root = works.join(".git");
                    if cfg!(target_os = "linux") {
                        let mut shown = shown();
                        if root.symlink_metadata().is_err() {
                            private(&root)?;
                            if let Some(put) = git::entry(&root) {
                                shown.insert(put, 1);
                                in_place.put = Some(put);
                            }
                            kept.push(root);
                        } else if let Some(put) = git::entry(&root)
                            && let Some(jobs) = shown.get_mut(&put)
                        {
                            // Put there for another job in this folder.
                            *jobs += 1;
                            in_place.put = Some(put);
                        }
                    }
                    kept.extend(survey.included.iter().cloned());
                    in_place.known = kept.iter().filter_map(|p| git::entry(p)).collect();
                    for path in &kept {
                        // A wall holds what is there, not where a link leads or whether the link stays.
                        if path.is_symlink() {
                            return Err(wrong(format!(
                                "{} is a link: what git would read there cannot be kept from the job",
                                path.display()
                            )));
                        }
                        allowed.pinned.extend(
                            path.ancestors()
                                .skip(1)
                                .take_while(|a| *a != works && a.starts_with(&works))
                                .map(Path::to_owned),
                        );
                    }
                    std::fs::write(&record, serde_json::to_vec(&in_place).map_err(wrong)?)?;
                    left = Some(in_place);
                    allowed.pinned.sort_unstable();
                    allowed.pinned.dedup();
                    allowed.keep = kept;
                    allowed.no_git = Some(works.clone());
                }
                (None, Watched::Copy(_)) => {}
            }
            self.wall(&allowed, &network, &temporary, &sockets)?
        } else {
            Vec::new()
        };
        #[cfg(target_os = "linux")]
        if walled && !self.limits.is_empty() {
            if let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR") {
                env.push(("XDG_RUNTIME_DIR", runtime));
            }
        }
        let proxy = proxy::serve(
            listener,
            Gate {
                token,
                rules,
                routes,
            },
        );
        let place = Place {
            home,
            work,
            saved,
            folder: works,
            told,
            models,
            wall,
            env,
            walled,
            conversation: conversation.to_owned(),
            watched: tokio::sync::Mutex::new(watched),
            left: Mutex::new(left),
            moved: Mutex::default(),
            _held: Some(held),
            proxy,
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
        let Walls::System { helper } = &self.walls else {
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
