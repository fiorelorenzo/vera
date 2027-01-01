//! A folder a job works in as it is. What of git was in it when a process started is written down beside what the job
//! writes, and compared after each command and write, at the end of each turn, and whenever the process ends, however
//! it ends: what appeared since is moved out of git's sight, and what may run later is listed.
//!
//! The job writes in the folder while the runner looks at it, so everything is reached from the folder itself, one name
//! at a time, and no link is followed. The folder is known by what it is on the disk: another one at its path is not
//! touched.

use super::git;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard, PoisonError},
    time::{SystemTime, UNIX_EPOCH},
};
use vera_omp::Later;

/// The names a moved git folder and its `HEAD` are given, before what makes them one of a kind.
const ASIDE: &str = ".git-made-by-job";
const HEAD_ASIDE: &str = "HEAD-made-by-job";
/// Marks the empty repository the runner puts at the root of a folder that has none.
const PLACEHOLDER: &str = "vera-placeholder";
/// A folder nested deeper than this is not looked through, and that is told.
const DEEPEST: usize = 256;

/// A file or folder, by what stays the same when it is moved.
pub(super) type Entry = (u64, u64);

/// What a file was, to tell later whether it changed: a time the job cannot set among it.
type Seen = (u64, i64, i64, u64);

#[cfg(unix)]
pub(super) fn entry(path: &Path) -> Option<Entry> {
    use std::os::unix::fs::MetadataExt;
    let found = path.symlink_metadata().ok()?;
    Some((found.dev(), found.ino()))
}
#[cfg(not(unix))]
pub(super) fn entry(_: &Path) -> Option<Entry> {
    None
}

/// The seconds since 1970, now.
pub(super) fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// Whether `folder` holds the empty repository of the runner as its `.git`. The mark is written before the `HEAD` that
/// makes it a repository and removed after it: look for the `HEAD` first.
pub(super) fn is_placeholder(folder: &Path) -> bool {
    folder.join(".git").join(PLACEHOLDER).is_file()
}

/// The empty repositories the runner put at the root of folders, with how many jobs each is shown to.
fn shown() -> MutexGuard<'static, BTreeMap<Entry, usize>> {
    static SHOWN: Mutex<BTreeMap<Entry, usize>> = Mutex::new(BTreeMap::new());
    SHOWN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// A folder worked in as it is, as it is kept on the disk.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct Folder {
    at: PathBuf,
    id: Entry,
    /// Whether what appears is moved aside: not without a wall, where each command was allowed by the person.
    act: bool,
    /// The git folders and files that were there, and the folders that could not be read.
    known: BTreeSet<Entry>,
    put: Option<Entry>,
    /// What the person's git reads or runs from inside the folder, there or not.
    watched: Vec<PathBuf>,
    /// The files that run later, as they were last told.
    later: BTreeMap<PathBuf, Seen>,
}

/// What one look through a folder found.
#[derive(Debug, Default)]
pub(super) struct Look {
    /// Every `.git` and every repository without the name.
    pub gits: Vec<PathBuf>,
    entries: BTreeSet<Entry>,
    later: BTreeMap<PathBuf, Seen>,
    /// What appeared and was moved out of git's sight.
    pub moved: Vec<Later>,
    /// The folder at the path is no longer the one that was given.
    pub gone: bool,
    /// What could not be moved or looked at: the job is not to go on.
    pub lost: Vec<String>,
}

impl Folder {
    /// The folder at `at` as it is now. `act` when a wall holds the job.
    pub(super) fn start(at: &Path, act: bool) -> (Self, Look) {
        let mut folder = Self {
            at: at.to_owned(),
            id: entry(at).unwrap_or_default(),
            act: false,
            known: BTreeSet::new(),
            put: None,
            watched: Vec::new(),
            later: BTreeMap::new(),
        };
        let mut look = folder.look(true);
        folder.act = act;
        folder.known = std::mem::take(&mut look.entries);
        folder.later = std::mem::take(&mut look.later);
        // Left by a runner that was stopped: it is this job's to take away.
        if act && is_placeholder(at) {
            let root = entry(&at.join(".git"));
            if let Some(put) = root {
                *shown().entry(put).or_default() += 1;
                folder.put = Some(put);
            }
        }
        (folder, look)
    }

