//! The text a folder carries for whoever works in it.

use std::{
    io,
    path::{Path, PathBuf},
};
use tokio::io::AsyncReadExt;

/// Instructions of a folder are read this far.
const LONGEST: u64 = 64 * 1024;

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
        // A job may write in this folder: a link put there after the check above is not followed.
        let mut open = tokio::fs::OpenOptions::new();
        open.read(true);
        #[cfg(unix)]
        open.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits().cast_signed());
        open.open(&real)
            .await?
            .take(LONGEST)
            .read_to_end(&mut text)
            .await?;
        found.push((file, String::from_utf8_lossy(&text).into_owned()));
    }
    Ok(found)
}
