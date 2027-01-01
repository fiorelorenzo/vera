//! What the runner leaves on the disk, and the one rule about it: it can be killed, or lose power, at any moment.
//!
//! What is only its own and passing is thrown away as it starts: never read, never compared. What it keeps is on the
//! disk before it takes the place of what was there, so that it is the old or the new and never half of either.

use std::{
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::Path,
};

/// Writes `path` whole or not at all, for its owner alone.
pub fn keep(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let new = path.with_extension("new");
    // One left behind keeps the mode it was made with, and may be anything.
    match fs::remove_file(&new) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&new)?;
    file.write_all(bytes)?;
    synced(&file)?;
    fs::rename(new, path)
}

/// Puts the file written at `from` in the place of `to`, once it is on the disk.
pub fn place(from: &Path, to: &Path) -> io::Result<()> {
    synced(&File::open(from)?)?;
    fs::rename(from, to)
}

/// The plain `fsync` on macOS too: the full one of `sync_all` costs too much for files written at each step.
pub(crate) fn synced(file: &File) -> io::Result<()> {
    #[cfg(unix)]
    return Ok(rustix::fs::fsync(file)?);
    #[cfg(not(unix))]
    file.sync_all()
}

/// Has everything under `folder` on the disk.
pub(crate) fn synced_below(folder: &Path) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        match entry.file_type()? {
            kind if kind.is_dir() => synced_below(&entry.path())?,
            kind if kind.is_file() => synced(&File::open(entry.path())?)?,
            _ => {}
        }
    }
    Ok(())
}

fn entries(folder: &Path) -> impl Iterator<Item = fs::DirEntry> {
    fs::read_dir(folder).into_iter().flatten().flatten()
}

/// The files directly in `folder` that were being written.
fn half_written(folder: &Path) {
    for entry in entries(folder) {
        let path = entry.path();
        if path
            .extension()
            .is_some_and(|kind| kind == "new" || kind == "tmp")
        {
            let _ = fs::remove_file(path);
        }
    }
}

/// Throws away what is passing in the data folder of a runner. Only whoever holds the folder may: nothing of it is at
/// work then. What cannot be taken now is taken by the next start.
pub fn throw_away(data: &Path) {
    for scratch in ["probe", "unpack"] {
        let _ = fs::remove_dir_all(data.join(scratch));
    }
    half_written(data);
    half_written(&data.join("link"));
    for person in entries(&data.join("people")) {
        for conversation in entries(&person.path().join("conversations")) {
            let conversation = conversation.path();
            let _ = fs::remove_dir_all(conversation.join("run"));
            let _ = fs::remove_file(conversation.join("returned.bundle"));
            half_written(&conversation);
        }
    }
}

/// Takes the locks a git that was killed left in the git folder of the copy at `copy`, which no git works in now.
///
/// A job writes in there, and one that outlived its runner may do so meanwhile: everything is reached through open
/// folders, one name at a time, and no link is followed. What is taken is a name in a folder so opened.
#[cfg(unix)]
pub fn locks(copy: &Path) {
    use rustix::{
        fd::OwnedFd,
        fs::{AtFlags, Dir, Mode, OFlags, open, openat, unlinkat},
    };

    const FOLDER: OFlags = OFlags::RDONLY
        .union(OFlags::DIRECTORY)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::CLOEXEC);

    fn under(folder: &OwnedFd, deeper: u8) {
        let Ok(entries) = Dir::read_from(folder) else {
            return;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            if matches!(name.to_bytes(), b"." | b"..") {
                continue;
            }
            match openat(folder, name, FOLDER, Mode::empty()) {
                Ok(below) if deeper > 0 => under(&below, deeper - 1),
                // A folder is not a lock; a link is, by its name, and goes itself.
                Ok(_) => {}
                Err(_) if name.to_bytes().ends_with(b".lock") => {
                    let _ = unlinkat(folder, name, AtFlags::empty());
                }
                Err(_) => {}
            }
        }
    }

    let Ok(copy) = open(copy, FOLDER, Mode::empty()) else {
        return;
    };
    let Ok(git) = openat(&copy, ".git", FOLDER, Mode::empty()) else {
        return;
    };
    under(&git, 0);
    if let Ok(refs) = openat(&git, "refs", FOLDER, Mode::empty()) {
        under(&refs, 32);
    }
}

