//! The commands of a computer that joins Vera: `join`, what it keeps running as, and how it leaves.

use crate::{chat::interrupted, words::Language};
use anyhow::Context;
use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    pin::Pin,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    sync::{Notify, mpsc, oneshot, watch},
    task::JoinSet,
    time::{self, MissedTickBehavior},
};
use vera_protocol::{Joining, LocalComputer, Machine, Missing, NotShared, SharedFolder, Update};
use vera_runner::{
    Approval, Config, Engine, Job, Walls,
    computer::{
        self, Data, Record, join, machine, omp,
        service::{self, Lingering, Service, State},
        update,
    },
    link::{self, Failed, Heard, Host, Link},
};

/// The tools of the jobs, as `run` gives them.
const TOOLS: &str = "read,glob,grep,edit,write,bash,ask,give_file,task,wait";
/// How long a conversation with nothing to do keeps its process.
const IDLE: Duration = Duration::from_secs(300);
/// How often the computer looks at itself, and at what its person changed.
const LOOK_EVERY: Duration = Duration::from_secs(5);
const DESCRIBE_EVERY: Duration = Duration::from_secs(60);
/// A server of another protocol is asked again after this, when it offers no runner to move to.
const OUTDATED_AGAIN: Duration = Duration::from_secs(10 * 60);
/// A release the server let in and that stayed up this long starts: what ends it later is not held against it.
const SETTLED_AFTER: Duration = Duration::from_secs(3 * 60);
/// The waits between two tries for an omp that cannot be had, from the first to the longest.
const OMP_AGAIN: Duration = Duration::from_secs(10);
const OMP_LONGEST: Duration = Duration::from_secs(60 * 60);

/// How a command ended, for whatever started it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Exit {
    Done = 0,
    Failed = 1,
    /// Connected already.
    Already = 3,
    Refused = 4,
    Expired = 5,
    Unreachable = 6,
    /// The server is of another version.
    Version = 7,
    /// Not on this system yet.
    NotYet = 8,
    NotConnected = 9,
    /// Removed here, and the server could not be told.
    LeftOnServer = 10,
    NoService = 11,
}

#[derive(clap::Args)]
pub struct Place {
    /// Where the runner keeps its things: the system's folder for the data of programs unless given.
    #[arg(long, env = "VERA_DATA", global = true)]
    data: Option<PathBuf>,
}

impl Place {
    fn path(&self) -> anyhow::Result<PathBuf> {
        self.data
            .clone()
            .or_else(computer::default_data)
            .context("there is no home folder: say where to keep the data with --data")
    }

    /// The data folder, made when it is not there.
    fn make(&self) -> anyhow::Result<Data> {
        let path = self.path()?;
        Data::make(&path).with_context(|| path.display().to_string())
    }

    /// The data folder of a computer that joined, if it is one.
    fn joined(&self) -> anyhow::Result<Option<(Data, Record)>> {
        let path = self.path()?;
        if !path.is_dir() {
            return Ok(None);
        }
        let data = Data(path.canonicalize()?);
        Ok(data.record()?.map(|record| (data, record)))
    }
}

#[derive(clap::Args)]
pub struct Join {
    /// The server: `https://` and its name.
    server: String,
    /// The name of this computer in Vera: its own name on the network unless given.
    #[arg(long)]
    name: Option<String>,
    /// Do not install the service: the runner is started by hand, with `work`.
    #[arg(long)]
    no_service: bool,
    /// The model of the jobs, `provider/model`, until the account service gives it.
    #[arg(long)]
    model: Option<String>,
    /// A `models.yml` of omp with providers of your own.
    #[arg(long)]
    models: Option<PathBuf>,
    /// The name of the service, for a second runner on this computer or a test.
    #[arg(long, hide = true)]
    service: Option<String>,
    /// For the desktop app, which runs this and shows each step: see [`Joining`].
    #[arg(long, hide = true)]
    app: bool,
    #[command(flatten)]
    at: Place,
}

#[derive(clap::Subcommand)]
pub enum Change {
    /// The agents work in this folder from now on.
    Work { folder: PathBuf },
    /// The agents may read this folder too.
    Add { folder: PathBuf },
    /// A job may work in this folder too, when it is started there.
    Share { folder: PathBuf },
    /// Says what this folder holds, and whether it can be shared for jobs to work in. Changes nothing.
    Look { folder: PathBuf },
    /// The agents see this folder no more.
    Remove { folder: PathBuf },
}

fn walls(reads: &[PathBuf]) -> anyhow::Result<Walls> {
    Ok(Walls::System {
        helper: std::env::current_exe()?,
        reads: reads.to_vec(),
    })
}

/// What of the read folders the jobs are not given. Looking into them is a long walk: once, as the runner starts.
fn held(record: &Record, data: &Data) -> anyhow::Result<Vec<(PathBuf, NotShared)>> {
    let home = computer::home().context("there is no home folder")?;
    Ok(computer::withheld(record, &home, data))
}

/// The folders the jobs may read.
fn usable(record: &Record, held: &[(PathBuf, NotShared)]) -> Vec<PathBuf> {
    let usable = record
        .reads
        .iter()
        .filter(|folder| computer::there(folder) && !held.iter().any(|(one, _)| one == *folder));
    usable.cloned().collect()
}

/// What the wall of this computer lacks, found by making one.
async fn probe(omp: &Path, data: &Data) -> anyhow::Result<Option<Missing>> {
    let (engine, _happened) = Engine::start_held(Config {
        omp: omp.to_owned(),
        data: data.0.clone(),
        idle: IDLE,
        walls: walls(&[])?,
    })
    .await?;
    let missing = engine.missing().map(link::lacking);
    engine.shutdown().await;
    Ok(missing)
}

