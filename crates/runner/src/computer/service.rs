//! The service of the person, never of the system, that keeps the runner running: a launchd agent on macOS, a unit of
//! `systemd --user` on Linux. It starts with the session, comes back ten seconds after a crash and stays down after the
//! runner leaves by itself, as when the computer was removed in the app.
//!
//! Where an install runs one service for all of the product, as on one Mac, `VERA_SUPERVISOR` names the folder they
//! speak through and the runner makes none of its own: it writes there what the supervisor runs it with and whether it
//! is to stay down, and reads the process the supervisor started.

use super::Data;
use sha2::{Digest, Sha256};
use std::{
    ffi::OsStr,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    time::{Duration, Instant},
};
use tokio::{process::Command, time};

/// The folder a supervisor and the runner speak through, when one runs it.
const SUPERVISOR: &str = "VERA_SUPERVISOR";
/// In it: what the runner is run with, there once it is to run; that it is to stay down; the process that runs.
const RUNS_WITH: &str = "runner.env";
const HELD: &str = "runner.held";
const PID: &str = "runner.pid";

/// How long the system is given to end the runner's processes.
const STOPS_WITHIN: Duration = Duration::from_secs(45);
/// Seconds between the runner ending with an error and its next start.
const AGAIN_AFTER: u32 = 10;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("there is no systemd of the user here, so the runner cannot keep itself running")]
    NoSystemd,
    #[error("Vera does not run as a service on this system yet")]
    NotYet,
    #[error("{command} failed: {said}")]
    Failed { command: String, said: String },
    #[error("the service could not be written: {0}")]
    Write(#[from] io::Error),
    #[error("the path {0} cannot be written in a service")]
    Path(PathBuf),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    /// Not installed.
    Absent,
    /// Installed, and not running now.
    Stopped,
    Running(Option<u32>),
}

/// Whether the person's services stay when nobody is signed in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Lingering {
    /// As on macOS, where an agent lives with the session of its person.
    NotAsked,
    /// They already did.
    Already,
    /// Now they do, because the runner asked.
    Asked,
    /// The system wants an administrator for it.
    Refused,
}

#[derive(Debug, Clone, Copy)]
enum System {
    Launchd,
    Systemd,
}

fn system() -> Result<System, Error> {
    match std::env::consts::OS {
        "macos" => Ok(System::Launchd),
        "linux" => Ok(System::Systemd),
        _ => Err(Error::NotYet),
    }
}

/// The name of the service of the runner of `data`, unless another is given: the plain one for the system's data folder,
/// and one of its own for any other, so that a second runner never takes the place of the first.
pub fn name_for(data: &Data) -> String {
    let (plain, joint) = if cfg!(target_os = "macos") {
        ("com.letsrebase.vera.runner", '.')
    } else {
        ("vera-runner", '-')
    };
    let usual = super::default_data().and_then(|folder| folder.canonicalize().ok());
    if usual.as_ref() == Some(&data.0) {
        return plain.to_owned();
    }
    let hash = Sha256::digest(data.0.as_os_str().as_encoded_bytes());
    format!(
        "{plain}{joint}{:08x}",
        u32::from_be_bytes([hash[0], hash[1], hash[2], hash[3]])
    )
}

fn supervisor() -> Option<PathBuf> {
    std::env::var_os(SUPERVISOR)
        .map(PathBuf::from)
        .filter(|folder| folder.is_absolute())
}

/// The runner a supervisor in `at` started, while it runs.
fn supervised(at: &Path) -> Option<u32> {
    let pid: u32 = std::fs::read_to_string(at.join(PID))
        .ok()?
        .trim()
        .parse()
        .ok()?;
    #[cfg(unix)]
    {
        let process = rustix::process::Pid::from_raw(i32::try_from(pid).ok()?)?;
        rustix::process::test_kill_process(process).ok()?;
    }
    Some(pid)
}

fn gone(path: &Path) -> io::Result<()> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// Tells the supervisor in `at` to keep the runner down, and waits for the one that runs to end.
async fn hold(at: &Path) -> Result<(), Error> {
    std::fs::write(at.join(HELD), "")?;
    #[cfg(unix)]
    if let Some(pid) = supervised(at)
        && let Some(process) = i32::try_from(pid)
            .ok()
            .and_then(rustix::process::Pid::from_raw)
    {
        // Gone meanwhile is what is wanted.
        let _ = rustix::process::kill_process(process, rustix::process::Signal::TERM);
        let until = Instant::now() + STOPS_WITHIN;
        while supervised(at).is_some() {
            if Instant::now() > until {
                return Err(Error::Failed {
                    command: "stop".into(),
                    said: "the runner is still there".into(),
                });
            }
            time::sleep(Duration::from_millis(200)).await;
        }
    }
    Ok(())
}

