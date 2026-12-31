//! Runs a person's agents on one computer: a laptop, a server or the cloud.

mod chat;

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
    Chat(chat::Chat),
    /// Finishes the wall of a job from inside it, and runs what follows. The runner starts it.
    #[cfg(target_os = "linux")]
    #[command(hide = true)]
    Inside {
        #[arg(long)]
        proxy: u16,
        #[arg(long)]
        forward: Vec<u16>,
        #[arg(last = true)]
        command: Vec<std::ffi::OsString>,
    },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let arguments = Arguments::parse();
    match arguments.command {
        Command::Check => {
            vera_omp::check(&arguments.omp).await?;
            println!("ready: omp {}", vera_omp::VERSION);
        }
        #[cfg(target_os = "linux")]
        Command::Inside {
            proxy,
            forward,
            command,
        } => std::process::exit(vera_runner::inside(proxy, &forward, &command).await?),
        Command::Chat(chat) => chat::run(arguments.omp, chat).await?,
    }
    Ok(())
}
