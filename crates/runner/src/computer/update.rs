//! The runner replacing itself with the one the server wants: a release signed with the key built into this one, tried
//! beside it, and put in its place only once it has reported to the server.
//!
//! A release is two files at `<from>/app-v<version>/`: `vera-runner-<system>-<arch>` and beside it the same name with
//! `.minisig`, a signature of [minisign](https://jedisct1.github.io/minisign/) (Ed25519) whose trusted comment is
//! `app-v<version> vera-runner-<system>-<arch>`. The comment is signed with the file, so neither an old release nor one
//! of another system can be offered as this one.

use super::{Data, download, omp};
use minisign_verify::{PublicKey, Signature};
use semver::Version;
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read},
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::{Child, Command},
    time::timeout,
};
use vera_protocol::Update;

/// The version of this runner: the one of the release it was built for.
pub const VERSION: &str = match option_env!("VERA_RUNNER_VERSION") {
    Some(version) => version,
    None => env!("CARGO_PKG_VERSION"),
};
/// The key the releases are signed with, as `minisign` writes a public key, given to the builds that are released. A
/// build without one takes no update.
pub const KEY: Option<&str> = option_env!("VERA_RUNNER_PUBLIC_KEY");
// One that took the version of the sources would take an older release for a newer one.
const _: () = assert!(
    KEY.is_none() || option_env!("VERA_RUNNER_VERSION").is_some(),
    "a build with VERA_RUNNER_PUBLIC_KEY names its release in VERA_RUNNER_VERSION"
);
/// How long a release runs, with work done, before the one before it goes.
const PROVEN_AFTER: Duration = Duration::from_secs(60 * 60);
/// Crashes of a release on probation after which the one before takes its place.
const CRASHES: u32 = 3;

/// How long a new runner has to report to the server before the old one goes on.
pub const REPORT_WITHIN: Duration = Duration::from_secs(60);
/// How long a new runner has to bring the omp it needs, before anything changes.
const PREPARE_WITHIN: Duration = Duration::from_secs(30 * 60);
/// A version that was tried and did not report is not tried again before this.
const TRY_AGAIN: Duration = Duration::from_secs(6 * 60 * 60);
/// A release of the runner is tens of megabytes.
const LARGEST: u64 = 512 << 20;
const LARGEST_SIGNATURE: u64 = 4096;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the server offers version {0}, which is not newer than this one: refused")]
    Older(String),
    #[error("there is no release for this system")]
    System,
    #[error(transparent)]
    Download(#[from] download::Error),
    #[error("the signature does not match the release: refused")]
    Signature,
    #[error("the release is signed as {0}, which is not what was asked: refused")]
    Other(String),
    #[error("the new runner says it is another version")]
    Version,
    #[error("the new runner could not get ready: {0}")]
    Prepare(String),
    #[error("the new runner did not report to the server")]
    Silent,
    #[error("the releases may not be downloaded from {0}: refused")]
    From(String),
    #[error("the update could not be written: {0}")]
    Write(#[from] io::Error),
}

/// The name of the release of this system.
pub fn asset() -> Option<&'static str> {
    if cfg!(target_env = "musl") {
        return None;
    }
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => Some("vera-runner-linux-x64"),
        ("linux", "aarch64") => Some("vera-runner-linux-arm64"),
        ("macos", "x86_64") => Some("vera-runner-darwin-x64"),
        ("macos", "aarch64") => Some("vera-runner-darwin-arm64"),
        _ => None,
    }
}

/// Whether `wanted` is a version after `current`. A server never takes a runner back.
fn newer(wanted: &str, current: &str) -> bool {
    match (Version::parse(wanted), Version::parse(current)) {
        (Ok(wanted), Ok(current)) => wanted > current,
        _ => false,
    }
}

/// Whether the server's runner is one this runner would move to.
pub fn offered(update: &Update) -> bool {
    newer(&update.version, VERSION)
}

