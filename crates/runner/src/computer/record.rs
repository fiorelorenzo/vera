//! What a computer keeps of being one: where it is connected, what it may use and the token that proves it. All in the
//! data folder of the runner, which no job writes.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    io,
    path::{Path, PathBuf},
};
use vera_protocol::{ComputerId, FolderLook, NotShared, SharedFolder};

/// The name of the folder of the runner and of the default service.
#[cfg(target_os = "macos")]
const FOLDER: &str = "com.letsrebase.vera.runner";
#[cfg(not(target_os = "macos"))]
const FOLDER: &str = "vera-runner";

/// Says a folder is a runner's: [`Data::clear`] takes nothing from one without it.
const MARK: &str = "vera-runner.folder";
/// Everything the runner makes in its data folder: what [`Data::clear`] takes away, and nothing else.
pub(crate) const MADE: &[&str] = &[
    MARK,
    "certificates",
    "token",
    "token.new",
    "computer.json",
    "computer.new",
    "computer.id",
    "computer.id.new",
    "missing.json",
    "probation.json",
    "probation.new",
    "update.json",
    "update.new",
    "lock",
    "bin",
    "link",
    "log",
    "natives",
    "omp",
    "people",
    "probe",
    "unpack",
    "update",
];

/// The folder the runner keeps its things in unless told another: the one of the system for the data of programs.
pub fn default_data() -> Option<PathBuf> {
    let home = home()?;
    if cfg!(target_os = "macos") {
        return Some(home.join("Library/Application Support").join(FOLDER));
    }
    let data = std::env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|folder| folder.is_absolute())
        .unwrap_or_else(|| home.join(".local/share"));
    Some(data.join(FOLDER))
}

/// The home of whoever runs the runner, with no link on the way to it.
pub fn home() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Path::new(&home).canonicalize().ok()
}

/// What a computer is told to do, kept from one run to the next.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Record {
    /// The server, as [`super::address`] writes it.
    pub server: String,
    /// As the person's list of computers shows it.
    pub name: String,
    /// Jobs work here, and write, unless another folder was chosen for them.
    pub work: PathBuf,
    /// Folders a job may work in and write too, when it was started there.
    #[serde(default)]
    pub more: Vec<PathBuf>,
    /// Of those that are a part of a git project, the project the person agreed is copied for a job started there.
    #[serde(default)]
    pub projects: BTreeMap<PathBuf, PathBuf>,
    /// Jobs read these too, and write nothing in them.
    #[serde(default)]
    pub reads: Vec<PathBuf>,
    /// The name of the service that runs it, as the system knows it.
    pub service: String,
    /// The model of the jobs as omp names it, until the account service says.
    #[serde(default)]
    pub model: Option<String>,
    /// A `models.yml` of omp with providers of the person's own.
    #[serde(default)]
    pub models: Option<PathBuf>,
    /// An omp given by hand, instead of the one the runner downloads.
    #[serde(default)]
    pub omp: Option<PathBuf>,
    /// The runner asked for the person's services to stay when nobody is signed in: removing it takes that back.
    #[serde(default)]
    pub lingering: bool,
}

impl Record {
    /// The folders jobs may work in: the usual one first.
    pub fn works(&self) -> impl Iterator<Item = &PathBuf> {
        std::iter::once(&self.work).chain(&self.more)
    }

    /// Drops the folders among `paths`, as the app names them. The computer's own work folder stays. True when one was
    /// shared.
    pub fn unshare(&mut self, paths: &[String]) -> bool {
        let taken = |folder: &PathBuf| {
            paths
                .iter()
                .any(|path| *path == folder.display().to_string())
        };
        let before = self.more.len() + self.reads.len();
        self.more.retain(|folder| !taken(folder));
        self.reads.retain(|folder| !taken(folder));
        self.projects.retain(|folder, _| !taken(folder));
        before != self.more.len() + self.reads.len()
    }

    /// Keeps the project that a folder shared now is a part of, as the person was told when they shared it.
    pub fn agree(&mut self, folder: &Path, home: &Path) {
        match project_of(folder, home) {
            Some(project) => self.projects.insert(folder.to_owned(), project),
            None => self.projects.remove(folder),
        };
    }

    /// The project of a shared folder that is still one, and still holds it.
    fn project(&self, folder: &Path) -> Option<&PathBuf> {
        self.projects
            .get(folder)
            .filter(|project| folder.starts_with(project) && crate::wall::is_repository(project))
    }
}

/// The data folder of a runner.
#[derive(Debug, Clone)]
pub struct Data(pub PathBuf);

impl Data {
    /// The folder, made if it is not there, closed to everybody else, with no link on the way to it.
    pub fn make(folder: &Path) -> io::Result<Self> {
        crate::wall::private(folder)?;
        Ok(Self(folder.canonicalize()?))
    }