/// Says a step to the app.
fn step(step: &Joining) {
    use std::io::Write;
    let said = serde_json::to_string(step).expect("a step can be written as JSON");
    // The app that reads this may be gone: the computer goes on without being heard.
    let _ = writeln!(std::io::stdout(), "{said}");
}

/// The omp of the runner's own, downloaded with its progress said on a line of the terminal, or step by step to the app.
async fn download(data: &Data, say: Language, app: bool) -> Result<PathBuf, omp::Error> {
    let mut last = None;
    let installed = omp::install(data, &mut |done, whole| {
        // Once for each per cent that the terminal would show anew.
        let line = say.downloading(vera_omp::VERSION, done, whole);
        if last.as_ref() != Some(&line) {
            if app {
                step(&Joining::Downloading { done, whole });
            } else {
                eprint!("\r{line}");
            }
            last = Some(line);
        }
    })
    .await;
    if last.is_some() && !app {
        eprintln!();
    }
    installed
}

pub async fn join(omp: Option<PathBuf>, args: Join, say: Language) -> anyhow::Result<Exit> {
    if !cfg!(any(target_os = "macos", target_os = "linux")) {
        eprintln!("{}", say.not_yet());
        return Ok(Exit::NotYet);
    }
    let Some(server) = computer::address(&args.server) else {
        eprintln!("{}", say.bad_address(&args.server));
        return Ok(Exit::Failed);
    };
    let data = args.at.make()?;
    if !data.claim()? {
        eprintln!("{}", say.not_ours(&data.0));
        return Ok(Exit::Failed);
    }
    let old = data.record()?;
    if let (Some(old), Some(token)) = (&old, data.token()?) {
        // Only a server that says it does not know the computer lets it join again over itself.
        if old.server != server || join::mine(&server, &token).await != Ok(false) {
            eprintln!("{}", say.already(&old.server, &old.name));
            return Ok(Exit::Already);
        }
        data.forget_token()?;
    }
    // What was chosen before was chosen for the server of then: another one starts from nothing.
    let known = old.as_ref().filter(|old| old.server == server);
    if let Err(error) = join::check(&server).await {
        return Ok(cannot(say, &server, &error));
    }
    let service = Service {
        name: args
            .service
            .or_else(|| old.as_ref().map(|old| old.service.clone()))
            .unwrap_or_else(|| service::name_for(&data)),
        data: data.0.clone(),
    };
    if !args.no_service
        && let Err(error) = service::available().await
    {
        return Ok(match error {
            service::Error::NoSystemd => {
                eprintln!("{}", say.no_service());
                Exit::NoService
            }
            service::Error::NotYet => {
                eprintln!("{}", say.not_yet());
                Exit::NotYet
            }
            error => return Err(error.into()),
        });
    }
    // Looked at before anything is asked of the server.
    let models = args
        .models
        .map(|models| {
            models
                .canonicalize()
                .with_context(|| models.display().to_string())
        })
        .transpose()?;
    let given = omp.map(|omp| omp.canonicalize().unwrap_or(omp));
    let program = match &given {
        Some(omp) => omp.clone(),
        None => download(&data, say, args.app).await?,
    };
    let missing = probe(&program, &data).await?;
    let name = args
        .name
        .or_else(|| known.map(|old| old.name.clone()))
        .unwrap_or_else(machine::name);
    let system = machine::system().await;
    if !args.app {
        println!("{}", say.this_computer(&name, &system));
        if let Some(missing) = &missing {
            println!("{}", say.missing(missing));
            if let Some(step) = machine::apparmor_step(missing) {
                println!("{}", say.apparmor(step));
            }
        }
    }
    let asked = match join::ask(&server, &name, &system, missing).await {
        Ok(asked) => asked,
        Err(error) => return Ok(cannot(say, &server, &error)),
    };
    if args.app {
        step(&Joining::Code {
            code: asked.code.clone(),
        });
    } else {
        let minutes = asked.valid.as_secs() / 60;
        println!("\n{}\n", say.code(&server, &asked.code, minutes));
    }
    let token = tokio::select! {
        token = asked.wait() => match token {
            Ok(token) => token,
            Err(error) => return Ok(cannot(say, &server, &error)),
        },
        () = interrupted() => return Ok(Exit::Failed),
    };

    let reads = known.map(|old| old.reads.clone()).unwrap_or_default();
    let more = known.map(|old| old.more.clone()).unwrap_or_default();
    let projects = known.map(|old| old.projects.clone()).unwrap_or_default();
    let model = args.model.or_else(|| known?.model.clone());
    let models = models.or_else(|| known?.models.clone());
    let before = known.map(|old| old.work.clone());
    let mut record = Record {
        server,
        name,
        work: PathBuf::new(),
        more,
        projects,
        reads,
        service: service.name.clone(),
        model,
        models,
        omp: given,
        // Of this computer, not of a server.
        lingering: old.as_ref().is_some_and(|old| old.lingering),
    };
    if let Err(error) = keep(&data, &mut record, before, &token) {
        // The server has the computer already, and this one cannot be it: taken away, if the server will.
        let _ = join::leave(&record.server, &token).await;
        return Err(error);
    }
    if args.app {
        step(&Joining::Connected {
            name: record.name.clone(),
        });
    } else {
        println!(
            "{}",
            say.connected(&record.name, &record.work, &record.reads)
        );
    }
    if args.no_service {
        println!("{}", say.start_by_hand(&data.0));
        return Ok(Exit::Done);
    }
    // The jobs get the PATH of the person's shell: an app is started with one of the system's programs alone.
    let path = match args.app {
        true => login_shell_path().await,
        false => None,
    };
    let path = path.unwrap_or_else(|| std::env::var_os("PATH").unwrap_or_default());
    let told = if args.app { Told::App } else { Told::Terminal };
    match run_as_service(&service, &data, &mut record, &path, say, told).await {
        Ok(()) => Ok(Exit::Done),
        Err(error) => {
            eprintln!("{}", say.service_failed(&format!("{error:#}")));
            Ok(Exit::Failed)
        }
    }
}

