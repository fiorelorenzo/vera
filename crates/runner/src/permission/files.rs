//! What the agent wrote and what a call will run, as the files hold it when the call is looked at. The folder is the
//! job's, so it is read as something hostile: no link there is followed out of it, and of a large file only the start
//! and the end are read.

use std::{
    collections::VecDeque,
    io::{self, Read, Seek, SeekFrom},
    path::Path,
};

/// What is shown of one file and of all together, in bytes.
const FILE: usize = 16 * 1024;
const FILES: usize = 64 * 1024;
/// How many files the agent wrote are remembered by name.
const COUNT: usize = 500;

/// A file a later call may run, as it is shown to the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    pub path: String,
    pub text: String,
    /// Not all of it is here.
    pub cut: bool,
}

/// Remembers that the agent wrote `path`: once, the latest last.
pub fn remember(kept: &mut VecDeque<String>, path: String) {
    kept.retain(|known| *known != path);
    if kept.len() == COUNT {
        kept.pop_front();
    }
    kept.push_back(path);
}

/// The files the agent wrote, as they are now, oldest first. One that is gone cannot be run and is left out. Those
/// `call` names are given their room first, so that what it runs is shown however much else has been written.
pub fn current(paths: &VecDeque<String>, folder: &Path, call: &str) -> Vec<Written> {
    let named = |path: &str| call.contains(path.rsplit('/').next().unwrap_or(path));
    let mut order: Vec<(usize, &String)> = paths.iter().enumerate().collect();
    order.sort_by_key(|(at, path)| (!named(path), std::cmp::Reverse(*at)));
    let mut room = FILES;
    let mut shown: Vec<(usize, Written)> = order
        .into_iter()
        .filter_map(|(at, path)| {
            let file = file(folder, path, room.min(FILE))?;
            room -= file.text.len().min(room);
            Some((at, file))
        })
        .collect();
    shown.sort_unstable_by_key(|(at, _)| *at);
    shown.into_iter().map(|(_, file)| file).collect()
}

/// The start and the end of a text longer than `most`, and whether something is left out.
pub fn ends(text: &str, most: usize) -> (String, bool) {
    if text.len() <= most {
        return (text.to_owned(), false);
    }
    let mut head = most / 2;
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    let mut tail = text.len() - most / 2;
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    let text = format!(
        "{}\n[…the middle is left out…]\n{}",
        &text[..head],
        &text[tail..]
    );
    (text, true)
}

/// The file at `path` of the folder, when it is a plain file of it: its start and end within `most` bytes, and only its
/// name when there is no room.
pub(super) fn file(folder: &Path, path: &str, most: usize) -> Option<Written> {
    let real = std::fs::canonicalize(folder.join(path)).ok()?;
    let home = std::fs::canonicalize(folder).ok()?;
    let found = std::fs::symlink_metadata(&real).ok()?;
    if !real.starts_with(home) && !real.starts_with(std::env::temp_dir()) || !found.is_file() {
        return None;
    }
    let (text, cut) = if most < 256 {
        (String::new(), found.len() > 0)
    } else {
        read(&real, found.len(), most).ok()?
    };
    Some(Written {
        path: path.to_owned(),
        text,
        cut,
    })
}

fn read(path: &Path, long: u64, most: usize) -> io::Result<(String, bool)> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut options,
        rustix::fs::OFlags::NOFOLLOW.bits().cast_signed(),
    );
    let mut file = options.open(path)?;
    let mut bytes = Vec::new();
    if long <= most as u64 {
        file.take(most as u64).read_to_end(&mut bytes)?;
        return Ok((String::from_utf8_lossy(&bytes).into_owned(), false));
    }
    let half = most as u64 / 2;
    (&mut file).take(half).read_to_end(&mut bytes)?;
    bytes.extend_from_slice("\n[…the middle is left out…]\n".as_bytes());
    file.seek(SeekFrom::Start(long - half))?;
    file.take(half).read_to_end(&mut bytes)?;
    Ok((String::from_utf8_lossy(&bytes).into_owned(), true))
}
