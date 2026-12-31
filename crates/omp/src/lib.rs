//! Drives omp, the engine of every agent.
//!
//! [`Session`] is one conversation in one omp process. It starts with a home, settings and an extension of the
//! product, never the person's, and says what happens as [`Event`]s of our own.
//!
//! No tool that takes a path or an address reaches [`Setup::data`], where sign-ins, settings and everybody's
//! conversations are: this is checked before each call, of the job and of its helpers. It is not containment. A
//! command of a shell or of a code tool runs as the user of the runner and reaches all that user can, that folder
//! included, until commands run contained.
//!
//! Under that check a last wall compares where omp says a `write` or an `edit` wrote with what the check had taken the
//! call to mean. It sees after the fact: it stops the job, and does not prevent the write.

mod event;
mod home;
mod process;
mod rpc;
mod saved;
mod session;
mod words;

pub use event::*;
pub use process::end_owned;
pub use saved::{Saved, Written, saved};
pub use session::{SETTINGS, Session, Setup};

/// The arguments of omp's tools the rule of [`Setup::data`] knows: the ones that hold paths or addresses, and the
/// others. A call with an argument that is not here is refused.
pub const ARGUMENTS: &str = include_str!("arguments.json");

use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};

/// The one version the product runs. omp has a stable release almost every day, and each can change its protocol.
pub const VERSION: &str = "19.9.1";
/// The checksum of the release of that version for Linux on x86-64, which `ci` downloads to try the crate.
pub const SHA256_LINUX_X64: &str =
    "5a6c34dd6c44b823592db6e1d01814e6faa1350ca3789dbe800abf4ff6ea6e46";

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