/// Gives the jobs their folder, the one of before when there was one, and keeps everything. The token last: with it the
/// computer is connected, and everything it needs is there.
fn keep(
    data: &Data,
    record: &mut Record,
    before: Option<PathBuf>,
    token: &str,
) -> anyhow::Result<()> {
    let home = computer::home().context("there is no home folder")?;
    // Not looked into: what the jobs left in their own folder is not a reason to give them another.
    record.work = match before.filter(|work| computer::placed(work, &home, data).is_ok()) {
        Some(work) => work,
        None => computer::new_work(&home)?,
    };
    data.keep(record)?;
    // The computer of before: this one is told its own at the first welcome.
    data.forget_id()?;
    data.keep_token(token)?;
    Ok(())
}

fn cannot(say: Language, server: &str, error: &join::Error) -> Exit {
    eprintln!("{}", say.cannot_join(server, error));
    match error {
        join::Error::Unreachable(_) => Exit::Unreachable,
        join::Error::Version { .. } => Exit::Version,
        join::Error::Refused => Exit::Refused,
        join::Error::Expired => Exit::Expired,
        join::Error::NotVera | join::Error::Busy | join::Error::Answered(_) => Exit::Failed,
    }
}

/// Who reads what [`run_as_service`] says.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Told {
    Terminal,
    App,
}

/// Installs and starts the service, and keeps it running when the person is signed out where the system lets them.
async fn run_as_service(
    service: &Service,
    data: &Data,
    record: &mut Record,
    path: &OsStr,
    say: Language,
    told: Told,
) -> anyhow::Result<()> {
    service.install(&std::env::current_exe()?, path).await?;
    let said = |text: &str| {
        if told == Told::Terminal {
            println!("{text}");
        }
    };
    said(say.service_runs());
    match service.linger().await? {
        Lingering::Asked => {
            record.lingering = true;
            data.keep(record)?;
            said(say.lingering());
        }
        Lingering::Already => said(say.lingering()),
        Lingering::Refused => said(say.not_lingering()),
        Lingering::NotAsked => {}
    }
    if told == Told::App {
        step(&Joining::Running);
    }
    Ok(())
}

/// The `PATH` of the person's login shell, as it is after their own files of it. Nothing when the shell does not say
/// it in a few seconds.
async fn login_shell_path() -> Option<OsString> {
    const MARK: &str = "__vera_path__";
    let shell = std::env::var_os("SHELL").filter(|shell| Path::new(shell).is_absolute())?;
    let mut command = tokio::process::Command::new(shell);
    command
        .args(["-ilc", &format!("printf '\\n{MARK}%s\\n' \"$PATH\"")])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let output = time::timeout(Duration::from_secs(10), command.output())
        .await
        .ok()?
        .ok()?;
    let said = String::from_utf8(output.stdout).ok()?;
    let path = said.lines().find_map(|line| line.strip_prefix(MARK))?;
    (!path.is_empty()).then(|| path.into())
}

pub async fn install(at: Place, say: Language) -> anyhow::Result<Exit> {
    let Some((data, mut record)) = at.joined()? else {
        eprintln!("{}", say.not_connected());
        return Ok(Exit::NotConnected);
    };
    let service = Service {
        name: record.service.clone(),
        data: data.0.clone(),
    };
    let path = std::env::var_os("PATH").unwrap_or_default();
    run_as_service(&service, &data, &mut record, &path, say, Told::Terminal).await?;
    Ok(Exit::Done)
}

/// `start` or `stop` of the installed service.
pub async fn service(at: Place, start: bool, say: Language) -> anyhow::Result<Exit> {
    let Some((data, record)) = at.joined()? else {
        eprintln!("{}", say.not_connected());
        return Ok(Exit::NotConnected);
    };
    let service = Service {
        name: record.service,
        data: data.0,
    };
    if start {
        service.start().await?;
    } else {
        service.stop().await?;
    }
    println!("{}", say.service_state(service.state().await?));
    Ok(Exit::Done)
}

pub async fn status(at: Place, say: Language) -> anyhow::Result<Exit> {
    let Some((data, record)) = at.joined()? else {
        println!("{}", say.not_connected());
        return Ok(Exit::NotConnected);
    };
    let Some(token) = data.token()? else {
        println!("{}", say.removed_in_vera());
        return Ok(Exit::NotConnected);
    };
    let reachable = match join::mine(&record.server, &token).await {
        Ok(true) => true,
        Ok(false) => {
            println!("{}", say.removed_in_vera());
            return Ok(Exit::NotConnected);
        }
        Err(_) => false,
    };
    let service = Service {
        name: record.service.clone(),
        data: data.0.clone(),
    };
    let state = match service.state().await {
        Ok(state) => state,
        Err(service::Error::NotYet) => State::Absent,
        Err(error) => return Err(error.into()),
    };
    let status = say.status(
        &record.server,
        &record.name,
        update::VERSION,
        &say.service_state(state),
        say.reachable(reachable),
    );
    println!("{status}");
    for folder in computer::shared(&record, &held(&record, &data)?) {
        println!(
            "{}",
            say.folder(&folder.path, folder.work, folder.missing, folder.not_shared,)
        );
    }
    let missing: Option<Missing> = std::fs::read(data.0.join("missing.json"))
        .ok()
        .and_then(|read| serde_json::from_slice(&read).ok());
    if let Some(missing) = missing {
        println!("{}", say.missing(&missing));
        if let Some(step) = machine::apparmor_step(&missing) {
            println!("{}", say.apparmor(step));
        }
    }
    Ok(Exit::Done)
}

