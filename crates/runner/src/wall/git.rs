//! What git reads and runs at the person's next command is out of a job's reach, in one of two ways.
//!
//! A job on a repository works on a copy of its own: a folder the runner lays out by hand, whose objects are borrowed
//! from the person's repository and only read, with a git folder where the job may do anything. No git runs on it
//! outside the wall. Its commits come back as a bundle, made inside, read outside as hostile data, into one branch.
//!
//! A job in place works in the folder as it is, and nothing of git in it can be written.

use super::folder::now;
use crate::engine::Error;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeSet,
    io,
    path::{Component, Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::{process::Command, time::timeout};
use vera_omp::{Later, leftovers};
use vera_protocol::{Branch, NotMerged};

pub(super) const GIT: &str = "/usr/bin/git";
/// The most a job's commits may weigh on their way back.
pub(super) const BUNDLE: u64 = 512 * 1024 * 1024;
/// How long one command of git outside may take.
const LONG: Duration = Duration::from_secs(600);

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

/// Whether `folder` is the root of a repository. The empty one the runner puts there is none.
pub(crate) fn is_repository(folder: &Path) -> bool {
    let git = folder.join(".git");
    // The `HEAD` first, as `is_placeholder` asks.
    git.symlink_metadata()
        .is_ok_and(|m| m.is_file() || (m.is_dir() && git.join("HEAD").is_file()))
        && !super::folder::is_placeholder(folder)
}

/// What the person's git reads or runs from inside `folder`, named from it, there or not: the files its settings
/// include, its hooks, and the programs named in them. `gits` are the git folders and files of the folder, and `home`
/// the person's, where their own settings are.
pub(super) async fn configured(
    folder: &Path,
    gits: &[PathBuf],
    home: Option<&Path>,
) -> Vec<PathBuf> {
    // A file of settings, and the folder its relative hooks and programs are named from.
    let mut open: Vec<(PathBuf, PathBuf, usize)> = Vec::new();
    let above = folder
        .ancestors()
        .skip(1)
        .map(|a| a.join(".git"))
        .find(|g| g.is_dir());
    for git in gits.iter().cloned().chain(above) {
        let worktree = git.parent().unwrap_or(folder).to_owned();
        // A `.git` file leads to the folder that holds the settings.
        let named = git
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() < 4096)
            .then(|| std::fs::read_to_string(&git).ok())
            .flatten();
        let at = match named.as_deref().and_then(|n| n.strip_prefix("gitdir:")) {
            Some(to) => worktree.join(to.trim()),
            None => git.clone(),
        };
        for name in ["config", "config.worktree"] {
            open.push((at.join(name), worktree.clone(), 0));
        }
        // A linked worktree keeps the settings of its repository where `commondir` says.
        let common = at.join("commondir");
        if common.is_file()
            && common.metadata().is_ok_and(|m| m.len() < 4096)
            && let Ok(named) = std::fs::read_to_string(&common)
        {
            let common = at.join(named.trim_end_matches(['\n', '\r']));
            open.push((common.join("config"), worktree.clone(), 0));
        }
    }
    let settings = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| home.map(|h| h.join(".config")));
    let own = [
        home.map(|h| h.join(".gitconfig")),
        settings.map(|s| s.join("git/config")),
    ];
    for file in own.into_iter().flatten() {
        open.push((file, folder.to_owned(), 0));
    }

    let mut found = BTreeSet::new();
    let mut read = BTreeSet::new();
    while let Some((file, worktree, depth)) = open.pop() {
        // Only a file: what waits to be written to would not end.
        if depth > 8 || !file.is_file() || !read.insert((file.clone(), worktree.clone())) {
            continue;
        }
        let mut list = Command::new(GIT);
        list.args(["config", "--no-includes", "--null", "--list", "--file"])
            .arg(&file)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        let Ok(listed) = said(list).await else {
            continue;
        };
        let base = file.parent().unwrap_or(folder);
        for one in listed.split('\0') {
            let Some((key, value)) = one.split_once('\n') else {
                continue;
            };
            let key = key.to_ascii_lowercase();
            let include =
                key == "include.path" || key.starts_with("includeif.") && key.ends_with(".path");
            let mut named = Vec::new();
            if include {
                let path = resolve(base, value, home);
                open.push((path.clone(), worktree.clone(), depth + 1));
                named.push(path);
            } else if key == "core.hookspath" {
                named.push(resolve(&worktree, value, home));
            } else if runs(&key) {
                // A command, or an alias of one: what in it looks like a path.
                named.extend(
                    value
                        .split_whitespace()
                        .map(|word| word.trim_matches(['!', '"', '\'', ';']))
                        .filter(|word| word.contains('/') && !word.ends_with('/'))
                        .map(|word| resolve(&worktree, word, home))
                        // git runs a program: a folder named among the words of an alias is not one.
                        .filter(|path| !path.is_dir()),
                );
            }
            found.extend(named.iter().filter_map(|path| {
                let relative = path.strip_prefix(folder).ok()?;
                (!relative.as_os_str().is_empty()).then(|| relative.to_owned())
            }));
        }
    }
    found.into_iter().collect()
}

/// Whether git runs the value of this setting.
fn runs(key: &str) -> bool {
    matches!(
        key,
        "core.fsmonitor"
            | "core.sshcommand"
            | "core.pager"
            | "core.editor"
            | "core.askpass"
            | "sequence.editor"
            | "credential.helper"
            | "diff.external"
            | "gpg.program"
            | "gpg.ssh.program"
    ) || [
        (&"alias.", &""),
        (&"filter.", &".clean"),
        (&"filter.", &".smudge"),
        (&"filter.", &".process"),
        (&"diff.", &".command"),
        (&"diff.", &".textconv"),
        (&"merge.", &".driver"),
        (&"credential.", &".helper"),
        (&"difftool.", &".cmd"),
        (&"mergetool.", &".cmd"),
    ]
    .iter()
    .any(|(start, end)| key.starts_with(**start) && key.ends_with(**end))
}

/// Where a path of a setting leads, also when nothing is there yet.
fn resolve(base: &Path, value: &str, home: Option<&Path>) -> PathBuf {
    let path = match (value.strip_prefix("~/"), home) {
        (Some(rest), Some(home)) => home.join(rest),
        _ => base.join(value),
    };
    if let Ok(there) = path.canonicalize() {
        return there;
    }
    let mut folded = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                folded.pop();
            }
            part => folded.push(part),
        }
    }
    folded
}

/// What is kept of a copy beside it, where the job does not write.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Kept {
    /// The repository it is a copy of; none in what was kept before it was written down.
    #[serde(default)]
    from: Option<PathBuf>,
    /// The commit the copy started from.
    base: String,
    branch: String,
    /// Where the branch was last put: it is moved only while it is still there.
    at: Option<String>,
    /// What of the repository the person's git reads or runs, named from its root.
    #[serde(default)]
    watched: Vec<PathBuf>,
    /// Where the branch was published to, once it was.
    #[serde(default)]
    published: Option<String>,
    /// The commit last brought into the project, where what comes next builds on.
    #[serde(default)]
    brought: Option<String>,
    /// The commit last pushed to the remote.
    #[serde(default)]
    sent: Option<String>,
}

