//! What git reads and runs at the person's next command is out of a job's reach, in one of two ways.
//!
//! A job on a repository works on a copy of its own: a folder the runner lays out by hand, whose objects are borrowed
//! from the person's repository and only read, with a git folder where the job may do anything. No git runs on it
//! outside the wall. Its commits come back as a bundle, made inside, read outside as hostile data, into one branch.
//!
//! A job in place works in the folder as it is, and nothing of git in it can be written.

use crate::engine::Error;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{process::Command, time::timeout};
use vera_omp::Later;

pub(super) const GIT: &str = "/usr/bin/git";
/// The most a job's commits may weigh on their way back.
pub(super) const BUNDLE: u64 = 512 * 1024 * 1024;
/// How long one command of git outside may take.
const LONG: Duration = Duration::from_secs(600);
/// What an empty git folder at the root of a job in place is replaced by when it appears from the job.
const ASIDE: &str = ".git-made-by-job";

fn wrong(why: impl std::fmt::Display) -> Error {
    Error::Wall(why.to_string())
}

/// git on the person's repository, with no hook, no monitor and no settings but the repository's own.
fn outside(repository: &Path) -> Command {
    let mut git = Command::new(GIT);
    git.env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .arg("-C")
        .arg(repository)
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
        ])
        .stdin(Stdio::null())
        .kill_on_drop(true);
    git
}

