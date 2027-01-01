//! `Vera services`: the one program the system starts for an install of everything on one machine. It starts the
//! database, the server, the account service, the computer's runner and the app, starts again what stops, copies the
//! database once a day, watches the disk and keeps the logs short. The installer writes what it runs in a file only its
//! person reads; no script and no other program of the product is known to the system. What is wrong it says in a file
//! the app shows on Oggi: never with a notification of the system.

use serde::Deserialize;
use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io,
    path::{Path, PathBuf},
    process::{Child, Command, ExitStatus, Stdio},
    time::{Duration, Instant, SystemTime},
};
use vera_protocol::Upkeep;

use crate::UPKEEP;

/// A service that stopped right after it started waits this long before the next start.
const AGAIN_AFTER: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 10 });
/// How long one is given to stop before it is killed.
const STOPS_WITHIN: Duration = Duration::from_secs(30);
const TICK: Duration = Duration::from_millis(250);
/// A log longer than this is moved aside, over the one moved before.
const LONGEST_LOG: u64 = 10 * 1024 * 1024;
/// How often the logs, the disk and the copy of the day are looked at.
const LOOK_EVERY: Duration = Duration::from_secs(60);
/// Below this the disk is nearly full.
const LOW_DISK: u64 = 2 << 30;
/// In the control folder: what runs, and what is wrong.
const RUNNING: &str = "state.json";

#[derive(Debug, Deserialize)]
struct Spec {
    /// Where `state.json` says what runs and `upkeep.json` what is wrong.
    control: PathBuf,
    /// In the order they start; they stop in the other.
    services: Vec<Wanted>,
    backup: Option<Backup>,
    /// Logs to keep short besides those of the services.
    #[serde(default)]
    logs: Vec<PathBuf>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct Wanted {
    name: String,
    program: PathBuf,
    args: Vec<String>,
    env: BTreeMap<String, String>,
    /// Lines of `NAME=value` added to `env`, read at each start.
    env_file: Option<PathBuf>,
    cwd: Option<PathBuf>,
    /// It runs while all of these are there.
    when: Vec<PathBuf>,
    /// And not while this one is.
    unless: Option<PathBuf>,
    /// A command that succeeds once it serves: what comes after it waits for that before it starts.
    ready: Option<Vec<String>>,
    /// Stopped with an interrupt rather than a termination: a database leaves its clients then.
    interrupt: bool,
    /// One that ends well is left ended until one of `when` changes: an app its person quit, a computer removed.
    may_end: bool,
    /// Where its process id is written while it runs.
    pid_file: Option<PathBuf>,
    log: Option<PathBuf>,
}

#[derive(Debug, Clone, Deserialize)]
struct Backup {
    dir: PathBuf,
    program: PathBuf,
    /// The file to write is added as the last but one: before the name of the database.
    args: Vec<String>,
    database: String,
    #[serde(default)]
    env: BTreeMap<String, String>,
    keep: usize,
}

struct Service {
    wanted: Wanted,
    child: Option<Child>,
    ready: bool,
    started: Instant,
    not_before: Instant,
    /// What `when` looked like when it ended well and was left so.
    ended: Option<Vec<Option<SystemTime>>>,
}

impl Service {
    fn new(wanted: Wanted) -> Self {
        let now = Instant::now();
        Self {
            wanted,
            child: None,
            ready: false,
            started: now,
            not_before: now,
            ended: None,
        }
    }

    fn seen(&self) -> Vec<Option<SystemTime>> {
        let modified = |path: &PathBuf| fs::metadata(path).and_then(|m| m.modified()).ok();
        self.wanted.when.iter().map(modified).collect()
    }

    /// Whether it is to run now.
    fn asked(&mut self) -> bool {
        let there = self.wanted.when.iter().all(|path| path.exists());
        let held = self
            .wanted
            .unless
            .as_ref()
            .is_some_and(|path| path.exists());
        if self.ended.is_some() && self.ended != Some(self.seen()) {
            self.ended = None;
        }
        there && !held && self.ended.is_none()
    }