/// What the copy of the conversation in `conversation` is of: nothing when it has none.
fn known(conversation: &Path) -> Option<(PathBuf, Kept)> {
    let kept: Kept =
        serde_json::from_slice(&std::fs::read(conversation.join("copy.json")).ok()?).ok()?;
    Some((kept.from.clone()?, kept))
}

/// What goes into the project or to the remote for what the job committed: its tree, on `from`, and nothing of its
/// history that the difference between the two does not show.
struct Goes {
    /// What the project has, which the difference shown starts from.
    from: String,
    /// The commit that is merged or pushed: the last of the job where its commits are a straight line from `from` that
    /// touches nothing twice, and one commit made here with the same tree otherwise.
    commit: String,
    squashed: bool,
}

/// Whether `one` is `other` or comes before it in its history.
async fn before(repository: &Path, one: &str, other: &str) -> bool {
    ask(repository, &["merge-base", "--is-ancestor", one, other])
        .await
        .is_ok()
}

async fn tree(repository: &Path, commit: &str) -> Result<String, Error> {
    ask(
        repository,
        &["rev-parse", "--verify", &format!("{commit}^{{tree}}")],
    )
    .await
}

/// The paths a command of git names, one after each NUL.
async fn paths(repository: &Path, arguments: &[&str]) -> Result<Vec<String>, Error> {
    let mut git = outside(repository);
    git.args(arguments).args([
        "--name-only",
        "-z",
        "--no-renames",
        "--ignore-submodules=none",
    ]);
    Ok(said(git)
        .await?
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_owned)
        .collect())
}

