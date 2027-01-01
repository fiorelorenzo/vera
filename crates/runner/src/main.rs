//! Runs a person's agents on one computer: a laptop, a server or the cloud.

mod chat;
mod joined;
mod serve;
mod words;

use clap::{Parser, Subcommand};
use joined::Exit;
use std::{path::PathBuf, process::ExitCode};

#[derive(Parser)]
#[command(name = "vera-runner", version = vera_runner::computer::update::VERSION, about)]
struct Arguments {
    /// An omp of your own, the program itself and not a version manager's stand-in: the runner downloads its own
    /// otherwise.
    #[arg(long, env = "VERA_OMP", global = true)]
    omp: Option<PathBuf>,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Connects this computer to Vera with a code typed on a device signed in, and keeps the runner running.
    Join(Box<joined::Join>),
    /// Says whether this computer is connected, and whether the runner runs.
    Status(joined::Place),
    /// The folders the agents may use. Without a change, lists them.
    Folders {
        #[command(subcommand)]
        change: Option<joined::Change>,
        #[command(flatten)]
        at: joined::Place,
        /// Answers in JSON, for the app that runs the runner.
        #[arg(long, global = true)]
        app: bool,
    },
    /// Installs the service that keeps the runner running, and starts it.
    Install(joined::Place),
    /// Starts the installed service.
    Start(joined::Place),
    /// Stops the service, until it is started again or you sign in again.
    Stop(joined::Place),
    /// Disconnects this computer: the service, the runner's data and its record on the server. Your folders stay.
    Remove(joined::Place),
    /// Runs the connected computer until stopped: what the service starts.
    Work {
        /// Reports to the server and leaves: how a new runner is tried before it takes this one's place.
        #[arg(long, hide = true)]
        trial: bool,
        #[command(flatten)]
        at: joined::Place,
    },
    /// Brings what a new runner needs before it takes the old one's place.
    #[command(hide = true)]
    Prepare(joined::Place),
    /// Says whether this computer can run agents.
    Check,
    /// For developers: one conversation in the terminal, to try the engine by hand. No interface for people.
    Chat(Box<chat::Chat>),
    /// For developers: runs the person's agents on this computer for a server, until stopped. The computer's token is
    /// read from the file `token` of the data folder, readable by its owner alone, or from standard input.
    Run(Box<serve::Serve>),
    /// Finishes the wall of a job from inside it, and runs what follows. The runner starts it.
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    Inside {
        #[arg(long)]
        proxy: u16,
        #[arg(long)]
        forward: Vec<u16>,
        #[arg(long, requires = "at")]
        held: Option<String>,
        #[arg(long, requires = "held")]
        at: Option<std::path::PathBuf>,
        #[arg(last = true)]
        command: Vec<std::ffi::OsString>,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<ExitCode> {
    let arguments = Arguments::parse();
    // What this program was started with and holds open is for nobody else: without a wall a job runs as the same user,
    // and could read it in `/proc`.
    #[cfg(target_os = "linux")]
    if !matches!(arguments.command, Command::Inside { .. }) {
        rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable)?;
    }
    let say = words::Language::of_terminal();
    let named = || arguments.omp.clone().unwrap_or_else(|| "omp".into());
    let exit = match arguments.command {
        Command::Join(join) => joined::join(arguments.omp, *join, say).await?,
        Command::Status(at) => joined::status(at, say).await?,
        Command::Folders { change, at, app } => joined::folders(at, change, app, say)?,
        Command::Install(at) => joined::install(at, say).await?,
        Command::Start(at) => joined::service(at, true, say).await?,
        Command::Stop(at) => joined::service(at, false, say).await?,
        Command::Remove(at) => joined::remove(at, say).await?,
        Command::Work { trial, at } => joined::work(at, trial).await?,
        Command::Prepare(at) => joined::prepare(at).await?,
        Command::Check => {
            vera_omp::check(&named()).await?;
            println!("ready: omp {}", vera_omp::VERSION);
            Exit::Done
        }
        #[cfg(target_os = "linux")]
        Command::Inside {
            proxy,
            forward,
            held,
            at,
            command,
        } => {
            let held = held.as_deref().zip(at.as_deref());
            std::process::exit(vera_runner::inside(proxy, &forward, held, &command).await?)
        }
        Command::Chat(chat) => {
            chat::run(named(), *chat).await?;
            Exit::Done
        }
        Command::Run(serve) => {
            serve::run(named(), *serve).await?;
            Exit::Done
        }
    };
    Ok(ExitCode::from(exit as u8))
}