    fn spawn(&mut self) -> io::Result<()> {
        let wanted = &self.wanted;
        let mut command = Command::new(&wanted.program);
        command
            .args(&wanted.args)
            .envs(&wanted.env)
            .stdin(Stdio::null());
        if let Some(file) = &wanted.env_file {
            let read = fs::read_to_string(file)?;
            command.envs(read.lines().filter_map(|line| line.split_once('=')));
        }
        if let Some(cwd) = &wanted.cwd {
            command.current_dir(cwd);
        }
        if let Some(log) = &wanted.log {
            let log = appended(log)?;
            command.stdout(log.try_clone()?).stderr(log);
        }
        let child = command.spawn()?;
        if let Some(file) = &wanted.pid_file {
            fs::write(file, child.id().to_string())?;
        }
        self.child = Some(child);
        self.started = Instant::now();
        self.ready = wanted.ready.is_none();
        Ok(())
    }

    fn over(&mut self, status: ExitStatus) {
        self.child = None;
        self.ready = false;
        if let Some(file) = &self.wanted.pid_file {
            // Only a file of this run: nothing else writes it.
            let _ = fs::remove_file(file);
        }
        if self.wanted.may_end && status.success() {
            self.ended = Some(self.seen());
        }
        self.not_before = Instant::now().max(self.started + AGAIN_AFTER);
    }

    /// Asks the running one to stop, and kills it when it does not.
    fn stop(&mut self) {
        let Some(mut child) = self.child.take() else {
            return;
        };
        signal(&child, self.wanted.interrupt);
        let until = Instant::now() + STOPS_WITHIN;
        while matches!(child.try_wait(), Ok(None)) {
            if Instant::now() > until {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        if let Some(file) = &self.wanted.pid_file {
            let _ = fs::remove_file(file);
        }
    }
}

fn signal(child: &Child, interrupt: bool) {
    use rustix::process::{Pid, Signal, kill_process};
    let signal = if interrupt { Signal::INT } else { Signal::TERM };
    if let Some(process) = i32::try_from(child.id()).ok().and_then(Pid::from_raw) {
        // One that is gone already needs nothing.
        let _ = kill_process(process, signal);
    }
}

fn appended(path: &Path) -> io::Result<File> {
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    OpenOptions::new().append(true).create(true).open(path)
}

fn say(what: &str) {
    use io::Write;
    let now = SystemTime::now();
    let second = now
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() % 86_400);
    // The system keeps what is said here; with nobody reading, there is nothing to do.
    let _ = writeln!(
        io::stderr(),
        "{}T{:02}:{:02}:{:02}Z {what}",
        date(now),
        second / 3600,
        second / 60 % 60,
        second % 60
    );
}

struct Services {
    control: PathBuf,
    services: Vec<Service>,
    backup: Option<Backup>,
    copying: Option<Copying>,
    copy_failed: bool,
    logs: Vec<PathBuf>,
    look: Instant,
    told: String,
    wrong: Upkeep,
}

/// A copy under way: written aside, and put in place when it is whole.
struct Copying {
    child: Child,
    part: PathBuf,
    file: PathBuf,
}

impl Services {
    fn new(spec: Spec) -> Self {
        let logs = spec
            .services
            .iter()
            .filter_map(|wanted| wanted.log.clone())
            .chain(spec.logs)
            .collect();
        // What a supervisor that was killed left behind: the ids of processes that are gone, and half a copy.
        for wanted in &spec.services {
            if let Some(file) = &wanted.pid_file {
                let _ = fs::remove_file(file);
            }
        }
        if let Some(backup) = &spec.backup {
            backup
                .files(".part")
                .iter()
                .for_each(|part| drop(fs::remove_file(part)));
        }
        let _ = fs::remove_file(spec.control.join(UPKEEP));
        Self {
            control: spec.control,
            services: spec.services.into_iter().map(Service::new).collect(),
            backup: spec.backup,
            copying: None,
            copy_failed: false,
            logs,
            look: Instant::now(),
            told: String::new(),
            wrong: Upkeep::default(),
        }
    }