pub fn folders(
    at: Place,
    change: Option<Change>,
    app: bool,
    say: Language,
) -> anyhow::Result<Exit> {
    let Some((data, mut record)) = at.joined()? else {
        eprintln!("{}", say.not_connected());
        return Ok(Exit::NotConnected);
    };
    let home = computer::home().context("there is no home folder")?;
    let unfit = |unfit: computer::Unfit| {
        eprintln!("{}", say.unfit(&unfit));
        Ok(Exit::Failed)
    };
    match change {
        // The app asks where jobs may work, at each look: nothing walks the folders they only read.
        None if app => {
            let here = LocalComputer {
                id: data.id(),
                folders: computer::shared(&record, &[]),
            };
            println!("{}", serde_json::to_string(&here)?);
            return Ok(Exit::Done);
        }
        None => {
            for folder in computer::shared(&record, &held(&record, &data)?) {
                println!(
                    "{}",
                    say.folder(&folder.path, folder.work, folder.missing, folder.not_shared,)
                );
            }
            return Ok(Exit::Done);
        }
        Some(Change::Look { folder }) => {
            match computer::look(&record, &folder, &home, &data) {
                Ok(look) if app => println!("{}", serde_json::to_string(&look)?),
                Ok(look) => println!("{}", say.look(&look)),
                Err(error) => return unfit(error),
            }
            return Ok(Exit::Done);
        }
        Some(Change::Work { folder }) => {
            match computer::given_work(&folder, &record.reads, &home, &data) {
                Ok(folder) => {
                    record.reads.retain(|read| *read != folder);
                    record.more.retain(|more| *more != folder);
                    record.agree(&folder, &home);
                    record.work = folder;
                }
                Err(error) => return unfit(error),
            }
        }
        Some(Change::Share { folder }) => {
            match computer::given_work(&folder, &record.reads, &home, &data) {
                // The app asked for the folder it showed: one that leads elsewhere by now is another.
                Ok(real) if app && real != folder => {
                    return unfit(computer::Unfit::Changed(folder));
                }
                Ok(folder) => {
                    record.reads.retain(|read| *read != folder);
                    record.agree(&folder, &home);
                    if !record.works().any(|work| *work == folder) {
                        record.more.push(folder);
                    }
                }
                Err(error) => return unfit(error),
            }
        }
        Some(Change::Add { folder }) => {
            match computer::given_read(&folder, record.works(), &home, &data) {
                Ok(folder) => {
                    if !record.works().any(|work| *work == folder)
                        && !record.reads.contains(&folder)
                    {
                        record.reads.push(folder);
                    }
                }
                Err(error) => return unfit(error),
            }
        }
        Some(Change::Remove { folder }) => {
            // One that was deleted is still taken off the list, as it was written.
            let real = folder.canonicalize().unwrap_or_else(|_| folder.clone());
            if real == record.work {
                eprintln!("{}", say.work_stays());
                return Ok(Exit::Failed);
            }
            let before = (record.reads.len(), record.more.len());
            record.reads.retain(|read| *read != real && *read != folder);
            record.more.retain(|more| *more != real && *more != folder);
            if (record.reads.len(), record.more.len()) == before {
                eprintln!("{}", say.not_listed(&folder));
                return Ok(Exit::Failed);
            }
        }
    }
    data.keep(&record)?;
    println!("{}", say.taken_later());
    Ok(Exit::Done)
}

pub async fn remove(at: Place, say: Language) -> anyhow::Result<Exit> {
    let path = at.path()?;
    if !path.is_dir() {
        println!("{}", say.not_connected());
        return Ok(Exit::NotConnected);
    }
    let data = Data(path.canonicalize()?);
    if !data.claimed() {
        println!("{}", say.not_connected());
        return Ok(Exit::NotConnected);
    }
    let record = data.record()?;
    // A service is installed only for a computer with a record.
    let service = Service {
        name: record
            .as_ref()
            .map_or_else(|| service::name_for(&data), |r| r.service.clone()),
        data: data.0.clone(),
    };
    if record.is_some() && service.installed() {
        // Where the system cannot be asked to take it away, nothing is removed: a service left behind with its program
        // gone would fail for ever.
        service::available().await?;
        service.remove().await?;
    }
    if let Ok(lock) = std::fs::File::open(data.0.join("lock"))
        && lock.try_lock().is_err()
    {
        eprintln!("{}", say.still_running());
        return Ok(Exit::Failed);
    }
    let owner = data.0.display().to_string();
    tokio::task::spawn_blocking(move || vera_omp::end_owned(&owner)).await?;
    vera_runner::clear_temporary(&data.0)?;
    let mut left = None;
    if let (Some(record), Some(token)) = (&record, data.token()?)
        && let Err(error) = join::leave(&record.server, &token).await
    {
        left = Some((record.server.clone(), error));
    }
    // Not where another service of theirs counts on staying on.
    if record.as_ref().is_some_and(|record| record.lingering) && !service.others_rely() {
        // It stays on where the system will not take it back, which costs nothing.
        let _ = service.unlinger().await;
    }
    data.clear()?;
    let folders: Vec<&Path> = record
        .iter()
        .flat_map(|record| record.works().chain(&record.reads))
        .map(PathBuf::as_path)
        .collect();
    println!("{}", say.removed(&folders));
    if let Some((server, error)) = left {
        eprintln!("{}", say.left_on_server(&server, &error.to_string()));
        return Ok(Exit::LeftOnServer);
    }
    Ok(Exit::Done)
}

