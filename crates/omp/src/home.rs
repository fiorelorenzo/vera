//! The home of the product for one person, as each session finds it: nothing in it says how omp works except what the
//! runner writes for that session. And the text a folder carries for whoever works in it.

use std::{
    io,
    path::{Path, PathBuf},
};
use tokio::io::AsyncReadExt;

/// What omp, a shell or git read as configuration from a home, as omp's discovery, environment and shell snapshot
/// name them.
const HOME: &[&str] = &[
    ".agent",
    ".agents",
    ".bash_login",
    ".bash_profile",
    ".bashrc",
    ".bunfig.toml",
    ".claude",
    ".claude-plugin",
    ".claude.json",
    ".codex",
    ".config/git",
    ".config/opencode",
    ".cursor",
    ".env",
    ".gemini",
    ".gitconfig",
    ".mcp.json",
    ".omp-plugin",
    ".opencode",
    ".profile",
    ".ssh",
    ".ssh.json",
    ".zlogin",
    ".zprofile",
    ".zshenv",
    ".zshrc",
    "bunfig.toml",
];
/// The same in omp's own root, `.omp`, which otherwise holds what it unpacks and caches.
const ROOT: &[&str] = &[
    ".env",
    "agent",
    "auth-broker.token",
    "auth-gateway.token",
    "marketplaces.json",
    "plugins",
    "profiles",
];
/// The folder of omp's agent is where it reads its settings, prompts, rules, servers and tools from, so only what it
/// keeps stays: the sign-ins, its databases and what conversations refer to.
const STATE: &[&str] = &["blobs", "cache", "sessions", "terminal-sessions"];
const DATABASES: &[&str] = &["agent.db", "history.db", "models.db", "transcripts.db"];
/// Ours, in the folder omp is started from.
const OURS: &[&str] = &["arguments.json", "extension.ts", "needed.yml", "reach.ts"];

/// Instructions of a folder are read this far.
const LONGEST: u64 = 64 * 1024;

/// Removes every file omp would take as configuration from `home`. `models` keeps the list of models, which is
/// written over right after.
pub(crate) async fn tidy(home: &Path, models: bool) -> io::Result<()> {
    let ours = home.join("vera");
    for name in HOME {
        remove(&home.join(name), &ours).await?;
    }
    for name in ROOT {
        remove(&home.join(".omp").join(name), &ours).await?;
    }
    keep_only(&home.join("agent"), &ours, |name| {
        STATE.contains(&name)
            || DATABASES.iter().any(|d| name.starts_with(d))
            || (models && name == "models.yml")
    })
    .await?;
    let mut left = tokio::fs::read_dir(&ours).await?;
    while let Some(entry) = left.next_entry().await? {
        let ours_to_write = entry.file_name().to_string_lossy().starts_with("tmp.");
        if ours_to_write && entry.file_type().await?.is_dir() {
            let _ = tokio::fs::remove_dir_all(entry.path()).await;
        }
    }
    keep_only(&ours, &ours, |name| {
        // Other sessions of this person write theirs meanwhile.
        OURS.contains(&name) || name.starts_with("run-") || name.starts_with("tmp.")
    })
    .await
}

async fn keep_only(folder: &Path, ours: &Path, kept: impl Fn(&str) -> bool) -> io::Result<()> {
    let mut entries = tokio::fs::read_dir(folder).await?;
    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_name().to_str().is_some_and(&kept) {
            remove(&entry.path(), ours).await?;
        }
    }
    Ok(())
}

/// Removes a file, a link or a folder that may not be there. Another session of the person may be writing in a folder,
/// so it leaves its place at once, into `ours`, and is deleted there as far as it can be.
async fn remove(path: &Path, ours: &Path) -> io::Result<()> {
    let removed = match tokio::fs::symlink_metadata(path).await {
        Ok(found) if found.is_dir() => {
            let away = ours.join(format!("tmp.{}", uuid::Uuid::new_v4()));
            let moved = tokio::fs::rename(path, &away).await;
            if moved.is_ok() {
                // What stays is in nobody's way, and is tried again by a later start.
                let _ = tokio::fs::remove_dir_all(&away).await;
            }
            moved
        }
        Ok(_) => tokio::fs::remove_file(path).await,
        Err(error) => Err(error),
    };
    match removed {
        // Another session of the person may have been first.
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// The `AGENTS.md` of `folder` and of the folders above it up to its repository, outermost first. A link that leads
/// out of the repository or into `data` is not followed.
pub(crate) async fn instructions(folder: &Path, data: &Path) -> io::Result<Vec<(PathBuf, String)>> {
    let root = folder
        .ancestors()
        .find(|a| a.join(".git").exists())
        .unwrap_or(folder);
    let mut folders: Vec<_> = folder
        .ancestors()
        .take_while(|a| a.starts_with(root))
        .collect();
    folders.reverse();
    let mut found = Vec::new();
    for one in folders {
        let file = one.join("AGENTS.md");
        let Ok(real) = tokio::fs::canonicalize(&file).await else {
            continue;
        };
        if !real.starts_with(root) || real.starts_with(data) {
            continue;
        }
        // A pipe would hold the start for ever.
        if !tokio::fs::metadata(&real).await?.is_file() {
            continue;
        }
        let mut text = Vec::new();
        tokio::fs::File::open(&real)
            .await?
            .take(LONGEST)
            .read_to_end(&mut text)
            .await?;
        found.push((file, String::from_utf8_lossy(&text).into_owned()));
    }
    Ok(found)
}
