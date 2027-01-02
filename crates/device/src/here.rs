//! Connecting the computer the app runs on, with no terminal and no code typed by hand: the app runs the
//! `vera-runner` that comes with it, and lets in the computer that runner asks for once the person says yes.
//!
//! What keeps another program of the same person from doing it in silence: letting in is a request of the signed-in
//! session, which the app keeps in the system's keychain and sends only when the person says yes on the card; and the
//! card is shown only for the code of a runner the app started itself, read from its own output. There is no link,
//! socket or file by which anybody else can hand the app a code. A program that can change the app's files or read
//! the server's is beyond this, as it is beyond any program run as the same person.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;

use serde::Serialize;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{oneshot, watch};
use ts_rs::TS;
use vera_protocol::{FolderLook, JoinAsking, Joining, LocalComputer};

use crate::{Failure, Gate};

/// The exit codes of the runner that mean something here: see its `Exit`.
const REFUSED: i32 = 4;
const NOT_CONNECTED: i32 = 9;
/// How much of what the runner says on its errors is shown.
const SAID: usize = 500;

/// The `vera-runner` of this computer.
#[derive(Debug, Clone)]
pub struct Runner {
    /// The program, as it comes with the app.
    pub program: PathBuf,
    /// Where it keeps its things. The system's folder for the data of programs unless given.
    pub data: Option<PathBuf>,
    /// Where it speaks with the program that keeps an install of everything running, when one does: the runner then
    /// makes no service of its own.
    pub supervisor: Option<PathBuf>,
}

/// Whether the computer the app runs on works for the person.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Here {
    Connected,
    NotConnected,
}

/// Where connecting this computer stands.
#[derive(Debug, Clone, Default, Serialize, TS)]
#[serde(tag = "is", rename_all = "snake_case")]
#[ts(export)]
pub enum Connecting {
    #[default]
    Starting,
    /// The engine of the agents is being downloaded, in bytes.
    Downloading {
        #[ts(type = "number")]
        done: u64,
        #[ts(type = "number | null")]
        whole: Option<u64>,
    },
    /// The computer asks to be let in: the person decides.
    Asking { asking: JoinAsking },
    /// Let in, and setting itself up to run by itself.
    Installing { name: String },
    /// Connected and running.
    Done { name: String },
    /// The person said no.
    Refused,
    /// It did not finish, in the words of the runner, in the person's language.
    Failed { why: String },
}

/// A connection under way. Dropped before the computer is let in, it is given up.
pub struct Connect {
    shown: watch::Receiver<Connecting>,
    // Dropped with the rest, which tells the runner that nobody waits any more. Whoever takes only the states, as a
    // task that captured one field would, has them through `next`, which keeps this with them.
    _give_up: oneshot::Sender<()>,
}

impl Connect {
    /// Where it stands now, then after each change. Nothing once it ended and that was said.
    pub async fn next(&mut self) -> Option<Connecting> {
        self.shown.changed().await.ok()?;
        Some(self.shown.borrow_and_update().clone())
    }
}

impl Runner {
    /// A command of the runner that answers in JSON, or why not in its words, in `language`.
    async fn answered<T: serde::de::DeserializeOwned>(
        &self,
        words: &[&str],
        language: &str,
    ) -> Result<T, String> {
        let output = self.spoken(words, language).await?;
        serde_json::from_slice(&output).map_err(|error| {
            tracing::error!(%error, "the runner answered what is not understood");
            error.to_string()
        })
    }

    async fn spoken(&self, words: &[&str], language: &str) -> Result<Vec<u8>, String> {
        let mut command = self.command(words);
        command.env("LC_ALL", locale(language));
        let output = command.output().await.map_err(|error| {
            tracing::error!(%error, "the runner did not start");
            error.to_string()
        })?;
        match output.status.success() {
            true => Ok(output.stdout),
            false => Err(last_lines(&output.stderr)),
        }
    }

    /// This computer and the folders it shares. Nothing when it is not connected or the runner cannot say.
    pub async fn local(&self) -> Option<LocalComputer> {
        self.answered(&["folders", "--app"], "en").await.ok()
    }

    /// What the person is told of a folder before they share it, or why it cannot be shared.
    pub async fn look(&self, folder: &Path, language: &str) -> Result<FolderLook, String> {
        let folder = folder
            .to_str()
            .ok_or_else(|| folder.display().to_string())?;
        self.answered(&["folders", "--app", "look", folder], language)
            .await
    }

    /// Shares a folder for jobs to work in. Only on the person's yes, on this computer.
    pub async fn share(&self, folder: &Path, language: &str) -> Result<(), String> {
        let folder = folder
            .to_str()
            .ok_or_else(|| folder.display().to_string())?;
        self.spoken(&["folders", "share", folder], language)
            .await
            .map(drop)
    }

    fn command(&self, words: &[&str]) -> Command {
        let mut command = Command::new(&self.program);
        command.args(words).stdin(Stdio::null());
        if let Some(data) = &self.data {
            command.arg("--data").arg(data);
        }
        if let Some(supervisor) = &self.supervisor {
            command.env("VERA_SUPERVISOR", supervisor);
        }
        command
    }