/// What a command of git says, trimmed.
async fn said(mut git: Command) -> Result<String, Error> {
    let output = timeout(LONG, git.output())
        .await
        .map_err(|_| wrong("git did not answer"))??;
    if !output.status.success() {
        return Err(wrong(format!(
            "git: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
}

async fn ask(repository: &Path, arguments: &[&str]) -> Result<String, Error> {
    let mut git = outside(repository);
    git.args(arguments);
    said(git).await
}

/// The name and the email of the person's global settings, the only two things of them a job gets.
pub(super) async fn identity() -> Vec<(&'static str, String)> {
    let mut found = Vec::new();
    for (key, author, committer) in [
        ("user.name", "GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"),
        ("user.email", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"),
    ] {
        let mut git = Command::new(GIT);
        git.args(["config", "--global", "--includes", "--get", key])
            .current_dir("/")
            .stdin(Stdio::null())
            .kill_on_drop(true);
        if let Ok(value) = said(git).await
            && !value.is_empty()
        {
            found.push((author, value.clone()));
            found.push((committer, value));
        }
    }
    found
}

/// Whether `folder` is the root of a repository. An empty `.git`, as the one the runner puts there, is none.
pub(super) fn is_repository(folder: &Path) -> bool {
    let git = folder.join(".git");
    git.symlink_metadata()
        .is_ok_and(|m| m.is_file() || (m.is_dir() && git.join("HEAD").is_file()))
}

/// The seconds since 1970, now.
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

/// What is kept of a copy beside it, where the job does not write.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Kept {
    /// The commit the copy started from.
    base: String,
    branch: String,
    /// Where the branch was last put: it is moved only while it is still there.
    at: Option<String>,
}

/// The copy of a repository a job works on.
#[derive(Debug, Clone)]
pub(super) struct Copy {
    repository: PathBuf,
    /// The folder of the job.
    pub at: PathBuf,
    /// Beside it, where the job does not write.
    record: PathBuf,
    kept: Kept,
    /// The folders of objects of the repository, which the job reads.
    pub shared: Vec<PathBuf>,
}

impl Copy {
    /// The copy of the conversation in `conversation`, laid out when it is new. Nothing of git runs on it here: its files
    /// are still to be checked out, by git inside the wall.
    pub(super) async fn of(
        repository: &Path,
        conversation: &Path,
        branch: &str,
    ) -> Result<Self, Error> {
        let at = conversation.join("copy");
        let record = conversation.join("copy.json");
        let common = ask(
            repository,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        )
        .await?;
        let common = PathBuf::from(common);
        let shared = objects(&common.join("objects"))?;
        let kept = match std::fs::read(&record) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(wrong)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                ask(repository, &["check-ref-format", "--branch", branch]).await?;
                let name = format!("refs/heads/{branch}");
                if ask(repository, &["rev-parse", "--verify", "--quiet", &name])
                    .await
                    .is_ok()
                {
                    return Err(wrong(format!(
                        "the repository already has a branch {branch}"
                    )));
                }
                let base = ask(repository, &["rev-parse", "--verify", "HEAD^{commit}"]).await?;
                let format = ask(repository, &["rev-parse", "--show-object-format"]).await?;
                lay_out(&at, &common, &shared, branch, &base, &format)?;
                let kept = Kept {
                    base,
                    branch: branch.to_owned(),
                    at: None,
                };
                write(&record, &kept)?;
                kept
            }
            Err(error) => return Err(error.into()),
        };
        // A job writes in here, and may have left anything in its place.
        if !at.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return Err(wrong("the copy of the repository is gone"));
        }
        Ok(Self {
            repository: repository.to_owned(),
            at,
            record,
            kept,
            shared,
        })
    }

    pub(super) fn branch(&self) -> &str {
        &self.kept.branch
    }

    /// The arguments of the git that, inside the wall, writes the commits of the copy to its output.
    pub(super) fn bundle(&self) -> Vec<String> {
        [
            "bundle",
            "create",
            "-",
            "HEAD",
            &format!("^{}", self.kept.base),
        ]
        .map(str::to_owned)
        .to_vec()
    }

    /// Takes the commits of `bundle` into the branch of the job, and says which files of those that run later they
    /// change. The bundle was made by the job's side: it is read as hostile data, for one ref named here, into one
    /// branch named here. Nothing when the branch is there already.
    pub(super) async fn receive(
        &mut self,
        bundle: &Path,
    ) -> Result<Option<(String, Vec<Later>)>, Error> {
        let found = bundle.symlink_metadata()?;
        if !found.is_file() || found.len() > BUNDLE {
            return Err(wrong(
                "what came back from the job is not a bundle of commits",
            ));
        }
        let name = self
            .record
            .file_name()
            .unwrap_or_default()
            .to_string_lossy();
        let conversation = self
            .record
            .parent()
            .and_then(Path::file_name)
            .unwrap_or_default()
            .to_string_lossy();
        let incoming = format!("refs/vera/{conversation}/{name}");
        let mut fetch = outside(&self.repository);
        fetch
            .args([
                "-c",
                "fetch.fsckObjects=true",
                "-c",
                "transfer.fsckObjects=true",
            ])
            .args(["fetch", "--quiet", "--no-tags", "--no-write-fetch-head"])
            .args(["--no-recurse-submodules", "--no-auto-maintenance"])
            .arg(bundle)
            .arg(format!("+HEAD:{incoming}"));
        said(fetch).await?;
        let new = ask(
            &self.repository,
            &["rev-parse", "--verify", &format!("{incoming}^{{commit}}")],
        )
        .await;
        let moved = match new {
            Ok(new) if Some(&new) != self.kept.at.as_ref() => self.put(&new).await.map(Some),
            other => other.map(|_| None),
        };
        let _ = ask(&self.repository, &["update-ref", "-d", &incoming]).await;
        moved
    }

    /// Moves the branch of the job to `new`, only from where it was last put.
    async fn put(&mut self, new: &str) -> Result<(String, Vec<Later>), Error> {
        let branch = &self.kept.branch;
        let name = format!("refs/heads/{branch}");
        let open = ask(
            &self.repository,
            &["for-each-ref", "--format=%(worktreepath)", &name],
        )
        .await?;
        if !open.is_empty() {
            return Err(wrong(format!(
                "the branch {branch} is checked out in {open}: the commits of the job wait until it is not"
            )));
        }
        // No name before: the branch must not be there.
        let before = self.kept.at.clone().unwrap_or_default();
        ask(&self.repository, &["update-ref", &name, new, &before])
            .await
            .map_err(|e| {
                wrong(format!(
                    "the branch {branch} was changed by somebody else, and is left as it is ({e})"
                ))
            })?;
        let from = self.kept.at.as_deref().unwrap_or(&self.kept.base);
        let changed = ask(
            &self.repository,
            &[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--name-only",
                "-z",
                from,
                new,
            ],
        )
        .await?;
        let later = changed
            .split('\0')
            .filter(|path| runs_later(Path::new(path)))
            .map(|path| Later {
                path: path.to_owned(),
                at: now(),
                aside: None,
            })
            .collect();
        self.kept.at = Some(new.to_owned());
        write(&self.record, &self.kept)?;
        Ok((new.to_owned(), later))
    }
}

fn write(record: &Path, kept: &impl Serialize) -> Result<(), Error> {
    let whole = record.with_extension("tmp");
    std::fs::write(&whole, serde_json::to_vec(kept).map_err(wrong)?)?;
    std::fs::rename(whole, record)?;
    Ok(())
}

/// The folder of objects of a repository and every one it borrows from in turn.
fn objects(first: &Path) -> io::Result<Vec<PathBuf>> {
    let mut found = vec![first.canonicalize()?];
    let mut at = 0;
    while at < found.len() && found.len() < 32 {
        let listed = std::fs::read_to_string(found[at].join("info/alternates")).unwrap_or_default();
        for line in listed
            .lines()
            .filter(|l| !l.is_empty() && !l.starts_with('#'))
        {
            if let Ok(other) = found[at].join(line).canonicalize()
                && !found.contains(&other)
            {
                found.push(other);
            }
        }
        at += 1;
    }
    Ok(found)
}

/// A repository written by hand: the branch at `base`, its objects borrowed and never linked, no file checked out.
fn lay_out(
    at: &Path,
    common: &Path,
    shared: &[PathBuf],
    branch: &str,
    base: &str,
    format: &str,
) -> Result<(), Error> {
    let git = at.join(".git");
    let head = git.join("refs/heads").join(branch);
    for folder in [
        git.join("objects/info"),
        git.join("objects/pack"),
        head.parent().unwrap_or(&git).to_owned(),
    ] {
        super::private(&folder)?;
    }
    let alternates = shared
        .first()
        .and_then(|p| p.to_str())
        .ok_or_else(|| wrong("the path of the repository cannot be written"))?;
    std::fs::write(
        git.join("objects/info/alternates"),
        format!("{alternates}\n"),
    )?;
    std::fs::write(&head, format!("{base}\n"))?;
    std::fs::write(git.join("HEAD"), format!("ref: refs/heads/{branch}\n"))?;
    // A shallow repository says where its history stops.
    if let Ok(shallow) = std::fs::read(common.join("shallow")) {
        std::fs::write(git.join("shallow"), shallow)?;
    }
    let config = match format {
        "sha1" => {
            "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tlogallrefupdates = true\n"
                .to_owned()
        }
        other => format!(
            "[core]\n\trepositoryformatversion = 1\n\tbare = false\n\tlogallrefupdates = true\n[extensions]\n\tobjectformat = {other}\n"
        ),
    };
    std::fs::write(git.join("config"), config)?;
    Ok(())
}

/// Whether the person, their editor or their tools may run what a file says, some time after the job.
pub(super) fn runs_later(path: &Path) -> bool {
    const FILES: &[&str] = &[
        ".envrc",
        ".gitattributes",
        ".gitmodules",
        ".mcp.json",
        ".pre-commit-config.yaml",
        "build.gradle",
        "build.gradle.kts",
        "build.rs",
        "cmakelists.txt",
        "compose.yaml",
        "composer.json",
        "docker-compose.yml",
        "gemfile",
        "gnumakefile",
        "justfile",
        "lefthook.yml",
        "makefile",
        "package.json",
        "pyproject.toml",
        "rakefile",
        "setup.py",
    ];
    const FOLDERS: &[&str] = &[
        ".cargo",
        ".claude",
        ".devcontainer",
        ".githooks",
        ".husky",
        ".idea",
        ".vscode",
        "workflows",
    ];
    let lower = path.to_string_lossy().to_lowercase();
    let mut parts: Vec<_> = lower.split('/').collect();
    let Some(file) = parts.pop() else {
        return false;
    };
    FILES.contains(&file) || parts.iter().any(|part| FOLDERS.contains(part))
}

/// What a file was, to tell later whether it changed: a time the job cannot set among it.
type Seen = (u64, i64, i64, u64);

/// What a folder holds of git, and of files that run later.
#[derive(Debug, Default)]
pub(super) struct Survey {
    /// Git folders and `.git` files, at any depth, and folders that are repositories without the name.
    pub gits: Vec<PathBuf>,
    /// Files and folders that a git config of the folder includes.
    pub included: Vec<PathBuf>,
    bare: BTreeSet<PathBuf>,
    later: BTreeMap<PathBuf, Seen>,
}

#[cfg(unix)]
fn seen(found: &std::fs::Metadata) -> Seen {
    use std::os::unix::fs::MetadataExt;
    (
        found.len(),
        found.mtime_nsec(),
        found.ctime() * 1_000_000_000 + found.ctime_nsec(),
        found.ino(),
    )
}
#[cfg(not(unix))]
fn seen(found: &std::fs::Metadata) -> Seen {
    (found.len(), 0, 0, 0)
}

/// Looks through `folder` without following a link.
pub(super) fn survey(folder: &Path) -> Survey {
    let mut survey = Survey::default();
    let mut open = vec![folder.to_owned()];
    while let Some(at) = open.pop() {
        let Ok(entries) = std::fs::read_dir(&at) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if entry.file_name().eq_ignore_ascii_case(".git") {
                survey.gits.push(path);
            } else if kind.is_dir() {
                // One the runner moved aside is out of git's sight, and nothing to tell twice.
                if entry.file_name().to_string_lossy().starts_with(ASIDE) {
                } else if bare(&path) {
                    if let Ok(relative) = path.strip_prefix(folder) {
                        survey.bare.insert(relative.to_owned());
                    }
                    survey.gits.push(path);
                } else {
                    open.push(path);
                }
            } else if let Ok(relative) = path.strip_prefix(folder)
                && runs_later(relative)
                && let Ok(found) = entry.metadata()
            {
                survey.later.insert(relative.to_owned(), seen(&found));
            }
        }
    }
    survey.gits.sort_unstable();
    survey
}

