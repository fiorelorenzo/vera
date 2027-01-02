//! What a job changed, for its person: the list at the end of each turn, and the difference of one file when somebody
//! looks. The folder of a job is the job's to write: no link in it is followed, and only a file that is in the list is
//! read.

use crate::wall;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use similar::{ChangeTag, DiffOp, TextDiff};
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    path::{Component, Path, PathBuf},
    time::Duration,
};
use vera_protocol::{
    ChangedFile, Content, FileDiff, FileState, Hunk, LARGEST_PICTURE, LONGEST_DIFF, LONGEST_LINE,
    Line, LineKind, MOST_LISTED, Picture,
};

/// Where the list of a conversation is kept, beside what the job writes.
const RECORD: &str = "review.json";
/// The copies of the files of a folder as they were, and the names of all that were about to be written.
pub(crate) const BEFORE: &str = "before";
const PATHS: &str = "before.paths";
/// The largest side of a difference that is read.
const LARGEST: u64 = 4 * 1024 * 1024;
/// The lines around a change.
const AROUND: usize = 3;
/// How long the best difference of one file is looked for.
const LOOK: Duration = Duration::from_secs(2);

/// Where the two sides of the files of a list are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Source {
    /// A copy of a repository: before is the commit it was made from, after is the copy.
    Copy {
        repository: PathBuf,
        base: String,
        /// The last commit of the job in the repository, which the committed files are read from.
        at: String,
        copy: PathBuf,
    },
    /// A folder worked in as it is: before is what was kept of it, after is the folder.
    Folder { folder: PathBuf },
}

/// The list of the last turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Record {
    pub source: Source,
    pub files: Vec<ChangedFile>,
    /// Of a copy: what no commit holds.
    #[serde(default)]
    pub unsaved: Vec<ChangedFile>,
    pub more: u32,
    /// How many of `more` are of what no commit holds.
    #[serde(default)]
    pub unsaved_more: u32,
    /// Of a copy: what would go, as the list was made, and the commit of a project whose history changed.
    #[serde(default)]
    pub going: Option<wall::Going>,
    #[serde(default)]
    pub rewritten: Option<String>,
}

impl Record {
    /// Makes the list of the commits anew from what was taken of a copy, all at once. What no commit holds stays as
    /// it was listed.
    pub(crate) fn retake(&mut self, taken: wall::Taken) {
        let (files, more) = of_commits(&taken.diff);
        self.source = Source::Copy {
            repository: taken.repository,
            base: taken.from,
            at: taken.at,
            copy: taken.copy,
        };
        self.files = files;
        self.more = more.saturating_add(self.unsaved_more);
        self.going = taken.going;
        self.rewritten = taken.rewritten;
    }

    pub(crate) fn read(conversation: &Path) -> Option<Self> {
        serde_json::from_slice(&std::fs::read(conversation.join(RECORD)).ok()?).ok()
    }

    pub(crate) fn write(&self, conversation: &Path) -> io::Result<()> {
        vera_omp::leftovers::keep(&conversation.join(RECORD), &serde_json::to_vec(self)?)
    }
}

/// A path named from the folder of a job, with nothing that leads out of it.
fn inside(path: &str) -> Option<&Path> {
    let path = Path::new(path);
    (path.components().next().is_some()
        && path.components().all(
            |part| matches!(part, Component::Normal(name) if !name.eq_ignore_ascii_case(".git")),
        ))
    .then_some(path)
}

/// The file at `path` under `root`, opened with no link followed on the way, and its length. Nothing when what is
/// there is not a file.
#[cfg(unix)]
fn open(root: &Path, path: &Path) -> Option<(std::fs::File, u64)> {
    use rustix::fs::{Mode, OFlags, open, openat};
    let folder = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut at = open(root, folder, Mode::empty()).ok()?;
    let mut parts = path.components().peekable();
    while let Some(part) = parts.next() {
        if parts.peek().is_some() {
            at = openat(&at, part.as_os_str(), folder, Mode::empty()).ok()?;
            continue;
        }
        // Not to wait on a pipe left there in place of a file.
        let file = OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC;
        let file = std::fs::File::from(openat(&at, part.as_os_str(), file, Mode::empty()).ok()?);
        let found = file.metadata().ok()?;
        return found.is_file().then_some((file, found.len()));
    }
    None
}

