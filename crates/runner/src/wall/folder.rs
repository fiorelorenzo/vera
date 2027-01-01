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
use vera_omp::{Later, Unchecked, Why};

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
    pub lost: Vec<Unchecked>,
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
        let mut look = folder.look(true, None);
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
        self.later = self.look(true, None).later;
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
        let mut shown = shown();
        #[cfg(unix)]
        if let Some(put) = unix::put_placeholder(self)? {
            shown.insert(put, 1);
            self.put = Some(put);
        } else if self.put.is_none()
            && let Some(put) = entry(&self.at.join(".git"))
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
        #[cfg(unix)]
        unix::remove_placeholder(self, put);
    }

    /// What appeared since the start, moved aside, and the files that run later which changed since they were last told.
    ///
    /// `alive` is the last time the job is known to have run, when the folder is looked at long after: what is newer
    /// than that is not the job's, and is listed and left as it is.
    pub(super) fn compare(&mut self, alive: Option<u64>) -> (Vec<Later>, Look) {
        let mut look = self.look(false, alive);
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
    pub(super) fn look(&self, first: bool, alive: Option<u64>) -> Look {
        unix::look(self, first, alive)
    }
    #[cfg(not(unix))]
    pub(super) fn look(&self, _: bool, _: Option<u64>) -> Look {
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
        let look = watched.look(false, None);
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

    /// Our rule against git's own, on folders made to look half like a repository: by hand, and by the hundred from a
    /// seed. Where the two differ, ours is the one that says "repository".
    #[test]
    fn a_half_made_empty_repository_of_the_runner_is_finished_or_taken_away() {
        // Killed between the folder and its mark, and between the mark and the `HEAD`.
        for marked in [false, true] {
            let at = folder();
            std::fs::create_dir(at.join(".git")).unwrap();
            if marked {
                std::fs::write(at.join(".git").join(PLACEHOLDER), "").unwrap();
                std::fs::write(at.join(".git/HEAD"), "").unwrap();
            }
            let (mut there, _) = Folder::start(&at, true);
            there.put_placeholder().unwrap();
            assert_eq!(
                std::fs::read_to_string(at.join(".git/HEAD")).unwrap(),
                "ref: refs/heads/main\n"
            );
            there.end();
            assert!(!at.join(".git").exists(), "marked: {marked}");
            std::fs::remove_dir_all(at).unwrap();
        }
    }

    #[test]
    fn a_repository_is_what_git_takes_for_one() {
        use rustix::fs::{Mode, OFlags, open};
        use std::os::unix::fs::{PermissionsExt, symlink};
        let root = folder();
        let (dir, plain, run, closed) = (0, 0o644, 0o755, 0o600);
        // What `HEAD` holds, and the mode of `objects` and `refs`: 0 for a folder.
        let mut cases: Vec<(String, Option<&str>, u32, u32)> = Vec::new();
        let mut case = |name: &str, head, objects, refs| {
            cases.push((name.to_owned(), head, objects, refs));
        };
        let named = Some("ref: refs/heads/main\n");
        case("folders", named, dir, dir);
        case("executable-files", named, run, run);
        case("plain-files", named, plain, plain);
        case("one-plain", named, run, plain);
        case("closed-folder", named, closed, dir);
        case("no-space", Some("ref:refs/x"), dir, dir);
        case(
            "object",
            Some("0123456789012345678901234567890123456789\n"),
            dir,
            dir,
        );
        case("short-object", Some("0123456789\n"), dir, dir);
        case("other-ref", Some("ref: heads/main\n"), dir, dir);
        case("words", Some("hello\n"), dir, dir);
        case("empty", Some(""), dir, dir);
        case("link-to-refs", None, dir, dir);
        case("link-elsewhere", None, dir, dir);
        let make = |at: &Path, mode: u32| {
            if mode == dir || mode == closed {
                std::fs::create_dir(at).unwrap();
            } else {
                std::fs::write(at, "").unwrap();
            }
            if mode != dir {
                std::fs::set_permissions(at, std::fs::Permissions::from_mode(mode)).unwrap();
            }
        };
        let mut names = Vec::new();
        for (name, head, objects, refs) in cases {
            let at = root.join(&name);
            std::fs::create_dir(&at).unwrap();
            match head {
                Some(head) => std::fs::write(at.join("HEAD"), head).unwrap(),
                None if name == "link-to-refs" => {
                    symlink("refs/heads/main", at.join("HEAD")).unwrap()
                }
                None => symlink("objects", at.join("HEAD")).unwrap(),
            }
            make(&at.join("objects"), objects);
            make(&at.join("refs"), refs);
            names.push(name);
        }
        // git reads the file as one text that ends at a NUL, and all of it however long.
        let long = format!("{}../folders\n", "./".repeat(2100));
        for (name, common) in [
            ("borrows-past-a-nul", "../folders\0"),
            ("borrows-from-afar", long.as_str()),
            ("borrows", "../folders\n"),
            ("borrows-nothing", "../words-nowhere\n"),
            ("borrows-files", "../executable-files"),
        ] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("HEAD"), "ref: refs/heads/main\n").unwrap();
            std::fs::write(root.join(name).join("commondir"), common).unwrap();
            names.push(name.to_owned());
        }
        // A repository for the generated ones to borrow from.
        let base = root.join("base");
        std::fs::create_dir_all(base.join("objects")).unwrap();
        std::fs::create_dir_all(base.join("refs")).unwrap();
        std::fs::write(base.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        names.extend(generated(&root, 400));
        let mut agreed = Vec::new();
        for name in &names {
            let at = root.join(name);
            let git = std::process::Command::new(git::GIT)
                .args(["-c", "safe.bareRepository=all", "rev-parse", "--git-dir"])
                .current_dir(&at)
                .env("GIT_CEILING_DIRECTORIES", &root)
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .output()
                .unwrap();
            let theirs = git.status.success();
            let opened = open(&at, OFlags::RDONLY | OFlags::DIRECTORY, Mode::empty()).unwrap();
            agreed.push((name.as_str(), theirs, unix::repository(&opened)));
        }
        let missed: Vec<_> = agreed
            .iter()
            .filter(|(_, theirs, ours)| *theirs && !ours)
            .collect();
        assert!(missed.is_empty(), "(name, git, ours): {missed:?}");
        // Both answers are tried, many times, and the rule does not say "repository" to everything.
        let both = |yes: bool| {
            agreed
                .iter()
                .filter(|(_, theirs, ours)| *theirs == yes && *ours == yes)
                .count()
        };
        assert!(
            both(true) > 40 && both(false) > 40,
            "{} {}",
            both(true),
            both(false)
        );
        assert!(
            agreed
                .iter()
                .any(|(n, theirs, _)| *n == "executable-files" && *theirs)
        );
        assert!(
            agreed
                .iter()
                .any(|(n, theirs, _)| *n == "plain-files" && !*theirs)
        );
        // So that all of it can be removed.
        for entry in std::fs::read_dir(&root).unwrap().flatten() {
            for within in ["objects", "refs"] {
                let closed = entry.path().join(within);
                let _ = std::fs::set_permissions(closed, std::fs::Permissions::from_mode(0o755));
            }
        }
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// Folders with `HEAD`, `commondir`, `objects` and `refs` made or left out in many ways: odd bytes, lengths round
    /// each limit of git and of ours, links and modes. The same ones every time.
    fn generated(root: &Path, many: usize) -> Vec<String> {
        use std::os::unix::{
            ffi::OsStrExt,
            fs::{PermissionsExt, symlink},
        };
        let mut seed = 0x5EED_u64;
        let mut below = move |n: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            usize::try_from(seed % n as u64).unwrap()
        };
        let link = |to: &[u8], at: &Path| symlink(std::ffi::OsStr::from_bytes(to), at).unwrap();
        let mode = |at: &Path, mode| {
            std::fs::set_permissions(at, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        let mut names = Vec::new();
        for one in 0..many {
            let name = format!("made-{one}");
            let at = root.join(&name);
            std::fs::create_dir(&at).unwrap();

            let head = at.join("HEAD");
            match below(12) {
                0 => {}
                1 => std::fs::create_dir(&head).unwrap(),
                2 => {
                    let to = [
                        "refs/heads/x",
                        "refs/",
                        "refs",
                        "objects",
                        "/etc/hosts",
                        "./refs/x",
                    ];
                    link(to[below(to.len())].as_bytes(), &head);
                }
                _ => {
                    let odd_lead = ["ref:", "ref:\t", "ref:\n ", "ref:\0", " ref: ", "REF: ", ""];
                    let lead = if below(2) == 0 {
                        odd_lead[below(odd_lead.len())]
                    } else {
                        "ref: "
                    };
                    let mut content = lead.as_bytes().to_vec();
                    // Space up to where git stops reading.
                    if below(6) == 0 {
                        let space = [200, 245, 250, 251, 256, 300, 5000][below(7)];
                        content.resize(content.len() + space, b' ');
                    }
                    match below(8) {
                        0 => content
                            .extend(std::iter::repeat_n(b'a', [39, 40, 41, 63, 64][below(5)])),
                        1 => content.extend(b"heads/main"),
                        2 => content.extend(b"garbage"),
                        _ => content.extend(b"refs/heads/main"),
                    }
                    if below(5) == 0 {
                        let odd = [0, b'\n', b'\r', 0xff, b' '][below(5)];
                        content.insert(below(content.len() + 1), odd);
                    }
                    std::fs::write(&head, content).unwrap();
                }
            }

            let commondir = at.join("commondir");
            match below(10) {
                0..=3 => {}
                4 => std::fs::create_dir(&commondir).unwrap(),
                5 => link(
                    [&b"../base/HEAD"[..], b"nowhere", b"HEAD"][below(3)],
                    &commondir,
                ),
                _ => {
                    let lengths = [0, 1, 100, 120, 127, 500, 511, 2040, 2047, 2048, 4000];
                    let mut content = b"./".repeat(if below(2) == 0 {
                        0
                    } else {
                        lengths[below(lengths.len())]
                    });
                    let to = [
                        "../base",
                        "../plain-files",
                        "../executable-files",
                        "../nowhere",
                        "HEAD/../../base",
                        "../base/HEAD/..",
                        ".",
                        "",
                    ];
                    content.extend(to[below(to.len())].as_bytes());
                    let end = ["", "", "\n", "\r\n", "\0", "\0junk", "\n\0", "/", " "];
                    content.extend(end[below(end.len())].as_bytes());
                    std::fs::write(&commondir, content).unwrap();
                }
            }

            for within in ["objects", "refs"] {
                let within = at.join(within);
                match below(12) {
                    0 => {}
                    1 => {
                        std::fs::write(&within, "").unwrap();
                        mode(&within, [0o644, 0o755, 0o111, 0o000][below(4)]);
                    }
                    2 => {
                        let to = ["../base/objects", "../base/HEAD", "nowhere", "HEAD"];
                        link(to[below(to.len())].as_bytes(), &within);
                    }
                    3 => {
                        std::fs::create_dir(&within).unwrap();
                        mode(&within, [0o600, 0o000, 0o111][below(3)]);
                    }
                    _ => std::fs::create_dir(&within).unwrap(),
                }
            }
            names.push(name);
        }
        names
    }

    #[test]
    fn what_is_newer_than_the_job_is_listed_and_left() {
        let at = folder();
        let (mut watched, _) = Folder::start(&at, true);
        std::fs::create_dir_all(at.join("cloned/.git")).unwrap();
        // The job was last alive before that was made.
        let (later, look) = watched.compare(Some(now() - 60));
        assert!(look.lost.is_empty(), "{:?}", look.lost);
        assert!(at.join("cloned/.git").is_dir());
        assert_eq!(later.len(), 1, "{later:?}");
        assert_eq!(
            (later[0].path.as_str(), later[0].aside.as_deref()),
            ("cloned/.git", None)
        );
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
        let (later, look) = watched.compare(None);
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
    use super::{
        ASIDE, DEEPEST, Entry, Folder, HEAD_ASIDE, Later, Look, PLACEHOLDER, Path, PathBuf, Seen,
        Unchecked, Why, git, io, shown,
    };
    use rustix::{
        fd::OwnedFd,
        fs::{
            Access, AtFlags, Dir, FileType, Mode, OFlags, Stat, accessat, fchmod, fstat, mkdirat,
            open, openat, statat, unlinkat,
        },
        io::Errno,
    };
    use std::{
        ffi::OsStr,
        io::{Read, Write},
        os::unix::ffi::OsStrExt,
    };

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

    /// The start of a plain file, not waiting for anybody to write in it.
    fn text(dir: &OwnedFd, name: &str) -> Option<Vec<u8>> {
        let flags = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let file = std::fs::File::from(openat(dir, name, flags, Mode::empty()).ok()?);
        if !file.metadata().ok()?.is_file() {
            return None;
        }
        let mut read = Vec::new();
        file.take(255).read_to_end(&mut read).ok()?;
        Some(read)
    }

    /// What git accepts as a `HEAD`: a link into `refs/`, a file that names a ref there, or one that names an object.
    fn head(dir: &OwnedFd) -> bool {
        let Ok(found) = statat(dir, "HEAD", AtFlags::SYMLINK_NOFOLLOW) else {
            return false;
        };
        if kind(&found) == FileType::Symlink {
            return rustix::fs::readlinkat(dir, "HEAD", Vec::new())
                .is_ok_and(|to| to.to_bytes().starts_with(b"refs/"));
        }
        let Some(read) = text(dir, "HEAD") else {
            return false;
        };
        if let Some(named) = read.strip_prefix(b"ref:") {
            let space = |b: &u8| matches!(b, b' ' | b'\t' | b'\n' | b'\r');
            let from = named.iter().position(|b| !space(b)).unwrap_or(named.len());
            return named[from..].starts_with(b"refs/");
        }
        read.len() >= 40 && read[..40].iter().all(u8::is_ascii_hexdigit)
    }

    /// Whether git may take the folder for a repository, whatever its name: a `HEAD` it accepts, and a `commondir`, or
    /// `objects` and `refs` it may enter, whatever they are. git reads a path in `commondir` in ways of its own (a NUL
    /// ends it, any length, `..` after a file), so what it leads to is not asked: a folder that has one is taken for a
    /// repository. Taking more for one than git does only touches folders a job made.
    pub(super) fn repository(dir: &OwnedFd) -> bool {
        head(dir)
            && (statat(dir, "commondir", AtFlags::SYMLINK_NOFOLLOW).is_ok()
                || ["objects", "refs"].iter().all(|within| {
                    accessat(dir, *within, Access::EXEC_OK, AtFlags::empty()).is_ok()
                }))
    }

    /// The folder of the job, when it is still that one.
    fn given(folder: &Folder) -> Option<OwnedFd> {
        open(&folder.at, FOLDER, Mode::empty())
            .ok()
            .filter(|root| fstat(root).is_ok_and(|s| id(&s) == folder.id))
    }

    /// Makes the empty repository at the root, in the folder that was given and no other. `None` when there is a `.git`.
    pub(super) fn put_placeholder(folder: &Folder) -> io::Result<Option<Entry>> {
        let root =
            given(folder).ok_or_else(|| io::Error::other("the folder of the job is gone"))?;
        match mkdirat(&root, ".git", Mode::from_raw_mode(0o755)) {
            Ok(()) => {}
            // Left empty by a runner killed as it made it: only an empty one can be taken away.
            Err(Errno::EXIST) if unlinkat(&root, ".git", AtFlags::REMOVEDIR).is_ok() => {
                mkdirat(&root, ".git", Mode::from_raw_mode(0o755))?;
            }
            Err(Errno::EXIST) => {
                finish(&root)?;
                return Ok(None);
            }
            Err(error) => return Err(error.into()),
        }
        let git = openat(&root, ".git", FOLDER, Mode::empty())?;
        let write = |name: &str, content: &str| {
            let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC;
            let file = openat(&git, name, flags, Mode::from_raw_mode(0o644))?;
            std::fs::File::from(file).write_all(content.as_bytes())
        };
        // The mark before the `HEAD` that makes it a repository.
        write(PLACEHOLDER, "")?;
        for within in ["objects", "refs"] {
            mkdirat(&git, within, Mode::from_raw_mode(0o755))?;
        }
        write("HEAD", "ref: refs/heads/main\n")?;
        Ok(Some(id(&fstat(&git)?)))
    }

    /// Finishes an empty repository of the runner that was left half made: marked, and with no `HEAD` that says so.
    fn finish(root: &OwnedFd) -> io::Result<()> {
        let Ok(git) = openat(root, ".git", FOLDER, Mode::empty()) else {
            return Ok(());
        };
        let found = |name: &str| statat(&git, name, AtFlags::SYMLINK_NOFOLLOW);
        // A `HEAD` is written only where there is none, or an empty file: a pipe there would hold the runner.
        let written = found("HEAD")
            .is_ok_and(|head| head.st_size > 0 || kind(&head) != FileType::RegularFile);
        if found(PLACEHOLDER).is_err() || written {
            return Ok(());
        }
        for within in ["objects", "refs"] {
            match mkdirat(&git, within, Mode::from_raw_mode(0o755)) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(error) => return Err(error.into()),
            }
        }
        let flags = OFlags::WRONLY
            | OFlags::CREATE
            | OFlags::TRUNC
            | OFlags::NOFOLLOW
            | OFlags::NONBLOCK
            | OFlags::CLOEXEC;
        let head = openat(&git, "HEAD", flags, Mode::from_raw_mode(0o644))?;
        std::fs::File::from(head).write_all(b"ref: refs/heads/main\n")
    }

    fn entries(dir: &OwnedFd, name: &str) -> Option<usize> {
        let dir = openat(dir, name, FOLDER, Mode::empty()).ok()?;
        let all = Dir::read_from(&dir).ok()?;
        Some(
            all.flatten()
                .filter(|e| !matches!(e.file_name().to_bytes(), b"." | b".."))
                .count(),
        )
    }

    pub(super) fn remove_placeholder(folder: &Folder, put: Entry) {
        let Some(root) = given(folder) else {
            return;
        };
        let Ok(git) = openat(&root, ".git", FOLDER, Mode::empty()) else {
            return;
        };
        if !fstat(&git).is_ok_and(|s| id(&s) == put) {
            return;
        }
        let untouched = entries(&git, ".") == Some(4)
            && entries(&git, "objects") == Some(0)
            && entries(&git, "refs") == Some(0);
        if untouched {
            let _ = unlinkat(&git, "HEAD", AtFlags::empty());
        }
        // With more in it, somebody made something of it: it is theirs, and no longer marked.
        let _ = unlinkat(&git, PLACEHOLDER, AtFlags::empty());
        if untouched {
            for within in ["objects", "refs"] {
                let _ = unlinkat(&git, within, AtFlags::REMOVEDIR);
            }
            let _ = unlinkat(&root, ".git", AtFlags::REMOVEDIR);
        }
    }

    /// Renames `name` to a free name that starts with `to`.
    fn rename(dir: &OwnedFd, name: &OsStr, to: &str, act: bool) -> Result<String, Errno> {
        let to = format!("{to}-{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
        despite(dir, act, || {
            rustix::fs::renameat(dir, name, dir, to.as_str())
        })?;
        Ok(to)
    }

    pub(super) fn look(folder: &Folder, first: bool, alive: Option<u64>) -> Look {
        let mut look = Look::default();
        let act = folder.act && !first;
        let said = |path: &Path, why: Why| Unchecked {
            path: folder.at.join(path).display().to_string(),
            why,
        };
        let failed = |path: &Path, error: Errno| said(path, Why::Failed(error.to_string()));
        let Some(root) = given(folder) else {
            look.gone = true;
            look.lost.push(said(Path::new(""), Why::Replaced));
            return look;
        };
        // Made after the job last ran: not the job's.
        let late = |found: &Stat| {
            alive.is_some_and(|alive| u64::try_from(found.st_ctime).is_ok_and(|at| at > alive))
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
                        look.lost.push(failed(&path, error));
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
                if act && !late(&found) {
                    match rename(&dir, OsStr::new("HEAD"), HEAD_ASIDE, act) {
                        Ok(to) => look.moved.push(later(&found, name, Some(to))),
                        Err(error) => look.lost.push(failed(&path, error)),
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
                    look.lost.push(failed(&path, error));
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
                            look.lost.push(failed(&at, error));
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
                    if !act || late(&found) {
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
                        Err(error) => look.lost.push(failed(&at, error)),
                    }
                } else if folder_there {
                    if at.components().count() > DEEPEST {
                        look.lost.push(said(&at, Why::TooDeep));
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
        // Enough to say where to look: a job can make as many as it likes.
        look.lost.truncate(100);
        look
    }
}