/// Whether a runner can be kept running here at all.
pub async fn available() -> Result<(), Error> {
    if supervisor().is_some() {
        return Ok(());
    }
    match system()? {
        System::Launchd => Ok(()),
        System::Systemd => {
            if !Path::new("/run/systemd/system").is_dir() {
                return Err(Error::NoSystemd);
            }
            systemctl(&["show-environment"])
                .await
                .map(drop)
                .map_err(|_| Error::NoSystemd)
        }
    }
}

fn user() -> u32 {
    #[cfg(unix)]
    {
        rustix::process::getuid().as_raw()
    }
    #[cfg(not(unix))]
    {
        0
    }
}

/// Runs a command of the system and gives what it printed.
async fn run(command: &mut Command) -> Result<String, Error> {
    let name = format!("{:?}", command.as_std());
    let output = command.stdin(Stdio::null()).kill_on_drop(true).output();
    let output = time::timeout(STOPS_WITHIN + Duration::from_secs(15), output)
        .await
        .map_err(|_| Error::Failed {
            command: name.clone(),
            said: "it did not answer".into(),
        })??;
    if output.status.success() {
        return Ok(String::from_utf8_lossy(&output.stdout).into_owned());
    }
    let said = String::from_utf8_lossy(&output.stderr).trim().to_owned();
    Err(Error::Failed {
        command: name,
        said,
    })
}

async fn launchctl(arguments: &[&str]) -> Result<String, Error> {
    run(Command::new("/bin/launchctl").args(arguments)).await
}

fn user_command(program: &str) -> Command {
    let mut command = Command::new(program);
    // Missing when the person came in by a way that does not set it, and `systemctl --user` needs it.
    if std::env::var_os("XDG_RUNTIME_DIR").is_none() {
        command.env("XDG_RUNTIME_DIR", format!("/run/user/{}", user()));
    }
    command
}

async fn systemctl(arguments: &[&str]) -> Result<String, Error> {
    run(user_command("systemctl").arg("--user").args(arguments)).await
}

/// A service of the person.
pub struct Service {
    pub name: String,
    /// The data folder of the runner, whose own copy of the runner it runs.
    pub data: PathBuf,
}

impl Service {
    fn program(&self) -> PathBuf {
        Data(self.data.clone()).program()
    }

    fn log(&self) -> PathBuf {
        Data(self.data.clone()).log()
    }