    /// Marks the folder as the runner's, unless something that is not the runner's is in it already: then nothing is
    /// written there and it is not to be used, since leaving would take away folders of the same names.
    pub fn claim(&self) -> io::Result<bool> {
        if !self.claimed() {
            if std::fs::read_dir(&self.0)?.next().is_some() {
                return Ok(false);
            }
            std::fs::write(self.0.join(MARK), "The data of vera-runner.\n")?;
        }
        Ok(true)
    }

    pub fn claimed(&self) -> bool {
        self.0.join(MARK).is_file()
    }

    /// The runner's own copy of itself: what its service runs. On a Mac the system names a service by its program, so
    /// it is called as the product.
    pub fn program(&self) -> PathBuf {
        let name = if cfg!(target_os = "macos") {
            "Vera"
        } else {
            "vera-runner"
        };
        self.0.join("bin").join(name)
    }

    /// Where the service writes what the runner says.
    pub fn log(&self) -> PathBuf {
        self.0.join("log").join("runner.log")
    }

    pub fn record(&self) -> io::Result<Option<Record>> {
        match std::fs::read(self.0.join("computer.json")) {
            Ok(read) => Ok(Some(serde_json::from_slice(&read)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Which computer of its person this one is, once the server said. Apart from the record, which the person's
    /// commands change while the runner works.
    pub fn id(&self) -> Option<ComputerId> {
        let read = std::fs::read_to_string(self.0.join("computer.id")).ok()?;
        read.trim().parse().ok().map(ComputerId)
    }

    pub fn keep_id(&self, id: ComputerId) -> io::Result<()> {
        vera_omp::leftovers::keep(&self.0.join("computer.id"), id.0.to_string().as_bytes())
    }

    pub fn forget_id(&self) -> io::Result<()> {
        match std::fs::remove_file(self.0.join("computer.id")) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    /// Written whole or not at all.
    pub fn keep(&self, record: &Record) -> io::Result<()> {
        let file = self.0.join("computer.json");
        vera_omp::leftovers::keep(&file, &serde_json::to_vec_pretty(record)?)
    }

    /// The token of the computer. Refused when others than its owner can read it.
    pub fn token(&self) -> io::Result<Option<String>> {
        let file = self.0.join("token");
        let open = match std::fs::File::open(&file) {
            Ok(open) => open,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if open.metadata()?.permissions().mode() & 0o077 != 0 {
                return Err(io::Error::other(format!(
                    "others can read {}: make it yours alone, with chmod 600",
                    file.display()
                )));
            }
        }
        let read = io::read_to_string(open)?;
        let token = read.trim();
        Ok((!token.is_empty()).then(|| token.to_owned()))
    }

    /// Keeps the token where only the person can read it.
    pub fn keep_token(&self, token: &str) -> io::Result<()> {
        vera_omp::leftovers::keep(&self.0.join("token"), token.as_bytes())
    }

    pub fn forget_token(&self) -> io::Result<()> {
        match std::fs::remove_file(self.0.join("token")) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    /// Takes away everything the runner made in the folder, and the folder when nothing else is in it. A folder that
    /// is not marked as the runner's is left as it is.
    pub fn clear(&self) -> io::Result<()> {
        if !self.claimed() {
            return Ok(());
        }
        // The mark last: cut in the middle, it is taken up again.
        for name in MADE.iter().skip(1).chain(&[MARK]) {
            let path = self.0.join(name);
            let removed = match std::fs::symlink_metadata(&path) {
                Ok(found) if found.is_dir() => std::fs::remove_dir_all(&path),
                Ok(_) => std::fs::remove_file(&path),
                Err(error) => Err(error),
            };
            match removed {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
        }
        // Fails when something that is not the runner's is there, which is meant.
        let _ = std::fs::remove_dir(&self.0);
        Ok(())
    }
}

/// Why a folder cannot be given to the jobs.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Unfit {
    #[error("there is no folder {0}")]
    Missing(PathBuf),
    #[error("your home, and a folder that holds it, are never given to the jobs")]
    Home,
    #[error("{0} is where the runner keeps its own things")]
    Data(PathBuf),
    #[error("a job cannot work inside a git folder")]
    Git,
    /// A folder of the system, of programs or of their settings.
    #[error("{0} holds system files, programs or their settings")]
    System(PathBuf),
    /// Something in it a program outside listens on.
    #[error("{0} is a way to talk to a program")]
    Socket(PathBuf),
    /// The folder is not the one that was shown any more.
    #[error("{0} is not the folder that was shown")]
    Changed(PathBuf),
    /// Something in it the system starts by itself.
    #[error("the system starts {0} by itself")]
    Starts(PathBuf),
    #[error("{0} is inside the folder the agents work in, where they would not see it")]
    InWork(PathBuf),
}

/// A folder a person gives the jobs to read, besides those they work in: not one inside any of these, which a job on a
/// copy of it would not see.
pub fn given_read<'a>(
    folder: &Path,
    mut works: impl Iterator<Item = &'a PathBuf>,
    home: &Path,
    data: &Data,
) -> Result<PathBuf, Unfit> {
    let real = given(folder, home, data)?;
    if works.any(|work| real != *work && real.starts_with(work)) {
        return Err(Unfit::InWork(real));
    }
    Ok(real)
}

/// The folder a person gives the jobs to work in, when they may already read `reads`.
pub fn given_work(
    folder: &Path,
    reads: &[PathBuf],
    home: &Path,
    data: &Data,
) -> Result<PathBuf, Unfit> {
    let real = placed(folder, home, data)?;
    if let Some(found) = linked_from_the_start(&real, home) {
        return Err(Unfit::Starts(found));
    }
    // A repository is worked on through a copy: no job reaches what is in the folder itself.
    if !crate::wall::is_repository(&real)
        && project_of(&real, home).is_none()
        && let Some(found) = socket_in(&real)
    {
        return Err(Unfit::Socket(found));
    }
    match reads
        .iter()
        .find(|read| **read != real && read.starts_with(&real))
    {
        Some(inside) => Err(Unfit::InWork(inside.clone())),
        None => Ok(real),
    }
}

/// Whether the folder is still there as it was chosen: itself, and no link put in its place.
pub fn there(folder: &Path) -> bool {
    folder.is_dir() && folder.canonicalize().is_ok_and(|real| real == folder)
}

/// The read folders of `record` that are there and not given to the jobs, and why. It looks through each of them.
pub fn withheld(record: &Record, home: &Path, data: &Data) -> Vec<(PathBuf, NotShared)> {
    record
        .reads
        .iter()
        .filter(|folder| there(folder))
        .filter_map(
            |folder| match given_read(folder, record.works(), home, data) {
                Ok(real) if real == *folder => None,
                Err(Unfit::Socket(_)) => Some((folder.clone(), NotShared::Socket)),
                _ => Some((folder.clone(), NotShared::Rules)),
            },
        )
        .collect()
}

/// The folders of `record` as the computer reports them, with what [`withheld`] found of them.
pub fn shared(record: &Record, withheld: &[(PathBuf, NotShared)]) -> Vec<SharedFolder> {
    record
        .works()
        .map(|folder| (folder, true))
        .chain(record.reads.iter().map(|folder| (folder, false)))
        .map(|(path, work)| {
            let missing = !there(path);
            SharedFolder {
                path: path.display().to_string(),
                work,
                usual: *path == record.work,
                repository: !missing
                    && (crate::wall::is_repository(path) || record.project(path).is_some()),
                missing,
                not_shared: withheld
                    .iter()
                    .find(|(held, _)| !work && !missing && held == path)
                    .map(|(_, why)| *why),
            }
        })
        .collect()
}

/// The git project a folder is a part of, when it is not its root: the nearest folder above it that is one, never the
/// home or what holds it.
pub fn project_of(folder: &Path, home: &Path) -> Option<PathBuf> {
    if crate::wall::is_repository(folder) {
        return None;
    }
    folder
        .ancestors()
        .skip(1)
        .take_while(|above| !home.starts_with(above))
        .find(|above| crate::wall::is_repository(above))
        .map(Path::to_owned)
}

/// Whether a job may work in `folder` now, and with which project when it is a part of one: one its person shared for
/// that, still there as it was chosen, one that can be given, and still a part of the project they were told of.
pub fn may_work(
    record: &Record,
    folder: &Path,
    home: &Path,
    data: &Data,
) -> Option<Option<PathBuf>> {
    let shared = record.works().any(|work| work == folder)
        && there(folder)
        && placed(folder, home, data).is_ok_and(|real| real == folder);
    if !shared {
        return None;
    }
    match record.projects.get(folder) {
        // The folder is its own repository now, or was never part of one: as it is found.
        None => Some(None),
        Some(_) => record.project(folder).map(|project| Some(project.clone())),
    }
}

/// What a person is told of `folder` before they share it for jobs to work in, or why they cannot.
pub fn look(record: &Record, folder: &Path, home: &Path, data: &Data) -> Result<FolderLook, Unfit> {
    let real = given_work(folder, &record.reads, home, data)?;
    let project = project_of(&real, home);
    let repository = project.is_some() || crate::wall::is_repository(&real);
    let inside = record
        .works()
        .find(|work| **work != real && real.starts_with(work))
        .map(|work| work.display().to_string());
    Ok(FolderLook {
        path: real.display().to_string(),
        repository,
        project: project.map(|project| project.display().to_string()),
        inside,
        // A job on a repository sees a copy of its last commit: files that were not committed are not in it.
        keys: !repository && holds_keys(&real),
        programs: !repository && holds_programs(&real),
        network: on_network(&real),
    })
}

/// Whether programs its person runs are in the folder: in it when it is a `bin`, or in a `bin` of it. A job that
/// writes there changes what they run.
fn holds_programs(folder: &Path) -> bool {
    let bin = |folder: &Path| {
        folder.file_name().is_some_and(|name| name == "bin")
            && std::fs::read_dir(folder).is_ok_and(|entries| entries.flatten().any(|e| runs(&e)))
    };
    bin(folder) || bin(&folder.join("bin"))
}

#[cfg(unix)]
fn runs(entry: &std::fs::DirEntry) -> bool {
    use std::os::unix::fs::PermissionsExt;
    entry
        .metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}
#[cfg(not(unix))]
fn runs(_: &std::fs::DirEntry) -> bool {
    false
}

/// Whether keys or files of passwords are in the folder or in a folder right inside it: the ones whose name says so.
fn holds_keys(folder: &Path) -> bool {
    const MOST: usize = 5_000;
    let named = |name: &str, dir: bool| {
        let name = name.to_ascii_lowercase();
        if dir {
            return matches!(name.as_str(), ".ssh" | ".aws" | ".gnupg");
        }
        matches!(
            name.as_str(),
            "id_rsa" | "id_ed25519" | "id_ecdsa" | "id_dsa" | ".env" | ".netrc" | "credentials"
        ) || name.starts_with(".env.") && !name.ends_with(".example")
            || [".pem", ".key", ".p12", ".pfx", ".kdbx"]
                .iter()
                .any(|end| name.ends_with(end))
    };
    let mut seen = 0;
    let mut waiting = VecDeque::from([(folder.to_owned(), 0)]);
    while let Some((at, depth)) = waiting.pop_front() {
        let Ok(entries) = std::fs::read_dir(&at) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MOST {
                return false;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if named(&entry.file_name().to_string_lossy(), kind.is_dir()) {
                return true;
            }
            if kind.is_dir() && depth == 0 {
                waiting.push_back((entry.path(), 1));
            }
        }
    }
    false
}

/// Whether the folder is on a disk reached over the network, as the system says.
#[cfg(target_os = "macos")]
fn on_network(folder: &Path) -> bool {
    /// `MNT_LOCAL` of `sys/mount.h`.
    const LOCAL: u32 = 0x1000;
    rustix::fs::statfs(folder).is_ok_and(|disk| disk.f_flags & LOCAL == 0)
}

#[cfg(target_os = "linux")]
fn on_network(folder: &Path) -> bool {
    // NFS, SMB, CIFS and SMB2, as `linux/magic.h` numbers them.
    const NETWORK: [u64; 4] = [0x6969, 0x517B, 0xFF53_4D42, 0xFE53_4D42];
    rustix::fs::statfs(folder).is_ok_and(|disk| {
        // The type is signed on some systems: its low 32 bits are the number.
        #[allow(clippy::cast_sign_loss, clippy::unnecessary_cast)]
        let kind = disk.f_type as u64 & 0xFFFF_FFFF;
        NETWORK.contains(&kind)
    })
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn on_network(_: &Path) -> bool {
    false
}

/// The folder a person gives the jobs, with no link on the way to it. Never the home or what holds it, nor the runner's
/// own, nor a folder of the system, of programs or of their settings, nor one with something in it that the system
/// starts by itself or that a program outside listens on.
pub fn given(folder: &Path, home: &Path, data: &Data) -> Result<PathBuf, Unfit> {
    let real = placed(folder, home, data)?;
    if let Some(found) = linked_from_the_start(&real, home) {
        return Err(Unfit::Starts(found));
    }
    match socket_in(&real) {
        Some(found) => Err(Unfit::Socket(found)),
        None => Ok(real),
    }
}

/// [`given`] without looking inside: what a folder chosen before is held to, since a job writes in the one it works in.
pub fn placed(folder: &Path, home: &Path, data: &Data) -> Result<PathBuf, Unfit> {
    let real = folder
        .canonicalize()
        .ok()
        .filter(|real| real.is_dir())
        .ok_or_else(|| Unfit::Missing(folder.to_owned()))?;
    if home.starts_with(&real) {
        return Err(Unfit::Home);
    }
    if real.starts_with(&data.0) || data.0.starts_with(&real) {
        return Err(Unfit::Data(data.0.clone()));
    }
    if real
        .components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
    {
        return Err(Unfit::Git);
    }
    if system(&real, home) {
        return Err(Unfit::System(real));
    }
    Ok(real)
}

/// What the system and its services run or keep: nothing in these, and nothing that holds one, is given.
const SYSTEM: &[&str] = &[
    "/bin",
    "/sbin",
    "/usr",
    "/etc",
    "/lib",
    "/lib32",
    "/lib64",
    "/boot",
    "/nix",
    "/proc",
    "/sys",
    "/dev",
    "/run",
    "/var/run",
    "/var/spool",
    "/Library",
    "/System",
    "/Applications",
];
/// Where Homebrew keeps the programs a person runs: never given, nor what holds it, as `/opt`.
const BREW: &[&str] = &["/opt/homebrew", "/home/linuxbrew"];
/// Where other disks are mounted: one of them is a folder like any other, all of them at once are not.
const MOUNTS: &[&str] = &["/Volumes", "/media", "/mnt"];
/// Folders where programs keep the keys and the sign-ins of their person, by name, wherever they are.
const KEYS: &[&str] = &[
    ".ssh",
    ".gnupg",
    ".aws",
    ".config",
    ".kube",
    ".docker",
    ".azure",
    ".gcloud",
    ".password-store",
];
/// Folders of the home with programs and what starts with the session. Every folder whose name starts with a dot is one
/// too: there programs keep settings, keys and what they run.
const OF_HOME: &[&str] = &["Applications", "Library", "bin"];

fn system(real: &Path, home: &Path) -> bool {
    let full = |path: &str| {
        Path::new(path)
            .canonicalize()
            .unwrap_or_else(|_| PathBuf::from(path))
    };
    let keyed = real.components().any(|part| {
        let part = part.as_os_str();
        KEYS.iter().any(|kept| part.eq_ignore_ascii_case(kept))
    });
    let all_mounted = MOUNTS.iter().any(|mount| real == full(mount));
    let listed = SYSTEM.iter().chain(BREW).any(|kept| {
        let kept = full(kept);
        real.starts_with(&kept) || kept.starts_with(real)
    });
    // The temporary folder itself, where programs leave their sockets for one another: a folder inside it is a folder.
    let temporary = cfg!(unix) && full("/tmp").starts_with(real);
    let of_home = real
        .strip_prefix(home)
        .ok()
        .and_then(|inside| inside.components().next())
        .is_some_and(|first| {
            let first = first.as_os_str().to_string_lossy();
            first.starts_with('.') || OF_HOME.iter().any(|kept| first.eq_ignore_ascii_case(kept))
        });
    // Under folders that are not given, and yet a person's own files: the cloud drives of macOS, and the disks that
    // Linux desktops mount.
    let mounted = full("/run/media");
    let own = ["Library/CloudStorage", "Library/Mobile Documents"]
        .iter()
        .any(|place| real.starts_with(home.join(place)))
        || real.starts_with(&mounted) && real != mounted;
    keyed || all_mounted || !own && (listed || temporary || of_home)
}

/// The first thing in a folder that a program listens on: a socket or a pipe. The nearest are looked at first, and not
/// without end.
fn socket_in(folder: &Path) -> Option<PathBuf> {
    const MOST: usize = 50_000;
    let mut waiting = VecDeque::from([folder.to_owned()]);
    let mut seen = 0;
    while let Some(at) = waiting.pop_front() {
        let Ok(entries) = std::fs::read_dir(&at) else {
            continue;
        };
        for entry in entries.flatten() {
            seen += 1;
            if seen > MOST {
                return None;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                waiting.push_back(entry.path());
            } else if listens(kind) {
                return Some(entry.path());
            }
        }
    }
    None
}

#[cfg(unix)]
fn listens(kind: std::fs::FileType) -> bool {
    use std::os::unix::fs::FileTypeExt;
    kind.is_socket() || kind.is_fifo()
}

#[cfg(not(unix))]
fn listens(_: std::fs::FileType) -> bool {
    false
}

/// Something the system starts by itself that is, through a link, a file of this folder, as dotfiles are kept.
fn linked_from_the_start(folder: &Path, home: &Path) -> Option<PathBuf> {
    [
        ".config/systemd/user",
        ".config/autostart",
        "Library/LaunchAgents",
    ]
    .iter()
    .flat_map(|place| {
        let place = home.join(place);
        let inside = std::fs::read_dir(&place)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path());
        std::iter::once(place.clone()).chain(inside)
    })
    .find(|started| {
        started
            .canonicalize()
            .is_ok_and(|real| real.starts_with(folder))
    })
}

/// A new folder of the jobs' own in the home: `Vera`, or the first of `Vera-2`, `Vera-3` and so on that holds nothing.
pub fn new_work(home: &Path) -> io::Result<PathBuf> {
    for number in 1..1000 {
        let name = match number {
            1 => "Vera".to_owned(),
            _ => format!("Vera-{number}"),
        };
        let folder = home.join(name);
        match std::fs::create_dir(&folder) {
            Ok(()) => return folder.canonicalize(),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                // An empty one is as good as new; a link is somebody's, whatever it leads to.
                let empty = folder.symlink_metadata()?.is_dir()
                    && std::fs::read_dir(&folder)?.next().is_none();
                if empty {
                    return folder.canonicalize();
                }
            }
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::other("there is no free name for a new folder"))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn scratch() -> PathBuf {
        let folder = std::env::temp_dir().join(format!("vera-record-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        folder.canonicalize().unwrap()
    }

    #[test]
    fn the_home_and_the_runners_own_folder_are_never_given() {
        let root = scratch();
        let home = root.join("home");
        let data = Data(home.join("data"));
        std::fs::create_dir_all(data.0.join("people")).unwrap();
        std::fs::create_dir_all(home.join("lavori")).unwrap();
        assert_eq!(given(&home, &home, &data), Err(Unfit::Home));
        assert_eq!(given(&root, &home, &data), Err(Unfit::Home));
        assert!(matches!(
            given(&data.0.join("people"), &home, &data),
            Err(Unfit::Data(_))
        ));
        assert!(given(&home.join("none"), &home, &data).is_err());
        #[cfg(unix)]
        {
            let link = root.join("link");
            std::os::unix::fs::symlink(&home, &link).unwrap();
            assert_eq!(given(&link, &home, &data), Err(Unfit::Home));
        }
        assert_eq!(
            given(&home.join("lavori"), &home, &data).unwrap(),
            home.join("lavori")
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn folders_that_start_programs_or_open_sockets_are_never_given() {
        // Short: the address of a socket holds little, and the temporary folder of macOS is long.
        let root = PathBuf::from(format!(
            "/tmp/v{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::create_dir(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let home = root.join("home");
        let data = Data(root.join("data"));
        std::fs::create_dir_all(&data.0).unwrap();
        let folder = |path: &str| {
            let folder = home.join(path);
            std::fs::create_dir_all(&folder).unwrap();
            folder
        };
        for hidden in [
            ".config/systemd/user",
            ".ssh",
            ".local/bin",
            "bin",
            "Library/LaunchAgents",
        ] {
            let at = folder(hidden);
            assert!(
                matches!(given(&at, &home, &data), Err(Unfit::System(_))),
                "{hidden}"
            );
        }
        for system in ["/", "/etc", "/usr/share", "/dev", "/var/run", "/tmp"] {
            let refused = given(Path::new(system), &home, &data);
            assert!(
                matches!(refused, Err(Unfit::System(_) | Unfit::Home)),
                "{system}: {refused:?}"
            );
        }
        // Found there, however deep.
        let listened = folder("p/deep/er");
        let _socket = std::os::unix::net::UnixListener::bind(listened.join("s")).unwrap();
        assert!(matches!(
            given(&home.join("p"), &home, &data),
            Err(Unfit::Socket(_))
        ));
        // A repository of units is a folder like any other, until the system starts one of them.
        let units = folder("servizi/deploy/systemd/user");
        folder("servizi/autostart");
        assert_eq!(
            given(&home.join("servizi"), &home, &data),
            Ok(home.join("servizi"))
        );
        std::fs::write(units.join("sync.service"), "").unwrap();
        let started = folder(".config/systemd/user");
        std::os::unix::fs::symlink(units.join("sync.service"), started.join("sync.service"))
            .unwrap();
        assert!(matches!(
            given(&home.join("servizi"), &home, &data),
            Err(Unfit::Starts(_))
        ));

        // A repository is worked on through a copy, which no socket of it reaches; read, it is the folder itself.
        let project = folder("app/.git");
        std::fs::write(project.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        let _server = std::os::unix::net::UnixListener::bind(home.join("app/dev.sock")).unwrap();
        let app = home.join("app");
        assert_eq!(given_work(&app, &[], &home, &data), Ok(app.clone()));
        let work = folder("Vera");
        assert!(matches!(
            given_read(&app, [&work].into_iter(), &home, &data),
            Err(Unfit::Socket(_))
        ));

        // One that gained a socket since it was added is there, and said to be held back for it.
        let lists = folder("l");
        let record = Record {
            server: "https://vera.example.com".into(),
            name: "Portatile".into(),
            work,
            reads: vec![lists.clone()],
            more: Vec::new(),
            projects: BTreeMap::new(),
            service: "s".into(),
            model: None,
            models: None,
            omp: None,
            lingering: false,
        };
        assert_eq!(withheld(&record, &home, &data), []);
        let _late = std::os::unix::net::UnixListener::bind(lists.join("s")).unwrap();
        let held = withheld(&record, &home, &data);
        let told = &shared(&record, &held)[1];
        assert_eq!(
            (told.missing, told.not_shared),
            (false, Some(NotShared::Socket))
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    /// Where people of the two systems keep their work, and what is never given. The home is the person's, written
    /// as it is on each system.
    #[cfg(unix)]
    #[test]
    fn the_places_people_keep_their_work_are_accepted_and_those_of_the_system_are_not() {
        let refused = |home: &str, path: &str| {
            let path = match path.strip_prefix("~/") {
                Some(inside) => Path::new(home).join(inside),
                None => PathBuf::from(path),
            };
            // As `given` sees it: what of it is there, with no link on the way.
            let there = path.ancestors().find(|part| part.exists()).unwrap();
            let real = match there.canonicalize().unwrap() {
                start if !path.starts_with("/home") => {
                    start.join(path.strip_prefix(there).unwrap())
                }
                _ => path.clone(),
            };
            system(&real, Path::new(home))
        };
        let both = [
            "~/Vera",
            "~/Documents/Progetti",
            "~/Desktop/Lavoro",
            "~/Downloads/fatture",
            "~/Pictures/Foto",
            "~/Music/demo",
            "~/Projects/app",
            "~/Code/sito",
            "~/src/api",
            "~/Dropbox/Clienti",
            "~/OneDrive/Contabilità",
            "~/Nextcloud/Studio",
            "~/lavori/infra/systemd/user",
            "/srv/www/sito",
            "/var/www/sito",
            "/opt/progetti/app",
        ];
        // Keys by the name of their folder wherever it is, all the disks at once, and Homebrew with what holds it.
        for home in ["/Users/sara", "/home/sara"] {
            for path in [
                "~/Documents/attrezzi/.ssh",
                "/srv/www/sito/.aws/profili",
                "~/Code/sito/.config",
                "/Volumes",
                "/mnt",
                "/opt",
                "/opt/homebrew/etc",
            ] {
                assert!(refused(home, path), "{home}: {path} is given");
            }
        }
        let mac = [
            "~/Movies/montaggio",
            "~/Developer/app",
            "~/Library/CloudStorage/GoogleDrive-sara@example.com/My Drive/Clienti",
            "~/Library/CloudStorage/Dropbox/Studio",
            "~/Library/CloudStorage/OneDrive-Personal/Documenti",
            "~/Library/Mobile Documents/com~apple~CloudDocs/Lavoro",
            "/Volumes/Disco/Progetti",
            "/Users/Shared/Studio",
        ];
        let linux = [
            "~/Documenti/Progetti",
            "~/Scrivania/Lavoro",
            "/media/sara/Disco/Progetti",
            "/run/media/sara/Disco/Progetti",
            "/run/media/sara",
            "/mnt/nas/clienti",
            "/home/condivisa/studio",
        ];
        for (home, own) in [("/Users/sara", &mac[..]), ("/home/sara", &linux[..])] {
            for path in both.iter().chain(own) {
                assert!(!refused(home, path), "{home}: {path} is refused");
            }
        }
        let never = [
            "/etc",
            "/etc/nginx",
            "/usr/share",
            "/usr/local/bin",
            "/bin",
            "/boot",
            "/var/run",
            "/run",
            "/run/media",
            "/run/user/1000",
            "/proc/1",
            "/sys",
            "/dev/shm",
            "/Library/LaunchDaemons",
            "/System/Library",
            "/Applications/Vera.app",
            "/tmp",
            "~/.ssh",
            "~/.config/systemd/user",
            "~/.local/bin",
            "~/bin",
            "~/Applications",
            "~/Library",
            "~/Library/Keychains",
            "~/Library/LaunchAgents",
            "~/Library/Application Support/Firefox",
        ];
        for home in ["/Users/sara", "/home/sara"] {
            for path in never {
                assert!(refused(home, path), "{home}: {path} is accepted");
            }
        }
    }

    #[test]
    fn a_read_folder_inside_the_work_folder_is_refused_and_one_gone_is_reported_missing() {
        let root = scratch();
        let home = root.join("home");
        let data = Data(root.join("data"));
        let (work, lists) = (home.join("Vera"), home.join("Listini"));
        let inside = work.join("dentro");
        for folder in [&data.0, &inside, &lists] {
            std::fs::create_dir_all(folder).unwrap();
        }
        assert_eq!(
            given_read(&inside, [&work].into_iter(), &home, &data),
            Err(Unfit::InWork(inside.clone()))
        );
        assert_eq!(
            given_read(&lists, [&work].into_iter(), &home, &data),
            Ok(lists.clone())
        );
        assert_eq!(
            given_work(&work, std::slice::from_ref(&inside), &home, &data),
            Err(Unfit::InWork(inside.clone()))
        );
        let record = Record {
            server: "https://vera.example.com".into(),
            name: "Portatile".into(),
            work: work.clone(),
            reads: vec![lists.clone()],
            more: Vec::new(),
            projects: BTreeMap::new(),
            service: "s".into(),
            model: None,
            models: None,
            omp: None,
            lingering: false,
        };
        let missing = |record: &Record| -> Vec<bool> {
            let folders = shared(record, &[]);
            folders.iter().map(|folder| folder.missing).collect()
        };
        assert_eq!(missing(&record), [false, false]);
        std::fs::remove_dir(&lists).unwrap();
        assert_eq!(missing(&record), [false, true]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_job_works_only_where_the_person_shared_and_is_told_what_a_folder_holds() {
        let root = scratch();
        let home = root.join("home");
        let data = Data(root.join("data"));
        let folder = |path: &str| {
            let folder = home.join(path);
            std::fs::create_dir_all(&folder).unwrap();
            folder
        };
        std::fs::create_dir_all(&data.0).unwrap();
        let (work, app, notes) = (folder("Vera"), folder("app"), folder("Note"));
        folder("app/.git");
        std::fs::write(app.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(app.join(".env"), "KEY=invented").unwrap();
        folder("Note/chiavi");
        let mut record = Record {
            server: "https://vera.example.com".into(),
            name: "Portatile".into(),
            work: work.clone(),
            more: Vec::new(),
            projects: BTreeMap::new(),
            reads: Vec::new(),
            service: "s".into(),
            model: None,
            models: None,
            omp: None,
            lingering: false,
        };
        assert_eq!(may_work(&record, &work, &home, &data), Some(None));
        assert_eq!(
            may_work(&record, &app, &home, &data),
            None,
            "not shared yet"
        );
        // A project is worked on through a copy, which its untracked files are not in.
        let looked = look(&record, &app, &home, &data).unwrap();
        assert!(looked.repository && !looked.keys && looked.inside.is_none());
        std::fs::write(notes.join("chiavi/studio.pem"), "invented").unwrap();
        let looked = look(&record, &notes, &home, &data).unwrap();
        assert!(!looked.repository && looked.keys && !looked.network);
        let within = folder("Vera/preventivi");
        let looked = look(&record, &within, &home, &data).unwrap();
        assert_eq!(looked.inside, Some(work.display().to_string()));
        assert_eq!(look(&record, &home, &home, &data), Err(Unfit::Home));

        record.more.push(app.clone());
        assert_eq!(may_work(&record, &app, &home, &data), Some(None));
        // A part of the project is worked on through a copy of the whole of it, which is what the person is told.
        let pages = folder("app/pagine");
        let looked = look(&record, &pages, &home, &data).unwrap();
        assert!(looked.repository);
        assert_eq!(looked.project, Some(app.display().to_string()));
        record.more.push(pages.clone());
        record.agree(&pages, &home);
        assert_eq!(
            may_work(&record, &pages, &home, &data),
            Some(Some(app.clone()))
        );
        let mut other = record.clone();
        assert!(other.unshare(&[pages.display().to_string(), work.display().to_string()]));
        assert_eq!(may_work(&other, &pages, &home, &data), None);
        assert_eq!(
            may_work(&other, &work, &home, &data),
            Some(None),
            "the usual one stays"
        );
        // Gone, or no longer a project: what the person agreed to is not what would happen.
        std::fs::remove_file(app.join(".git/HEAD")).unwrap();
        assert_eq!(may_work(&record, &pages, &home, &data), None);
        std::fs::write(app.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        record.more.pop();
        assert_eq!(
            shared(&record, &[])
                .iter()
                .map(|f| (f.work, f.repository))
                .collect::<Vec<_>>(),
            [(true, false), (true, true)]
        );
        // Taken away, or no longer there: no job works in it.
        std::fs::remove_dir_all(&app).unwrap();
        assert_eq!(may_work(&record, &app, &home, &data), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_default_folder_is_new_and_never_one_with_something_in_it() {
        let home = scratch();
        let first = new_work(&home).unwrap();
        assert_eq!(first, home.join("Vera"));
        assert_eq!(new_work(&home).unwrap(), first);
        std::fs::write(first.join("mine.txt"), "mine").unwrap();
        assert_eq!(new_work(&home).unwrap(), home.join("Vera-2"));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn the_token_is_the_persons_alone_and_removal_keeps_what_is_not_the_runners() {
        let folder = scratch();
        let data = Data(folder.clone());
        assert_eq!(data.token().unwrap(), None);
        data.keep_token("secret").unwrap();
        assert_eq!(data.token().unwrap().as_deref(), Some("secret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let file = folder.join("token");
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
            assert!(data.token().is_err());
        }
        // A folder with something in it is not taken, and nothing of it is removed.
        std::fs::remove_file(folder.join("token")).unwrap();
        std::fs::create_dir(folder.join("bin")).unwrap();
        assert!(!data.claim().unwrap());
        data.clear().unwrap();
        assert!(folder.join("bin").exists());
        std::fs::remove_dir(folder.join("bin")).unwrap();

        assert!(data.claim().unwrap());
        assert!(data.claim().unwrap());
        data.keep_token("secret").unwrap();
        std::fs::create_dir_all(data.0.join("people/x")).unwrap();
        std::fs::write(data.0.join("theirs.txt"), "theirs").unwrap();
        data.clear().unwrap();
        let left: Vec<_> = std::fs::read_dir(&folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(left, ["theirs.txt"]);
        std::fs::remove_file(folder.join("theirs.txt")).unwrap();
        assert!(data.claim().unwrap());
        data.clear().unwrap();
        assert!(!folder.exists());
    }
}
