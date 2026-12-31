//! Runs a person's agents on one computer: a laptop, a server or the cloud.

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
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let arguments = Arguments::parse();
    match arguments.command {
        Command::Check => {
            vera_omp::check(&arguments.omp).await?;
            println!("ready: omp {}", vera_omp::VERSION);
        }
    }
    Ok(())
}
