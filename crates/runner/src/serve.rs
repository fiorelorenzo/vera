//! `vera-runner run`: this computer's agents, for a server, until the program is asked to end.

use crate::chat::{approval, interrupted};
use anyhow::Context;
use std::{
    io::BufRead,
    path::{Path, PathBuf},
    time::Duration,
};
use vera_runner::{Approval, Config, Job, Walls, link::Link};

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
    /// Work in the folder as it is, also when it is a repository: otherwise a copy, on a branch of its own.
    #[arg(long)]
    in_place: bool,
    /// An address the commands of the jobs may reach: `host`, `host:port` or `localhost:port`. Repeatable.
    #[arg(long)]
    allow: Vec<String>,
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

/// The computer's token: the file `token` of the data folder, or else the first line of standard input. Never the
/// environment or an argument, which other programs of the computer can read; what the agents run is kept out of the
/// data folder.
fn token(data: &Path, mut input: impl BufRead) -> anyhow::Result<String> {
    let file = data.join("token");
    let read = match std::fs::File::open(&file) {
        Ok(mut open) => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = open.metadata()?.permissions().mode();
                anyhow::ensure!(
                    mode & 0o077 == 0,
                    "others can read {}: make it yours alone, with chmod 600",
                    file.display()
                );
            }
            std::io::read_to_string(&mut open)?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let mut line = String::new();
            input.read_line(&mut line)?;
            line
        }
        Err(error) => return Err(error).context(format!("{}", file.display())),
    };
    let token = read.trim();
    anyhow::ensure!(
        !token.is_empty(),
        "put the computer's token in {}, readable by you alone, or give it on standard input",
        file.display()
    );
    Ok(token.to_owned())
}

pub async fn run(omp: PathBuf, serve: Serve) -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .with_writer(std::io::stderr)
        .init();
    let token = token(&serve.data, std::io::stdin().lock())?;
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
        reach: serve.allow,
        branch: None,
        in_place: serve.in_place,
        approval: serve.approval,
    };
    let link = Link {
        server: serve.server,
        token,
        engine: Config {
            omp,
            data: serve.data,
            idle: Duration::from_secs(serve.idle),
            walls: Walls::System {
                helper: std::env::current_exe()?,
            },
        },
        job,
    };
    vera_runner::link::run(link, interrupted()).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn the_token_comes_from_a_file_of_its_owner_alone_or_from_standard_input() {
        let data = std::env::temp_dir().join(format!("vera-token-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&data).unwrap();
        let none: &[u8] = b"";
        assert_eq!(token(&data, b"typed\n".as_slice()).unwrap(), "typed");
        assert!(token(&data, none).is_err());
        let file = data.join("token");
        std::fs::write(&file, "kept\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |mode| {
                std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).unwrap();
            };
            mode(0o640);
            assert!(token(&data, b"typed\n".as_slice()).is_err());
            mode(0o600);
        }
        assert_eq!(token(&data, none).unwrap(), "kept");
        std::fs::remove_dir_all(&data).unwrap();
    }
}