/// Brings the omp this runner runs, while the one it takes the place of goes on working.
pub async fn prepare(at: Place) -> anyhow::Result<Exit> {
    let data = at.make()?;
    if data.record()?.is_some_and(|record| record.omp.is_some()) {
        return Ok(Exit::Done);
    }
    omp::install(&data, &mut |_, _| {}).await?;
    Ok(Exit::Done)
}

/// Whether nothing of any conversation is at work, so that the runner can be started again without cutting anything.
async fn idle(engine: &Engine) -> bool {
    if engine.any_at_work() {
        return false;
    }
    for (person, conversation, _) in engine.processes().await {
        let quiet = matches!(engine.is_idle(person, conversation).await, Ok(true))
            && matches!(engine.running(person, conversation).await, Ok(running) if running.is_empty());
        if !quiet {
            return false;
        }
    }
    true
}

/// Why the runner is to start again.
enum Again {
    /// What its person chose changed.
    Reload,
    /// A newer runner is ready.
    Update { program: PathBuf, version: String },
}

/// What the computer is like now.
async fn now(
    data: &Data,
    system: &str,
    folders: Vec<SharedFolder>,
    engine_missing: Option<String>,
) -> Machine {
    Machine {
        version: update::VERSION.to_owned(),
        system: system.to_owned(),
        power: machine::power().await,
        sleeps_after: machine::sleeps_after().await,
        free: machine::free(&data.0),
        folders,
        update_failed: update::went_back(data),
        engine_missing,
    }
}

/// Says what the computer is like, now and each time something of it changes: every minute, and when `changed` says.
async fn describe(
    data: Data,
    record: Record,
    held: Vec<(PathBuf, NotShared)>,
    machine: watch::Sender<Option<Machine>>,
    changed: Arc<Notify>,
) {
    let system = machine::system().await;
    loop {
        // Read again: a folder shared since is told at once, with no start again.
        let record = data
            .record()
            .ok()
            .flatten()
            .unwrap_or_else(|| record.clone());
        let now = now(&data, &system, computer::shared(&record, &held), None).await;
        machine.send_if_modified(|said| {
            let changed = said.as_ref() != Some(&now);
            if changed {
                *said = Some(now);
            }
            changed
        });
        tokio::select! {
            () = time::sleep(DESCRIBE_EVERY) => {}
            () = changed.notified() => {}
        }
    }
}

/// Whether this runner would move to the one the server offers, and why not.
fn would_move(data: &Data, own: &Path, offered: &Update) -> bool {
    if offered.version == update::VERSION {
        return false;
    }
    let version = &offered.version;
    if !update::offered(offered) {
        tracing::warn!(
            "the server offers the runner {version}, which is not newer than {}: refused",
            update::VERSION
        );
    } else if update::KEY.is_none() {
        tracing::warn!("this build has no key for releases: it does not update itself");
    } else if own != data.program() {
        tracing::warn!("this runner is not the one its service runs: it does not replace itself");
    } else if !update::just_failed(data, version) {
        return true;
    }
    false
}

/// Brings the offered runner and has it get ready. A release that is not what it says is not asked for again soon.
/// `here` says the server is this machine itself.
async fn get(data: Data, offered: Update, here: bool) -> Option<Again> {
    let key = update::KEY?;
    let version = offered.version.clone();
    tracing::info!("getting the runner {version}");
    let ready = match update::fetch(&data, &offered, key, here).await {
        Ok(program) => update::prepare(&program, &data, &version)
            .await
            .map(|()| program),
        Err(error) => Err(error),
    };
    match ready {
        Ok(program) => Some(Again::Update { program, version }),
        // Nothing wrong with the version: it is tried again at the next welcome.
        Err(update::Error::Download(error)) => {
            tracing::warn!("the runner {version} was not downloaded: {error}");
            None
        }
        Err(error) => {
            tracing::warn!("the runner {version} was not taken: {error}");
            if let Err(error) = update::gave_up(&data, &version) {
                tracing::warn!("{error}");
            }
            None
        }
    }
}

/// Replaces this process with `program`, started with the same words.
fn again(program: &Path) -> anyhow::Result<Exit> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = std::process::Command::new(program)
            .args(std::env::args_os().skip(1))
            .exec();
        Err(anyhow::Error::new(error).context(program.display().to_string()))
    }
    #[cfg(not(unix))]
    anyhow::bail!(
        "{} is not started again on this system yet",
        program.display()
    )
}

/// The wait for the system to ask the runner to end. Made once and polled for as long as the runner runs: one made anew
/// would miss what was asked in between.
type Asked<'a> = Pin<&'a mut (dyn Future<Output = ()> + Send)>;

/// How the runner's work ends.
enum Next {
    End(Exit),
    /// Another process takes this one's place: this program, or a newer one.
    Start(PathBuf),
}

const ENDED: anyhow::Result<Next> = Ok(Next::End(Exit::Done));

/// Tries the new runner as this computer, once the old one let go of everything. It takes this one's place when it
/// reports, and this one goes on when it does not.
async fn switch(
    data: &Data,
    own: &Path,
    program: &Path,
    version: &str,
    asked: Asked<'_>,
) -> anyhow::Result<Next> {
    tracing::info!("trying the runner {version}");
    let tried = tokio::select! {
        tried = update::trial(program, data, version, update::REPORT_WITHIN) => tried,
        () = asked => return ENDED,
    };
    match tried {
        Ok(()) => {
            update::install(program, data, version)?;
            tracing::info!("this computer now runs the runner {version}");
            Ok(Next::Start(data.program()))
        }
        Err(error) => {
            tracing::warn!("the runner {version} was left: {error}");
            update::gave_up(data, version)?;
            Ok(Next::Start(own.to_owned()))
        }
    }
}