/// Brings the release of `update` into the data folder and checks it: newer than this runner, signed with `key` for its
/// version and this system. Gives the program, ready to be tried. `here` says the server is this machine itself.
pub async fn fetch(data: &Data, update: &Update, key: &str, here: bool) -> Result<PathBuf, Error> {
    // A server elsewhere must not have this computer ask something of itself, and an address with a query is not a
    // folder of releases.
    let from = reqwest::Url::parse(&update.from).ok().filter(|from| {
        from.query().is_none()
            && from.fragment().is_none()
            && (here || !from.host_str().is_some_and(super::here))
    });
    if from.is_none() {
        return Err(Error::From(update.from.clone()));
    }
    if !offered(update) {
        return Err(Error::Older(update.version.clone()));
    }
    let asset = asset().ok_or(Error::System)?;
    // The version is a folder of the address and of the disk: one that was read as a version has nothing else in it.
    let version = Version::parse(&update.version)
        .map_err(|_| Error::Older(update.version.clone()))?
        .to_string();
    let folder = data.0.join("update");
    crate::wall::private(&folder)?;
    let release = format!(
        "{}/app-v{version}/{asset}",
        update.from.trim_end_matches('/')
    );
    let signature = folder.join("release.minisig");
    let _ = std::fs::remove_file(&signature);
    download::fetch(
        &format!("{release}.minisig"),
        &signature,
        LARGEST_SIGNATURE,
        &mut |_, _| {},
    )
    .await?;
    // Kept under the version, so that a cut download goes on only with the same release.
    let part = folder.join(format!("{asset}-{version}.part"));
    download::fetch(&release, &part, LARGEST, &mut |_, _| {}).await?;
    let signature = std::fs::read_to_string(&signature)?;
    let (key, checked, wanted) = (key.to_owned(), part.clone(), version.clone());
    let verified =
        tokio::task::spawn_blocking(move || verify(&key, &signature, &checked, &wanted, asset))
            .await
            .map_err(io::Error::other)?;
    if let Err(error) = verified {
        std::fs::remove_file(&part)?;
        return Err(error);
    }
    omp::executable(&part)?;
    let program = folder.join("vera-runner");
    std::fs::rename(part, &program)?;
    Ok(program)
}

/// Whether `file` is the release `asset` of `version`, by the key.
fn verify(
    key: &str,
    signature: &str,
    file: &Path,
    version: &str,
    asset: &str,
) -> Result<(), Error> {
    let key = PublicKey::from_base64(key).map_err(|_| Error::Signature)?;
    let signature = Signature::decode(signature).map_err(|_| Error::Signature)?;
    let mut verifier = key
        .verify_stream(&signature)
        .map_err(|_| Error::Signature)?;
    let mut file = std::fs::File::open(file)?;
    let mut buffer = vec![0; 256 * 1024];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        verifier.update(&buffer[..read]);
    }
    verifier.finalize().map_err(|_| Error::Signature)?;
    // Signed together with the file, and read only once the signature holds.
    let said = signature.trusted_comment();
    if said != format!("app-v{version} {asset}") {
        return Err(Error::Other(said.to_owned()));
    }
    Ok(())
}

/// Has the new runner say its version and bring what it needs, while the old one goes on with its work.
pub async fn prepare(new: &Path, data: &Data, version: &str) -> Result<(), Error> {
    let said = Command::new(new)
        .arg("--version")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let said = timeout(Duration::from_secs(30), said)
        .await
        .map_err(|_| Error::Prepare("it did not answer".into()))?
        .map_err(|error| Error::Prepare(error.to_string()))?;
    let said = String::from_utf8_lossy(&said.stdout);
    if said.trim() != format!("vera-runner {version}") {
        return Err(Error::Version);
    }
    let mut prepare = Command::new(new);
    prepare
        .arg("prepare")
        .arg("--data")
        .arg(&data.0)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    let done = timeout(PREPARE_WITHIN, prepare.status())
        .await
        .map_err(|_| Error::Prepare("it took too long".into()))?
        .map_err(|error| Error::Prepare(error.to_string()))?;
    if done.success() {
        Ok(())
    } else {
        Err(Error::Prepare(format!("it ended with {done}")))
    }
}