    fn tick(&mut self) {
        // What is waited for: each starts once all before it that say when they serve do.
        let mut served = true;
        for service in &mut self.services {
            if let Some(child) = &mut service.child
                && let Ok(Some(status)) = child.try_wait()
            {
                say(&format!("{} stopped: {status}", service.wanted.name));
                service.over(status);
            }
            let asked = service.asked();
            if !asked {
                service.stop();
            } else if service.child.is_none()
                && served
                && Instant::now() >= service.not_before
                && let Err(error) = service.spawn()
            {
                say(&format!("{} did not start: {error}", service.wanted.name));
                service.not_before = Instant::now() + AGAIN_AFTER;
            }
            if service.child.is_some()
                && !service.ready
                && let Some([program, args @ ..]) = service.wanted.ready.as_deref()
            {
                service.ready = Command::new(program)
                    .args(args)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status()
                    .is_ok_and(|status| status.success());
            }
            served &= service.wanted.ready.is_none() || service.ready;
        }
        self.copy(served);
        if Instant::now() >= self.look {
            self.look = Instant::now() + LOOK_EVERY;
            self.logs.iter().for_each(|log| shorten(log));
            self.wrong.disk_low = free(&self.control).is_some_and(|free| free < LOW_DISK);
            self.warn();
        }
        self.tell();
    }

    /// Keeps in `upkeep.json` what is wrong, for the app.
    fn warn(&self) {
        let kept = serde_json::to_vec(&self.wrong).map_err(io::Error::other);
        let part = self.control.join("upkeep.part");
        let done = kept
            .and_then(|bytes| fs::write(&part, bytes))
            .and_then(|()| fs::rename(&part, self.control.join(UPKEEP)));
        if let Err(error) = done {
            say(&format!("what is wrong could not be written: {error}"));
        }
    }

    /// Keeps in `state.json` what runs, for the installer's `status`.
    fn tell(&mut self) {
        let running: BTreeMap<&str, Option<u32>> = self
            .services
            .iter()
            .map(|s| (s.wanted.name.as_str(), s.child.as_ref().map(Child::id)))
            .collect();
        let told = serde_json::to_string(&running).unwrap_or_default();
        if told != self.told {
            if let Err(error) = fs::write(self.control.join(RUNNING), &told) {
                say(&format!("what runs could not be written: {error}"));
            }
            self.told = told;
        }
    }

    /// The copy of the day, made while the rest goes on.
    fn copy(&mut self, served: bool) {
        let Some(backup) = &self.backup else { return };
        if let Some(copying) = &mut self.copying {
            if let Ok(Some(status)) = copying.child.try_wait() {
                self.copy_failed = !backup.finish(copying, status);
                self.copying = None;
                self.wrong.copy_failed = self.copy_failed;
                self.warn();
            }
            return;
        }
        if Instant::now() < self.look {
            return;
        }
        if backup.today().exists() {
            // Made meanwhile by another, as before an update.
            self.copy_failed = false;
        } else if served {
            match backup.start() {
                Ok(copying) => self.copying = Some(copying),
                Err(error) => {
                    say(&format!("the copy of the database did not start: {error}"));
                    self.copy_failed = true;
                }
            }
        }
        self.wrong.copy_failed = self.copy_failed;
    }

    fn stop(mut self) {
        if let Some(mut copying) = self.copying.take() {
            let _ = copying.child.kill();
            let _ = copying.child.wait();
            let _ = fs::remove_file(copying.part);
        }
        for service in self.services.iter_mut().rev() {
            service.stop();
        }
        let _ = fs::remove_file(self.control.join(RUNNING));
    }
}

impl Backup {
    fn today(&self) -> PathBuf {
        self.dir
            .join(format!("vera-{}.dump", date(SystemTime::now())))
    }

    /// The copies of the folder whose name ends so.
    fn files(&self, end: &str) -> Vec<PathBuf> {
        fs::read_dir(&self.dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                name.starts_with("vera-") && name.ends_with(end)
            })
            .collect()
    }

    fn start(&self) -> io::Result<Copying> {
        fs::create_dir_all(&self.dir)?;
        let file = self.today();
        // One of its own: the installer may copy while the supervisor does.
        let mut part = file.clone().into_os_string();
        part.push(format!(".{}.part", std::process::id()));
        let part = PathBuf::from(part);
        let child = Command::new(&self.program)
            .args(&self.args)
            .arg("-f")
            .arg(&part)
            .arg(&self.database)
            .envs(&self.env)
            .stdin(Stdio::null())
            .spawn()?;
        Ok(Copying { child, part, file })
    }