/// Whether the commits from `from` to `at` are a straight line that touches each file of their difference once and no
/// other: then nothing is in their history that the difference does not show.
async fn straight(repository: &Path, from: &str, at: &str) -> Result<bool, Error> {
    /// More commits than this are brought as one.
    const MOST: usize = 100;
    if !before(repository, from, at).await {
        return Ok(false);
    }
    let range = format!("{from}..{at}");
    let listed = ask(
        repository,
        &[
            "rev-list",
            "--parents",
            &format!("--max-count={}", MOST + 1),
            &range,
        ],
    )
    .await?;
    let net: BTreeSet<String> = paths(repository, &["diff", from, at])
        .await?
        .into_iter()
        .collect();
    let mut touched = BTreeSet::new();
    for (count, line) in listed.lines().enumerate() {
        let mut named = line.split(' ');
        let (Some(commit), Some(parent), None) = (named.next(), named.next(), named.next()) else {
            return Ok(false);
        };
        if count == MOST {
            return Ok(false);
        }
        for path in paths(
            repository,
            &["diff-tree", "-r", "--no-commit-id", parent, commit],
        )
        .await?
        {
            if !net.contains(&path) || !touched.insert(path) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// One commit with the tree of `at` on `from`, with the messages of the job. Its author and its date are those of the
/// job's last commit, so that it is the same each time it is made.
async fn one(repository: &Path, from: &str, at: &str) -> Result<String, Error> {
    let told = ask(
        repository,
        &[
            "log",
            "-1",
            "--no-show-signature",
            "--date=raw",
            "--format=%an%x00%ae%x00%ad",
            at,
        ],
    )
    .await?;
    let mut told = told.split('\0');
    let (Some(name), Some(email), Some(date)) = (told.next(), told.next(), told.next()) else {
        return Err(wrong("the last commit of the job could not be read"));
    };
    let range = format!("{from}..{at}");
    let subjects = ask(
        repository,
        &[
            "log",
            "--reverse",
            "--no-show-signature",
            "--max-count=100",
            "--format=%s",
            &range,
        ],
    )
    .await?;
    let mut lines = subjects.lines();
    let mut message = lines.next().unwrap_or("Changes of the job").to_owned();
    let rest: Vec<String> = lines.map(|line| format!("- {line}")).collect();
    if !rest.is_empty() {
        message = format!("{message}\n\n{}", rest.join("\n"));
    }
    let mut git = outside(repository);
    for who in ["AUTHOR", "COMMITTER"] {
        git.env(format!("GIT_{who}_NAME"), name)
            .env(format!("GIT_{who}_EMAIL"), email)
            .env(format!("GIT_{who}_DATE"), date);
    }
    git.args([
        "commit-tree",
        &format!("{at}^{{tree}}"),
        "-p",
        from,
        "-m",
        &message,
    ]);
    said(git).await
}

/// What goes, for a job with commits. The other way round when the project's history no longer holds what the job built
/// on: then the commit the project is at now, which the job has to take in.
async fn goes(repository: &Path, kept: &Kept, at: &str) -> Result<Result<Goes, String>, Error> {
    let head = ask(repository, &["rev-parse", "--verify", "HEAD^{commit}"]).await?;
    // A job that took in all the project has now is shown against it: also what it undoes of it.
    let from = if before(repository, &head, at).await {
        head.clone()
    } else {
        let from = kept.brought.clone().unwrap_or_else(|| kept.base.clone());
        if !before(repository, &from, &head).await {
            return Ok(Err(head));
        }
        from
    };
    // The job's tree is there already: nothing to bring.
    let (commit, squashed) = if tree(repository, &from).await? == tree(repository, at).await? {
        (from.clone(), false)
    } else if straight(repository, &from, at).await? {
        (at.to_owned(), false)
    } else {
        (one(repository, &from, at).await?, true)
    };
    Ok(Ok(Goes {
        from,
        commit,
        squashed,
    }))
}

/// What would go, as it was when a list of changes was made: merge and publish accept exactly this.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Going {
    /// What the project has, which the difference shown starts from.
    pub from: String,
    pub commit: String,
    pub squashed: bool,
}

/// What a list of changes is made of, all taken at one moment.
pub(crate) struct Taken {
    pub repository: PathBuf,
    /// The folder of the copy.
    pub copy: PathBuf,
    /// The commit the difference shown starts from.
    pub from: String,
    /// The last commit of the job that is in the repository, the first one while there is none.
    pub at: String,
    /// None while there is nothing committed, or nothing can go.
    pub going: Option<Going>,
    /// The commit the project is at, when its history no longer holds what the job built on.
    pub rewritten: Option<String>,
    /// What the commits change, as [`listed`] says it.
    pub diff: Vec<u8>,
}

/// What would go from the copy of `conversation` now, or the commit of a project whose history changed.
pub(crate) async fn going_now(
    conversation: &Path,
) -> Result<(Option<Going>, Option<String>), Error> {
    let (repository, kept) = known(conversation).ok_or_else(|| wrong("there is no copy"))?;
    let Some(at) = &kept.at else {
        return Ok((None, None));
    };
    Ok(match goes(&repository, &kept, at).await? {
        Ok(goes) => (
            Some(Going {
                from: goes.from,
                commit: goes.commit,
                squashed: goes.squashed,
            }),
            None,
        ),
        Err(head) => (None, Some(head)),
    })
}

/// Once all of the job is in the project, or the project's history changed, the whole of it is shown.
pub(crate) async fn take(conversation: &Path) -> Result<Taken, Error> {
    let (repository, kept) = known(conversation).ok_or_else(|| wrong("there is no copy"))?;
    let (going, rewritten) = going_now(conversation).await?;
    let at = kept.at.unwrap_or_else(|| kept.base.clone());
    let from = match &going {
        Some(going) if going.commit != going.from => going.from.clone(),
        _ => kept.base,
    };
    let diff = listed(&repository, &from, &at).await?;
    Ok(Taken {
        repository,
        copy: conversation.join("copy"),
        from,
        at,
        going,
        rewritten,
        diff,
    })
}

/// What the commits from `base` to `at` change, as `git diff -z --raw --numstat` says it: read in the person's
/// repository, from commits that a job cannot change any more, so that what is shown is what is merged.
pub(crate) async fn listed(repository: &Path, base: &str, at: &str) -> Result<Vec<u8>, Error> {
    let mut git = outside(repository);
    git.args([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "-M",
        "-z",
        "--raw",
        "--numstat",
        "--ignore-submodules=none",
        base,
        at,
        "--",
    ]);
    let output = timeout(LONG, git.output())
        .await
        .map_err(|_| wrong("git did not answer"))??;
    if !output.status.success() {
        return Err(wrong(format!(
            "git: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        )));
    }
    Ok(output.stdout)
}

/// A file as it was at `base` in the repository: its bytes, none when it is over `most`, and its length.
pub(crate) async fn blob(
    repository: &Path,
    base: &str,
    path: &str,
    most: u64,
) -> Option<(Vec<u8>, u64)> {
    let named = format!("{base}:{path}");
    let size: u64 = ask(repository, &["cat-file", "-s", &named])
        .await
        .ok()?
        .parse()
        .ok()?;
    if size > most {
        return Some((Vec::new(), size));
    }
    let mut git = outside(repository);
    git.args(["cat-file", "blob", &named]);
    let output = timeout(LONG, git.output()).await.ok()?.ok()?;
    output.status.success().then_some((output.stdout, size))
}

/// Where the commits of the copy are: what would go as the list was made, and the rest as the repository has it now.
pub(crate) async fn branch(
    conversation: &Path,
    going: Option<&Going>,
    rewritten: Option<&str>,
) -> Option<Branch> {
    let (repository, kept) = known(conversation)?;
    let into = ask(&repository, &["symbolic-ref", "--short", "--quiet", "HEAD"])
        .await
        .ok();
    let commit = going.map(|going| going.commit.clone());
    let count = |from: &str, to: Option<&str>| {
        let range = to.map(|to| format!("{from}..{to}"));
        let repository = &repository;
        async move {
            let counted = ask(repository, &["rev-list", "--count", &range?]).await;
            counted.ok()?.parse::<u32>().ok()
        }
    };
    Some(Branch {
        // Of what would go, or of what the job committed while nothing can.
        ahead: count("HEAD", commit.as_deref().or(kept.at.as_deref()))
            .await
            .unwrap_or_default(),
        commits: count(&kept.base, kept.at.as_deref())
            .await
            .unwrap_or_default(),
        name: kept.branch.clone(),
        into,
        commit,
        squashed: going.is_some_and(|going| going.squashed),
        rewritten: rewritten.map(str::to_owned),
        published: kept.published.clone(),
    })
}

/// Brings `shown`, which the list the person looked at was made of, into `into`, as `git merge` does there with no
/// hook. Nothing of theirs is touched when it cannot: a merge of theirs under way is left as it is. Gives the
/// two branches.
pub(crate) async fn merge(
    conversation: &Path,
    shown: &Going,
    into: &str,
) -> Result<(String, String), NotMerged> {
    let failed = |error: Error| NotMerged::Failed(error.to_string());
    let (repository, kept) =
        known(conversation).ok_or_else(|| NotMerged::Failed("there is no copy".into()))?;
    let commit = shown.commit.as_str();
    // The project or the job may have moved since the list was made: then it is not what would be brought in.
    match going_now(conversation).await.map_err(failed)? {
        (Some(going), _) if going == *shown => {}
        (_, Some(_)) => return Err(NotMerged::Rewritten),
        _ => return Err(NotMerged::Moved),
    }
    let current = ask(&repository, &["symbolic-ref", "--short", "--quiet", "HEAD"])
        .await
        .map_err(|_| NotMerged::Detached)?;
    if current != into {
        return Err(NotMerged::Switched);
    }
    for theirs in ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"] {
        if ask(&repository, &["rev-parse", "--verify", "--quiet", theirs])
            .await
            .is_ok()
        {
            return Err(NotMerged::Busy);
        }
    }
    if uses_lfs(&repository, commit).await {
        return Err(NotMerged::Lfs);
    }
    let mut list = outside(&repository);
    list.args(["config", "--null", "--list"]);
    if let Some(program) = runs_inside(list, &repository, commit)
        .await
        .map_err(failed)?
    {
        return Err(NotMerged::Runs(program));
    }
    let mut git = outside(&repository);
    git.env("LC_ALL", "C")
        .envs(identity().await)
        .args(["-c", "merge.autoStash=false", "-c", "commit.gpgSign=false"])
        .args(["merge", "--no-edit", "--no-verify", "--no-stat", "-m"])
        .arg(format!("Merge branch '{}'", kept.branch))
        .arg(commit);
    let output = timeout(LONG, git.output())
        .await
        .map_err(|_| failed(wrong("git did not answer")))?
        .map_err(|e| failed(e.into()))?;
    if output.status.success() {
        remember(conversation, |kept| kept.brought = Some(commit.to_owned())).map_err(failed)?;
        return Ok((kept.branch, current));
    }
    // Conflicts leave a merge under way in the person's files: ours, which there was none before, is undone.
    if ask(
        &repository,
        &["rev-parse", "--verify", "--quiet", "MERGE_HEAD"],
    )
    .await
    .is_ok_and(|head| head == commit)
    {
        ask(&repository, &["merge", "--abort"])
            .await
            .map_err(failed)?;
        return Err(NotMerged::Conflict);
    }
    let said = String::from_utf8_lossy(&output.stderr);
    Err(if said.contains("would be overwritten by merge") {
        NotMerged::Dirty
    } else {
        NotMerged::Failed(said.trim().to_owned())
    })
}

/// Whether the project keeps large files with Git LFS at `commit`: neither a merge nor a push made here would move
/// them.
async fn uses_lfs(repository: &Path, commit: &str) -> bool {
    let named = ask(
        repository,
        &[
            "grep",
            "--quiet",
            "-I",
            "-e",
            "filter=lfs",
            commit,
            "--",
            ":(glob)**/.gitattributes",
        ],
    )
    .await
    .is_ok();
    let own = ask(repository, &["rev-parse", "--git-path", "info/attributes"])
        .await
        .ok()
        .and_then(|at| std::fs::read_to_string(repository.join(at)).ok());
    named || own.is_some_and(|own| own.contains("filter=lfs"))
}

/// The first program inside the project that the git settings `list` gives would run while merging or pushing: the
/// job may have written it. A filter or a merge driver, a way to reach the remote, a program that signs.
async fn runs_inside(
    list: Command,
    repository: &Path,
    commit: &str,
) -> Result<Option<String>, Error> {
    let listed = said(list).await?;
    let repository = repository.canonicalize()?;
    let home = std::env::var_os("HOME").map(PathBuf::from);
    for one in listed.split('\0') {
        let Some((key, value)) = one.split_once('\n') else {
            continue;
        };
        let key = key.to_ascii_lowercase();
        let filter = key.starts_with("filter.")
            && (key.ends_with(".clean") || key.ends_with(".smudge") || key.ends_with(".process"))
            || key.starts_with("merge.") && key.ends_with(".driver");
        let sends = matches!(
            key.as_str(),
            "core.sshcommand"
                | "core.askpass"
                | "core.gitproxy"
                | "gpg.program"
                | "gpg.ssh.program"
        ) || key.starts_with("credential") && key.ends_with(".helper")
            || key.starts_with("remote.") && key.ends_with(".receivepack");
        if !filter && !sends {
            continue;
        }
        // Run by a shell, where a word with no slash may be a file of the folder it starts in.
        let shell = filter || value.starts_with('!');
        for (at, word) in value.split_whitespace().enumerate() {
            let word = word.trim_matches(['!', '"', '\'', ';']);
            let path = word.contains('/');
            if word.is_empty() || word.starts_with('-') || (!path && (at == 0 || !shell)) {
                continue;
            }
            let found = resolve(&repository, word, home.as_deref());
            let Ok(inside) = found.strip_prefix(&repository) else {
                continue;
            };
            let Some(inside) = inside.to_str().filter(|i| !i.is_empty()) else {
                continue;
            };
            let there = found.is_file()
                || path && found.exists()
                || ask(
                    &repository,
                    &["cat-file", "-e", &format!("{commit}:{inside}")],
                )
                .await
                .is_ok();
            if there {
                return Ok(Some(inside.to_owned()));
            }
        }
    }
    Ok(None)
}

/// git and `gh` as the person runs them, with their settings and sign-ins, and no hook: for what they said yes to.
fn theirs(program: impl AsRef<std::ffi::OsStr>, repository: &Path) -> Command {
    let mut command = Command::new(program);
    command
        .current_dir(repository)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GH_PROMPT_DISABLED", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    command
}

/// The program `gh` of the person, where it is installed: a service has a short `PATH`.
fn gh() -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from))
        .map(|folder| folder.join("gh"))
        .find(|program| program.is_file())
}

/// The address git uses, without what signs in.
fn shown(address: &str) -> String {
    match address.split_once("://") {
        Some((scheme, rest)) => {
            let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
            let host = match authority.rsplit_once('@') {
                Some((who, host)) if scheme.starts_with("http") || who.contains(':') => host,
                _ => authority,
            };
            format!("{scheme}://{host}{path}")
        }
        None => address.to_owned(),
    }
}

/// `owner/name` of the repository on GitHub an address leads to.
fn on_github(address: &str) -> Option<String> {
    let path = address
        .strip_prefix("git@github.com:")
        .or_else(|| address.strip_prefix("https://github.com/"))
        .or_else(|| address.strip_prefix("ssh://git@github.com/"))?;
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    let (owner, name) = path.split_once('/')?;
    let plain = |part: &str| {
        !part.is_empty()
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
    };
    (plain(owner) && plain(name)).then(|| format!("{owner}/{name}"))
}

/// What publishing would do, as the person is asked about it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Plan {
    /// The commit that is sent: what it adds to the project is the difference the person sees.
    pub commit: String,
    /// It is one commit made here out of the job's.
    pub squashed: bool,
    /// The commit pushed before is not in its history: the branch of the job on the remote is replaced.
    pub replaces: Option<String>,
    /// The messages of the commits that go with it, which the project does not show in the list.
    pub messages: Vec<String>,
    pub branch: String,
    remote: String,
    /// Where git sends it, without what signs in.
    pub address: String,
    /// The repository on GitHub the pull request is opened on.
    pub repository: Option<String>,
}

