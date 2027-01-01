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
    Chat(chat::Chat),
    /// Runs the person's agents on this computer for a server, until stopped. The computer's token is read from the
    /// file `token` of the data folder, readable by its owner alone, or from standard input.
    Run(serve::Serve),
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let arguments = Arguments::parse();
    match arguments.command {
        Command::Check => {
            vera_omp::check(&arguments.omp).await?;
            println!("ready: omp {}", vera_omp::VERSION);
        }
        Command::Chat(chat) => chat::run(arguments.omp, chat).await?,
        Command::Run(serve) => serve::run(arguments.omp, serve).await?,
    }
    Ok(())
}
