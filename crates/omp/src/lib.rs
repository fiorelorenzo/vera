//! Drives omp, the engine of every agent.

use std::{io, path::Path, process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};

/// The one version the product runs. omp has a stable release almost every day, and each can change its protocol.
pub const VERSION: &str = "19.9.1";

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("omp could not be started: {0}")]
    Start(#[from] io::Error),
    #[error("omp did not say its version in time")]
    Silent,
    #[error("this is omp {found}, and Vera needs {VERSION}")]
    Version { found: String },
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