/// What the runner needs of this computer before it can take a job.
struct Needed {
    record: Record,
    /// The omp it runs.
    program: PathBuf,
    /// What the models file holds, when one was named.
    models: Option<String>,
}

/// The folder the jobs work in and the models file that `record` names. What is not there is said.
fn at_hand(record: &Record) -> Result<Option<String>, String> {
    if !record.work.is_dir() {
        // The folder in the home is the runner's to make again. Another is waited for: its disk may be unplugged.
        let own = computer::home().is_some_and(|home| record.work.parent() == Some(home.as_path()));
        if !own || std::fs::create_dir_all(&record.work).is_err() {
            return Err(format!(
                "the folder the agents work in is not there: {}",
                record.work.display()
            ));
        }
    }
    let models = record.models.as_ref().map(|path| {
        std::fs::read_to_string(path)
            .map_err(|error| format!("the models file {}: {error}", path.display()))
    });
    models.transpose()
}

/// Waits for what the jobs need, and says to the server what lacks: a file that was moved, a disk that is not plugged
/// in or an omp that cannot be downloaded is no reason to end, to be started again for ever and held against the
/// release. None when the runner is to end.
async fn needed(
    data: &Data,
    token: &str,
    trial: bool,
    mut asked: Asked<'_>,
) -> anyhow::Result<Option<Needed>> {
    // A download is asked again later each time; what is looked for here costs nothing to look at.
    let mut wait = OMP_AGAIN;
    let mut told: Option<(String, time::Instant)> = None;
    loop {
        // Read each time: its person may choose another folder rather than bring this one back.
        let Some(record) = data.record()? else {
            return Ok(None);
        };
        let mut pause = LOOK_EVERY;
        let lacks = match at_hand(&record) {
            Err(lacks) => lacks,
            Ok(models) => {
                let mut unsaid = |_, _| {};
                let program = match &record.omp {
                    Some(omp) => vera_omp::check(omp)
                        .await
                        .map(|()| omp.clone())
                        .map_err(|error| format!("{}: {error}", omp.display())),
                    None => tokio::select! {
                        installed = omp::install(data, &mut unsaid) => installed.map_err(|error| {
                            pause = wait;
                            wait = (wait * 2).min(OMP_LONGEST);
                            error.to_string()
                        }),
                        () = &mut asked => return Ok(None),
                    },
                };
                match program {
                    Ok(program) => {
                        return Ok(Some(Needed {
                            record,
                            program,
                            models,
                        }));
                    }
                    Err(lacks) => lacks,
                }
            }
        };
        // The trial of a new runner: the old one goes on.
        anyhow::ensure!(!trial, "{lacks}");
        if told
            .as_ref()
            .is_none_or(|(said, at)| *said != lacks || at.elapsed() >= DESCRIBE_EVERY)
        {
            tracing::warn!("waiting: {lacks}");
            let system = machine::system().await;
            let folders = computer::shared(&record, &[]);
            let machine = now(data, &system, folders, Some(lacks.clone())).await;
            match join::tell(&record.server, token, &machine).await {
                Ok(true) => told = Some((lacks, time::Instant::now())),
                Ok(false) => {
                    data.forget_token()?;
                    tracing::info!("this computer was removed in Vera: its token is forgotten");
                    return Ok(None);
                }
                Err(error) => tracing::warn!("the server was not told: {error}"),
            }
        }
        tokio::select! {
            () = time::sleep(pause) => {}
            () = &mut asked => return Ok(None),
        }
    }
}

/// The folders jobs may have been started in since the runner started, besides the usual one. Each is written down as
/// it is given: one shared and taken back between two looks at the record was used all the same.
type Given = Arc<Mutex<Vec<PathBuf>>>;

/// What a job asks as it starts: whether its folder is one to work in now, as the record has it.
fn giving(data: Data, home: PathBuf, given: Given) -> link::MayWork {
    Arc::new(move |folder| {
        let record = data.record().ok().flatten()?;
        let project = computer::may_work(&record, folder, &home, &data)?;
        let mut given = given.lock().unwrap_or_else(PoisonError::into_inner);
        if !given.iter().any(|known| known == folder) {
            given.push(folder.to_owned());
        }
        Some(link::Permit { project })
    })
}

/// Whether something the jobs had is theirs no more. `shared` is the folders a job may have been started in since the
/// runner started.
fn taken_back(before: &Record, shared: &[PathBuf], after: &Record) -> bool {
    before.work != after.work
        || shared
            .iter()
            .any(|folder| !after.works().any(|work| work == folder))
        || before.reads.iter().any(|folder| {
            !after.reads.contains(folder) && !after.works().any(|work| work == folder)
        })
}

/// Says to the server why the runner could not go on, for the app to show more than that it is not there.
async fn say_why(data: &Data, why: &str) {
    let (Ok(Some(record)), Ok(Some(token))) = (data.record(), data.token()) else {
        return;
    };
    let system = machine::system().await;
    let folders = computer::shared(&record, &[]);
    let lacks = now(data, &system, folders, Some(why.to_owned())).await;
    if let Err(error) = join::tell(&record.server, &token, &lacks).await {
        tracing::warn!("the server was not told: {error}");
    }
}