    /// Where the system reads what the service is.
    fn definition(&self) -> Result<PathBuf, Error> {
        let home =
            super::record::home().ok_or_else(|| io::Error::other("there is no home folder"))?;
        Ok(match system()? {
            System::Launchd => home
                .join("Library/LaunchAgents")
                .join(format!("{}.plist", self.name)),
            System::Systemd => std::env::var_os("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .filter(|folder| folder.is_absolute())
                .unwrap_or_else(|| home.join(".config"))
                .join("systemd/user")
                .join(format!("{}.service", self.name)),
        })
    }

    /// The domain of launchd of the person's session, and the service in it.
    fn target(&self) -> (String, String) {
        let domain = format!("gui/{}", user());
        let target = format!("{domain}/{}", self.name);
        (domain, target)
    }

    /// Whether its definition is where the system reads it.
    pub fn installed(&self) -> bool {
        if let Some(at) = supervisor() {
            return at.join(RUNS_WITH).is_file();
        }
        self.definition()
            .is_ok_and(|definition| definition.is_file())
    }

    fn unit(&self) -> String {
        format!("{}.service", self.name)
    }

    /// Copies `runner` into the data folder, writes the service and starts it. `path` is the `PATH` the jobs get: a
    /// service is started with one that holds the programs of the system alone.
    pub async fn install(&self, runner: &Path, path: &OsStr) -> Result<(), Error> {
        let program = self.program();
        crate::wall::private(program.parent().unwrap_or(&self.data))?;
        // On Linux what the runner says goes to the journal, as of any unit.
        if cfg!(target_os = "macos") {
            crate::wall::private(self.log().parent().unwrap_or(&self.data))?;
        }
        if runner.canonicalize()? != program {
            let new = program.with_extension("new");
            std::fs::copy(runner, &new)?;
            super::omp::executable(&new)?;
            vera_omp::leftovers::place(&new, &program)?;
        }
        let path = path
            .to_str()
            .filter(|path| !path.contains('\n'))
            .ok_or_else(|| Error::Path(path.into()))?;
        if let Some(at) = supervisor() {
            crate::wall::private(&at)?;
            let runs_with = format!("PATH={path}\n");
            vera_omp::leftovers::keep(&at.join(RUNS_WITH), runs_with.as_bytes())?;
            return Ok(gone(&at.join(HELD))?);
        }
        let system = system()?;
        available().await?;
        let text = match system {
            System::Launchd => plist(&self.name, &program, &self.data, &self.log(), path)?,
            System::Systemd => unit(&program, &self.data, path)?,
        };
        let definition = self.definition()?;
        if let Some(folder) = definition.parent() {
            std::fs::create_dir_all(folder)?;
        }
        // One that runs is ended first, so that the new definition is the one read.
        self.stop().await?;
        vera_omp::leftovers::keep(&definition, text.as_bytes())?;
        match system {
            System::Launchd => {}
            System::Systemd => {
                systemctl(&["daemon-reload"]).await?;
                systemctl(&["enable", &self.unit()]).await?;
            }
        }
        self.start().await
    }

    /// Starts the installed service, and leaves a running one as it is.
    pub async fn start(&self) -> Result<(), Error> {
        if let Some(at) = supervisor() {
            if !self.installed() {
                return Err(io::Error::other("the service is not installed").into());
            }
            // A supervisor that saw the runner end well leaves it so until what it runs with is said again.
            let runs_with = std::fs::File::options()
                .write(true)
                .open(at.join(RUNS_WITH))?;
            runs_with.set_modified(std::time::SystemTime::now())?;
            return Ok(gone(&at.join(HELD))?);
        }
        let definition = self.definition()?;
        if !definition.is_file() {
            return Err(io::Error::other("the service is not installed").into());
        }
        match system()? {
            System::Launchd => {
                let (domain, target) = self.target();
                if launchctl(&["print", &target]).await.is_ok() {
                    launchctl(&["kickstart", &target]).await?;
                    return Ok(());
                }
                let definition = definition
                    .to_str()
                    .ok_or_else(|| Error::Path(definition.clone()))?;
                // Right after it was stopped launchd may still be letting go of it.
                let until = Instant::now() + Duration::from_secs(10);
                loop {
                    match launchctl(&["bootstrap", &domain, definition]).await {
                        Ok(_) => return Ok(()),
                        Err(error) if Instant::now() > until => return Err(error),
                        Err(_) => time::sleep(Duration::from_millis(500)).await,
                    }
                }
            }
            System::Systemd => systemctl(&["start", &self.unit()]).await.map(drop),
        }
    }

    /// Ends the runner and its processes until it is started again, or the person signs in again.
    pub async fn stop(&self) -> Result<(), Error> {
        if let Some(at) = supervisor() {
            return match self.installed() {
                true => hold(&at).await,
                false => Ok(()),
            };
        }
        match system()? {
            System::Launchd => {
                let (_, target) = self.target();
                if launchctl(&["print", &target]).await.is_err() {
                    return Ok(());
                }
                // It answers before the processes are gone.
                let asked = launchctl(&["bootout", &target]).await;
                let until = Instant::now() + STOPS_WITHIN;
                while launchctl(&["print", &target]).await.is_ok() {
                    if Instant::now() > until {
                        asked?;
                        return Err(Error::Failed {
                            command: "launchctl bootout".into(),
                            said: "the service is still there".into(),
                        });
                    }
                    time::sleep(Duration::from_millis(200)).await;
                }
                Ok(())
            }
            System::Systemd => {
                if !self.definition()?.is_file() {
                    return Ok(());
                }
                systemctl(&["stop", &self.unit()]).await.map(drop)
            }
        }
    }

    /// Stops the service and takes its definition away. The data folder is left.
    pub async fn remove(&self) -> Result<(), Error> {
        if let Some(at) = supervisor() {
            self.stop().await?;
            gone(&at.join(RUNS_WITH))?;
            return Ok(gone(&at.join(HELD))?);
        }
        let system = system()?;
        self.stop().await?;
        let definition = self.definition()?;
        if !definition.is_file() {
            return Ok(());
        }
        if matches!(system, System::Systemd) {
            systemctl(&["disable", &self.unit()]).await?;
        }
        std::fs::remove_file(definition)?;
        if matches!(system, System::Systemd) {
            systemctl(&["daemon-reload"]).await?;
            // What is kept of a failed unit; there may be nothing.
            let _ = systemctl(&["reset-failed", &self.unit()]).await;
        }
        Ok(())
    }

    pub async fn state(&self) -> Result<State, Error> {
        if let Some(at) = supervisor() {
            return Ok(match supervised(&at) {
                _ if !self.installed() => State::Absent,
                Some(pid) => State::Running(Some(pid)),
                None => State::Stopped,
            });
        }
        let installed = self.definition()?.is_file();
        match system()? {
            System::Launchd => {
                let (_, target) = self.target();
                Ok(match launchctl(&["print", &target]).await {
                    Ok(said) => launchd_state(&said),
                    Err(_) if installed => State::Stopped,
                    Err(_) => State::Absent,
                })
            }
            System::Systemd => {
                if !installed {
                    return Ok(State::Absent);
                }
                let shown = systemctl(&[
                    "show",
                    "--property=ActiveState",
                    "--property=MainPID",
                    &self.unit(),
                ])
                .await?;
                Ok(systemd_state(&shown))
            }
        }
    }

    /// Asks for the person's services to stay when nobody is signed in, where that is a thing to ask.
    pub async fn linger(&self) -> Result<Lingering, Error> {
        if supervisor().is_some() || !matches!(system()?, System::Systemd) {
            return Ok(Lingering::NotAsked);
        }
        let shown = run(user_command("loginctl").args([
            "show-user",
            &user().to_string(),
            "--property=Linger",
        ]))
        .await;
        if shown.is_ok_and(|said| said.trim() == "Linger=yes") {
            return Ok(Lingering::Already);
        }
        let asked =
            run(user_command("loginctl").args(["--no-ask-password", "enable-linger"])).await;
        Ok(if asked.is_ok() {
            Lingering::Asked
        } else {
            Lingering::Refused
        })
    }

    /// Whether the person has set other services of theirs to run: then staying on signed out is theirs too.
    pub fn others_rely(&self) -> bool {
        self.definition().ok().is_some_and(|definition| {
            let units = definition.parent();
            let mine = definition.file_name();
            units
                .zip(mine)
                .is_some_and(|(units, mine)| other_units(units, mine))
        })
    }

    /// Takes back what [`Service::linger`] asked.
    pub async fn unlinger(&self) -> Result<(), Error> {
        if matches!(system()?, System::Systemd) {
            run(user_command("loginctl").args(["--no-ask-password", "disable-linger"])).await?;
        }
        Ok(())
    }
}

/// Whether a folder of the person's units sets a unit besides `mine` to run.
fn other_units(units: &Path, mine: &OsStr) -> bool {
    let listed = |folder: &Path| std::fs::read_dir(folder).into_iter().flatten().flatten();
    listed(units)
        .map(|entry| entry.path())
        // Where `enable` puts what a target starts.
        .filter(|folder| {
            folder
                .extension()
                .is_some_and(|kind| kind == "wants" || kind == "requires")
        })
        .any(|folder| listed(&folder).any(|unit| unit.file_name() != mine))
}

fn launchd_state(printed: &str) -> State {
    let value = |name: &str| {
        printed.lines().find_map(|line| {
            line.strip_prefix('\t')?
                .strip_prefix(name)?
                .strip_prefix(" = ")
        })
    };
    if value("state") == Some("running") {
        State::Running(value("pid").and_then(|pid| pid.parse().ok()))
    } else {
        State::Stopped
    }
}

fn systemd_state(shown: &str) -> State {
    let value = |name: &str| {
        shown
            .lines()
            .find_map(|line| line.strip_prefix(name)?.strip_prefix('='))
    };
    if value("ActiveState") == Some("active") {
        let pid = value("MainPID").and_then(|pid| pid.parse().ok());
        State::Running(pid.filter(|&pid| pid > 0))
    } else {
        State::Stopped
    }
}

/// A path as it goes in a service, which holds text only and none that ends a line.
fn text(path: &Path) -> Result<&str, Error> {
    path.to_str()
        .filter(|text| !text.chars().any(char::is_control))
        .ok_or_else(|| Error::Path(path.to_owned()))
}

fn plist(name: &str, program: &Path, data: &Path, log: &Path, path: &str) -> Result<String, Error> {
    let xml = |value: &str| {
        value
            .replace('&', "&amp;")
            .replace('<', "&lt;")
            .replace('>', "&gt;")
    };
    let (name, program) = (xml(name), xml(text(program)?));
    let (data, log, path) = (xml(text(data)?), xml(text(log)?), xml(path));
    Ok(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>Label</key><string>{name}</string>
	<key>ProgramArguments</key>
	<array><string>{program}</string><string>work</string><string>--data</string><string>{data}</string></array>
	<key>EnvironmentVariables</key>
	<dict><key>PATH</key><string>{path}</string></dict>
	<key>RunAtLoad</key><true/>
	<key>KeepAlive</key>
	<dict><key>SuccessfulExit</key><false/></dict>
	<key>ThrottleInterval</key><integer>{AGAIN_AFTER}</integer>
	<key>ExitTimeOut</key><integer>30</integer>
	<key>StandardOutPath</key><string>{log}</string>
	<key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#
    ))
}

