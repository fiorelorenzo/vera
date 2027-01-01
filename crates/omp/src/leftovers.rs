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

/// Takes the locks a git that was killed left in the git folder of a copy, which no git works in now. No link is
/// followed: a job writes in there.
pub fn locks(git: &Path) {
    fn under(folder: &Path, deeper: bool) {
        for entry in entries(folder) {
            let path = entry.path();
            match entry.file_type() {
                Ok(kind) if kind.is_dir() && deeper => under(&path, true),
                Ok(kind) if !kind.is_dir() && path.extension().is_some_and(|x| x == "lock") => {
                    let _ = fs::remove_file(path);
                }
                _ => {}
            }
        }
    }
    if fs::symlink_metadata(git).is_ok_and(|found| found.is_dir()) {
        under(git, false);
        under(&git.join("refs"), true);
    }
}
