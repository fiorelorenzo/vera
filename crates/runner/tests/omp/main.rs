//! The engine with the real omp and a scripted model. `VERA_OMP` names the omp of the pinned version: without it these
//! tests do nothing, except in `ci`, where they fail.

#![allow(clippy::unwrap_used)]

mod engine;
mod guard;
mod model;
mod paths;
mod terminal;

use model::Model;
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::sync::mpsc;
use vera_protocol::{AccountId, ConversationId};
use vera_runner::{Approval, Config, Engine, Event, Happened, Job, Turn};

/// Everything one test needs, in a folder of its own.
pub struct World {
    pub omp: PathBuf,
    pub model: Model,
    pub data: PathBuf,
    pub folder: PathBuf,
    root: PathBuf,
}

impl World {
    pub async fn new() -> Option<Self> {
        let Some(omp) = std::env::var_os("VERA_OMP") else {
            assert!(
                std::env::var_os("CI").is_none(),
                "VERA_OMP is not set: ci has to try the engine with omp {}",
                vera_omp::VERSION
            );
            eprintln!("skipped: VERA_OMP does not name omp {}", vera_omp::VERSION);
            return None;
        };
        let root = std::env::temp_dir().join(format!("vera-test-{}", uuid::Uuid::new_v4()));
        let (data, folder) = (root.join("data"), root.join("project"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(&folder).unwrap();
        Some(Self {
            omp: omp.into(),
            model: Model::start().await,
            // As the engine sees it: on macOS the temporary folder is behind a link.
            data: data.canonicalize().unwrap(),
            folder: folder.canonicalize().unwrap(),
            root,
        })
    }

    /// Somebody new to the engine.
    pub fn person(&self) -> AccountId {
        AccountId::new()
    }

    /// Where the engine keeps what is one person's.
    pub fn of(&self, person: AccountId) -> PathBuf {
        self.data.join("people").join(person.0.to_string())
    }

    /// A job on the scripted model.
    pub fn job(&self, approval: Approval, tools: &[&str]) -> Job {
        Job {
            folder: self.folder.clone(),
            settings: None,
            models: Some(self.model.listing()),
            model: Some("scripted/scripted".into()),
            tools: tools.iter().map(|t| (*t).to_owned()).collect(),
            approval,
        }
    }

    pub async fn engine(&self, idle: Duration) -> (Engine, Heard) {
        let (engine, happened) = Engine::start(Config {
            omp: self.omp.clone(),
            data: self.data.clone(),
            idle,
        })
        .await
        .unwrap();
        (
            engine,
            Heard {
                happened,
                log: Vec::new(),
                seen: Vec::new(),
            },
        )
    }

    /// What the model was last given to answer, without the system prompt.
    pub fn last_asked(&self) -> Vec<String> {
        let asked = self.model.asked();
        let messages = asked.last().unwrap()["messages"].as_array().unwrap();
        messages
            .iter()
            .filter(|m| m["role"] != "system")
            .map(|m| model::text(&m["content"]))
            .collect()
    }
}

impl Drop for World {
    fn drop(&mut self) {
        // What omp unpacked is large, and a test that failed leaves nothing either.
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// What the engine says, kept so that nothing is missed between two looks.
pub struct Heard {
    happened: mpsc::Receiver<Happened>,
    pub log: Vec<Happened>,
    /// The events of `log` already asked for.
    seen: Vec<bool>,
}

impl Heard {
    /// The next event of the conversation that `wanted` accepts.
    pub async fn until(
        &mut self,
        conversation: ConversationId,
        what: &str,
        wanted: impl Fn(&Event) -> bool,
    ) -> Event {
        let end = Instant::now() + Duration::from_secs(90);
        let mut at = 0;
        loop {
            while at < self.log.len() {
                let happened = &self.log[at];
                if !self.seen[at]
                    && happened.conversation == conversation
                    && wanted(&happened.event)
                {
                    self.seen[at] = true;
                    return happened.event.clone();
                }
                at += 1;
            }
            let left = end.saturating_duration_since(Instant::now());
            let Ok(Some(happened)) = tokio::time::timeout(left, self.happened.recv()).await else {
                let about: Vec<_> = self
                    .log
                    .iter()
                    .filter(|h| h.conversation == conversation)
                    .map(|h| &h.event)
                    .collect();
                panic!("no {what}, after {about:#?}");
            };
            self.log.push(happened);
            self.seen.push(false);
        }
    }

    pub async fn settled(&mut self, conversation: ConversationId) -> Turn {
        match self
            .until(conversation, "end of the turn", |e| {
                matches!(e, Event::Settled(_))
            })
            .await
        {
            Event::Settled(turn) => turn,
            _ => unreachable!(),
        }
    }

    /// The events of the conversation so far.
    pub fn of(&self, conversation: ConversationId) -> Vec<&Event> {
        self.log
            .iter()
            .filter(|h| h.conversation == conversation)
            .map(|h| &h.event)
            .collect()
    }
}

/// A length of `sleep` of about `seconds` that no other test or suite on this computer uses, to find the process by.
pub fn nap(seconds: u32) -> String {
    format!(
        "{seconds}.{}",
        uuid::Uuid::new_v4().as_u128() % 1_000_000_000
    )
}

/// The processes whose command holds `text`.
pub fn running(text: &str) -> Vec<String> {
    let listed = std::process::Command::new("ps")
        .args(["-A", "-ww", "-o", "pid=,stat=,command="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        // A process that ended and waits to be collected is over.
        .filter(|l| {
            l.contains(text)
                && l.split_whitespace()
                    .nth(1)
                    .is_some_and(|s| !s.starts_with('Z'))
        })
        .map(str::to_owned)
        .collect()
}

pub async fn eventually(what: &str, mut holds: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(30);
    while !holds() {
        assert!(Instant::now() < end, "never: {what}");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// omp of the engines whose data is in `data`.
pub fn omp_of(data: &Path) -> Vec<String> {
    running(&data.display().to_string())
        .into_iter()
        .filter(|l| l.contains("--mode rpc"))
        .collect()
}
