//! In a folder with no repository behind it, a copy of each file before a call first changes it, so that auto can let
//! an edit pass and nothing of the person's is lost. The copies stay in the runner's own folder of the conversation.

use std::{
    io,
    path::{Path, PathBuf},
};

/// The largest file kept, and all the copies of a conversation together, in bytes.
const EACH: u64 = 20 * 1024 * 1024;
const ALL: u64 = 200 * 1024 * 1024;

/// Keeps what `writes` would change of the files of `folder` under `into`, each the first time. False when one of them
/// cannot be kept: then the person is to be asked.
pub fn keep(into: &Path, folder: &Path, writes: &[String]) -> bool {
    writes
        .iter()
        .all(|write| one(into, folder, write).is_ok_and(|kept| kept))
}

fn one(into: &Path, folder: &Path, write: &str) -> io::Result<bool> {
    let mut path = PathBuf::from(write);
    let absent = |path: &Path| {
        std::fs::symlink_metadata(path).is_err_and(|error| error.kind() == io::ErrorKind::NotFound)
    };
    if absent(&path) {
        // A row of a database or a member of an archive is written after a `:`: what is kept is the whole file.
        let name = write.rfind('/').map_or(0, |at| at + 1);
        match write[name..].find(':') {
            Some(at) if !absent(Path::new(&write[..name + at])) => path = write[..name + at].into(),
            // A pattern names files that cannot be told here.
            _ => return Ok(!write.contains(['*', '?', '[', '{'])),
        }
    }
    let real = std::fs::canonicalize(&path)?;
    let Ok(inside) = real.strip_prefix(folder) else {
        // Outside the folder the wall holds the write, and the rules ask of it.
        return Ok(true);
    };
    let found = std::fs::symlink_metadata(&real)?;
    if !found.is_file() {
        return Ok(false);
    }
    let copy = into.join(inside);
    if copy.exists() {
        return Ok(true);
    }
    if found.len() > EACH || size(into)? + found.len() > ALL {
        return Ok(false);
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        rustix::fs::OFlags::NOFOLLOW.bits().cast_signed(),
    );
    let mut from = options.open(&real)?;
    let Some(parent) = copy.parent() else {
        return Ok(false);
    };
    std::fs::create_dir_all(parent)?;
    // Whole or not at all: half a copy would be taken for the file.
    let beside = into.with_extension("new");
    io::copy(&mut from, &mut std::fs::File::create(&beside)?)?;
    std::fs::rename(beside, copy)?;
    Ok(true)
}

fn size(folder: &Path) -> io::Result<u64> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error),
    };
    let mut all = 0;
    for entry in entries {
        let entry = entry?;
        let about = entry.metadata()?;
        all += match about.is_dir() {
            true => size(&entry.path())?,
            false => about.len(),
        };
    }
    Ok(all)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn a_file_is_kept_as_it_was_before_the_first_change_and_what_cannot_be_kept_says_so() {
        let root = std::env::temp_dir().join(format!("vera-keep-{}", uuid::Uuid::new_v4()));
        let (into, folder) = (root.join("before"), root.join("folder"));
        std::fs::create_dir_all(folder.join("sub")).unwrap();
        let folder = folder.canonicalize().unwrap();
        let path = |name: &str| folder.join(name).display().to_string();
        std::fs::write(folder.join("sub/list.csv"), "Luca").unwrap();
        assert!(keep(
            &into,
            &folder,
            &[path("sub/list.csv"), path("new.txt")]
        ));
        std::fs::write(folder.join("sub/list.csv"), "Sara").unwrap();
        assert!(keep(&into, &folder, &[path("sub/list.csv")]));
        assert_eq!(std::fs::read(into.join("sub/list.csv")).unwrap(), b"Luca");
        std::fs::write(folder.join("data.sqlite"), "rows").unwrap();
        assert!(keep(&into, &folder, &[path("data.sqlite:offers:1")]));
        assert!(into.join("data.sqlite").exists());
        // A folder, a pattern and a file past the limit are not kept.
        assert!(!keep(&into, &folder, &[path("sub")]));
        assert!(!keep(&into, &folder, &[path("sub/*.csv")]));
        let large = std::fs::File::create(folder.join("large.bin")).unwrap();
        large.set_len(EACH + 1).unwrap();
        assert!(!keep(&into, &folder, &[path("large.bin")]));
        std::fs::remove_dir_all(root).unwrap();
    }
}