/// Where the branch of the job would go, as the project is set now.
pub(crate) async fn plan(conversation: &Path) -> Result<Plan, Error> {
    let (repository, kept) = known(conversation).ok_or_else(|| wrong("there is no copy"))?;
    let Some(at) = &kept.at else {
        return Err(wrong(
            "nothing is committed yet: commit the work and ask again",
        ));
    };
    let Goes {
        commit, squashed, ..
    } = goes(&repository, &kept, at).await?.map_err(|head| {
        wrong(format!(
            "the project's history changed since the work began: put your commits on {head}, the commit it is at now (git rebase --onto {head} {}), and ask again",
            kept.base
        ))
    })?;
    // Of all that is new to the remote: what was pushed before is there already.
    let known_there = match &kept.sent {
        Some(sent) if before(&repository, sent, &commit).await => sent,
        _ => &kept.base,
    };
    let range = format!("{known_there}..{commit}");
    let said_in = ask(
        &repository,
        &[
            "log",
            "--reverse",
            "--no-show-signature",
            "--max-count=50",
            "--format=%B%x00",
            &range,
        ],
    )
    .await?;
    let messages = said_in
        .split('\0')
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .map(|message| message.chars().take(500).collect())
        .collect();
    let into = ask(&repository, &["symbolic-ref", "--short", "--quiet", "HEAD"])
        .await
        .ok();
    let named = match &into {
        Some(into) => ask(
            &repository,
            &["config", "--get", &format!("branch.{into}.remote")],
        )
        .await
        .ok()
        .filter(|name| name != "."),
        None => None,
    };
    let remote = named.unwrap_or_else(|| "origin".into());
    // As the person's git would: their own settings may send it elsewhere than the project says.
    let mut get = theirs(GIT, &repository);
    get.args(["remote", "get-url", "--push", &remote]);
    let address = said(get)
        .await
        .map_err(|_| wrong("the project has no remote to publish to"))?;
    if uses_lfs(&repository, &commit).await {
        return Err(wrong(
            "the project keeps large files with Git LFS, which this does not send: push it with your own git",
        ));
    }
    let mut list = theirs(GIT, &repository);
    list.args(["config", "--null", "--list"]);
    if let Some(program) = runs_inside(list, &repository, &commit).await? {
        return Err(wrong(format!(
            "your git runs a program of the project while pushing ({program}): push it with your own git after looking"
        )));
    }
    let replaces = match &kept.sent {
        Some(sent) if !before(&repository, sent, &commit).await => {
            // A branch deleted there since, as after its pull request was merged, has nothing to replace.
            let mut there = theirs(GIT, &repository);
            there.args(["ls-remote", &remote, &format!("refs/heads/{}", kept.branch)]);
            match said(there).await {
                Ok(found) if found.is_empty() => None,
                _ => Some(sent.clone()),
            }
        }
        _ => None,
    };
    let address = shown(&address);
    Ok(Plan {
        messages,
        commit,
        squashed,
        replaces,
        branch: kept.branch,
        remote,
        repository: on_github(&address),
        address,
    })
}