/// Runs the new runner as this computer until it says it has reported to the server, and ends it. The old one has let
/// go of the data folder before, and takes it again after.
pub async fn trial(new: &Path, data: &Data, version: &str, within: Duration) -> Result<(), Error> {
    let mut command = Command::new(new);
    command
        .arg("work")
        .arg("--trial")
        .arg("--data")
        .arg(&data.0)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true);
    // A group of its own, so that all it started ends with it.
    #[cfg(unix)]
    command.process_group(0);
    // Dropped with the trial, however it ends: given up in the middle, all it started ends too.
    let mut child = Tried(command.spawn().map_err(|_| Error::Silent)?);
    let Some(out) = child.0.stdout.take() else {
        return Err(Error::Silent);
    };
    let reported = async {
        let mut lines = BufReader::new(out).lines();
        let wanted = reported(version);
        while let Ok(Some(line)) = lines.next_line().await {
            if line == wanted {
                return true;
            }
        }
        false
    };
    let heard = timeout(within, reported).await.unwrap_or(false);
    // Given the time to leave in good order when it has reported.
    let left = heard
        && timeout(Duration::from_secs(30), child.0.wait())
            .await
            .is_ok();
    if !left {
        child.end();
        let _ = child.0.wait().await;
    }
    if heard { Ok(()) } else { Err(Error::Silent) }
}

/// The line a runner on trial prints once the server has welcomed it.
pub fn reported(version: &str) -> String {
    format!("reported {version}")
}

struct Tried(Child);

impl Tried {
    /// Ends the new runner and everything it started, while it was not waited for.
    fn end(&mut self) {
        #[cfg(unix)]
        if let Some(group) = self
            .0
            .id()
            .and_then(|id| i32::try_from(id).ok())
            .and_then(rustix::process::Pid::from_raw)
        {
            // Already gone is as good.
            let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
        }
        let _ = self.0.start_kill();
    }
}

impl Drop for Tried {
    fn drop(&mut self) {
        self.end();
    }
}

/// A release that has taken over and has not yet shown it holds: how long it has run, and whether it did any work.
#[derive(Serialize, Deserialize)]
struct Probation {
    version: String,
    /// Seconds since 1970.
    since: u64,
    worked: bool,
    /// It was running: a start that finds this set is one after a crash.
    running: bool,
    crashes: u32,
}

fn probation(data: &Data) -> Option<Probation> {
    serde_json::from_slice(&std::fs::read(data.0.join("probation.json")).ok()?).ok()
}

fn keep(data: &Data, probation: &Probation) -> io::Result<()> {
    let file = data.0.join("probation.json");
    vera_omp::leftovers::keep(&file, &serde_json::to_vec(probation)?)
}

fn change(data: &Data, change: impl FnOnce(&mut Probation)) -> io::Result<()> {
    match probation(data) {
        Some(mut probation) => {
            change(&mut probation);
            keep(data, &probation)
        }
        None => Ok(()),
    }
}

/// The runner that held, kept while the one after it is on probation.
fn previous(data: &Data) -> PathBuf {
    data.program().with_extension("previous")
}

/// Counts a start of the installed runner. True when it has crashed so often that the one before takes its place.
pub fn starting(data: &Data) -> io::Result<bool> {
    let mut crashed = false;
    change(data, |probation| {
        probation.crashes += u32::from(probation.running);
        probation.running = true;
        crashed = probation.crashes >= CRASHES;
    })?;
    Ok(crashed && previous(data).is_file())
}

/// The installed runner has been let in by the server and has stayed up: what ends it from now on is not counted
/// against its release, until it is started again.
pub fn settled(data: &Data) -> io::Result<()> {
    change(data, |probation| {
        probation.running = false;
        probation.crashes = 0;
    })
}

/// The installed runner ends in good order.
pub fn stopped(data: &Data) -> io::Result<()> {
    change(data, |probation| probation.running = false)
}

/// A piece of work was done.
pub fn worked(data: &Data) -> io::Result<()> {
    match probation(data) {
        Some(probation) if !probation.worked => change(data, |probation| probation.worked = true),
        _ => Ok(()),
    }
}

/// Whether the release that took over is still on probation.
pub fn on_probation(data: &Data) -> bool {
    probation(data).is_some()
}

/// Lets go of the runner before once this one has run long enough with work done. True when it did now.
pub fn confirm(data: &Data) -> io::Result<bool> {
    let proven = probation(data).is_some_and(|probation| {
        probation.worked && now().saturating_sub(probation.since) >= PROVEN_AFTER.as_secs()
    });
    if proven {
        match std::fs::remove_file(previous(data)) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        std::fs::remove_file(data.0.join("probation.json"))?;
    }
    Ok(proven)
}

/// Puts the runner before back in its place, and gives up on this release for good.
pub fn go_back(data: &Data) -> io::Result<()> {
    let Some(probation) = probation(data) else {
        return Ok(());
    };
    std::fs::rename(previous(data), data.program())?;
    fail(data, &probation.version, true)?;
    std::fs::remove_file(data.0.join("probation.json"))
}

