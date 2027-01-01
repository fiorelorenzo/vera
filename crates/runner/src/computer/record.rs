//! What a computer keeps of being one: where it is connected, what it may use and the token that proves it. All in the
//! data folder of the runner, which no job writes.

use serde::{Deserialize, Serialize};
use std::{
    collections::VecDeque,
    io::{self, Write},
    path::{Path, PathBuf},
};
use vera_protocol::SharedFolder;

/// The name of the folder of the runner and of the default service.
#[cfg(target_os = "macos")]
const FOLDER: &str = "com.letsrebase.vera.runner";
#[cfg(not(target_os = "macos"))]
const FOLDER: &str = "vera-runner";

/// Says a folder is a runner's: [`Data::clear`] takes nothing from one without it.
const MARK: &str = "vera-runner.folder";
/// Everything the runner makes in its data folder: what [`Data::clear`] takes away, and nothing else.
const MADE: &[&str] = &[
    MARK,
    "token",
    "token.new",
    "computer.json",
    "computer.new",
    "missing.json",
    "probation.json",
    "probation.new",
    "update.json",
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
    /// Jobs work here, and write.
    pub work: PathBuf,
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

    /// The runner's own copy of itself: what its service runs.
    pub fn program(&self) -> PathBuf {
        self.0.join("bin").join("vera-runner")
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

    /// Written whole or not at all.
    pub fn keep(&self, record: &Record) -> io::Result<()> {
        let new = self.0.join("computer.new");
        std::fs::write(&new, serde_json::to_vec_pretty(record)?)?;
        std::fs::rename(new, self.0.join("computer.json"))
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
        let new = self.0.join("token.new");
        let _ = std::fs::remove_file(&new);
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options.open(&new)?.write_all(token.as_bytes())?;
        std::fs::rename(new, self.0.join("token"))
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
    /// Something in it a program outside listens on, or runs later by itself.
    #[error("{0} can start programs or talk to them")]
    Opens(PathBuf),
    #[error("{0} is inside the folder the agents work in, where they would not see it")]
    InWork(PathBuf),
}

/// A folder a person gives the jobs to read, besides `work`: not one inside it, which a job on a copy of it would not see.
pub fn given_read(folder: &Path, work: &Path, home: &Path, data: &Data) -> Result<PathBuf, Unfit> {
    let real = given(folder, home, data)?;
    if real != work && real.starts_with(work) {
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
    let real = given(folder, home, data)?;
    match reads
        .iter()
        .find(|read| **read != real && read.starts_with(&real))
    {
        Some(inside) => Err(Unfit::InWork(inside.clone())),
        None => Ok(real),
    }
}

/// Whether the folder is still there as it was chosen: itself, and no link put in its place.
fn there(folder: &Path) -> bool {
    folder.is_dir() && folder.canonicalize().is_ok_and(|real| real == folder)
}

/// The folders of `record` as the computer reports them.
pub fn shared(record: &Record) -> Vec<SharedFolder> {
    std::iter::once((&record.work, true))
        .chain(record.reads.iter().map(|folder| (folder, false)))
        .map(|(path, work)| SharedFolder {
            path: path.display().to_string(),
            work,
            missing: !there(path),
        })
        .collect()
}

/// The folder a person gives the jobs, with no link on the way to it. Never the home or what holds it, nor the runner's
/// own, nor a folder of the system, of programs or of their settings, nor one with something in it that a program
/// outside listens on or runs by itself.
pub fn given(folder: &Path, home: &Path, data: &Data) -> Result<PathBuf, Unfit> {
    let real = placed(folder, home, data)?;
    match opens(&real).or_else(|| linked_from_the_start(&real, home)) {
        Some(found) => Err(Unfit::Opens(found)),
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
/// Folders of the home with programs and what starts with the session. Every folder whose name starts with a dot is one
/// too: there programs keep settings, keys and what they run.
const OF_HOME: &[&str] = &["Applications", "Library", "bin"];

fn system(real: &Path, home: &Path) -> bool {
    let full = |path: &str| {
        Path::new(path)
            .canonicalize()
            .unwrap_or_else(|_| PathBuf::from(path))
    };
    let listed = SYSTEM.iter().any(|kept| {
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
    listed || temporary || of_home
}

/// The first thing in a folder that a program outside listens on, or that is run by itself once linked where the system
/// looks: a socket, a pipe, a folder of units or of login items. The nearest are looked at first, and not without end.
fn opens(folder: &Path) -> Option<PathBuf> {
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
                let name = entry.file_name();
                let units = (name == "user" || name == "system")
                    && at.file_name().is_some_and(|parent| parent == "systemd");
                if units
                    || ["LaunchAgents", "LaunchDaemons", "autostart"]
                        .iter()
                        .any(|kept| name == *kept)
                {
                    return Some(entry.path());
                }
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
            Err(Unfit::Opens(_))
        ));
        folder("q/Backup/LaunchAgents");
        assert!(matches!(
            given(&home.join("q"), &home, &data),
            Err(Unfit::Opens(_))
        ));
        folder("r/dotfiles/systemd/user");
        assert!(matches!(
            given(&home.join("r"), &home, &data),
            Err(Unfit::Opens(_))
        ));
        let plain = folder("lavori/systemd-notes/src");
        assert!(
            given(&home.join("lavori"), &home, &data).is_ok(),
            "{plain:?}"
        );
        std::fs::remove_dir_all(root).unwrap();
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
            given_read(&inside, &work, &home, &data),
            Err(Unfit::InWork(inside.clone()))
        );
        assert_eq!(given_read(&lists, &work, &home, &data), Ok(lists.clone()));
        assert_eq!(
            given_work(&work, std::slice::from_ref(&inside), &home, &data),
            Err(Unfit::InWork(inside.clone()))
        );
        let record = Record {
            server: "https://vera.example.com".into(),
            name: "Portatile".into(),
            work: work.clone(),
            reads: vec![lists.clone()],
            service: "s".into(),
            model: None,
            models: None,
            omp: None,
            lingering: false,
        };
        let missing = |record: &Record| -> Vec<bool> {
            shared(record).iter().map(|folder| folder.missing).collect()
        };
        assert_eq!(missing(&record), [false, false]);
        std::fs::remove_dir(&lists).unwrap();
        assert_eq!(missing(&record), [false, true]);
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