#[cfg(not(unix))]
fn open(root: &Path, path: &Path) -> Option<(std::fs::File, u64)> {
    let file = std::fs::File::open(root.join(path)).ok()?;
    let found = file.metadata().ok()?;
    (found.is_file() && root.join(path).canonicalize().ok()?.starts_with(root))
        .then_some((file, found.len()))
}

/// One side of a file: what is there and how long it is. The bytes are empty when it is over what is read.
#[derive(Default)]
struct Side {
    bytes: Vec<u8>,
    size: u64,
}

impl Side {
    fn read(root: &Path, path: &Path) -> Option<Self> {
        let (file, size) = open(root, path)?;
        let mut bytes = Vec::new();
        if size <= LARGEST {
            file.take(LARGEST).read_to_end(&mut bytes).ok()?;
        }
        Some(Self { bytes, size })
    }

    fn whole(&self) -> bool {
        self.size <= LARGEST
    }

    fn binary(&self) -> bool {
        !self.whole() || self.bytes.iter().take(8000).any(|byte| *byte == 0)
    }
}

/// The type of a picture the app draws, by its name.
fn picture(path: &str) -> Option<&'static str> {
    let (_, end) = path.rsplit_once('.')?;
    Some(match end.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    })
}

/// What a file of the list holds, by its name and the side it has.
fn content(path: &str, side: Option<&Side>) -> Content {
    if picture(path).is_some() {
        Content::Picture
    } else if side.is_some_and(Side::binary) {
        Content::Binary
    } else {
        Content::Text
    }
}

fn counted(lines: &str) -> u32 {
    u32::try_from(lines.lines().count()).unwrap_or(u32::MAX)
}

fn compare<'a>(before: &'a str, after: &'a str) -> TextDiff<'a, 'a, 'a, str> {
    TextDiff::configure()
        .timeout(LOOK)
        .diff_lines(before, after)
}

/// The lines added and removed.
fn counts(before: &str, after: &str) -> (u32, u32) {
    let diff = compare(before, after);
    let mut counts = (0, 0);
    for op in diff.ops() {
        if !matches!(op, DiffOp::Equal { .. }) {
            counts.0 += u32::try_from(op.new_range().len()).unwrap_or(u32::MAX);
            counts.1 += u32::try_from(op.old_range().len()).unwrap_or(u32::MAX);
        }
    }
    counts
}

/// The hunks of a difference, folded or whole, and whether lines were left out by folding and by the limit.
fn hunks(before: &str, after: &str, whole: bool) -> (Vec<Hunk>, bool, bool) {
    let diff = compare(before, after);
    let groups = match whole {
        true => vec![diff.ops().to_vec()],
        false => diff.grouped_ops(AROUND),
    };
    let mut hunks = Vec::new();
    let (mut sent, mut shown, mut cut) = (0, 0, false);
    'all: for group in &groups {
        let Some(first) = group.first() else { continue };
        let number = |at: usize| u32::try_from(at + 1).unwrap_or(u32::MAX);
        let mut hunk = Hunk {
            old: number(first.old_range().start),
            new: number(first.new_range().start),
            lines: Vec::new(),
        };
        for change in group.iter().flat_map(|op| diff.iter_changes(op)) {
            let mut text = change.value().trim_end_matches(['\n', '\r']);
            let long = text.len() > LONGEST_LINE;
            if long {
                let mut end = LONGEST_LINE;
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                text = &text[..end];
            }
            // The weight of a line on the way, besides its text.
            sent += text.len() + 40;
            if sent > LONGEST_DIFF {
                cut = true;
                hunks.push(hunk);
                break 'all;
            }
            let kind = match change.tag() {
                ChangeTag::Equal => LineKind::Same,
                ChangeTag::Insert => LineKind::Added,
                ChangeTag::Delete => LineKind::Removed,
            };
            if kind != LineKind::Removed {
                shown += 1;
            }
            hunk.lines.push(Line {
                kind,
                text: text.to_owned(),
                cut: long,
            });
        }
        hunks.push(hunk);
    }
    let folded = !whole && !cut && shown < after.lines().count();
    (hunks, folded, cut)
}