/// Puts the new runner where the service finds it, in one step, and keeps the one that held until the new one has
/// shown it does.
pub fn install(new: &Path, data: &Data, version: &str) -> io::Result<()> {
    // A release that never held is not what is gone back to: the one kept before it still is.
    if !(on_probation(data) && previous(data).is_file()) {
        let new = previous(data).with_extension("new");
        std::fs::copy(data.program(), &new)?;
        vera_omp::leftovers::place(&new, &previous(data))?;
    }
    keep(
        data,
        &Probation {
            version: version.to_owned(),
            since: now(),
            worked: false,
            running: false,
            crashes: 0,
        },
    )?;
    vera_omp::leftovers::place(new, &data.program())?;
    let _ = std::fs::remove_dir_all(data.0.join("update"));
    let _ = std::fs::remove_file(data.0.join("update.json"));
    Ok(())
}

#[derive(Serialize, Deserialize)]
struct Failed {
    version: String,
    /// Seconds since 1970.
    at: u64,
    /// It took over and crashed over and over: not tried again.
    #[serde(default)]
    for_good: bool,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or_default()
}

/// Keeps that `version` did not come through, and takes what was downloaded of it away.
pub fn gave_up(data: &Data, version: &str) -> io::Result<()> {
    let _ = std::fs::remove_dir_all(data.0.join("update"));
    fail(data, version, false)
}

fn fail(data: &Data, version: &str, for_good: bool) -> io::Result<()> {
    let failed = Failed {
        version: version.to_owned(),
        at: now(),
        for_good,
    };
    vera_omp::leftovers::keep(&data.0.join("update.json"), &serde_json::to_vec(&failed)?)
}

fn failed(data: &Data) -> Option<Failed> {
    serde_json::from_slice(&std::fs::read(data.0.join("update.json")).ok()?).ok()
}

/// The version that was tried and came back from, until another is taken.
pub fn went_back(data: &Data) -> Option<String> {
    failed(data)
        .map(|failed| failed.version)
        .filter(|version| newer(version, VERSION))
}

