//! The wall around the whole process of omp and everything it starts: what it may read and write, the one way it has to
//! the network, and no sight of the processes outside. Everything is closed and what a job needs is opened. What each
//! system gives is in the table of the crate.
//!
//! The rules on the arguments of the tools, in `vera-omp`, stay in front of it.

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
mod proxy;
mod rules;

use crate::engine::{Error, Job};
use proxy::{Gate, Listener, Proxy};
use rules::Rules;
use serde::{Deserialize, Serialize};
use std::{
    ffi::OsString,
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{net::TcpListener, process::Command, time::timeout};
use uuid::Uuid;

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
    /// Where the short folders of each process are made, and how their names begin.
    temporary: PathBuf,
    prefix: String,
}

/// The folders and the wall of one process of omp: they go when dropped, after it.
pub(crate) struct Place {
    pub home: PathBuf,
    pub work: PathBuf,
    pub saved: PathBuf,
    pub models: Option<String>,
    pub wall: Vec<OsString>,
    pub env: Vec<(&'static str, OsString)>,
    pub walled: bool,
    _proxy: Proxy,
    made: Vec<PathBuf>,
}

impl Drop for Place {
    fn drop(&mut self) {
        for folder in &self.made {
            // What stays is in nobody's way, and the next start of the runner takes it.
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}

/// The program `name` of the `PATH`.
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
            temporary,
            prefix,
        };
        ground.missing = ground.probe().await?;
        Ok(ground)
    }

    pub(crate) fn missing(&self) -> Option<&Missing> {
        self.missing.as_ref()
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
        let run = Command::new(wall)
            .args(arguments)
            .arg(if cfg!(target_os = "macos") {
                "/usr/bin/true"
            } else {
                "/bin/true"
            })
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output();
        let why = match timeout(Duration::from_secs(30), run).await {
            Ok(Ok(output)) if output.status.success() => None,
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

        let wall = if walled {
            let allowed = self.allowed(&folder, &[&saved, &cache, &home], &work, &temporary)?;
            self.wall(&allowed, &network, &temporary, &sockets)?
        } else {
            Vec::new()
        };
        let proxy = proxy::serve(
            listener,
            Gate {
                token,
                rules,
                routes,
            },
        );
        Ok(Place {
            home,
            work,
            saved,
            models,
            wall,
            env,
            walled,
            _proxy: proxy,
            made: made.keep(),
        })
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
        if let Some(repository) = repository(folder, self.home.as_deref()) {
            if cfg!(target_os = "linux") {
                // A folder that is not there cannot be kept closed.
                std::fs::create_dir_all(repository.join("hooks"))?;
            }
            for kept in ["hooks", "config"].map(|name| repository.join(name)) {
                // A wall holds what is in a folder, not where a link there leads or whether the link stays.
                if kept.is_symlink() {
                    return Err(wrong(format!(
                        "{} is a link: what git would run from there cannot be kept from the job",
                        kept.display()
                    )));
                }
                allowed.keep.push(kept);
            }
            allowed.pinned.push(repository.clone());
            allowed.write.push(repository);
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
            let mut wall = vec![bwrap.into()];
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

/// The git folder a job in `folder` commits into, when it can be told that it is the one of its repository. The job may
/// have written `.git` itself, so what it says is taken only when the repository says the same.
fn repository(folder: &Path, home: Option<&Path>) -> Option<PathBuf> {
    let root = folder
        .ancestors()
        .find(|a| a.join(".git").symlink_metadata().is_ok())?;
    // The dot files of a home kept in git are not the project of a job inside it.
    if root != folder && home.is_some_and(|home| home.starts_with(root)) {
        return None;
    }
    let git = root.join(".git");
    let found = git.symlink_metadata().ok()?;
    if found.is_dir() {
        return git.canonicalize().ok();
    }
    if !found.is_file() {
        return None;
    }
    // A worktree: its own folder is under the one of the repository, which names the worktree back.
    let named = std::fs::read_to_string(&git).ok()?;
    let own = root
        .join(named.strip_prefix("gitdir:")?.trim())
        .canonicalize()
        .ok()?;
    let worktrees = own.parent()?;
    let common = worktrees.parent()?;
    let back = std::fs::read_to_string(own.join("gitdir")).ok()?;
    let ours = own.join(back.trim()).canonicalize().ok()?;
    let real = worktrees.file_name()? == "worktrees"
        && common.join("HEAD").is_file()
        && common.join("objects").is_dir()
        && ours == git.canonicalize().ok()?;
    real.then(|| common.to_owned())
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

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_job_commits_only_into_the_repository_that_names_it() {
        let root = std::env::temp_dir().join(format!("vera-git-{}", Uuid::new_v4()));
        let (main, tree) = (root.join("main"), root.join("tree"));
        let own = main.join(".git/worktrees/tree");
        for folder in [
            &own,
            &main.join(".git/objects"),
            &tree,
            &root.join("other/.git"),
        ] {
            std::fs::create_dir_all(folder).unwrap();
        }
        std::fs::write(main.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(tree.join(".git"), format!("gitdir: {}\n", own.display())).unwrap();
        std::fs::write(
            own.join("gitdir"),
            format!("{}\n", tree.join(".git").display()),
        )
        .unwrap();
        let main = main.canonicalize().unwrap();
        let tree = tree.canonicalize().unwrap();
        assert_eq!(repository(&main, None), Some(main.join(".git")));
        assert_eq!(repository(&tree, None), Some(main.join(".git")));
        // What the job writes itself points nowhere else: not by the file, a link, or a repository that says no.
        let other = root.canonicalize().unwrap().join("other");
        std::fs::write(
            tree.join(".git"),
            format!("gitdir: {}\n", other.join(".git").display()),
        )
        .unwrap();
        assert_eq!(repository(&tree, None), None);
        std::fs::remove_file(tree.join(".git")).unwrap();
        std::os::unix::fs::symlink(other.join(".git"), tree.join(".git")).unwrap();
        assert_eq!(repository(&tree, None), None);
        // A home under git does not hand its history to a job in a folder of it.
        let inner = main.join("notes");
        std::fs::create_dir_all(&inner).unwrap();
        assert_eq!(repository(&inner, Some(&main)), None);
        assert_eq!(repository(&inner, None), Some(main.join(".git")));
        std::fs::remove_dir_all(&root).unwrap();
    }
}