/// Keeps a note that `path` of `folder` is about to be written, new or not, for the list.
pub(crate) fn noted(conversation: &Path, folder: &Path, writes: &[String]) {
    let mut lines = Vec::new();
    for write in writes {
        let full = folder.join(write);
        let Ok(path) = full.strip_prefix(folder) else {
            continue;
        };
        let Some(path) = path.to_str().filter(|path| inside(path).is_some()) else {
            continue;
        };
        let new = full.symlink_metadata().is_err();
        if serde_json::to_writer(&mut lines, &(path, new)).is_ok() {
            lines.push(b'\n');
        }
    }
    if lines.is_empty() {
        return;
    }
    let written = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(conversation.join(PATHS))
        .and_then(|mut file| file.write_all(&lines));
    if let Err(error) = written {
        tracing::warn!("what a job is about to write could not be noted: {error}");
    }
}

/// The files of a folder the job wrote, each against what was there before it did.
pub(crate) fn of_folder(conversation: &Path, folder: &Path) -> (Vec<ChangedFile>, u32) {
    let Ok(noted) = std::fs::read_to_string(conversation.join(PATHS)) else {
        return (Vec::new(), 0);
    };
    // The first note of a path says whether it was there before the job.
    let mut paths = BTreeMap::new();
    for (path, new) in noted
        .lines()
        .filter_map(|line| serde_json::from_str::<(String, bool)>(line).ok())
    {
        paths.entry(path).or_insert(new);
    }
    let before = conversation.join(BEFORE);
    let mut files = Vec::new();
    let mut more = 0;
    for (path, new) in paths {
        let Some(at) = inside(&path) else { continue };
        let was = Side::read(&before, at);
        let is = Side::read(folder, at);
        let (state, added, removed) = match (&was, &is) {
            (Some(was), Some(is)) => {
                if was.whole() && is.whole() && was.bytes == is.bytes {
                    continue;
                }
                let counts = (!was.binary() && !is.binary()).then(|| {
                    counts(
                        &String::from_utf8_lossy(&was.bytes),
                        &String::from_utf8_lossy(&is.bytes),
                    )
                });
                (FileState::Changed, counts.map(|c| c.0), counts.map(|c| c.1))
            }
            (None, Some(is)) => {
                let added =
                    (new && !is.binary()).then(|| counted(&String::from_utf8_lossy(&is.bytes)));
                let state = match new {
                    true => FileState::Added,
                    false => FileState::Changed,
                };
                (state, added, new.then_some(0))
            }
            (Some(was), None) => {
                let removed =
                    (!was.binary()).then(|| counted(&String::from_utf8_lossy(&was.bytes)));
                (FileState::Removed, Some(0), removed)
            }
            // Never made, or made and taken away again.
            (None, None) => continue,
        };
        if files.len() == MOST_LISTED {
            more += 1;
            continue;
        }
        let content = content(&path, is.as_ref().or(was.as_ref()));
        files.push(ChangedFile {
            path,
            from: None,
            state,
            added,
            removed,
            content,
        });
    }
    (files, more)
}

/// What `git diff -z --raw --numstat` says, by path: what became of each file, its name before, and its lines.
type Told = BTreeMap<String, (FileState, Option<String>, Option<u32>, Option<u32>)>;

