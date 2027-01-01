//! What the agent wrote and what a call will run, as the files hold it when the call is looked at. The folder is the
//! job's, so it is read as something hostile: no link there is followed out of it, and of a large file only the start
//! and the end are read.

use serde::{Deserialize, Serialize};
use std::{
    collections::{HashSet, VecDeque},
    io::{self, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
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

/// A line the agent put in a file by editing it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Added {
    pub path: String,
    pub line: String,
}

/// How much of such lines is remembered, and shown of one file, in bytes.
const ADDED: usize = 32 * 1024;
const ADDED_EACH: usize = 8 * 1024;
/// A larger file is not searched for them.
const SEARCHED: u64 = 4 * 1024 * 1024;

/// Remembers the lines of `texts`, what a call that edits `path` was given, the latest last. It is not read as any
/// one form of patch: a line that is not in the file afterwards is never shown.
pub fn remember_added<'a>(
    kept: &mut VecDeque<Added>,
    path: &str,
    texts: impl Iterator<Item = &'a str>,
) {
    for line in texts.flat_map(str::lines).map(bare) {
        if line.len() < 6 || line.len() > ADDED_EACH {
            continue;
        }
        kept.retain(|one| one.line != line || one.path != path);
        kept.push_back(Added {
            path: path.to_owned(),
            line: line.to_owned(),
        });
    }
    let mut room = ADDED;
    let fits = kept
        .iter()
        .rev()
        .take_while(|one| {
            let fits = one.line.len() <= room;
            room = room.saturating_sub(one.line.len());
            fits
        })
        .count();
    kept.drain(..kept.len() - fits);
}

/// A line without the marks of a patch and the space around it.
fn bare(line: &str) -> &str {
    line.trim().trim_start_matches(['+', '-']).trim()
}

/// Where the files of a job are, as the runner reads them.
#[derive(Debug, Clone, Copy)]
pub struct Roots<'a> {
    /// Where the job works.
    pub folder: &'a Path,
    /// The temporary folder of the job, and of no other.
    pub temporary: Option<&'a Path>,
}

impl Roots<'_> {
    /// The file at `path` as the job names it, when it is a plain file of the job once its links are followed.
    fn find(&self, path: &str) -> Option<(PathBuf, u64)> {
        let mut asked = self.folder.join(path);
        // Behind the wall of Linux the job sees its temporary folder as /tmp.
        if cfg!(target_os = "linux")
            && let Some(temporary) = self.temporary
            && !asked.starts_with(self.folder)
            && let Ok(rest) = asked.strip_prefix("/tmp")
        {
            asked = temporary.join(rest);
        }
        let real = std::fs::canonicalize(asked).ok()?;
        let found = std::fs::symlink_metadata(&real).ok()?;
        let held = [Some(self.folder), self.temporary]
            .into_iter()
            .flatten()
            .filter_map(|root| std::fs::canonicalize(root).ok())
            .any(|root| real.starts_with(root));
        (held && found.is_file()).then_some((real, found.len()))
    }
}

/// The files the agent wrote, as they are now, oldest first. One that is gone cannot be run and is left out. Those
/// `call` names are given their room first, and of the rest the small ones, so that much written work does not hide a
/// short file; of a large one also the lines the agent added to its middle, which come before anything else.
pub fn current(
    paths: &VecDeque<String>,
    added: &VecDeque<Added>,
    roots: Roots,
    call: &str,
) -> Vec<Written> {
    let named = |path: &str| call.contains(path.rsplit('/').next().unwrap_or(path));
    let mut room = FILES;
    let mut found: Vec<(usize, &String, PathBuf, u64, String)> = paths
        .iter()
        .enumerate()
        .rev()
        .filter_map(|(at, path)| {
            let (real, long) = roots.find(path)?;
            let mut own = middle(&real, long, added, path);
            if own.len() > room {
                own.clear();
            }
            room -= own.len();
            Some((at, path, real, long, own))
        })
        .collect();
    found.sort_by_key(|(at, path, _, long, _)| {
        let named = named(path);
        (
            !named,
            if named { 0 } else { *long },
            std::cmp::Reverse(*at),
        )
    });
    let mut left = found.len();
    let mut shown: Vec<(usize, Written)> = found
        .into_iter()
        .filter_map(|(at, path, real, long, own)| {
            let share = if named(path) {
                room
            } else {
                (room / left).max(256).min(room)
            };
            left -= 1;
            let (mut text, cut) = part(&real, long, share.min(FILE)).ok()?;
            room -= text.len().min(room);
            if cut && !own.is_empty() {
                text.push_str("\n[…lines the agent added, from the part left out…]\n");
                text.push_str(&own);
            }
            Some((
                at,
                Written {
                    path: path.clone(),
                    text,
                    cut,
                },
            ))
        })
        .collect();
    shown.sort_unstable_by_key(|(at, _)| *at);
    shown.into_iter().map(|(_, file)| file).collect()
}

/// The lines the agent added to `path` that are in the middle of the file, as far as they fit.
fn middle(path: &Path, long: u64, added: &VecDeque<Added>, known: &str) -> String {
    // A file this short is shown whole unless the others leave no room.
    if long <= 2048 || long > SEARCHED {
        return String::new();
    }
    let lines: HashSet<&str> = added
        .iter()
        .filter(|one| one.path == known)
        .map(|one| one.line.as_str())
        .collect();
    let mut own = String::new();
    if lines.is_empty() {
        return own;
    }
    let Ok((whole, _)) = part(path, long, long as usize) else {
        return own;
    };
    for line in whole.lines() {
        if lines.contains(bare(line)) && own.len() + line.len() < ADDED_EACH {
            own.push_str(line);
            own.push('\n');
        }
    }
    own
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

/// The file at `path`, when it is a plain file of the job: its start and end within `most` bytes.
pub(super) fn file(roots: Roots, path: &str, most: usize) -> Option<Written> {
    let (real, long) = roots.find(path)?;
    let (text, cut) = part(&real, long, most).ok()?;
    Some(Written {
        path: path.to_owned(),
        text,
        cut,
    })
}

/// Of a file of `long` bytes what fits in `most`: nothing of it when there is no room.
fn part(path: &Path, long: u64, most: usize) -> io::Result<(String, bool)> {
    if most < 256 && long > most as u64 {
        return Ok((String::new(), true));
    }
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