    /// Puts the copy in place and lets the oldest go, when it was made.
    fn finish(&self, copying: &Copying, status: ExitStatus) -> bool {
        if !status.success() || fs::rename(&copying.part, &copying.file).is_err() {
            let _ = fs::remove_file(&copying.part);
            say("the copy of the database did not work");
            return false;
        }
        let mut copies = self.files(".dump");
        // The names hold the dates, the newest last.
        copies.sort();
        for old in copies.iter().rev().skip(self.keep) {
            let _ = fs::remove_file(old);
        }
        true
    }
}

/// The day of `at` in UTC, as `2027-01-31`.
fn date(at: SystemTime) -> String {
    let days = at
        .duration_since(SystemTime::UNIX_EPOCH)
        .map_or(0, |since| since.as_secs() / 86_400);
    // Howard Hinnant's days to date, from 1 March of the year 0.
    let z = days + 719_468;
    let era = z / 146_097;
    let of_era = z % 146_097;
    let year_of_era = (of_era - of_era / 1460 + of_era / 36_524 - of_era / 146_096) / 365;
    let of_year = of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_from_march = (5 * of_year + 2) / 153;
    let day = of_year - (153 * month_from_march + 2) / 5 + 1;
    let month = if month_from_march < 10 {
        month_from_march + 3
    } else {
        month_from_march - 9
    };
    let year = year_of_era + era * 400 + u64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

/// What is free for the person on the disk of `folder`.
fn free(folder: &Path) -> Option<u64> {
    let found = rustix::fs::statvfs(folder).ok()?;
    Some(found.f_bavail.saturating_mul(found.f_frsize))
}

/// Moves a long log aside, over the one moved before. Whoever writes it goes on in the same file.
fn shorten(log: &Path) {
    if fs::metadata(log).is_ok_and(|m| m.len() > LONGEST_LOG) {
        let mut aside = log.as_os_str().to_owned();
        aside.push(".1");
        if fs::copy(log, aside).is_ok() {
            let _ = OpenOptions::new().write(true).truncate(true).open(log);
        }
    }
}

fn read(data: &Path) -> io::Result<Spec> {
    let file = fs::read(data.join("secrets/services.json"))?;
    serde_json::from_slice(&file).map_err(io::Error::other)
}

/// Runs the services until the system says stop.
fn keep(spec: Spec) -> io::Result<()> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminated = signal(SignalKind::terminate())?;
        let mut interrupted = signal(SignalKind::interrupt())?;
        let mut services = Services::new(spec);
        let mut tick = tokio::time::interval(TICK);
        loop {
            tokio::select! {
                _ = tick.tick() => services.tick(),
                _ = terminated.recv() => break,
                _ = interrupted.recv() => break,
            }
        }
        services.stop();
        Ok(())
    })
}

fn copy_now(backup: Option<&Backup>) -> io::Result<()> {
    let backup = backup.ok_or_else(|| io::Error::other("no copy is set up"))?;
    let mut copying = backup.start()?;
    let status = copying.child.wait()?;
    match backup.finish(&copying, status) {
        true => Ok(()),
        false => Err(io::Error::other("the database could not be copied")),
    }
}