/// Runs the computer this data folder is of: what its service starts.
pub async fn work(at: Place, trial: bool) -> anyhow::Result<Exit> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .init();
    // Taken before anything can rename it.
    let own = std::env::current_exe()?.canonicalize()?;
    let data = at.make()?;
    // Only the runner its service runs is watched for crashes: not one started by hand while that one works.
    let another =
        std::fs::File::open(data.0.join("lock")).is_ok_and(|lock| lock.try_lock().is_err());
    let installed = !trial && !another && own == data.program();
    if installed && update::starting(&data)? {
        tracing::warn!("this release ends in a crash over and over: back to the one before");
        update::go_back(&data)?;
        return again(&own);
    }
    // A release that was being brought is brought again: nothing of it is kept. The trial runs from there.
    if !trial && !another {
        let _ = std::fs::remove_dir_all(data.0.join("update"));
    }
    // An error leaves the start unanswered: the next one counts it, unless the release had settled.
    let work = run(&data, &own, trial, installed);
    let ended = if trial {
        // Whoever tries it may be gone, killed: it does not hold the data for ever.
        time::timeout(update::REPORT_WITHIN, work)
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("the server did not answer the trial")))
    } else {
        work.await
    };
    let next = match ended {
        Ok(next) => next,
        Err(error) => {
            if !trial {
                say_why(&data, &format!("{error:#}")).await;
            }
            return Err(error);
        }
    };
    if installed {
        update::stopped(&data)?;
    }
    match next {
        Next::End(exit) => Ok(exit),
        Next::Start(program) => again(&program),
    }
}

/// The work itself, until it is asked to end or another process is to take its place. `installed` says this is the
/// runner its service runs.
async fn run(data: &Data, own: &Path, trial: bool, installed: bool) -> anyhow::Result<Next> {
    // Leaving with success keeps the service from starting again for nothing.
    let (Some(_), Some(token)) = (data.record()?, data.token()?) else {
        tracing::info!("this computer is not connected to Vera: nothing to do");
        return ENDED;
    };
    let mut asked = std::pin::pin!(interrupted());
    let Some(Needed {
        record,
        program,
        models,
    }) = needed(data, &token, trial, asked.as_mut()).await?
    else {
        return ENDED;
    };
    let held = held(&record, data)?;
    // Folders that were not there: a disk plugged in later is given from the start after it.
    let away: Vec<PathBuf> = record
        .reads
        .iter()
        .filter(|folder| !computer::there(folder))
        .cloned()
        .collect();
    let job = Job {
        folder: record.work.clone(),
        settings: None,
        models,
        model: record.model.clone(),
        chains: Default::default(),
        tools: TOOLS.split(',').map(str::to_owned).collect(),
        reach: vec![vera_runner::INTERNET.to_owned()],
        branch: None,
        in_place: false,
        project: None,
        shared: false,
        approval: Approval::Commands,
    };
    let (heard_by, mut heard) = mpsc::unbounded_channel();
    let (said, machine) = watch::channel(None);
    // The folders there at the start, and each that a job is given from then on.
    let given = Given::new(Mutex::new(record.more.clone()));
    let home = computer::home().context("there is no home folder")?;
    let may_work = giving(data.clone(), home.clone(), given.clone());
    // The folders shared now that an agent may propose: never the usual one, where work goes with no choice. Only
    // looked at: none of them is given to a job by being listed.
    let shared_folders: link::SharedFolders = {
        let data = data.clone();
        Arc::new(move || {
            let record = data.record().ok().flatten()?;
            let more = record.more.iter();
            Some(
                more.filter(|folder| computer::may_work(&record, folder, &home, &data).is_some())
                    .cloned()
                    .collect(),
            )
        })
    };
    let link = Link {
        server: record.server.clone(),
        token,
        engine: Config {
            omp: program,
            data: data.0.clone(),
            idle: IDLE,
            walls: walls(&usable(&record, &held))?,
        },
        job,
        may_work,
        shared_folders,
        host: Some(Host {
            heard: heard_by,
            machine,
            only_report: trial,
        }),
    };
    let (stop, stopped) = oneshot::channel::<()>();
    let mut running = tokio::spawn(link::run(link, async move {
        let _ = stopped.await;
    }));
    let mut tasks = JoinSet::new();
    let mut getting = JoinSet::new();
    let took = Arc::new(Notify::new());
    // The folders jobs may work in, as last read.
    let mut shared = record.more.clone();
    if !trial {
        tasks.spawn(describe(
            data.clone(),
            record.clone(),
            held,
            said,
            took.clone(),
        ));
    }
    let here = computer::is_here(&record.server);

    let mut engine: Option<Engine> = None;
    // When the server last answered a connection, until the release counts as settled.
    let mut let_in: Option<time::Instant> = None;
    let mut offered: Option<Update> = None;
    let mut ready: Option<Again> = None;
    let mut look = time::interval(LOOK_EVERY);
    look.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let ended = loop {
        tokio::select! {
            ended = &mut running => break ended?,
            () = &mut asked => {
                let _ = stop.send(());
                running.await??;
                return ENDED;
            }
            Some(news) = heard.recv(), if !trial => match news {
                Heard::Said { engine: started, update: wanted, computer } => {
                    if let Some(computer) = computer
                        && data.id() != Some(computer)
                    {
                        data.keep_id(computer)?;
                        took.notify_one();
                    }
                    if engine.is_none() {
                        welcomed(data, &started);
                    }
                    engine = Some(started);
                    let_in.get_or_insert_with(time::Instant::now);
                    offered = wanted;
                    if let Some(wanted) = &offered
                        && getting.is_empty()
                        && !matches!(ready, Some(Again::Update { .. }))
                        && would_move(data, own, wanted)
                    {
                        getting.spawn(get(data.clone(), wanted.clone(), here));
                    }
                }
                Heard::Worked => update::worked(data)?,
                // The next look at the record ends what used them.
                Heard::Unshare(folders) => {
                    if let Some(mut now) = data.record()?
                        && now.unshare(&folders)
                    {
                        data.keep(&now)?;
                    }
                }
            },
            Some(got) = getting.join_next() => {
                match got? {
                    Some(got) => ready = Some(got),
                    // A release that was left is said at once.
                    None => took.notify_one(),
                }
            }
            _ = look.tick(), if !trial => {
                if installed && let_in.take_if(|at| at.elapsed() >= SETTLED_AFTER).is_some() {
                    update::settled(data)?;
                }
                if away.iter().any(|folder| computer::there(folder)) {
                    ready.get_or_insert(Again::Reload);
                }
                if update::confirm(data)? {
                    tracing::info!("this release holds: the one before is let go of");
                    if let Some(engine) = &engine {
                        welcomed(data, engine);
                    }
                }
                if let Some(now) = data.record()? {
                    // What was taken back is gone at once: work that used it ends here and goes on under what is left.
                    let gone = taken_back(
                        &record,
                        &given.lock().unwrap_or_else(PoisonError::into_inner),
                        &now,
                    );
                    if gone {
                        tracing::info!("a folder was taken back: starting again without it");
                        ready = Some(Again::Reload);
                        let _ = stop.send(());
                        running.await??;
                        break Ok(());
                    }
                    // A folder more to work in is asked of the record at each job: nothing starts again for it.
                    if shared != now.more {
                        shared.clone_from(&now.more);
                        took.notify_one();
                    }
                    if (&now.work, &now.reads, &now.model, &now.models)
                        != (&record.work, &record.reads, &record.model, &record.models)
                    {
                        ready.get_or_insert(Again::Reload);
                    }
                }
                // With no engine heard of, the server never welcomed this runner: nothing of it is at work.
                let quiet = match &engine {
                    Some(engine) => ready.is_some() && idle(engine).await,
                    None => ready.is_some(),
                };
                if quiet {
                    let _ = stop.send(());
                    running.await??;
                    break Ok(());
                }
            }
        }
    };
    drop(tasks);
    match ended {
        Err(Failed::Removed) => {
            data.forget_token()?;
            tracing::info!(
                "this computer was removed in Vera: its work is over and its token forgotten"
            );
            ENDED
        }
        Err(Failed::Outdated) if !trial => {
            while let Ok(last) = heard.try_recv() {
                if let Heard::Said { update, .. } = last {
                    offered = update;
                }
            }
            // One that is being brought already is waited for: two would write the same file.
            let brought = async {
                match (ready, getting.join_next().await) {
                    (Some(ready @ Again::Update { .. }), _) => Ok(Some(ready)),
                    (_, Some(got)) => got,
                    (_, None) => Ok(match offered {
                        Some(wanted) if would_move(data, own, &wanted) => {
                            get(data.clone(), wanted, here).await
                        }
                        _ => None,
                    }),
                }
            };
            let brought = tokio::select! {
                brought = brought => brought?,
                () = &mut asked => return ENDED,
            };
            if let Some(Again::Update { program, version }) = brought {
                return switch(data, own, &program, &version, asked).await;
            }
            tracing::warn!("this runner is too old for the server: asking again later");
            tokio::select! {
                () = time::sleep(OUTDATED_AGAIN) => Ok(Next::Start(own.to_owned())),
                () = &mut asked => ENDED,
            }
        }
        Err(error) => Err(error.into()),
        Ok(()) if trial => {
            // The link ended at the welcome: this runner can be the computer's.
            if heard.try_recv().is_err() {
                return Ok(Next::End(Exit::Failed));
            }
            println!("{}", update::reported(update::VERSION));
            ENDED
        }
        Ok(()) => match ready {
            Some(Again::Update { program, version }) => {
                switch(data, own, &program, &version, asked).await
            }
            Some(Again::Reload) => Ok(Next::Start(own.to_owned())),
            None => ENDED,
        },
    }
}