    /// Adds what the person's git takes from inside the folder, named from it.
    pub(super) fn watch(&mut self, watched: Vec<PathBuf>) {
        if watched.is_empty() {
            return;
        }
        self.watched = watched;
        self.later = self.look(true).later;
    }

    /// What is in the folder and not to be written: the git folders, and what git takes from the folder.
    pub(super) fn kept(&self, gits: Vec<PathBuf>) -> Vec<PathBuf> {
        let mut kept = gits;
        kept.extend(
            self.watched
                .iter()
                .map(|w| self.at.join(w))
                .filter(|w| w.symlink_metadata().is_ok()),
        );
        if self.put.is_some() {
            kept.push(self.at.join(".git"));
        }
        kept.sort_unstable();
        kept.dedup();
        kept
    }

    /// Takes note of what is held besides what was there at the start.
    pub(super) fn holds(&mut self, kept: &[PathBuf]) {
        self.known.extend(kept.iter().filter_map(|p| entry(p)));
    }

    /// Puts an empty repository at the root of a folder that has no `.git`, so that git stops there.
    pub(super) fn put_placeholder(&mut self) -> io::Result<()> {
        let git = self.at.join(".git");
        let mut shown = shown();
        if git.symlink_metadata().is_err() {
            std::fs::create_dir(&git)?;
            std::fs::write(git.join(PLACEHOLDER), "")?;
            for within in ["objects", "refs"] {
                std::fs::create_dir(git.join(within))?;
            }
            std::fs::write(git.join("HEAD"), "ref: refs/heads/main\n")?;
            if let Some(put) = entry(&git) {
                shown.insert(put, 1);
                self.put = Some(put);
            }
        } else if self.put.is_none()
            && let Some(put) = entry(&git)
            && let Some(jobs) = shown.get_mut(&put)
        {
            // Put there for another job in this folder.
            *jobs += 1;
            self.put = Some(put);
        }
        self.known.extend(self.put);
        Ok(())
    }

    /// Takes the empty repository away, if it is still that one and nobody made anything of it.
    pub(super) fn end(&mut self) {
        let Some(put) = self.put.take() else {
            return;
        };
        let mut shown = shown();
        if let Some(jobs) = shown.get_mut(&put) {
            *jobs = jobs.saturating_sub(1);
            // Another job in the same folder may still be behind a wall that shows it.
            if *jobs > 0 {
                return;
            }
        }
        shown.remove(&put);
        let git = self.at.join(".git");
        if entry(&self.at) != Some(self.id) || entry(&git) != Some(put) {
            return;
        }
        let empty = |path: PathBuf| {
            std::fs::read_dir(path).is_ok_and(|mut entries| entries.next().is_none())
        };
        let untouched = std::fs::read_dir(&git).is_ok_and(|entries| entries.count() == 4)
            && empty(git.join("objects"))
            && empty(git.join("refs"));
        if untouched {
            let _ = std::fs::remove_file(git.join("HEAD"));
            let _ = std::fs::remove_file(git.join(PLACEHOLDER));
            for within in ["objects", "refs", ""] {
                let _ = std::fs::remove_dir(git.join(within));
            }
        } else {
            // Somebody made something of it: it is theirs.
            let _ = std::fs::remove_file(git.join(PLACEHOLDER));
        }
    }

    /// What appeared since the start, moved aside, and the files that run later which changed since they were last told.
    pub(super) fn compare(&mut self) -> (Vec<Later>, Look) {
        let mut look = self.look(false);
        // Without a wall nothing is moved, and what appeared is told once.
        if !self.act {
            self.known.extend(&look.entries);
        }
        let after = std::mem::take(&mut look.later);
        // Another folder at the path says nothing about this one.
        if entry(&self.at) != Some(self.id) {
            return (Vec::new(), look);
        }
        let changed = |path: &Path, at: u64| Later {
            path: path.display().to_string(),
            at,
            aside: None,
        };
        let mut all: Vec<_> = after
            .iter()
            .filter(|(path, seen)| self.later.get(*path) != Some(seen))
            // The time of the last change of the file itself, which the job cannot set.
            .map(|(path, seen)| {
                let at = u64::try_from(seen.2 / 1_000_000_000).unwrap_or_default();
                changed(path, at)
            })
            .collect();
        all.extend(
            self.later
                .keys()
                .filter(|p| !after.contains_key(*p))
                .map(|p| changed(p, now())),
        );
        self.later = after;
        all.append(&mut look.moved);
        (all, look)
    }