    /// Nothing when the runner cannot say.
    pub async fn here(&self) -> Option<Here> {
        let mut command = self.command(&["status"]);
        let status = command.stdout(Stdio::null()).stderr(Stdio::null()).status();
        match status.await.ok()?.code()? {
            0 => Some(Here::Connected),
            NOT_CONNECTED => Some(Here::NotConnected),
            _ => None,
        }
    }
}

impl Gate {
    /// Starts connecting this computer to the server the app is signed in to. `language` is of the words the runner
    /// says when it cannot. On the person's own machine (`Gate::own_machine`) it is let in without asking again: they
    /// said yes by what started this.
    pub fn connect_here(
        self: &Arc<Self>,
        runner: &Runner,
        language: &str,
    ) -> Result<Connect, Failure> {
        let server = self.session().ok_or(Failure::SignedOut)?.server;
        let mut command = runner.command(&["join", &server, "--app"]);
        command
            // It is the app's: closed with it, it does not go on waiting by itself.
            .kill_on_drop(true)
            .env("LC_ALL", locale(language))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let child = command.spawn().map_err(|error| {
            tracing::error!(%error, "the runner did not start");
            Failure::Failed
        })?;
        let (shown, mut watched) = watch::channel(Connecting::Starting);
        watched.mark_changed();
        let (give_up, given_up) = oneshot::channel();
        tokio::spawn(drive(
            self.clone(),
            child,
            shown,
            given_up,
            self.own_machine(),
        ));
        Ok(Connect {
            shown: watched,
            _give_up: give_up,
        })
    }
}

/// The language the runner says its words in, as its variables name it.
fn locale(language: &str) -> &'static str {
    if language == "it" {
        "it_IT.UTF-8"
    } else {
        "en_US.UTF-8"
    }
}

/// Follows the runner to its end, and says where it stands.
async fn drive(
    gate: Arc<Gate>,
    mut child: Child,
    shown: watch::Sender<Connecting>,
    mut given_up: oneshot::Receiver<()>,
    yes: bool,
) {
    let (Some(output), Some(mut errors)) = (child.stdout.take(), child.stderr.take()) else {
        return;
    };
    // Read as they come: a runner whose errors nobody reads would stop when their pipe fills.
    let errors = tokio::spawn(async move {
        let mut said = Vec::new();
        let mut piece = [0; 4096];
        while let Ok(read @ 1..) = errors.read(&mut piece).await {
            said.extend_from_slice(&piece[..read]);
            said.drain(..said.len().saturating_sub(4 * SAID));
        }
        said
    });
    let mut lines = BufReader::new(output).lines();
    let mut name = None;
    loop {
        // Once it is let in, it finishes its work whatever the app does.
        let line = tokio::select! {
            line = lines.next_line() => line,
            _ = &mut given_up, if name.is_none() => {
                stop(&mut child).await;
                return;
            }
        };
        let Ok(Some(line)) = line else { break };
        let Ok(step) = serde_json::from_str::<Joining>(&line) else {
            continue;
        };
        let now = match step {
            Joining::Downloading { done, whole } => Connecting::Downloading { done, whole },
            Joining::Code { code } => {
                let looked = match gate.look_computer(&code).await {
                    Ok(asking) if yes => {
                        let approved = gate.approve_computer(asking.request).await;
                        approved.map(|_| None)
                    }
                    looked => looked.map(Some),
                };
                match looked {
                    Ok(Some(asking)) => Connecting::Asking { asking },
                    // Let in: the runner says so next.
                    Ok(None) => continue,
                    Err(failure) => {
                        stop(&mut child).await;
                        shown.send_replace(Connecting::Failed {
                            why: failure.to_string(),
                        });
                        return;
                    }
                }
            }
            Joining::Connected { name: connected } => {
                name = Some(connected.clone());
                Connecting::Installing { name: connected }
            }
            Joining::Running => continue,
        };
        shown.send_replace(now);
    }
    let status = child.wait().await;
    let end = match (status.ok().and_then(|status| status.code()), name) {
        (Some(0), Some(name)) => Connecting::Done { name },
        (Some(REFUSED), _) => Connecting::Refused,
        _ => Connecting::Failed {
            why: last_lines(&errors.await.unwrap_or_default()),
        },
    };
    shown.send_replace(end);
}

async fn stop(child: &mut Child) {
    if let Err(error) = child.kill().await {
        tracing::warn!(%error, "the runner that was joining was not stopped");
    }
}

/// The end of what was said, whole lines of it.
fn last_lines(said: &[u8]) -> String {
    let text = String::from_utf8_lossy(said);
    let text = text.trim();
    let mut start = text.len().saturating_sub(SAID);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    match text[start..].find('\n') {
        Some(line) if start > 0 => text[start + line + 1..].to_owned(),
        _ => text[start..].to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::last_lines;

    #[test]
    fn what_is_shown_of_the_errors_is_their_last_whole_lines() {
        assert_eq!(last_lines(b"no server\n"), "no server");
        let long = format!(
            "{}\nthe service did not start: disk full\n",
            "x".repeat(600)
        );
        assert_eq!(
            last_lines(long.as_bytes()),
            "the service did not start: disk full"
        );
    }
}