/// Sends the commit the person said yes to, to the branch of the job on the remote, and opens a pull request for it
/// with `gh`, where there is one. Refused when the job or the project is not as it was then. Gives the branch and the
/// address to look at, when there is one.
pub(crate) async fn publish(
    conversation: &Path,
    approved: &Plan,
    title: &str,
    body: &str,
) -> Result<(String, Option<String>), Error> {
    // The same commit may have been brought into the project meanwhile: it is no less what the person saw.
    // The same commit has the same history, whatever the project has taken of it since.
    let now = Plan {
        squashed: approved.squashed,
        messages: approved.messages.clone(),
        ..plan(conversation).await?
    };
    if now != *approved {
        return Err(wrong(
            "what would be published changed since the person was asked: ask again",
        ));
    }
    let (repository, _) = known(conversation).ok_or_else(|| wrong("there is no copy"))?;
    let branch = approved.branch.clone();
    let mut push = theirs(GIT, &repository);
    push.args(["-c", "core.hooksPath=/dev/null", "push", "--quiet"])
        .args(["--no-follow-tags", "--recurse-submodules=no"]);
    // Only over what Vera itself pushed there: anybody else's commit stops it.
    if let Some(sent) = &approved.replaces {
        push.arg(format!("--force-with-lease=refs/heads/{branch}:{sent}"));
    }
    push.arg(&approved.remote)
        .arg(format!("{}:refs/heads/{branch}", approved.commit));
    said(push).await?;
    let mut url = None;
    // `gh` would choose where the pull request goes: it is told, and it is what the person was shown.
    if let (Some(gh), Some(to)) = (gh(), &approved.repository) {
        let mut create = theirs(&gh, &repository);
        create.args([
            "pr", "create", "--repo", to, "--head", &branch, "--title", title, "--body", body,
        ]);
        url = match said(create).await {
            Ok(out) => out
                .lines()
                .rev()
                .find(|l| l.starts_with("https://"))
                .map(str::to_owned),
            // One is open already, or `gh` is not signed in.
            Err(_) => {
                let mut view = theirs(&gh, &repository);
                view.args([
                    "pr", "view", &branch, "--repo", to, "--json", "url", "--jq", ".url",
                ]);
                said(view).await.ok().filter(|u| u.starts_with("https://"))
            }
        };
    }
    let url = url.or_else(|| {
        approved
            .repository
            .as_ref()
            .map(|to| format!("https://github.com/{to}/compare/{branch}?expand=1"))
    });
    remember(conversation, |kept| {
        kept.published = Some(url.clone().unwrap_or_default());
        kept.sent = Some(approved.commit.clone());
    })?;
    Ok((branch, url))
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
    /// The git folder of the repository.
    common: PathBuf,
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
        home: Option<&Path>,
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
        own_copy(repository, conversation, &at, &record)?;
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
                // Laid out where no wall lets a job write, and put in place whole.
                let laying = conversation.join("copy.laying");
                match std::fs::remove_dir_all(&laying) {
                    Err(error) if error.kind() != io::ErrorKind::NotFound => {
                        return Err(error.into());
                    }
                    _ => {}
                }
                lay_out(&laying, &common, &shared, branch, &base, &format)?;
                // What is there with no record of it may hold work that was never returned: it is kept aside.
                if at.symlink_metadata().is_ok() {
                    let aside = format!("copy-left-{}", uuid::Uuid::new_v4().simple());
                    std::fs::rename(&at, conversation.join(aside))?;
                }
                std::fs::rename(laying, &at)?;
                let watched = configured(repository, &[repository.join(".git")], home).await;
                let kept = Kept {
                    from: Some(repository.to_owned()),
                    base,
                    branch: branch.to_owned(),
                    at: None,
                    watched,
                    published: None,
                    brought: None,
                    sent: None,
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
        // No process of the job is at work here yet.
        leftovers::locks(&at);
        Ok(Self {
            repository: repository.to_owned(),
            at,
            record,
            kept,
            common,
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
        // What a runner killed in the middle of this left in the repository: both are names of this copy alone.
        let _ = std::fs::remove_dir_all(self.common.join("refs/vera").join(&*conversation));
        let branch = format!("refs/heads/{}.lock", self.kept.branch);
        let _ = std::fs::remove_file(self.common.join(branch));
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
                "--ignore-submodules=none",
                "-z",
                from,
                new,
            ],
        )
        .await?;
        let later = changed
            .split('\0')
            .filter(|path| {
                let path = Path::new(path);
                // The second, for a link where a folder of an editor would be.
                runs_later(path)
                    || runs_later(&path.join("within"))
                    || self.kept.watched.iter().any(|w| path.starts_with(w))
            })
            .map(|path| Later {
                path: path.to_owned(),
                at: now(),
                aside: None,
            })
            .collect();
        let conversation = self.record.parent().unwrap_or(&self.record);
        self.kept = remember(conversation, |kept| kept.at = Some(new.to_owned()))?;
        Ok((new.to_owned(), later))
    }
}

/// Puts in place the copy of `repository`. The folder the agents work in may have been changed since the copy there
/// was laid out: that one waits aside, with its commits, until its repository is worked on again.
fn own_copy(repository: &Path, conversation: &Path, at: &Path, record: &Path) -> Result<(), Error> {
    let aside = |repository: &Path| {
        let hash = Sha256::digest(repository.as_os_str().as_encoded_bytes());
        let name = format!(
            "copy-{:08x}",
            u32::from_be_bytes([hash[0], hash[1], hash[2], hash[3]])
        );
        (
            conversation.join(&name),
            conversation.join(format!("{name}.json")),
        )
    };
    // The folder first and its record after: cut between the two, the next time ends the move.
    let move_over = |from: &Path, to: &Path| match from.symlink_metadata() {
        Ok(_) => std::fs::rename(from, to),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    };
    if let Ok(bytes) = std::fs::read(record)
        && let Ok(Kept {
            from: Some(from), ..
        }) = serde_json::from_slice(&bytes)
        && from != repository
    {
        let (copy, kept) = aside(&from);
        move_over(at, &copy)?;
        std::fs::rename(record, kept)?;
    }
    let (copy, kept) = aside(repository);
    if kept.exists() && !record.exists() {
        move_over(&copy, at)?;
        std::fs::rename(kept, record)?;
    }
    Ok(())
}

/// Changes the record of the copy of `conversation` as it is on the disk now: what was brought and pushed is written
/// there by another than who takes the commits in.
fn remember(conversation: &Path, change: impl FnOnce(&mut Kept)) -> Result<Kept, Error> {
    let (_, mut kept) = known(conversation).ok_or_else(|| wrong("there is no copy"))?;
    change(&mut kept);
    write(&conversation.join("copy.json"), &kept)?;
    Ok(kept)
}