fn unit(program: &Path, data: &Path, path: &str) -> Result<String, Error> {
    // Inside quotes systemd reads `\` and `"`, and everywhere `%`; on a command line `$` too.
    let quoted = |value: &str| {
        value
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
            .replace('%', "%%")
    };
    let program = quoted(text(program)?).replace('$', "$$");
    let data = quoted(text(data)?).replace('$', "$$");
    let path = quoted(path);
    Ok(format!(
        r#"[Unit]
Description=Vera
StartLimitIntervalSec=0

[Service]
ExecStart="{program}" work --data "{data}"
Environment="PATH={path}"
Restart=on-failure
RestartSec={AGAIN_AFTER}
TimeoutStopSec=30

[Install]
WantedBy=default.target
"#
    ))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn a_service_holds_any_path_as_written() {
        let program = Path::new("/home/a \"b\"/100%/$HOME/<x>&y/bin/vera-runner");
        let data = Path::new("/home/a \"b\"/100%/$HOME/<x>&y");
        let written = unit(program, data, "/usr/bin:/opt/$x%").unwrap();
        assert!(written.contains(
            r#"ExecStart="/home/a \"b\"/100%%/$$HOME/<x>&y/bin/vera-runner" work --data "/home/a \"b\"/100%%/$$HOME/<x>&y""#
        ));
        assert!(written.contains(r#"Environment="PATH=/usr/bin:/opt/$x%%""#));
        assert!(written.contains("Restart=on-failure\nRestartSec=10\n"));
        let written = plist("com.example.test", program, data, data, "/usr/bin").unwrap();
        assert!(written.contains("<string>/home/a \"b\"/100%/$HOME/&lt;x&gt;&amp;y</string>"));
        assert!(unit(Path::new("/a\nExecStartPre=/bin/sh"), data, "").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn a_service_of_the_persons_own_that_is_set_to_run_is_seen() {
        let units = std::env::temp_dir().join(format!("vera-units-{}", uuid::Uuid::new_v4()));
        let wants = units.join("default.target.wants");
        std::fs::create_dir_all(&wants).unwrap();
        // A unit that is there and not set to run, and the runner's own, set to.
        std::fs::write(units.join("sync.service"), "").unwrap();
        std::fs::write(wants.join("vera-runner.service"), "").unwrap();
        let mine = OsStr::new("vera-runner.service");
        assert!(!other_units(&units, mine));
        std::os::unix::fs::symlink(units.join("sync.service"), wants.join("sync.service")).unwrap();
        assert!(other_units(&units, mine));
        std::fs::remove_dir_all(units).unwrap();
    }

    #[test]
    fn the_state_the_system_prints_is_read() {
        let printed = "gui/501/x = {\n\tactive count = 1\n\tstate = running\n\n\tpid = 4242\n}\n";
        assert_eq!(launchd_state(printed), State::Running(Some(4242)));
        let printed = "gui/501/x = {\n\tstate = spawn scheduled\n\tlast exit code = 1\n}\n";
        assert_eq!(launchd_state(printed), State::Stopped);
        assert_eq!(
            systemd_state("MainPID=17\nActiveState=active\n"),
            State::Running(Some(17))
        );
        assert_eq!(
            systemd_state("MainPID=0\nActiveState=activating\n"),
            State::Stopped
        );
    }
}