fn bare(folder: &Path) -> bool {
    folder.join("HEAD").is_file() && folder.join("objects").is_dir() && folder.join("refs").is_dir()
}

impl Survey {
    /// Adds what the git configs of the folder, and of the repository it is in, bring in from inside it: an included file
    /// is read as settings, and a `.git` file leads to a git folder elsewhere.
    pub(super) async fn follow(&mut self, folder: &Path) {
        let above = folder
            .ancestors()
            .skip(1)
            .map(|a| a.join(".git"))
            .find(|g| g.is_dir());
        let mut gits = Vec::new();
        for git in self.gits.iter().cloned().chain(above) {
            if git.symlink_metadata().is_ok_and(|m| m.is_file())
                && let Ok(named) = std::fs::read_to_string(&git)
                && let Some(to) = named.strip_prefix("gitdir:")
                && let Some(base) = git.parent()
                && let Ok(to) = base.join(to.trim()).canonicalize()
            {
                if to.starts_with(folder) {
                    gits.push(to);
                }
            } else {
                gits.push(git);
            }
        }
        for git in &gits {
            let mut list = Command::new(GIT);
            list.args(["config", "--no-includes", "--file"])
                .arg(git.join("config"))
                .args(["--get-regexp", r"^include(if\..*)?\.path$"])
                .stdin(Stdio::null())
                .kill_on_drop(true);
            let Ok(listed) = said(list).await else {
                continue;
            };
            for line in listed.lines() {
                if let Some((_, named)) = line.split_once(' ')
                    && let Ok(path) = git.join(named).canonicalize()
                    && path.starts_with(folder)
                {
                    self.included.push(path);
                }
            }
        }
        self.gits
            .extend(gits.into_iter().filter(|g| g.starts_with(folder)));
        self.gits.sort_unstable();
        self.gits.dedup();
        let included = std::mem::take(&mut self.included);
        self.track(folder, included);
    }