#[cfg(not(unix))]
pub fn locks(_: &Path) {}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::{
        os::unix::fs::symlink,
        path::PathBuf,
        sync::atomic::{AtomicBool, Ordering},
    };

    /// A copy a job writes in, and beside it what is not the job's: lock files that must stay.
    fn laid() -> (PathBuf, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!("vera-locks-{}", uuid::Uuid::new_v4()));
        let (copy, outside) = (root.join("copy"), root.join("home"));
        for folder in [
            copy.join(".git/refs/heads/vera"),
            copy.join(".git/objects"),
            outside.join("heads/vera"),
            outside.join("refs/heads"),
        ] {
            fs::create_dir_all(folder).unwrap();
        }
        for file in OUTSIDE {
            fs::write(outside.join(file), "the person's").unwrap();
        }
        (root, copy, outside)
    }

    const OUTSIDE: [&str; 5] = [
        "index.lock",
        "Cargo.lock",
        "heads/vera/one.lock",
        "heads/b.lock",
        "refs/heads/c.lock",
    ];

    fn untouched(outside: &Path, after: &str) {
        for file in OUTSIDE {
            assert!(outside.join(file).is_file(), "{after}: {file} was taken");
        }
    }

    #[test]
    fn locks_go_and_no_link_a_job_left_is_followed() {
        let (root, copy, outside) = laid();
        let git = copy.join(".git");
        let mine = ["index.lock", "HEAD.lock", "refs/heads/vera/one.lock"];
        for lock in mine {
            fs::write(git.join(lock), "").unwrap();
        }
        // A link deeper down, one in the place of `objects`, and one that is itself a lock.
        symlink(&outside, git.join("refs/heads/vera/deeper")).unwrap();
        fs::remove_dir(git.join("objects")).unwrap();
        symlink(&outside, git.join("objects")).unwrap();
        symlink(outside.join("Cargo.lock"), git.join("config.lock")).unwrap();
        locks(&copy);
        for lock in mine {
            assert!(!git.join(lock).exists(), "{lock}");
        }
        assert!(git.join("config.lock").symlink_metadata().is_err());
        untouched(&outside, "links within");

        fs::remove_dir_all(git.join("refs")).unwrap();
        symlink(&outside, git.join("refs")).unwrap();
        locks(&copy);
        untouched(&outside, "refs is a link");

        fs::remove_dir_all(&git).unwrap();
        symlink(&outside, &git).unwrap();
        locks(&copy);
        untouched(&outside, ".git is a link");

        fs::remove_file(&git).unwrap();
        fs::write(&git, format!("gitdir: {}", outside.display())).unwrap();
        locks(&copy);
        untouched(&outside, ".git is a file");

        fs::remove_dir_all(&copy).unwrap();
        symlink(&outside, &copy).unwrap();
        locks(&copy);
        untouched(&outside, "the copy is a link");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_folder_swapped_for_a_link_in_the_middle_takes_nothing_outside() {
        let (root, copy, outside) = laid();
        let refs = copy.join(".git/refs");
        for at in 0..200 {
            fs::create_dir_all(refs.join(format!("heads/vera/{at}"))).unwrap();
        }
        let done = AtomicBool::new(false);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                // A job that outlived its runner, putting a link where a folder was, over and over.
                let (heads, aside) = (refs.join("heads"), refs.join("aside"));
                while !done.load(Ordering::Relaxed) {
                    fs::rename(&heads, &aside).unwrap();
                    symlink(outside.join("heads"), &heads).unwrap();
                    fs::remove_file(&heads).unwrap();
                    fs::rename(&aside, &heads).unwrap();
                }
            });
            for _ in 0..600 {
                locks(&copy);
            }
            done.store(true, Ordering::Relaxed);
        });
        untouched(&outside, "a swap");
        fs::remove_dir_all(root).unwrap();
    }
}