/// `Vera services [backup] --data <folder>`: the exit code.
pub fn run(arguments: &[String]) -> i32 {
    let (backup, data) = match arguments {
        [flag, data] if flag == "--data" => (false, data),
        [what, flag, data] if what == "backup" && flag == "--data" => (true, data),
        _ => {
            say("Vera services [backup] --data <folder>");
            return 2;
        }
    };
    let done = read(Path::new(data)).and_then(|spec| {
        if backup {
            copy_now(spec.backup.as_ref())
        } else {
            keep(spec)
        }
    });
    match done {
        Ok(()) => 0,
        Err(error) => {
            say(&error.to_string());
            1
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn the_day_of_a_copy_is_the_date() {
        let at = |seconds| SystemTime::UNIX_EPOCH + Duration::from_secs(seconds);
        assert_eq!(date(at(0)), "1970-01-01");
        assert_eq!(date(at(951_782_400)), "2000-02-29");
        assert_eq!(date(at(1_798_761_599)), "2026-12-31");
        assert_eq!(date(at(1_798_761_600)), "2027-01-01");
    }

    #[test]
    fn what_stops_is_started_again_and_what_may_end_stays_ended() {
        let folder = std::env::temp_dir().join(format!("vera-services-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&folder).unwrap();
        let path = |name: &str| folder.join(name);
        let counting = |name: &str, then: &str| Wanted {
            name: name.into(),
            program: "/bin/sh".into(),
            args: vec![
                "-c".into(),
                format!("echo x >> '{}'; {then}", path(name).display()),
            ],
            ..Wanted::default()
        };
        let mut quitting = counting("quitting", "exit 0");
        quitting.may_end = true;
        quitting.when = vec![path("token")];
        let mut services = Services::new(Spec {
            control: folder.clone(),
            services: vec![counting("failing", "exit 1"), quitting],
            backup: None,
            logs: Vec::new(),
        });
        let runs =
            |name: &str| fs::read_to_string(path(name)).map_or(0, |read| read.lines().count());
        let run_for = |services: &mut Services, time: Duration| {
            let until = Instant::now() + time;
            while Instant::now() < until {
                services.tick();
                std::thread::sleep(Duration::from_millis(20));
            }
        };
        run_for(&mut services, Duration::from_millis(300));
        assert_eq!(runs("quitting"), 0, "not before what it waits for is there");
        fs::write(path("token"), "one").unwrap();
        run_for(&mut services, Duration::from_millis(2500));
        assert!(runs("failing") >= 2, "started again");
        assert_eq!(runs("quitting"), 1, "ended well, and left so");
        // What it waits for changed: it has something to do again.
        std::thread::sleep(Duration::from_millis(1100));
        fs::write(path("token"), "two").unwrap();
        run_for(&mut services, Duration::from_millis(1500));
        assert_eq!(runs("quitting"), 2);
        services.stop();
        fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn a_copy_that_fails_is_said_until_one_works() {
        let folder = std::env::temp_dir().join(format!("vera-services-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(folder.join("backups")).unwrap();
        // The dump writes the file it is given after `-f`, which to `sh` is `$1`, and fails while `broken` is there.
        let dump = format!(
            "[ -e '{}' ] && exit 1; : > \"$1\"",
            folder.join("broken").display()
        );
        let backup = Backup {
            dir: folder.join("backups"),
            program: "/bin/sh".into(),
            args: vec!["-c".into(), dump],
            database: "vera".into(),
            env: BTreeMap::new(),
            keep: 2,
        };
        let copies = |ended: &str| backup.files(ended).len();
        fs::write(folder.join("broken"), "").unwrap();
        for old in [
            "vera-2000-01-01.dump",
            "vera-2000-01-02.dump",
            "vera-2000-01-01.dump.7.part",
        ] {
            fs::write(folder.join("backups").join(old), "").unwrap();
        }
        let mut services = Services::new(Spec {
            control: folder.clone(),
            services: Vec::new(),
            backup: Some(backup.clone()),
            logs: Vec::new(),
        });
        assert_eq!(copies(".part"), 0, "half a copy of before is gone");
        let wrong = |services: &mut Services, wanted: bool| {
            let until = Instant::now() + Duration::from_secs(10);
            loop {
                services.look = Instant::now();
                services.tick();
                std::thread::sleep(Duration::from_millis(20));
                let said = fs::read(folder.join(UPKEEP)).unwrap_or_default();
                let said: Upkeep = serde_json::from_slice(&said).unwrap_or_default();
                if said.copy_failed == wanted && services.copying.is_none() {
                    return;
                }
                assert!(Instant::now() < until, "copy_failed never was {wanted}");
            }
        };
        wrong(&mut services, true);
        assert_eq!(copies(".dump"), 2, "a failed copy takes nothing away");
        assert_eq!(copies(".part"), 0);
        fs::remove_file(folder.join("broken")).unwrap();
        wrong(&mut services, false);
        assert_eq!(copies(".dump"), 2, "the oldest went");
        assert!(backup.today().exists());
        services.stop();
        fs::remove_dir_all(folder).unwrap();
    }
}
