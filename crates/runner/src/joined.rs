//! The commands of a computer that joins Vera: `join`, what it keeps running as, and how it leaves.

use crate::{chat::interrupted, words::Language};
use anyhow::Context;
use std::{
    path::{Path, PathBuf},
    pin::Pin,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::{Notify, mpsc, oneshot, watch},
    task::JoinSet,
    time::{self, MissedTickBehavior},
};
use vera_protocol::{Machine, Missing, SharedFolder, Update};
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
const TOOLS: &str = "read,glob,grep,edit,write,bash,ask,task,wait";
/// How long a conversation with nothing to do keeps its process.
const IDLE: Duration = Duration::from_secs(300);
/// How often the computer looks at itself, and at what its person changed.
const LOOK_EVERY: Duration = Duration::from_secs(5);
const DESCRIBE_EVERY: Duration = Duration::from_secs(60);
/// A server of another protocol is asked again after this, when it offers no runner to move to.
const OUTDATED_AGAIN: Duration = Duration::from_secs(10 * 60);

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
    #[command(flatten)]
    at: Place,
}

#[derive(clap::Subcommand)]
pub enum Change {
    /// The agents work in this folder from now on.
    Work { folder: PathBuf },
    /// The agents may read this folder too.
    Add { folder: PathBuf },
    /// The agents see this folder no more.
    Remove { folder: PathBuf },
}

