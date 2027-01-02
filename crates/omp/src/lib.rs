//! Drives omp, the engine of every agent.
//!
//! [`Session`] is one conversation in one omp process. It starts with a home, settings and an extension of the
//! product, never the person's, and says what happens as [`Event`]s of our own.
//!
//! No tool that takes a path or an address reaches [`Setup::data`], where settings and everybody's conversations are:
//! this is checked before each call, of the job and of its helpers. It is the first wall. Under that check another
//! compares where omp says a `write` or an `edit` wrote with what the check had taken the call to mean. It sees after
//! the fact: it stops the job, and does not prevent the write.
//!
//! Neither rests on reading a path right alone: [`Setup::wall`] goes around the whole process of omp and everything it
//! starts, shell commands and code tools included. `vera-runner` builds it, and says what it holds on each system.
//! Without it each command is asked.

mod event;
pub mod leftovers;
mod process;
mod project;
mod rpc;
mod saved;
mod session;
mod words;

pub use event::*;
pub use process::end_owned;
pub use saved::{Saved, Written, saved};
pub use session::{EDITING, LOOKING, SETTINGS, Session, Setup};

/// The tools of the product by which an agent tells its person of its changes and publishes them: for a job that is
/// given them, and never for its helpers.
pub const OWN_TOOLS: [&str; 3] = ["describe_changes", "answer_comment", "open_pull_request"];

/// The arguments of omp's tools the rule of [`Setup::data`] knows: the ones that hold paths or addresses, and the
/// others. A call with an argument that is not here is refused.
pub const ARGUMENTS: &str = include_str!("arguments.json");

use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};

/// The one version the product runs. omp has a stable release almost every day, and each can change its protocol.
pub const VERSION: &str = "19.9.1";
/// The checksums of the release of that version, for every system it runs on. `ci` downloads the one for Linux on x86-64
/// to try the crate.
pub const SHA256_LINUX_X64: &str =
    "5a6c34dd6c44b823592db6e1d01814e6faa1350ca3789dbe800abf4ff6ea6e46";
pub const SHA256_LINUX_ARM64: &str =
    "6ad67c90cc729bf432d5d9242c2d217c026f56b1929c85dedddc5e66221ebb86";
pub const SHA256_DARWIN_X64: &str =
    "bf664885052c0990e4ef745e8f2a754915c9f39a47ed46c7bff77cbc8f2b50b3";
pub const SHA256_DARWIN_ARM64: &str =
    "a4653c878286426d75613f17f7892c5012c99b59ff10eed4fb3712443b6a0a7f";

/// The file of the release for this system and its checksum. Nothing for a system the product does not run on.
pub fn release() -> Option<(&'static str, &'static str)> {
    if cfg!(target_env = "musl") {
        return None;
    }
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some(("omp-linux-x64", SHA256_LINUX_X64)),
        ("linux", "aarch64") => Some(("omp-linux-arm64", SHA256_LINUX_ARM64)),
        ("macos", "x86_64") => Some(("omp-darwin-x64", SHA256_DARWIN_X64)),
        ("macos", "aarch64") => Some(("omp-darwin-arm64", SHA256_DARWIN_ARM64)),
        _ => None,
    }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("omp could not be started: {0}")]
    Start(#[from] io::Error),
    #[error("omp did not say its version in time")]
    Silent,
    #[error("this is omp {found}, and Vera needs {VERSION}")]
    Version { found: String },
    #[error("omp ended: {0}")]
    Ended(String),
    #[error("omp did not answer to {0} in time")]
    Timeout(String),
    #[error("omp refused {command}: {error}")]
    Refused { command: String, error: String },
    #[error("omp said what we cannot read: {0}")]
    Protocol(String),
    #[error("omp did not load the extension of Vera")]
    Extension,
    #[error("the session has the tools {has:?}, and the job asks for {asked:?}")]
    Tools {
        asked: Vec<String>,
        has: Vec<String>,
    },
}

impl Error {
    /// Whether starting again can go better.
    fn passes(&self) -> bool {
        matches!(self, Self::Start(_) | Self::Ended(_) | Self::Timeout(_))
    }
}