/// What is done once the computer is on: what status shows is written, and what an earlier runner left is taken away.
fn welcomed(data: &Data, engine: &Engine) {
    let file = data.0.join("missing.json");
    let written = match engine.missing().map(link::lacking) {
        Some(missing) => {
            if let Some(step) = machine::apparmor_step(&missing) {
                tracing::warn!(
                    "AppArmor stops bubblewrap. An administrator allows it with:\n{step}"
                );
            }
            serde_json::to_vec(&missing)
                .map_err(std::io::Error::from)
                .and_then(|missing| std::fs::write(&file, missing))
        }
        None => match std::fs::remove_file(&file) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        },
    };
    if let Err(error) = written {
        tracing::warn!("{}: {error}", file.display());
    }
    // One that came back from a newer runner keeps its omp, for the next try; one on probation keeps that of the
    // runner it may yet give way to.
    if update::went_back(data).is_none()
        && !update::on_probation(data)
        && let Err(error) = omp::prune(data)
    {
        tracing::warn!("the omp of before was not taken away: {error}");
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    /// A folder shared, used and taken back within a few seconds is never seen shared by a look at the record.
    #[test]
    fn a_folder_taken_back_before_anybody_looked_still_ends_what_used_it() {
        let root = std::env::temp_dir().join(format!("vera-given-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let (home, data) = (root.join("home"), Data(root.join("data")));
        let (work, notes) = (home.join("Vera"), home.join("Note"));
        for folder in [&data.0, &work, &notes] {
            std::fs::create_dir_all(folder).unwrap();
        }
        let before = Record {
            server: "https://vera.example.com".into(),
            name: "Portatile".into(),
            work,
            more: Vec::new(),
            projects: Default::default(),
            reads: Vec::new(),
            service: "s".into(),
            model: None,
            models: None,
            omp: None,
            lingering: false,
        };
        let given = Given::default();
        let may_work = giving(data.clone(), home, given.clone());

        let mut now = before.clone();
        now.more.push(notes.clone());
        data.keep(&now).unwrap();
        assert!(may_work(&notes).is_some());
        now.more.clear();
        data.keep(&now).unwrap();

        assert!(taken_back(&before, &given.lock().unwrap(), &now));
        assert!(may_work(&notes).is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}