    /// Watches the included files as those that run later. On Linux a wall holds a file, not its name: one replaced from
    /// outside while a job runs can be written, and this is how the person sees it.
    pub(super) fn track(&mut self, folder: &Path, included: Vec<PathBuf>) {
        for path in &included {
            if let Ok(relative) = path.strip_prefix(folder)
                && let Ok(found) = path.symlink_metadata()
                && found.is_file()
            {
                self.later.insert(relative.to_owned(), seen(&found));
            }
        }
        self.included = included;
    }

    /// What of the files that run later is new or changed in `now`, and the repositories without the name that are new.
    pub(super) fn changed(&self, after: &Survey) -> Vec<Later> {
        let later = |path: &PathBuf, at: u64| Later {
            path: path.display().to_string(),
            at,
            aside: None,
        };
        let files = after
            .later
            .iter()
            .filter(|(path, seen)| self.later.get(*path) != Some(seen))
            // The time of the last change of the file itself, which the job cannot set.
            .map(|(path, seen)| {
                later(
                    path,
                    u64::try_from(seen.2 / 1_000_000_000).unwrap_or_default(),
                )
            });
        let gone = self.later.keys().filter(|p| !after.later.contains_key(*p));
        let others = gone.chain(after.bare.difference(&self.bare));
        files.chain(others.map(|p| later(p, now()))).collect()
    }
}

