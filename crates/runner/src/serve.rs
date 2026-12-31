//! `vera-runner run`: this computer's agents, for a server, until the program is asked to end.

use crate::chat::{approval, interrupted};
use anyhow::Context;
use std::{path::PathBuf, time::Duration};
use vera_runner::{Approval, Config, Job, link::Link};

#[derive(clap::Args)]
pub struct Serve {
    /// `https://`, the host and the port of the server. `http://` only towards this machine itself.
    #[arg(long, env = "VERA_SERVER")]
    server: String,
    /// Where this runner keeps the homes and the conversations of the agents.
    #[arg(long, env = "VERA_DATA")]
    data: PathBuf,
    /// Where the jobs work.
    #[arg(long)]
    folder: PathBuf,
    /// As omp names it, `provider/model`. The one of the settings when absent.
    #[arg(long)]
    model: Option<String>,
    /// A file with omp's settings for the runs, instead of the ones of the product.
    #[arg(long)]
    settings: Option<PathBuf>,
    /// A `models.yml` of omp with providers of your own.
    #[arg(long)]
    models: Option<PathBuf>,
    #[arg(
        long,
        value_delimiter = ',',
        default_value = "read,glob,grep,edit,write,bash,ask,task,wait"
    )]
    tools: Vec<String>,
    /// What the agent does before it asks: `always`, `commands` or `never`. A conversation that others may write in
    /// always asks.
    #[arg(long, default_value = "commands", value_parser = approval)]
    approval: Approval,
    /// Seconds a conversation with nothing to do keeps its process.
    #[arg(long, default_value_t = 300)]
    idle: u64,
}

pub async fn run(omp: PathBuf, serve: Serve) -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    let token = std::env::var("VERA_COMPUTER_TOKEN").context("set VERA_COMPUTER_TOKEN")?;
    let read = |path: Option<PathBuf>| path.map(std::fs::read_to_string).transpose();
    let job = Job {
        folder: serve
            .folder
            .canonicalize()
            .context("the folder of the jobs")?,
        settings: read(serve.settings)?,
        models: read(serve.models)?,
        model: serve.model,
        tools: serve.tools,
        approval: serve.approval,
    };
    let link = Link {
        server: serve.server,
        token,
        engine: Config {
            omp,
            data: serve.data,
            idle: Duration::from_secs(serve.idle),
        },
        job,
    };
    vera_runner::link::run(link, interrupted()).await?;
    Ok(())
}