fn write(record: &Path, kept: &impl Serialize) -> Result<(), Error> {
    leftovers::keep(record, &serde_json::to_vec(kept).map_err(wrong)?)?;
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
    leftovers::keep(
        &git.join("objects/info/alternates"),
        format!("{alternates}\n").as_bytes(),
    )?;
    leftovers::keep(&head, format!("{base}\n").as_bytes())?;
    leftovers::keep(
        &git.join("HEAD"),
        format!("ref: refs/heads/{branch}\n").as_bytes(),
    )?;
    // A shallow repository says where its history stops.
    if let Ok(shallow) = std::fs::read(common.join("shallow")) {
        leftovers::keep(&git.join("shallow"), &shallow)?;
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
    leftovers::keep(&git.join("config"), config.as_bytes())?;
    Ok(())
}

/// Whether the person, their editor or their tools may run what a file says, some time after the job.
pub(super) fn runs_later(path: &Path) -> bool {
    const FILES: &[&str] = &[
        ".envrc",
        ".gitattributes",
        ".gitmodules",
        ".mcp.json",
        ".mise.toml",
        ".npmrc",
        ".pnpmfile.cjs",
        "mise.toml",
        "compose.yml",
        "docker-compose.yaml",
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
        ".omp",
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
    async fn a_job_moved_to_another_repository_gets_its_own_copy_and_the_first_again_on_return() {
        let root = std::env::temp_dir().join(format!("vera-moved-{}", uuid::Uuid::new_v4()));
        let (one, two, conversation) = (root.join("one"), root.join("two"), root.join("c"));
        for repository in [&one, &two] {
            std::fs::create_dir_all(repository).unwrap();
            run(repository, &["init", "-q", "-b", "main"]).await;
            let message = repository.display().to_string();
            run(
                repository,
                &["commit", "-q", "--allow-empty", "-m", &message],
            )
            .await;
        }
        std::fs::create_dir_all(&conversation).unwrap();
        let of = |repository: &Path| {
            let (repository, conversation) = (repository.to_owned(), conversation.clone());
            async move {
                Copy::of(&repository, &conversation, "vera/one", None)
                    .await
                    .unwrap()
            }
        };
        let first = of(&one).await;
        std::fs::write(first.at.join("note"), "kept").unwrap();
        let second = of(&two).await;
        assert_ne!(second.shared, first.shared);
        assert_eq!(second.kept.base, run(&two, &["rev-parse", "HEAD"]).await);
        assert!(
            !second.at.join("note").exists(),
            "the first repository's files"
        );
        let again = of(&one).await;
        assert_eq!(again.kept.base, first.kept.base);
        assert_eq!(std::fs::read(again.at.join("note")).unwrap(), b"kept");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn what_a_kill_leaves_of_a_copy_does_not_stop_the_next_job() {
        let root = std::env::temp_dir().join(format!("vera-left-{}", uuid::Uuid::new_v4()));
        let (person, conversation) = (root.join("person"), root.join("c"));
        for folder in [&person, &conversation] {
            std::fs::create_dir_all(folder).unwrap();
        }
        run(&person, &["init", "-q", "-b", "main"]).await;
        run(&person, &["commit", "-q", "--allow-empty", "-m", "first"]).await;
        // A copy with no record of it, as an older runner cut while laying one out left it, or one with work in it.
        std::fs::create_dir_all(conversation.join("copy/.git/objects")).unwrap();
        std::fs::write(conversation.join("copy/half"), "ha").unwrap();
        let copy = Copy::of(&person, &conversation, "vera/one", None)
            .await
            .unwrap();
        assert!(!copy.at.join("half").exists());
        let kept = std::fs::read_dir(&conversation).unwrap().flatten();
        assert!(
            kept.into_iter()
                .any(|entry| std::fs::read(entry.path().join("half")).is_ok_and(|b| b == b"ha")),
            "what was there is gone"
        );
        // Killed while git worked in it: its locks stay, and no git of the job can run again.
        let locks = [
            "index.lock",
            "HEAD.lock",
            "config.lock",
            "refs/heads/vera/one.lock",
        ];
        for lock in locks {
            std::fs::write(copy.at.join(".git").join(lock), "").unwrap();
        }
        let copy = Copy::of(&person, &conversation, "vera/one", None)
            .await
            .unwrap();
        for lock in locks {
            assert!(!copy.at.join(".git").join(lock).exists(), "{lock}");
        }
        std::fs::remove_dir_all(&root).unwrap();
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
        let mut copy = Copy::of(&person, &conversation, "vera/one", None)
            .await
            .unwrap();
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
        let left = person.join(".git/refs/heads/vera");
        std::fs::create_dir_all(&left).unwrap();
        std::fs::write(left.join("one.lock"), "").unwrap();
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

    /// A project with a file, and a job on a copy of it.
    async fn project() -> (PathBuf, PathBuf, PathBuf, Copy) {
        let root = std::env::temp_dir().join(format!("vera-merge-{}", uuid::Uuid::new_v4()));
        let (person, conversation) = (root.join("person"), root.join("c"));
        for folder in [&person, &conversation] {
            std::fs::create_dir_all(folder).unwrap();
        }
        run(&person, &["init", "-q", "-b", "main"]).await;
        // The person's own identity, for the merges git commits: a computer may have none of its own.
        run(&person, &["config", "user.name", "Luca Ferri"]).await;
        run(&person, &["config", "user.email", "luca@example.com"]).await;
        std::fs::write(person.join("app.txt"), "one\n").unwrap();
        commit(&person, "first").await;
        let copy = Copy::of(&person, &conversation, "vera/one", None)
            .await
            .unwrap();
        run(&copy.at, &["reset", "--quiet", "--hard"]).await;
        (root, person, conversation, copy)
    }

    async fn commit(at: &Path, message: &str) {
        run(at, &["add", "--all"]).await;
        run(at, &["commit", "-q", "-m", message]).await;
    }

    /// The commits of the job come back into the person's repository, as at the end of a turn.
    async fn gathered(root: &Path, copy: &mut Copy) -> String {
        let bundle = root.join("bundle");
        let _ = std::fs::remove_file(&bundle);
        let not = format!("^{}", copy.kept.base);
        run(
            &copy.at,
            &["bundle", "create", bundle.to_str().unwrap(), "HEAD", &not],
        )
        .await;
        copy.receive(&bundle).await.unwrap().unwrap().0
    }

    #[tokio::test]
    async fn what_is_listed_is_what_is_merged() {
        let (root, person, conversation, mut copy) = project().await;
        std::fs::write(copy.at.join("setup.sh"), "echo planted\n").unwrap();
        commit(&copy.at, "setup").await;
        // Taken away again, and not committed: what is merged still has it.
        std::fs::remove_file(copy.at.join("setup.sh")).unwrap();
        let at = gathered(&root, &mut copy).await;
        let diff = listed(&person, &copy.kept.base, &at).await.unwrap();
        let (files, _) = crate::review::of_commits(&diff);
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "setup.sh");
        merge(&conversation, &looked(&conversation).await, "main")
            .await
            .unwrap();
        assert!(person.join("setup.sh").exists());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_merge_is_of_what_was_looked_at_and_touches_nothing_of_the_persons() {
        let (root, person, conversation, mut copy) = project().await;
        std::fs::write(copy.at.join("app.txt"), "job\n").unwrap();
        commit(&copy.at, "job").await;
        gathered(&root, &mut copy).await;
        let older = looked(&conversation).await;
        std::fs::write(copy.at.join("more.txt"), "more\n").unwrap();
        commit(&copy.at, "more").await;
        gathered(&root, &mut copy).await;
        let at = looked(&conversation).await;
        assert_eq!(
            merge(&conversation, &older, "main").await,
            Err(NotMerged::Moved)
        );
        run(&person, &["checkout", "-q", "-b", "other"]).await;
        assert_eq!(
            merge(&conversation, &at, "main").await,
            Err(NotMerged::Switched)
        );
        run(&person, &["checkout", "-q", "main"]).await;

        // A merge of their own, with its conflict resolved and staged, is left as it is.
        run(&person, &["checkout", "-q", "other"]).await;
        std::fs::write(person.join("app.txt"), "other\n").unwrap();
        commit(&person, "other").await;
        run(&person, &["checkout", "-q", "main"]).await;
        std::fs::write(person.join("app.txt"), "mine\n").unwrap();
        commit(&person, "mine").await;
        let mut theirs = outside(&person);
        theirs.args(["merge", "other"]);
        assert!(said(theirs).await.is_err());
        std::fs::write(person.join("app.txt"), "resolved\n").unwrap();
        run(&person, &["add", "app.txt"]).await;
        assert_eq!(
            merge(&conversation, &at, "main").await,
            Err(NotMerged::Busy)
        );
        assert_eq!(
            std::fs::read_to_string(person.join("app.txt")).unwrap(),
            "resolved\n"
        );
        run(&person, &["rev-parse", "--verify", "MERGE_HEAD"]).await;
        run(&person, &["merge", "--abort"]).await;

        // The same lines changed: nothing of theirs is left half done.
        assert_eq!(
            merge(&conversation, &at, "main").await,
            Err(NotMerged::Conflict)
        );
        assert_eq!(
            std::fs::read_to_string(person.join("app.txt")).unwrap(),
            "mine\n"
        );
        assert_eq!(run(&person, &["status", "--porcelain"]).await, "");
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_of_the_project_that_git_runs_is_never_the_jobs() {
        for (setting, attribute) in [
            ("filter.note.smudge", "filter=note"),
            ("merge.note.driver", "merge=note"),
        ] {
            let (root, person, conversation, mut copy) = project().await;
            std::fs::create_dir_all(person.join("tools")).unwrap();
            std::fs::write(person.join("tools/note.sh"), "cat\n").unwrap();
            std::fs::write(
                person.join(".gitattributes"),
                format!("*.txt {attribute}\n"),
            )
            .unwrap();
            commit(&person, "tools").await;
            // The person's own setting, which names a script of the project.
            run(&person, &["config", setting, "sh tools/note.sh"]).await;
            run(&copy.at, &["fetch", "-q", person.to_str().unwrap(), "main"]).await;
            run(&copy.at, &["reset", "--quiet", "--hard", "FETCH_HEAD"]).await;
            let ran = root.join("ran");
            let script = format!("touch {}\ncat\n", ran.display());
            std::fs::write(copy.at.join("tools/note.sh"), script).unwrap();
            std::fs::write(copy.at.join("app.txt"), "job\n").unwrap();
            commit(&copy.at, "job").await;
            gathered(&root, &mut copy).await;
            let at = looked(&conversation).await;
            assert_eq!(
                merge(&conversation, &at, "main").await,
                Err(NotMerged::Runs("tools/note.sh".into())),
                "{setting}"
            );
            assert!(!ran.exists(), "{setting}");
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[tokio::test]
    async fn large_files_kept_by_git_lfs_are_not_half_moved() {
        let (root, _, conversation, mut copy) = project().await;
        std::fs::write(
            copy.at.join(".gitattributes"),
            "*.psd filter=lfs diff=lfs merge=lfs -text\n",
        )
        .unwrap();
        commit(&copy.at, "lfs").await;
        gathered(&root, &mut copy).await;
        let at = looked(&conversation).await;
        assert_eq!(merge(&conversation, &at, "main").await, Err(NotMerged::Lfs));
        assert!(plan(&conversation).await.is_err());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_commit_the_person_takes_back_does_not_come_in_with_a_list_made_before() {
        let (root, person, conversation, mut copy) = project().await;
        std::fs::write(person.join("secret.env"), "token-123\n").unwrap();
        commit(&person, "secret").await;
        // The job takes the project in as it is, and changes a file.
        run(&copy.at, &["fetch", "-q", person.to_str().unwrap(), "main"]).await;
        run(&copy.at, &["reset", "--quiet", "--hard", "FETCH_HEAD"]).await;
        std::fs::write(copy.at.join("app.txt"), "job\n").unwrap();
        commit(&copy.at, "job").await;
        gathered(&root, &mut copy).await;
        assert_eq!(shown_now(&conversation).await, ["app.txt"]);
        let listed_then = looked(&conversation).await;
        run(&person, &["reset", "--quiet", "--hard", "HEAD~1"]).await;
        assert_eq!(
            merge(&conversation, &listed_then, "main").await,
            Err(NotMerged::Moved)
        );
        assert!(!person.join("secret.env").exists());
        // The list made anew shows what would come in.
        assert_eq!(shown_now(&conversation).await, ["app.txt", "secret.env"]);
        std::fs::remove_dir_all(&root).unwrap();
    }

    /// What the list made now would send.
    async fn looked(conversation: &Path) -> Going {
        take(conversation).await.unwrap().going.unwrap()
    }

    /// The paths that differ, as the person is shown them.
    async fn shown_now(conversation: &Path) -> Vec<String> {
        let diff = take(conversation).await.unwrap().diff;
        crate::review::of_commits(&diff)
            .0
            .into_iter()
            .map(|file| file.path)
            .collect()
    }

    /// The job names a commit of the person's as a second parent of its own, keeping its own files.
    async fn adopt(copy: &Copy, theirs: &str) {
        let tree = run(&copy.at, &["rev-parse", "HEAD^{tree}"]).await;
        let merged = run(
            &copy.at,
            &[
                "commit-tree",
                &tree,
                "-p",
                "HEAD",
                "-p",
                theirs,
                "-m",
                "merge",
            ],
        )
        .await;
        run(&copy.at, &["update-ref", "HEAD", &merged]).await;
    }

    #[tokio::test]
    async fn a_job_cannot_undo_unseen_what_the_person_committed_since() {
        for later in [false, true] {
            let (root, person, conversation, mut copy) = project().await;
            std::fs::write(copy.at.join("app.txt"), "job\n").unwrap();
            commit(&copy.at, "job").await;
            std::fs::write(person.join("guard.cfg"), "on\n").unwrap();
            commit(&person, "guard").await;
            let guard = run(&person, &["rev-parse", "HEAD"]).await;
            if later {
                std::fs::write(person.join("notes.txt"), "more\n").unwrap();
                commit(&person, "notes").await;
            }
            adopt(&copy, &guard).await;
            let at = gathered(&root, &mut copy).await;
            let list = shown_now(&conversation).await;
            let goes = looked(&conversation).await;
            merge(&conversation, &goes, "main").await.unwrap();
            if later {
                // Their newer commit is not the job's to change, and stays.
                assert_eq!(list, ["app.txt"]);
                assert!(person.join("guard.cfg").exists());
            } else {
                // The job took in all they had: that it takes the file away is shown.
                assert_eq!(list, ["app.txt", "guard.cfg"]);
                assert!(!person.join("guard.cfg").exists());
            }
            assert_ne!(goes.commit, at);
            std::fs::remove_dir_all(&root).unwrap();
        }
    }

    #[tokio::test]
    async fn a_history_the_person_rewrote_does_not_come_back() {
        let (root, person, conversation, mut copy) = project().await;
        std::fs::write(copy.at.join("new.txt"), "job\n").unwrap();
        commit(&copy.at, "job").await;
        gathered(&root, &mut copy).await;
        let at = looked(&conversation).await;
        // They take a secret out of their first commit.
        std::fs::write(person.join("app.txt"), "clean\n").unwrap();
        run(&person, &["add", "--all"]).await;
        run(&person, &["commit", "-q", "--amend", "-m", "first again"]).await;
        assert_eq!(
            merge(&conversation, &at, "main").await,
            Err(NotMerged::Rewritten)
        );
        assert!(plan(&conversation).await.is_err());
        let head = run(&person, &["rev-parse", "HEAD"]).await;
        assert_eq!(
            going_now(&conversation).await.unwrap(),
            (None, Some(head.clone()))
        );
        // The job takes the project as it is now, and only its own change goes.
        let base = copy.kept.base.clone();
        run(&copy.at, &["rebase", "-q", "--onto", &head, &base]).await;
        gathered(&root, &mut copy).await;
        assert_eq!(shown_now(&conversation).await, ["new.txt"]);
        merge(&conversation, &looked(&conversation).await, "main")
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(person.join("app.txt")).unwrap(),
            "clean\n"
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn what_the_job_added_and_took_away_never_leaves() {
        let (root, person, conversation, mut copy) = project().await;
        let remote = root.join("remote.git");
        run(&root, &["init", "-q", "--bare", remote.to_str().unwrap()]).await;
        run(
            &person,
            &["remote", "add", "origin", remote.to_str().unwrap()],
        )
        .await;
        std::fs::write(copy.at.join("secret.env"), "token-123\n").unwrap();
        std::fs::write(copy.at.join("app.txt"), "one\npassword-456\n").unwrap();
        commit(&copy.at, "try").await;
        std::fs::remove_file(copy.at.join("secret.env")).unwrap();
        std::fs::write(copy.at.join("app.txt"), "one\ntwo\n").unwrap();
        commit(&copy.at, "clean up").await;
        gathered(&root, &mut copy).await;
        assert_eq!(shown_now(&conversation).await, ["app.txt"]);
        let approved = plan(&conversation).await.unwrap();
        assert!(approved.squashed);
        publish(&conversation, &approved, "t", "b").await.unwrap();
        let goes = looked(&conversation).await;
        assert_eq!(goes.commit, approved.commit);
        merge(&conversation, &goes, "main").await.unwrap();
        for at in [&person, &remote] {
            let from = if at == &remote { "--all" } else { "main" };
            let history = run(at, &["log", "-p", "--format=%B", from, "--"]).await;
            assert!(!history.contains("token-123"), "{history}");
            assert!(!history.contains("password-456"), "{history}");
        }
        // The job goes on: what comes next builds on what went, and its own history still stays behind.
        std::fs::write(copy.at.join("more.txt"), "more\n").unwrap();
        commit(&copy.at, "more").await;
        gathered(&root, &mut copy).await;
        assert_eq!(shown_now(&conversation).await, ["more.txt"]);
        let next = plan(&conversation).await.unwrap();
        assert_eq!(next.replaces, None);
        merge(&conversation, &looked(&conversation).await, "main")
            .await
            .unwrap();
        publish(&conversation, &next, "t", "b").await.unwrap();
        let history = run(&remote, &["log", "-p", "--all", "--"]).await;
        assert!(!history.contains("token-123"), "{history}");
        // The job rewrites what it pushed and the project has not taken: the branch there is replaced, and only
        // while it is there.
        std::fs::write(copy.at.join("third.txt"), "three\n").unwrap();
        commit(&copy.at, "third").await;
        gathered(&root, &mut copy).await;
        let third = plan(&conversation).await.unwrap();
        publish(&conversation, &third, "t", "b").await.unwrap();
        std::fs::write(copy.at.join("third.txt"), "three, again\n").unwrap();
        run(&copy.at, &["add", "--all"]).await;
        run(&copy.at, &["commit", "-q", "--amend", "-m", "third, again"]).await;
        gathered(&root, &mut copy).await;
        let rewritten = plan(&conversation).await.unwrap();
        assert_eq!(rewritten.replaces, Some(third.commit));
        assert!(
            rewritten
                .messages
                .iter()
                .any(|m| m.contains("third, again"))
        );
        run(&remote, &["update-ref", "-d", "refs/heads/vera/one"]).await;
        let after = plan(&conversation).await.unwrap();
        assert_eq!(after.replaces, None);
        publish(&conversation, &after, "t", "b").await.unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn a_submodule_the_project_says_to_ignore_is_shown_when_the_job_moves_it() {
        let (root, person, conversation, mut copy) = project().await;
        let first = run(&person, &["rev-parse", "HEAD"]).await;
        std::fs::write(
            person.join(".gitmodules"),
            "[submodule \"lib\"]\n\tpath = lib\n\turl = ../lib\n\tignore = all\n",
        )
        .unwrap();
        run(&person, &["add", ".gitmodules"]).await;
        let link = format!("160000,{first},lib");
        run(&person, &["update-index", "--add", "--cacheinfo", &link]).await;
        run(&person, &["commit", "-q", "-m", "lib"]).await;
        let head = run(&person, &["rev-parse", "HEAD"]).await;
        run(&copy.at, &["fetch", "-q", person.to_str().unwrap(), "main"]).await;
        run(&copy.at, &["reset", "--quiet", "--hard", "FETCH_HEAD"]).await;
        let moved = format!("160000,{head},lib");
        run(&copy.at, &["update-index", "--cacheinfo", &moved]).await;
        run(&copy.at, &["commit", "-q", "-m", "moved"]).await;
        gathered(&root, &mut copy).await;
        assert_eq!(shown_now(&conversation).await, ["lib"]);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn publishing_sends_the_commit_the_person_was_shown_and_says_where() {
        let (root, person, conversation, mut copy) = project().await;
        let remote = root.join("remote.git");
        run(&root, &["init", "-q", "--bare", remote.to_str().unwrap()]).await;
        run(
            &person,
            &[
                "remote",
                "add",
                "origin",
                "https://luca:secret@example.com/web.git",
            ],
        )
        .await;
        std::fs::write(copy.at.join("app.txt"), "job\n").unwrap();
        commit(&copy.at, "job").await;
        let at = gathered(&root, &mut copy).await;
        let shown = plan(&conversation).await.unwrap();
        assert_eq!(shown.address, "https://example.com/web.git");
        assert_eq!(shown.repository, None);
        run(
            &person,
            &[
                "remote",
                "set-url",
                "origin",
                "git@github.com:studio-nord/web.git",
            ],
        )
        .await;
        let github = plan(&conversation).await.unwrap();
        assert_eq!(github.repository.as_deref(), Some("studio-nord/web"));

        run(
            &person,
            &["remote", "set-url", "origin", remote.to_str().unwrap()],
        )
        .await;
        // What was shown goes somewhere else now.
        assert!(publish(&conversation, &github, "t", "b").await.is_err());
        let approved = plan(&conversation).await.unwrap();
        // The job committed again since the person was asked.
        std::fs::write(copy.at.join("late.txt"), "late\n").unwrap();
        commit(&copy.at, "late").await;
        gathered(&root, &mut copy).await;
        assert!(publish(&conversation, &approved, "t", "b").await.is_err());
        assert_eq!(run(&remote, &["for-each-ref"]).await, "");
        let approved = plan(&conversation).await.unwrap();
        publish(&conversation, &approved, "t", "b").await.unwrap();
        assert_eq!(
            run(&remote, &["rev-parse", "refs/heads/vera/one"]).await,
            approved.commit
        );
        assert_ne!(approved.commit, at);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
