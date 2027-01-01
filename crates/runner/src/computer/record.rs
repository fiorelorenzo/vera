//! What a computer keeps of being one: where it is connected, what it may use and the token that proves it. All in the
//! data folder of the runner, which no job writes.

use serde::{Deserialize, Serialize};
use std::{
    io::{self, Write},
    path::{Path, PathBuf},
};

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
}

/// The folder a person gives the jobs, with no link on the way to it: never the home, nor one that holds it, nor the
/// runner's own.
pub fn given(folder: &Path, home: &Path, data: &Data) -> Result<PathBuf, Unfit> {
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
    Ok(real)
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