    /// Looks through the folder. The first time takes note of what is there; after that, what is new is moved aside
    /// when a wall holds the job, and listed in any case.
    #[cfg(unix)]
    pub(super) fn look(&self, first: bool) -> Look {
        unix::look(self, first)
    }
    #[cfg(not(unix))]
    pub(super) fn look(&self, _: bool) -> Look {
        Look::default()
    }
}

/// What a file or folder is on the disk, from what was found of it.
#[cfg(unix)]
pub(super) fn of(found: &std::fs::Metadata) -> Entry {
    use std::os::unix::fs::MetadataExt;
    (found.dev(), found.ino())
}
#[cfg(not(unix))]
pub(super) fn of(_: &std::fs::Metadata) -> Entry {
    (0, 0)
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        let folder = std::env::temp_dir().join(format!("vera-place-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        folder.canonicalize().unwrap()
    }

    #[test]
    fn what_appears_is_moved_without_following_links() {
        let root = folder();
        let (at, elsewhere) = (root.join("at"), root.join("elsewhere"));
        std::fs::create_dir_all(at.join("kept/.git")).unwrap();
        std::fs::create_dir_all(elsewhere.join(".git")).unwrap();
        let (watched, _) = Folder::start(&at, true);
        std::fs::create_dir_all(at.join("new/.git")).unwrap();
        std::os::unix::fs::symlink(&elsewhere, at.join("link")).unwrap();
        let look = watched.look(false);
        assert!(look.lost.is_empty(), "{:?}", look.lost);
        assert_eq!(look.moved.len(), 1);
        assert_eq!(look.moved[0].path, "new/.git");
        let aside = look.moved[0].aside.as_deref().unwrap();
        assert!(at.join("new").join(aside).is_dir() && !at.join("new/.git").exists());
        assert!(at.join("kept/.git").is_dir() && elsewhere.join(".git").is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn the_empty_repository_of_the_runner_goes_when_nobody_made_anything_of_it() {
        let at = folder();
        let (mut first, _) = Folder::start(&at, true);
        first.put_placeholder().unwrap();
        // Another job in the folder, while the first one has it.
        assert!(is_placeholder(&at) && !git::is_repository(&at));
        let (mut second, _) = Folder::start(&at, true);
        second.put_placeholder().unwrap();
        first.end();
        assert!(at.join(".git/HEAD").is_file());
        second.end();
        assert!(!at.join(".git").exists());
        std::fs::remove_dir_all(&at).unwrap();
    }

    #[test]
    fn another_folder_at_the_path_is_not_touched() {
        let root = folder();
        let (at, person) = (root.join("middle/at"), root.join("person"));
        std::fs::create_dir_all(&at).unwrap();
        std::fs::create_dir_all(person.join("at/repository/.git")).unwrap();
        let (mut watched, _) = Folder::start(&at, true);
        // A job on the folder above puts a link where the middle one was.
        std::fs::rename(root.join("middle"), root.join("away")).unwrap();
        std::os::unix::fs::symlink(&person, root.join("middle")).unwrap();
        let (later, look) = watched.compare();
        assert!(
            later.is_empty() && look.gone && look.lost.len() == 1,
            "{look:?}"
        );
        assert!(person.join("at/repository/.git").is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }
}

#[cfg(unix)]
mod unix {
    use super::{ASIDE, DEEPEST, Folder, HEAD_ASIDE, Later, Look, Path, PathBuf, Seen, git, shown};
    use rustix::{
        fd::OwnedFd,
        fs::{AtFlags, Dir, FileType, Mode, OFlags, Stat, fchmod, fstat, open, openat, statat},
        io::Errno,
    };
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};

    const FOLDER: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);

    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    fn id(stat: &Stat) -> super::Entry {
        (stat.st_dev as u64, u64::from(stat.st_ino))
    }

    #[allow(clippy::unnecessary_cast, clippy::useless_conversion)]
    fn seen(stat: &Stat) -> Seen {
        (
            stat.st_size as u64,
            stat.st_mtime_nsec as i64,
            stat.st_ctime as i64 * 1_000_000_000 + stat.st_ctime_nsec as i64,
            u64::from(stat.st_ino),
        )
    }

    fn kind(stat: &Stat) -> FileType {
        FileType::from_raw_mode(stat.st_mode)
    }

    /// Gives back to the owner what a job took of a folder's permissions.
    fn widen(dir: &OwnedFd) -> Result<(), Errno> {
        let mode = Mode::from_raw_mode(fstat(dir)?.st_mode) | Mode::RWXU;
        fchmod(dir, mode)
    }

    /// The same for a folder that cannot be opened, without following a link put there meanwhile.
    fn widen_below(at: &OwnedFd, name: &OsStr) -> Result<(), Errno> {
        let mode =
            Mode::from_raw_mode(statat(at, name, AtFlags::SYMLINK_NOFOLLOW)?.st_mode) | Mode::RWXU;
        #[cfg(target_os = "linux")]
        {
            use rustix::fd::AsRawFd;
            use std::os::unix::fs::PermissionsExt;
            let held = openat(
                at,
                name,
                OFlags::PATH | OFlags::NOFOLLOW | OFlags::DIRECTORY | OFlags::CLOEXEC,
                Mode::empty(),
            )?;
            let permissions = std::fs::Permissions::from_mode(mode.as_raw_mode());
            std::fs::set_permissions(format!("/proc/self/fd/{}", held.as_raw_fd()), permissions)
                .map_err(|_| Errno::PERM)
        }
        #[cfg(not(target_os = "linux"))]
        rustix::fs::chmodat(at, name, mode, AtFlags::SYMLINK_NOFOLLOW)
    }

    /// Does `what`, and once more after giving the folder back its permissions when they stood in the way.
    fn despite<T>(
        dir: &OwnedFd,
        act: bool,
        what: impl Fn() -> Result<T, Errno>,
    ) -> Result<T, Errno> {
        match what() {
            Err(Errno::ACCESS | Errno::PERM) if act && widen(dir).is_ok() => what(),
            done => done,
        }
    }

    fn later(found: &Stat, path: String, aside: Option<String>) -> Later {
        Later {
            path,
            at: u64::try_from(found.st_ctime).unwrap_or_default(),
            aside,
        }
    }

    fn below(root: &OwnedFd, path: &Path, act: bool) -> Result<OwnedFd, Errno> {
        let mut dir = openat(root, ".", FOLDER, Mode::empty())?;
        for name in path {
            let next = match openat(&dir, name, FOLDER, Mode::empty()) {
                Err(Errno::ACCESS) if act => {
                    // The folder itself, or the one above that no longer lets anything through.
                    let _ = widen(&dir);
                    let _ = widen_below(&dir, name);
                    openat(&dir, name, FOLDER, Mode::empty())
                }
                opened => opened,
            };
            dir = next?;
        }
        Ok(dir)
    }

    /// Whether git takes the folder for a repository, whatever its name.
    fn repository(dir: &OwnedFd) -> bool {
        let there = |name| statat(dir, name, AtFlags::empty());
        let folder = |name| there(name).is_ok_and(|s| kind(&s) == FileType::Directory);
        statat(dir, "HEAD", AtFlags::SYMLINK_NOFOLLOW)
            .is_ok_and(|s| kind(&s) != FileType::Directory)
            && (there("commondir").is_ok() || (folder("objects") && folder("refs")))
    }

    /// Renames `name` to a free name that starts with `to`.
    fn rename(dir: &OwnedFd, name: &OsStr, to: &str, act: bool) -> Result<String, Errno> {
        let to = format!("{to}-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        despite(dir, act, || {
            rustix::fs::renameat(dir, name, dir, to.as_str())
        })?;
        Ok(to)
    }

    pub(super) fn look(folder: &Folder, first: bool) -> Look {
        let mut look = Look::default();
        let act = folder.act && !first;
        let said = |path: &Path, why: &str| {
            let at = folder.at.join(path);
            format!("{}: {why}", at.display())
        };
        let root = match open(&folder.at, FOLDER, Mode::empty()) {
            Ok(root) if fstat(&root).is_ok_and(|s| id(&s) == folder.id) => root,
            _ => {
                look.gone = true;
                look.lost.push(said(
                    Path::new(""),
                    "it is not the folder the job was given any more, and nothing in it was touched",
                ));
                return look;
            }
        };
        let placeholders: Vec<_> = shown().keys().copied().collect();
        let new =
            |entry| !first && !folder.known.contains(&entry) && !placeholders.contains(&entry);
        let mut open = vec![(PathBuf::new(), folder.id)];
        while let Some((path, held)) = open.pop() {
            // A folder closed already when the job started, as some of a person are, is left as it is.
            let closed = folder.known.contains(&held);
            let dir = match below(&root, &path, act && !closed) {
                Ok(dir) => dir,
                Err(Errno::NOENT | Errno::NOTDIR | Errno::LOOP) => continue,
                Err(error) => {
                    if first {
                        look.entries.insert(held);
                    } else if !closed {
                        look.lost.push(said(&path, &error.to_string()));
                    }
                    continue;
                }
            };
            // A repository by what is in it, the folder itself included.
            if repository(&dir) {
                look.gits.push(folder.at.join(&path));
                let Ok(found) = fstat(&dir) else { continue };
                look.entries.insert(id(&found));
                // One that was there is held whole.
                if !new(id(&found)) {
                    continue;
                }
                let name = if path.as_os_str().is_empty() {
                    ".".to_owned()
                } else {
                    path.display().to_string()
                };
                if act {
                    match rename(&dir, OsStr::new("HEAD"), HEAD_ASIDE, act) {
                        Ok(to) => look.moved.push(later(&found, name, Some(to))),
                        Err(error) => look.lost.push(said(&path, &error.to_string())),
                    }
                } else {
                    look.moved.push(later(&found, name, None));
                }
            }
            let listed = despite(&dir, act, || {
                Dir::read_from(&dir)?
                    .map(|entry| entry.map(|e| e.file_name().to_bytes().to_vec()))
                    .collect::<Result<Vec<_>, _>>()
            });
            let names = match listed {
                Ok(names) => names,
                Err(error) => {
                    look.lost.push(said(&path, &error.to_string()));
                    continue;
                }
            };
            for name in names {
                if matches!(name.as_slice(), b"." | b"..") {
                    continue;
                }
                let name = OsStr::from_bytes(&name);
                let at = path.join(name);
                let found =
                    match despite(&dir, act, || statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)) {
                        Ok(found) => found,
                        Err(Errno::NOENT) => continue,
                        Err(error) => {
                            look.lost.push(said(&at, &error.to_string()));
                            continue;
                        }
                    };
                let entry = id(&found);
                let folder_there = kind(&found) == FileType::Directory;
                if name.eq_ignore_ascii_case(".git") {
                    look.gits.push(folder.at.join(&at));
                    look.entries.insert(entry);
                    if !new(entry) {
                        continue;
                    }
                    if !act {
                        look.moved
                            .push(later(&found, at.display().to_string(), None));
                        continue;
                    }
                    // Its `HEAD` too, so that nobody who goes in finds a repository there.
                    if folder_there && let Ok(inside) = below(&root, &at, act) {
                        let _ = rename(&inside, OsStr::new("HEAD"), HEAD_ASIDE, act);
                    }
                    match rename(&dir, name, ASIDE, act) {
                        Ok(to) => {
                            look.moved
                                .push(later(&found, at.display().to_string(), Some(to)))
                        }
                        Err(error) => look.lost.push(said(&at, &error.to_string())),
                    }
                } else if folder_there {
                    if at.components().count() > DEEPEST {
                        look.lost.push(said(&at, "it is too deep to look through"));
                    } else {
                        open.push((at, entry));
                    }
                } else {
                    let link = kind(&found) == FileType::Symlink;
                    if folder.watched.iter().any(|w| at.starts_with(w))
                        || (!at.iter().any(|part| part == "node_modules")
                            && (git::runs_later(&at)
                                || (link && git::runs_later(&at.join("within")))))
                    {
                        look.later.insert(at, seen(&found));
                    }
                }
            }
        }
        look.gits.sort_unstable();
        look
    }
}
