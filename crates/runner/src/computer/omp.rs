//! The omp the runner runs: exactly the version of the product, downloaded once into the runner's own folder and never
//! the one the person may have.

use super::{Data, download};
use std::{
    io,
    path::{Path, PathBuf},
};
use vera_omp::VERSION;

/// Where omp's releases are.
const RELEASES: &str = "https://github.com/can1357/oh-my-pi/releases/download";
/// A release is a few hundred megabytes.
const LARGEST: u64 = 1 << 30;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Download(#[from] download::Error),
    #[error("there is no omp for this system")]
    System,
    #[error("the omp downloaded is not the one Vera was tried with: it was thrown away")]
    Checksum,
    #[error("omp could not be written: {0}")]
    Write(#[from] io::Error),
}

/// Where the omp of the product is, once installed.
pub fn installed(data: &Data) -> PathBuf {
    data.0.join("omp").join(VERSION).join("omp")
}

/// Downloads the omp of the product, unless it is there already. A download that was cut goes on from where it was;
/// one that is not the release of the checksum is thrown away.
pub async fn install(
    data: &Data,
    progress: &mut (dyn FnMut(u64, Option<u64>) + Send),
) -> Result<PathBuf, Error> {
    let (asset, sha256) = vera_omp::release().ok_or(Error::System)?;
    from(data, RELEASES, asset, sha256, progress).await
}

async fn from(
    data: &Data,
    releases: &str,
    asset: &str,
    sha256: &str,
    progress: &mut (dyn FnMut(u64, Option<u64>) + Send),
) -> Result<PathBuf, Error> {
    let program = installed(data);
    if program.is_file() {
        return Ok(program);
    }
    let folder = data.0.join("omp").join(VERSION);
    crate::wall::private(&folder)?;
    let part = folder.join("omp.part");
    let url = format!("{releases}/v{VERSION}/{asset}");
    // What was kept of an earlier try may be of another file: then the whole is brought again, once.
    let mut kept = part.exists();
    loop {
        download::fetch(&url, &part, LARGEST, progress).await?;
        let found = {
            let part = part.clone();
            tokio::task::spawn_blocking(move || download::sha256(&part))
                .await
                .map_err(io::Error::other)??
        };
        if found == sha256 {
            break;
        }
        std::fs::remove_file(&part)?;
        if !std::mem::take(&mut kept) {
            return Err(Error::Checksum);
        }
    }
    executable(&part)?;
    vera_omp::leftovers::place(&part, &program)?;
    Ok(program)
}

/// The owner's to run, and nobody else's.
pub(super) fn executable(file: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = file;
    Ok(())
}

/// Takes away the omp of other versions and what they unpacked. Only once nothing runs them: the engine of this runner
/// is started, which ends what was left running, and no runner of before is going to come back.
pub fn prune(data: &Data) -> io::Result<()> {
    for folder in ["omp", "natives"] {
        let entries = match std::fs::read_dir(data.0.join(folder)) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error),
        };
        for entry in entries {
            let entry = entry?;
            if entry.file_name() != VERSION && entry.file_type()?.is_dir() {
                std::fs::remove_dir_all(entry.path())?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::computer::testing::{Served, scratch};
    use sha2::{Digest, Sha256};

    fn sum(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    #[tokio::test]
    async fn a_cut_download_goes_on_and_a_changed_one_is_refused() {
        let omp: Vec<u8> = (0..200_000_u32).map(|n| (n % 251) as u8).collect();
        let served = Served::new(omp.clone()).await;
        let data = Data(scratch("omp"));
        let mut none = |_, _| {};
        served.cut_after(70_000);
        let cut = from(&data, &served.address, "omp-test", &sum(&omp), &mut none).await;
        assert!(
            matches!(cut, Err(Error::Download(download::Error::Cut))),
            "{cut:?}"
        );
        assert!(!installed(&data).exists());
        let program = from(&data, &served.address, "omp-test", &sum(&omp), &mut none)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&program).unwrap(), omp);
        // The second request asked for the rest only.
        assert_eq!(served.ranges(), [None, Some("bytes=70000-".to_owned())]);
        // Once there it is not asked for again.
        from(&data, &served.address, "omp-test", &sum(&omp), &mut none)
            .await
            .unwrap();
        assert_eq!(served.ranges().len(), 2);

        let other = Data(scratch("omp-other"));
        let refused = from(
            &other,
            &served.address,
            "omp-test",
            &sum(b"another"),
            &mut none,
        )
        .await;
        assert!(matches!(refused, Err(Error::Checksum)), "{refused:?}");
        assert!(!installed(&other).exists());
        assert!(!other.0.join("omp").join(VERSION).join("omp.part").exists());
        std::fs::remove_dir_all(data.0).unwrap();
        std::fs::remove_dir_all(other.0).unwrap();
    }

    #[test]
    fn only_the_omp_of_other_versions_is_taken_away() {
        let data = Data(scratch("prune"));
        for folder in ["omp/0.0.1", "natives/0.0.1", &format!("omp/{VERSION}")] {
            std::fs::create_dir_all(data.0.join(folder)).unwrap();
        }
        prune(&data).unwrap();
        assert!(!data.0.join("omp/0.0.1").exists());
        assert!(!data.0.join("natives/0.0.1").exists());
        assert!(data.0.join("omp").join(VERSION).exists());
        std::fs::remove_dir_all(data.0).unwrap();
    }
}