fn told(diff: &[u8]) -> Told {
    let text = |bytes: &[u8]| std::str::from_utf8(bytes).ok().map(str::to_owned);
    let mut parts = diff
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty());
    let mut files = Told::new();
    while let Some(part) = parts.next() {
        if part.starts_with(b":") {
            let letter = part
                .rsplit(|byte| *byte == b' ')
                .next()
                .and_then(|s| s.first());
            let Some(letter) = letter.copied() else {
                continue;
            };
            let from = match letter {
                b'R' | b'C' => parts.next().and_then(text),
                _ => None,
            };
            let Some(path) = parts.next().and_then(text) else {
                continue;
            };
            let state = match letter {
                b'A' | b'C' => FileState::Added,
                b'D' => FileState::Removed,
                b'R' => FileState::Renamed,
                _ => FileState::Changed,
            };
            files.insert(path, (state, from.filter(|_| letter == b'R'), None, None));
            continue;
        }
        // `added TAB removed TAB path`, with the path left empty and both names after it for a rename.
        let mut fields = part.splitn(3, |byte| *byte == b'\t');
        let mut number = || {
            fields
                .next()
                .and_then(text)
                .and_then(|n| n.parse::<u32>().ok())
        };
        let (added, removed) = (number(), number());
        let path = match fields.next() {
            Some([]) => {
                parts.next();
                parts.next().and_then(text)
            }
            other => other.and_then(text),
        };
        if let Some(file) = path.and_then(|path| files.get_mut(&path)) {
            file.2 = added;
            file.3 = removed;
        }
    }
    files
}

/// The first [`MOST_LISTED`] of them that stay in the folder, as `named` makes each, and how many more there are.
fn listed(
    files: Told,
    named: impl Fn(String, FileState, Option<String>, Option<u32>, Option<u32>) -> ChangedFile,
) -> (Vec<ChangedFile>, u32) {
    let more = u32::try_from(files.len().saturating_sub(MOST_LISTED)).unwrap_or(u32::MAX);
    let files = files
        .into_iter()
        .filter(|(path, _)| inside(path).is_some())
        .take(MOST_LISTED)
        .map(|(path, (state, from, added, removed))| named(path, state, from, added, removed))
        .collect();
    (files, more)
}

/// The files that the commits of a job change, from what git says of them: git counts no lines of a binary.
pub(crate) fn of_commits(diff: &[u8]) -> (Vec<ChangedFile>, u32) {
    listed(told(diff), |path, state, from, added, removed| {
        let content = match picture(&path) {
            Some(_) => Content::Picture,
            None if added.is_none() && removed.is_none() => Content::Binary,
            None => Content::Text,
        };
        ChangedFile {
            path,
            from,
            state,
            added,
            removed,
            content,
        }
    })
}

/// The files of a copy that no commit holds: `diff` is what git says of them against the last commit, and `untracked`
/// the files git does not know. Both come from inside the wall and are read as what a job could have written.
pub(crate) fn of_copy(copy: &Path, diff: &[u8], untracked: &[u8]) -> (Vec<ChangedFile>, u32) {
    let mut files = told(diff);
    for path in untracked
        .split(|byte| *byte == 0)
        .filter(|part| !part.is_empty())
        .filter_map(|bytes| std::str::from_utf8(bytes).ok().map(str::to_owned))
    {
        files
            .entry(path)
            .or_insert((FileState::Added, None, None, Some(0)));
    }
    listed(files, |path, state, from, mut added, removed| {
        let binary = added.is_none() && removed.is_none();
        // One git does not know yet is counted here.
        let side = (added.is_none() && !binary || binary)
            .then(|| inside(&path).and_then(|at| Side::read(copy, at)))
            .flatten();
        if added.is_none() && state == FileState::Added {
            added = side
                .as_ref()
                .filter(|side| !side.binary())
                .map(|side| counted(&String::from_utf8_lossy(&side.bytes)));
        }
        let content = match picture(&path) {
            Some(_) => Content::Picture,
            None if binary && state != FileState::Added => Content::Binary,
            None => content(&path, side.as_ref()),
        };
        ChangedFile {
            path,
            from,
            state,
            added,
            removed,
            content,
        }
    })
}

