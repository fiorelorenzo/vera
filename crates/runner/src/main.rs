//! Runs a person's agents on one computer: a laptop, a server or the cloud.

mod chat;
mod serve;

use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "vera-runner", version, about)]
struct Arguments {
    /// The omp program itself, not a version manager's stand-in.
    #[arg(long, env = "VERA_OMP", default_value = "omp", global = true)]
    omp: PathBuf,
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Says whether this computer can run agents.
    Check,
    /// For developers: one conversation in the terminal, to try the engine by hand. No interface for people.
    Chat(Box<chat::Chat>),
    /// Runs the person's agents on this computer for a server, until stopped. The computer's token is read from the
    /// file `token` of the data folder, readable by its owner alone, or from standard input.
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
async fn main() -> anyhow::Result<()> {
    let arguments = Arguments::parse();
    // What this program was started with and holds open is for nobody else: without a wall a job runs as the same user,
    // and could read it in `/proc`.
    #[cfg(target_os = "linux")]
    if !matches!(arguments.command, Command::Inside { .. }) {
        rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable)?;
    }
    match arguments.command {
        Command::Check => {
            vera_omp::check(&arguments.omp).await?;
            println!("ready: omp {}", vera_omp::VERSION);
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
        Command::Chat(chat) => chat::run(arguments.omp, *chat).await?,
        Command::Run(serve) => serve::run(arguments.omp, *serve).await?,
    }
    Ok(())
}