/// A git entry, by what stays the same when it is moved.
pub(super) type Entry = (u64, u64);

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

/// Moves every `.git` of `folder` that is not one of `known` out of git's sight, and says where each was. A job may be
/// writing meanwhile: each folder is opened without following a link, and the entry is renamed within it.
#[cfg(unix)]
pub(super) fn sweep(folder: &Path, known: &[Entry]) -> Vec<Later> {
    let mut moved = Vec::new();
    let flags =
        rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::DIRECTORY | rustix::fs::OFlags::NOFOLLOW;
    if let Ok(root) = rustix::fs::open(folder, flags, rustix::fs::Mode::empty()) {
        sweep_in(&root, Path::new(""), known, &mut moved);
    }
    moved
}

#[cfg(unix)]
fn sweep_in(at: &std::os::fd::OwnedFd, relative: &Path, known: &[Entry], moved: &mut Vec<Later>) {
    use rustix::fs::{AtFlags, Dir, FileType, Mode, OFlags, openat, renameat, statat};
    use std::os::unix::ffi::OsStrExt;
    let Ok(entries) = Dir::read_from(at) else {
        return;
    };
    for found in entries.flatten() {
        let name = found.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let Ok(stat) = statat(at, name, AtFlags::SYMLINK_NOFOLLOW) else {
            continue;
        };
        let path = relative.join(std::ffi::OsStr::from_bytes(name.to_bytes()));
        #[allow(clippy::useless_conversion)]
        let entry: Entry = (
            u64::try_from(stat.st_dev).unwrap_or_default(),
            u64::from(stat.st_ino),
        );
        if name.to_bytes().eq_ignore_ascii_case(b".git") {
            if known.contains(&entry) {
                continue;
            }
            let free = (0..1000)
                .map(|n| {
                    if n == 0 {
                        ASIDE.to_owned()
                    } else {
                        format!("{ASIDE}-{n}")
                    }
                })
                .find(|to| statat(at, to.as_str(), AtFlags::SYMLINK_NOFOLLOW).is_err());
            if let Some(to) = free
                && renameat(at, name, at, to.as_str()).is_ok()
            {
                // Read before the rename, which changes it.
                moved.push(Later {
                    path: path.display().to_string(),
                    at: u64::try_from(stat.st_ctime).unwrap_or_default(),
                    aside: Some(to),
                });
            }
        } else if FileType::from_raw_mode(stat.st_mode) == FileType::Directory
            && !known.contains(&entry)
            && let Ok(below) = openat(
                at,
                name,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW,
                Mode::empty(),
            )
        {
            sweep_in(&below, &path, known, moved);
        }
    }
}
#[cfg(not(unix))]
pub(super) fn sweep(_: &Path, _: &[Entry]) -> Vec<Later> {
    Vec::new()
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    async fn run(at: &Path, arguments: &[&str]) -> String {
        let mut git = outside(at);
        git.args([
            "-c",
            "user.name=Sara Riva",
            "-c",
            "user.email=sara@example.com",
        ])
        .args(arguments);
        said(git).await.unwrap()
    }

    #[tokio::test]
    async fn a_bundle_moves_only_the_branch_of_its_job() {
        let root = std::env::temp_dir().join(format!("vera-bundle-{}", uuid::Uuid::new_v4()));
        let (person, job, conversation) = (root.join("person"), root.join("job"), root.join("c"));
        for folder in [&person, &conversation] {
            std::fs::create_dir_all(folder).unwrap();
        }
        run(&person, &["init", "-q", "-b", "main"]).await;
        run(&person, &["commit", "-q", "--allow-empty", "-m", "first"]).await;
        let main = run(&person, &["rev-parse", "main"]).await;
        let mut copy = Copy::of(&person, &conversation, "vera/one").await.unwrap();
        // A bundle of another repository that names the person's main and a tag, as a job could write one.
        run(&root, &["clone", "-q", person.to_str().unwrap(), "job"]).await;
        run(&job, &["commit", "-q", "--allow-empty", "-m", "planted"]).await;
        run(&job, &["tag", "planted"]).await;
        let bundle = root.join("bundle");
        run(
            &job,
            &[
                "bundle",
                "create",
                bundle.to_str().unwrap(),
                "refs/heads/main",
                "refs/tags/planted",
                "HEAD",
            ],
        )
        .await;
        let (commit, _) = copy.receive(&bundle).await.unwrap().unwrap();
        assert_eq!(run(&person, &["rev-parse", "main"]).await, main);
        assert_eq!(run(&person, &["rev-parse", "vera/one"]).await, commit);
        assert_eq!(
            run(&person, &["for-each-ref", "--format=%(refname)"]).await,
            "refs/heads/main\nrefs/heads/vera/one"
        );
        // A branch the person moved since is theirs.
        run(&person, &["update-ref", "refs/heads/vera/one", &main]).await;
        run(&job, &["commit", "-q", "--allow-empty", "-m", "more"]).await;
        run(
            &job,
            &["bundle", "create", bundle.to_str().unwrap(), "HEAD"],
        )
        .await;
        assert!(copy.receive(&bundle).await.is_err());
        assert_eq!(run(&person, &["rev-parse", "vera/one"]).await, main);
        // A link and what is not a file are no bundle.
        std::os::unix::fs::symlink(&bundle, root.join("linked")).unwrap();
        assert!(copy.receive(&root.join("linked")).await.is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_new_git_folder_is_moved_without_following_links() {
        let root = std::env::temp_dir().join(format!("vera-sweep-{}", uuid::Uuid::new_v4()));
        let (folder, elsewhere) = (root.join("folder"), root.join("elsewhere"));
        for one in [
            folder.join("kept/.git"),
            folder.join("new/.git"),
            elsewhere.join(".git"),
        ] {
            std::fs::create_dir_all(one).unwrap();
        }
        std::os::unix::fs::symlink(&elsewhere, folder.join("link")).unwrap();
        let known = [entry(&folder.join("kept/.git")).unwrap()];
        let moved = sweep(&folder, &known);
        assert_eq!(moved.len(), 1);
        assert_eq!(
            (moved[0].path.as_str(), moved[0].aside.as_deref()),
            ("new/.git", Some(ASIDE))
        );
        assert!(moved[0].at > 0);
        assert!(folder.join("kept/.git").is_dir() && elsewhere.join(".git").is_dir());
        assert!(folder.join("new").join(ASIDE).is_dir());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