fn walls(reads: &[PathBuf]) -> anyhow::Result<Walls> {
    Ok(Walls::System {
        helper: std::env::current_exe()?,
        reads: reads.to_vec(),
    })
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

/// The omp of the runner's own, downloaded with its progress said on a line of the terminal.
async fn download(data: &Data, say: Language) -> Result<PathBuf, omp::Error> {
    let mut last = None;
    let installed = omp::install(data, &mut |done, whole| {
        let line = say.downloading(vera_omp::VERSION, done, whole);
        if last.as_ref() != Some(&line) {
            eprint!("\r{line}");
            last = Some(line);
        }
    })
    .await;
    if last.is_some() {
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
        None => download(&data, say).await?,
    };
    let missing = probe(&program, &data).await?;
    let name = args
        .name
        .or_else(|| old.as_ref().map(|old| old.name.clone()))
        .unwrap_or_else(machine::name);
    let system = machine::system().await;
    println!("{}", say.this_computer(&name, &system));
    if let Some(missing) = &missing {
        println!("{}", say.missing(missing));
        if let Some(step) = machine::apparmor_step(missing) {
            println!("{}", say.apparmor(step));
        }
    }
    let asked = match join::ask(&server, &name, &system, missing).await {
        Ok(asked) => asked,
        Err(error) => return Ok(cannot(say, &server, &error)),
    };
    let minutes = asked.valid.as_secs() / 60;
    println!("\n{}\n", say.code(&server, &asked.code, minutes));
    let token = tokio::select! {
        token = asked.wait() => match token {
            Ok(token) => token,
            Err(error) => return Ok(cannot(say, &server, &error)),
        },
        () = interrupted() => return Ok(Exit::Failed),
    };

    let mut record = Record {
        server,
        name,
        work: PathBuf::new(),
        reads: old
            .as_ref()
            .map(|old| old.reads.clone())
            .unwrap_or_default(),
        service: service.name.clone(),
        model: args.model.or_else(|| old.as_ref()?.model.clone()),
        models: models.or_else(|| old.as_ref()?.models.clone()),
        omp: given,
        lingering: old.as_ref().is_some_and(|old| old.lingering),
    };
    if let Err(error) = keep(&data, &mut record, old, &token) {
        // The server has the computer already, and this one cannot be it: taken away, if the server will.
        let _ = join::leave(&record.server, &token).await;
        return Err(error);
    }
    println!("{}", say.connected(&record.name, &record.work));
    if args.no_service {
        println!("{}", say.start_by_hand(&data.0));
        return Ok(Exit::Done);
    }
    match run_as_service(&service, &data, &mut record, say).await {
        Ok(()) => Ok(Exit::Done),
        Err(error) => {
            eprintln!("{}", say.service_failed(&format!("{error:#}")));
            Ok(Exit::Failed)
        }
    }
}

/// Gives the jobs their folder, the one of before when there was one, and keeps everything. The token last: with it the
/// computer is connected, and everything it needs is there.
fn keep(data: &Data, record: &mut Record, old: Option<Record>, token: &str) -> anyhow::Result<()> {
    let home = computer::home().context("there is no home folder")?;
    record.work = match old
        .map(|old| old.work)
        .filter(|work| computer::given(work, &home, data).is_ok())
    {
        Some(work) => work,
        None => computer::new_work(&home)?,
    };
    data.keep(record)?;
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

/// Installs and starts the service, and keeps it running when the person is signed out where the system lets them.
async fn run_as_service(
    service: &Service,
    data: &Data,
    record: &mut Record,
    say: Language,
) -> anyhow::Result<()> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    service.install(&std::env::current_exe()?, &path).await?;
    println!("{}", say.service_runs());
    match service.linger().await? {
        Lingering::Asked => {
            record.lingering = true;
            data.keep(record)?;
            println!("{}", say.lingering());
        }
        Lingering::Already => println!("{}", say.lingering()),
        Lingering::Refused => println!("{}", say.not_lingering()),
        Lingering::NotAsked => {}
    }
    Ok(())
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
    run_as_service(&service, &data, &mut record, say).await?;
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
    println!("{}", say.folder(&record.work, true));
    for folder in &record.reads {
        println!("{}", say.folder(folder, false));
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

pub fn folders(at: Place, change: Option<Change>, say: Language) -> anyhow::Result<Exit> {
    let Some((data, mut record)) = at.joined()? else {
        eprintln!("{}", say.not_connected());
        return Ok(Exit::NotConnected);
    };
    let home = computer::home().context("there is no home folder")?;
    let fit = |folder: &Path| computer::given(folder, &home, &data);
    match change {
        None => {
            println!("{}", say.folder(&record.work, true));
            for folder in &record.reads {
                println!("{}", say.folder(folder, false));
            }
            return Ok(Exit::Done);
        }
        Some(Change::Work { folder }) => match fit(&folder) {
            Ok(folder) => {
                record.reads.retain(|read| *read != folder);
                record.work = folder;
            }
            Err(unfit) => {
                eprintln!("{}", say.unfit(&unfit));
                return Ok(Exit::Failed);
            }
        },
        Some(Change::Add { folder }) => match fit(&folder) {
            Ok(folder) => {
                if folder != record.work && !record.reads.contains(&folder) {
                    record.reads.push(folder);
                }
            }
            Err(unfit) => {
                eprintln!("{}", say.unfit(&unfit));
                return Ok(Exit::Failed);
            }
        },
        Some(Change::Remove { folder }) => {
            // One that was deleted is still taken off the list, as it was written.
            let real = folder.canonicalize().unwrap_or_else(|_| folder.clone());
            if real == record.work {
                eprintln!("{}", say.work_stays());
                return Ok(Exit::Failed);
            }
            let before = record.reads.len();
            record.reads.retain(|read| *read != real && *read != folder);
            if record.reads.len() == before {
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
    if record.as_ref().is_some_and(|record| record.lingering) {
        // It stays on where the system will not take it back, which costs nothing.
        let _ = service.unlinger().await;
    }
    data.clear()?;
    let folders: Vec<&Path> = record
        .iter()
        .flat_map(|record| std::iter::once(&record.work).chain(&record.reads))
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
    if !engine.unfinished().is_empty() {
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

/// Says what the computer is like, now and each time something of it changes: every minute, and when `changed` says.
async fn describe(
    data: Data,
    record: Record,
    machine: watch::Sender<Option<Machine>>,
    changed: Arc<Notify>,
) {
    let system = machine::system().await;
    let folders: Vec<SharedFolder> = std::iter::once((&record.work, true))
        .chain(record.reads.iter().map(|folder| (folder, false)))
        .map(|(path, work)| SharedFolder {
            path: path.display().to_string(),
            work,
        })
        .collect();
    loop {
        let now = Machine {
            version: update::VERSION.to_owned(),
            system: system.clone(),
            power: machine::power().await,
            sleeps_after: machine::sleeps_after().await,
            free: machine::free(&data.0),
            folders: folders.clone(),
            update_failed: update::went_back(&data),
        };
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
async fn get(data: Data, offered: Update) -> Option<Again> {
    let key = update::KEY?;
    let version = offered.version.clone();
    tracing::info!("getting the runner {version}");
    let ready = match update::fetch(&data, &offered, key).await {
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

/// Tries the new runner as this computer, once the old one let go of everything. It takes this one's place when it
/// reports, and this one goes on when it does not.
async fn switch(
    data: &Data,
    own: &Path,
    program: &Path,
    version: &str,
    asked: Asked<'_>,
) -> anyhow::Result<Exit> {
    tracing::info!("trying the runner {version}");
    let tried = tokio::select! {
        tried = update::trial(program, data, version, update::REPORT_WITHIN) => tried,
        () = asked => return Ok(Exit::Done),
    };
    match tried {
        Ok(()) => {
            update::install(program, data)?;
            tracing::info!("this computer now runs the runner {version}");
            again(&data.program())
        }
        Err(error) => {
            tracing::warn!("the runner {version} was left: {error}");
            update::gave_up(data, version)?;
            again(own)
        }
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
    // Leaving with success keeps the service from starting again for nothing.
    let (Some(record), Some(token)) = (data.record()?, data.token()?) else {
        tracing::info!("this computer is not connected to Vera: nothing to do");
        return Ok(Exit::Done);
    };
    let program = match &record.omp {
        Some(omp) => omp.clone(),
        None => omp::install(&data, &mut |_, _| {}).await?,
    };
    // Given as it was chosen: the wall refuses a link put in its place.
    if !record.work.exists() {
        std::fs::create_dir_all(&record.work).with_context(|| record.work.display().to_string())?;
    }
    let models = record
        .models
        .as_ref()
        .map(|path| std::fs::read_to_string(path).with_context(|| path.display().to_string()))
        .transpose()?;
    let job = Job {
        folder: record.work.clone(),
        settings: None,
        models,
        model: record.model.clone(),
        tools: TOOLS.split(',').map(str::to_owned).collect(),
        reach: Vec::new(),
        branch: None,
        in_place: false,
        approval: Approval::Commands,
    };
    let (heard_by, mut heard) = mpsc::unbounded_channel();
    let (said, machine) = watch::channel(None);
    let link = Link {
        server: record.server.clone(),
        token,
        engine: Config {
            omp: program,
            data: data.0.clone(),
            idle: IDLE,
            walls: walls(&record.reads)?,
        },
        job,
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
    if !trial {
        tasks.spawn(describe(data.clone(), record.clone(), said, took.clone()));
    }

    let mut engine: Option<Engine> = None;
    let mut offered: Option<Update> = None;
    let mut ready: Option<Again> = None;
    let mut look = time::interval(LOOK_EVERY);
    look.set_missed_tick_behavior(MissedTickBehavior::Delay);
    let mut asked = std::pin::pin!(interrupted());
    let ended = loop {
        tokio::select! {
            ended = &mut running => break ended?,
            () = &mut asked => {
                let _ = stop.send(());
                running.await??;
                return Ok(Exit::Done);
            }
            Some(Heard { engine: started, update: wanted }) = heard.recv(), if !trial => {
                if engine.is_none() {
                    welcomed(&data, &started);
                }
                engine = Some(started);
                offered = wanted;
                if let Some(wanted) = &offered
                    && getting.is_empty()
                    && !matches!(ready, Some(Again::Update { .. }))
                    && would_move(&data, &own, wanted)
                {
                    getting.spawn(get(data.clone(), wanted.clone()));
                }
            }
            Some(got) = getting.join_next() => {
                match got? {
                    Some(got) => ready = Some(got),
                    // A release that was left is said at once.
                    None => took.notify_one(),
                }
            }
            _ = look.tick(), if !trial => {
                let now = data.record()?;
                let changed = now.is_some_and(|now| {
                    (now.work, now.reads, now.model, now.models)
                        != (record.work.clone(), record.reads.clone(), record.model.clone(), record.models.clone())
                });
                if changed && ready.is_none() {
                    ready = Some(Again::Reload);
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
            Ok(Exit::Done)
        }
        Err(Failed::Outdated) if !trial => {
            while let Ok(last) = heard.try_recv() {
                offered = last.update;
            }
            // One that is being brought already is waited for: two would write the same file.
            let brought = async {
                match (ready, getting.join_next().await) {
                    (Some(ready @ Again::Update { .. }), _) => Ok(Some(ready)),
                    (_, Some(got)) => got,
                    (_, None) => Ok(match offered {
                        Some(wanted) if would_move(&data, &own, &wanted) => {
                            get(data.clone(), wanted).await
                        }
                        _ => None,
                    }),
                }
            };
            let brought = tokio::select! {
                brought = brought => brought?,
                () = &mut asked => return Ok(Exit::Done),
            };
            if let Some(Again::Update { program, version }) = brought {
                return switch(&data, &own, &program, &version, asked).await;
            }
            tracing::warn!("this runner is too old for the server: asking again later");
            tokio::select! {
                () = time::sleep(OUTDATED_AGAIN) => again(&own),
                () = &mut asked => Ok(Exit::Done),
            }
        }
        Err(error) => Err(error.into()),
        Ok(()) if trial => {
            // The link ended at the welcome: this runner can be the computer's.
            if heard.try_recv().is_err() {
                return Ok(Exit::Failed);
            }
            println!("{}", update::reported(update::VERSION));
            Ok(Exit::Done)
        }
        Ok(()) => match ready {
            Some(Again::Update { program, version }) => {
                switch(&data, &own, &program, &version, asked).await
            }
            Some(Again::Reload) => again(&own),
            None => Ok(Exit::Done),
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
    // One that came back from a newer runner keeps its omp, for the next try.
    if update::went_back(data).is_none()
        && let Err(error) = omp::prune(data)
    {
        tracing::warn!("the omp of before was not taken away: {error}");
    }
}