/// Whether `version` came back so lately that it is not tried again yet.
pub fn just_failed(data: &Data, version: &str) -> bool {
    failed(data).is_some_and(|failed| {
        failed.version == version
            && (failed.for_good || now().saturating_sub(failed.at) < TRY_AGAIN.as_secs())
    })
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::computer::testing::{Served, scratch};
    use minisign::{KeyPair, sign};
    use std::io::Cursor;

    fn signed(keys: &KeyPair, file: &[u8], comment: &str) -> Vec<u8> {
        sign(
            Some(&keys.pk),
            &keys.sk,
            Cursor::new(file),
            Some(comment),
            None,
        )
        .unwrap()
        .into_string()
        .into_bytes()
    }

    /// A host with the release of `version` signed as `comment`.
    async fn release(version: &str, file: &[u8], signature: Vec<u8>) -> (Served, Update) {
        let served = Served::empty().await;
        let path = format!("/app-v{version}/{}", asset().unwrap());
        served.put(&path, file.to_vec());
        served.put(&format!("{path}.minisig"), signature);
        let update = Update {
            version: version.into(),
            from: served.address.clone(),
        };
        (served, update)
    }

    #[test]
    fn only_a_version_after_this_one_is_newer() {
        assert!(newer("0.2.0", "0.1.0"));
        assert!(newer("0.10.0", "0.9.9"));
        for not in ["0.1.0", "0.0.9", "0.1.0-rc.1", "latest", "", "0.2"] {
            assert!(!newer(not, "0.1.0"), "{not}");
        }
    }

    #[tokio::test]
    async fn only_a_newer_release_signed_for_this_system_with_the_key_is_taken() {
        let keys = KeyPair::generate_unencrypted_keypair().unwrap();
        let key = keys.pk.to_base64();
        let data = Data(scratch("update"));
        let file = b"#!/bin/sh\necho a runner\n".as_slice();
        let asset = asset().unwrap();
        let good = format!("app-v999.0.0 {asset}");

        let (_served, update) = release("999.0.0", file, signed(&keys, file, &good)).await;
        let program = fetch(&data, &update, &key, true).await.unwrap();
        assert_eq!(std::fs::read(&program).unwrap(), file);
        std::fs::remove_file(program).unwrap();

        // A file changed after it was signed.
        let mut changed = file.to_vec();
        changed.extend_from_slice(b"rm -rf ~\n");
        let (_served, update) = release("999.0.0", &changed, signed(&keys, file, &good)).await;
        let refused = fetch(&data, &update, &key, true).await;
        assert!(matches!(refused, Err(Error::Signature)), "{refused:?}");

        // A signature of somebody else.
        let stranger = KeyPair::generate_unencrypted_keypair().unwrap();
        let (_served, update) = release("999.0.0", file, signed(&stranger, file, &good)).await;
        let refused = fetch(&data, &update, &key, true).await;
        assert!(matches!(refused, Err(Error::Signature)), "{refused:?}");

        // A release of before, with its true signature, served as a new one.
        let old = signed(&keys, file, &format!("app-v0.0.1 {asset}"));
        let (_served, update) = release("999.0.0", file, old).await;
        let refused = fetch(&data, &update, &key, true).await;
        assert!(matches!(refused, Err(Error::Other(_))), "{refused:?}");

        // The release of another system.
        let other = signed(&keys, file, "app-v999.0.0 vera-runner-plan9-386");
        let (_served, update) = release("999.0.0", file, other).await;
        let refused = fetch(&data, &update, &key, true).await;
        assert!(matches!(refused, Err(Error::Other(_))), "{refused:?}");

        // An older version is not even asked for.
        let old = signed(&keys, file, &format!("app-v0.0.1 {asset}"));
        let (served, update) = release("0.0.1", file, old).await;
        let refused = fetch(&data, &update, &key, true).await;
        assert!(matches!(refused, Err(Error::Older(_))), "{refused:?}");
        assert!(served.ranges().is_empty());

        assert!(!data.0.join("update/vera-runner").exists());
        std::fs::remove_dir_all(data.0).unwrap();
    }

    #[tokio::test]
    async fn a_release_is_fetched_from_this_machine_only_for_a_server_here_and_with_no_query() {
        let keys = KeyPair::generate_unencrypted_keypair().unwrap();
        let data = Data(scratch("from"));
        let served = Served::new(b"x".to_vec()).await;
        for (from, here) in [
            (served.address.clone(), false),
            (format!("{}/?x=1", served.address), true),
            ("https://releases.example.com/?token=1".to_owned(), false),
            (served.address.replace("127.0.0.1", "localhost"), false),
        ] {
            let update = Update {
                version: "999.0.0".into(),
                from: from.clone(),
            };
            let refused = fetch(&data, &update, &keys.pk.to_base64(), here).await;
            assert!(
                matches!(refused, Err(Error::From(_))),
                "{from}: {refused:?}"
            );
        }
        assert!(served.ranges().is_empty(), "{:?}", served.ranges());
        std::fs::remove_dir_all(data.0).unwrap();
    }

    #[test]
    fn the_runner_before_stays_until_an_hour_with_work_and_comes_back_after_crashes() {
        let data = Data(scratch("probation"));
        std::fs::create_dir_all(data.0.join("bin")).unwrap();
        std::fs::create_dir_all(data.0.join("update")).unwrap();
        let place = |name: &str, says: &str| {
            let file = data.0.join(name);
            std::fs::write(&file, says).unwrap();
            file
        };
        let read = |file: PathBuf| std::fs::read_to_string(file).unwrap();
        let previous = data.program().with_extension("previous");
        std::fs::write(data.program(), "one").unwrap();
        install(&place("update/vera-runner", "two"), &data, "999.0.0").unwrap();
        assert_eq!(read(previous.clone()), "one");
        assert!(on_probation(&data));

        // A good start and a good end, again and again, are no crash.
        for _ in 0..5 {
            assert!(!starting(&data).unwrap());
            stopped(&data).unwrap();
        }
        // Work done, and not an hour yet.
        worked(&data).unwrap();
        assert!(!confirm(&data).unwrap());
        // A later release does not take the place of the one that held.
        std::fs::create_dir_all(data.0.join("update")).unwrap();
        install(&place("update/vera-runner", "three"), &data, "999.1.0").unwrap();
        assert_eq!(read(previous.clone()), "one");

        // It starts and dies, over and over.
        let mut back = false;
        for _ in 0..6 {
            if starting(&data).unwrap() {
                back = true;
                break;
            }
        }
        assert!(back, "never went back");
        go_back(&data).unwrap();
        assert_eq!(read(data.program()), "one");
        assert!(!previous.exists() && !on_probation(&data));
        assert!(just_failed(&data, "999.1.0"));
        assert_eq!(went_back(&data).as_deref(), Some("999.1.0"));

        // An hour and work done: the one before goes.
        std::fs::create_dir_all(data.0.join("update")).unwrap();
        install(&place("update/vera-runner", "four"), &data, "999.2.0").unwrap();
        let file = data.0.join("probation.json");
        let mut kept: serde_json::Value = serde_json::from_str(&read(file.clone())).unwrap();
        kept["since"] = (kept["since"].as_u64().unwrap() - 3600).into();
        std::fs::write(&file, kept.to_string()).unwrap();
        assert!(!confirm(&data).unwrap(), "no work was done");
        worked(&data).unwrap();
        assert!(confirm(&data).unwrap());
        assert!(!previous.exists() && !on_probation(&data));
        std::fs::remove_dir_all(data.0).unwrap();
    }

    #[test]
    fn only_what_ends_a_release_before_it_has_settled_counts_against_it() {
        let data = Data(scratch("settled"));
        std::fs::create_dir_all(data.0.join("bin")).unwrap();
        std::fs::write(data.program(), "one").unwrap();
        std::fs::create_dir_all(data.0.join("update")).unwrap();
        std::fs::write(data.0.join("update/vera-runner"), "two").unwrap();
        install(&data.0.join("update/vera-runner"), &data, "999.0.0").unwrap();
        // Two early crashes, then it holds for a while.
        for _ in 0..3 {
            assert!(!starting(&data).unwrap());
        }
        settled(&data).unwrap();
        // Weeks of a computer that is switched off by its button, with no work for it in between.
        for _ in 0..8 {
            assert!(!starting(&data).unwrap());
            settled(&data).unwrap();
        }
        assert!(on_probation(&data));
        // One that dies every time before it gets there still goes back.
        let back = (0..6).any(|_| starting(&data).unwrap());
        assert!(back);
        std::fs::remove_dir_all(data.0).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_trial_given_up_in_the_middle_ends_all_it_started() {
        let folder = scratch("cancel");
        let data = Data(folder.clone());
        let (started, left) = (folder.join("started"), folder.join("left"));
        let program = folder.join("hung");
        let script = format!(
            "#!/bin/sh\nsh -c 'sleep 3; echo still > {}' &\n: > {}\nwait\n",
            left.display(),
            started.display()
        );
        std::fs::write(&program, script).unwrap();
        omp::executable(&program).unwrap();
        tokio::select! {
            ended = trial(&program, &data, "9.0.0", Duration::from_secs(60)) => panic!("{ended:?}"),
            () = async {
                while !started.exists() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            } => {}
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
        assert!(!left.exists(), "what the trial started went on");
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_new_runner_that_does_not_report_is_ended_with_all_it_started() {
        let folder = scratch("trial");
        let data = Data(folder.clone());
        let program = |name: &str, script: &str| {
            let file = folder.join(name);
            std::fs::write(&file, format!("#!/bin/sh\n{script}\n")).unwrap();
            omp::executable(&file).unwrap();
            file
        };
        let good = program("good", "echo reported 9.0.0");
        trial(&good, &data, "9.0.0", Duration::from_secs(30))
            .await
            .unwrap();
        let other = program("other", "echo reported 8.0.0");
        let refused = trial(&other, &data, "9.0.0", Duration::from_secs(30)).await;
        assert!(matches!(refused, Err(Error::Silent)), "{refused:?}");
        let left = folder.join("left");
        let hung = program(
            "hung",
            &format!("sh -c 'sleep 60; echo still > {}' & wait", left.display()),
        );
        let started = std::time::Instant::now();
        let refused = trial(&hung, &data, "9.0.0", Duration::from_secs(1)).await;
        assert!(matches!(refused, Err(Error::Silent)), "{refused:?}");
        assert!(started.elapsed() < Duration::from_secs(20));

        assert!(!just_failed(&data, "9.0.0"));
        gave_up(&data, "999.0.0").unwrap();
        assert!(just_failed(&data, "999.0.0"));
        assert!(!just_failed(&data, "999.0.1"));
        assert_eq!(went_back(&data).as_deref(), Some("999.0.0"));
        std::fs::remove_dir_all(folder).unwrap();
    }
}