/// Unpacks the native part of omp into `natives`, once, for processes that may not write there: they are given the
/// folder as `PI_NATIVES_DIR`. omp runs here in `scratch`, a folder of its own, with nothing to do.
pub async fn unpack(program: &Path, natives: &Path, scratch: &Path) -> Result<(), Error> {
    // Written once everything it unpacked was on the disk: without it, what is there may be half of it.
    let whole = natives.join(VERSION).join(".whole");
    if whole.is_file() {
        return Ok(());
    }
    match tokio::fs::remove_dir_all(natives.join(VERSION)).await {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    tokio::fs::create_dir_all(scratch).await?;
    let mut command = Command::new(program);
    command
        .args(["--mode", "rpc", "--no-extensions"])
        .env_clear()
        .env("HOME", scratch)
        .env("USERPROFILE", scratch)
        .env("PI_CODING_AGENT_DIR", scratch.join("agent"))
        .env("PI_NATIVES_DIR", natives)
        .current_dir(scratch)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    let run = timeout(Duration::from_secs(120), command.status()).await;
    // It is told nothing and leaves, with or without a model to answer with.
    run.map_err(|_| Error::Silent)??;
    tokio::fs::remove_dir_all(scratch).await?;
    let unpacked = natives.join(VERSION);
    if !unpacked.is_dir() {
        return Err(Error::Start(io::Error::other(
            "omp did not unpack its native part",
        )));
    }
    tokio::task::spawn_blocking(move || {
        leftovers::synced_below(&unpacked)?;
        leftovers::keep(&whole, b"")
    })
    .await
    .map_err(io::Error::other)??;
    Ok(())
}

/// Refuses any omp that is not the one the product was tried with.
pub async fn check(program: &Path) -> Result<(), Error> {
    let run = Command::new(program)
        .arg("--version")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = timeout(Duration::from_secs(20), run)
        .await
        .map_err(|_| Error::Silent)??;
    let said = String::from_utf8_lossy(&output.stdout);
    let found = said.trim().trim_start_matches("omp/");
    if output.status.success() && found == VERSION {
        Ok(())
    } else {
        Err(Error::Version {
            found: if found.is_empty() { "unknown" } else { found }.into(),
        })
    }
}

#[cfg(all(test, unix))]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn natives_left_half_unpacked_are_thrown_away() {
        let root = std::env::temp_dir().join(format!("vera-natives-{}", uuid::Uuid::new_v4()));
        let (natives, scratch) = (root.join("natives"), root.join("unpack"));
        let native = natives.join(VERSION).join("native");
        std::fs::create_dir_all(native.parent().unwrap()).unwrap();
        std::fs::write(&native, "ha").unwrap();
        // As omp: what is there is not written again.
        let program = root.join("omp.sh");
        let script = format!(
            "#!/bin/sh\nmkdir -p \"$PI_NATIVES_DIR/{VERSION}\"\nf=\"$PI_NATIVES_DIR/{VERSION}/native\"\n[ -f \"$f\" ] || printf whole > \"$f\"\n"
        );
        std::fs::write(&program, script).unwrap();
        std::fs::set_permissions(&program, PermissionsExt::from_mode(0o755)).unwrap();
        unpack(&program, &natives, &scratch).await.unwrap();
        assert_eq!(std::fs::read_to_string(&native).unwrap(), "whole");
        std::fs::remove_dir_all(&root).unwrap();
    }

    async fn says(name: &str, script: &str) -> Result<(), Error> {
        let file = std::env::temp_dir().join(format!("vera-omp-{}-{name}", std::process::id()));
        tokio::fs::write(&file, format!("#!/bin/sh\n{script}\n"))
            .await
            .unwrap();
        tokio::fs::set_permissions(&file, PermissionsExt::from_mode(0o755))
            .await
            .unwrap();
        let answer = check(&file).await;
        tokio::fs::remove_file(&file).await.unwrap();
        answer
    }

    #[tokio::test]
    async fn only_the_pinned_version_passes() {
        assert!(says("same", &format!("echo omp/{VERSION}")).await.is_ok());
        for (name, script) in [
            ("newer", "echo omp/99.0.0"),
            ("mute", "true"),
            ("broken", &format!("echo omp/{VERSION}; exit 1")),
        ] {
            assert!(
                matches!(says(name, script).await, Err(Error::Version { .. })),
                "{name}"
            );
        }
        let missing = check(Path::new("/nowhere/omp")).await;
        assert!(matches!(missing, Err(Error::Start(_))));
    }
}