/// The difference of one file of the list of `conversation`, of what is committed or of what is not. Nothing for a
/// path that is not in it.
pub(crate) async fn file(
    conversation: &Path,
    path: &str,
    whole: bool,
    unsaved: bool,
) -> Option<FileDiff> {
    let record = Record::read(conversation)?;
    let files = match unsaved {
        true => &record.unsaved,
        false => &record.files,
    };
    let file = files.iter().find(|file| file.path == path)?;
    let at = inside(path)?;
    let was_at = file.from.as_deref().unwrap_or(path);
    let (was, is) = match &record.source {
        Source::Copy {
            repository,
            base,
            at: last,
            copy,
        } => {
            let stored = async |rev: &str, named: &str| {
                wall::blob(repository, rev, named, LARGEST)
                    .await
                    .map(|(bytes, size)| Side { bytes, size })
            };
            // What no commit holds is against the last one; what the commits change is against the start.
            let from = if unsaved { last } else { base };
            let was = match file.state {
                FileState::Added => None,
                _ => stored(from, was_at).await,
            };
            let is = match (unsaved, file.state) {
                (true, _) => Side::read(copy, at),
                (false, FileState::Removed) => None,
                (false, _) => stored(last, path).await,
            };
            (was, is)
        }
        Source::Folder { folder } => (
            Side::read(&conversation.join(BEFORE), at),
            Side::read(folder, at),
        ),
    };
    let mut diff = FileDiff {
        unknown_before: was.is_none() && file.state == FileState::Changed,
        size_before: was.as_ref().map(|side| side.size),
        size: is.as_ref().map(|side| side.size),
        ..FileDiff::default()
    };
    match file.content {
        Content::Picture => {
            let shown = |side: &Option<Side>, named: &str| {
                let side = side.as_ref().filter(|side| side.size <= LARGEST_PICTURE)?;
                Some(Picture {
                    mime: picture(named)?.to_owned(),
                    data: STANDARD.encode(&side.bytes),
                })
            };
            diff.before = shown(&was, was_at);
            diff.after = shown(&is, path);
        }
        Content::Text
            if !diff.unknown_before && was.iter().chain(is.iter()).all(|side| !side.binary()) =>
        {
            let text = |side: Option<Side>| {
                String::from_utf8_lossy(&side.unwrap_or_default().bytes).into_owned()
            };
            let (before, after) = (text(was), text(is));
            // Comparing large files takes a while.
            (diff.hunks, diff.folded, diff.cut) =
                tokio::task::spawn_blocking(move || hunks(&before, &after, whole))
                    .await
                    .ok()?;
        }
        // Too large to compare, which is said by its sizes.
        _ => {}
    }
    Some(diff)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn temporary() -> PathBuf {
        let root = std::env::temp_dir().join(format!("vera-review-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        root.canonicalize().unwrap()
    }

    #[tokio::test]
    async fn a_folder_lists_what_the_job_wrote_and_reads_nothing_else() {
        let root = temporary();
        let (conversation, folder) = (root.join("c"), root.join("folder"));
        std::fs::create_dir_all(conversation.join(BEFORE)).unwrap();
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(root.join("secret"), "never read").unwrap();
        std::fs::write(folder.join("list.txt"), "Luca\nSara\n").unwrap();
        noted(
            &conversation,
            &folder,
            &[
                folder.join("list.txt").display().to_string(),
                "new.txt".into(),
                "../secret".into(),
                "out".into(),
            ],
        );
        std::fs::write(conversation.join(BEFORE).join("list.txt"), "Luca\nSara\n").unwrap();
        std::fs::write(folder.join("list.txt"), "Luca\nPaolo\n").unwrap();
        std::fs::write(folder.join("new.txt"), "one\ntwo\n").unwrap();
        // A link put where a file the job wrote was: what it leads to is not read.
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("secret"), folder.join("out")).unwrap();
        let (files, more) = of_folder(&conversation, &folder);
        assert_eq!(more, 0);
        let listed: Vec<_> = files
            .iter()
            .map(|f| (f.path.as_str(), f.state, f.added, f.removed))
            .collect();
        assert_eq!(
            listed,
            [
                ("list.txt", FileState::Changed, Some(1), Some(1)),
                ("new.txt", FileState::Added, Some(2), Some(0)),
            ]
        );
        let record = Record {
            source: Source::Folder {
                folder: folder.clone(),
            },
            files,
            unsaved: Vec::new(),
            more,
            unsaved_more: 0,
            going: None,
            rewritten: None,
        };
        record.write(&conversation).unwrap();
        let diff = file(&conversation, "list.txt", false, false).await.unwrap();
        let lines: Vec<_> = diff.hunks[0]
            .lines
            .iter()
            .map(|l| (l.kind, l.text.as_str()))
            .collect();
        assert_eq!(
            lines,
            [
                (LineKind::Same, "Luca"),
                (LineKind::Removed, "Sara"),
                (LineKind::Added, "Paolo")
            ]
        );
        assert!(
            file(&conversation, "../secret", false, false)
                .await
                .is_none()
        );
        assert!(file(&conversation, "out", false, false).await.is_none());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_long_file_is_folded_a_long_line_cut_and_a_large_difference_ends() {
        let before: String = (0..100).map(|n| format!("line {n}\n")).collect();
        let after = before.replace("line 50\n", "line fifty\n");
        let (shown, folded, cut) = hunks(&before, &after, false);
        assert_eq!(
            (shown[0].old, shown[0].new, shown[0].lines.len()),
            (48, 48, 8)
        );
        assert!(folded && !cut);
        let (shown, folded, _) = hunks(&before, &after, true);
        assert_eq!(shown[0].lines.len(), 101);
        assert!(!folded);
        let long = "é".repeat(600_000);
        let (shown, _, cut) = hunks("", &long, false);
        let line = &shown[0].lines[0];
        assert!(line.cut && line.text.len() <= LONGEST_LINE && !cut);
        let many = "a line of the file\n".repeat(40_000);
        let (shown, _, cut) = hunks("", &many, false);
        assert!(cut && shown[0].lines.len() < 40_000);
    }

    #[test]
    fn what_git_says_of_a_copy_is_read_name_by_name() {
        let root = temporary();
        std::fs::write(root.join("new.txt"), "a\nb\n").unwrap();
        std::fs::write(root.join("logo.png"), [0u8, 1, 2]).unwrap();
        let diff = b":100644 100644 a b M\0src/a.ts\0:100644 100644 a b R090\0old.ts\0moved.ts\0:100644 000000 a 0 D\0gone.bin\0\
                     3\t1\tsrc/a.ts\x001\t1\t\x00old.ts\0moved.ts\0-\t-\tgone.bin\0";
        let (files, _) = of_copy(&root, diff, b"new.txt\0logo.png\0../out\0.git/config\0");
        let listed: Vec<_> = files
            .iter()
            .map(|f| {
                (
                    f.path.as_str(),
                    f.from.as_deref(),
                    f.state,
                    f.added,
                    f.content,
                )
            })
            .collect();
        assert_eq!(
            listed,
            [
                ("gone.bin", None, FileState::Removed, None, Content::Binary),
                ("logo.png", None, FileState::Added, None, Content::Picture),
                (
                    "moved.ts",
                    Some("old.ts"),
                    FileState::Renamed,
                    Some(1),
                    Content::Text
                ),
                ("new.txt", None, FileState::Added, Some(2), Content::Text),
                ("src/a.ts", None, FileState::Changed, Some(3), Content::Text),
            ]
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
