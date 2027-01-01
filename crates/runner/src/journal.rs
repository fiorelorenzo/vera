//! What the runner has to remember of a conversation to go on after it is stopped: what omp saved says what was said,
//! not what was still to happen. Whatever somebody said is written here first, and stays until what omp saved holds it.

use crate::Job;
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Write},
    path::Path,
};
use vera_omp::{Note, Saved};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Journal {
    pub job: Job,
    /// A turn is running.
    pub working: bool,
    /// Words of the person that what omp saved does not hold yet.
    pub pending: Vec<Words>,
    /// Messages of other jobs that what omp saved does not hold yet.
    pub notes: Vec<Note>,
    /// Helpers at work.
    pub helpers: Vec<String>,
    /// How many times in a row the turn was lost.
    pub lost: u8,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Words {
    pub text: String,
    /// How many times the conversation already had the same words, so that these are told from them.
    before: usize,
    /// The agent took them in. It saves them with its first answer.
    pub heard: bool,
}

impl Journal {
    pub(crate) fn new(job: Job) -> Self {
        Self {
            job,
            working: false,
            pending: Vec::new(),
            notes: Vec::new(),
            helpers: Vec::new(),
            lost: 0,
        }
    }

    /// Something was left to do.
    pub(crate) fn unfinished(&self) -> bool {
        self.working || !self.pending.is_empty() || self.notes.iter().any(|n| n.asks)
    }

    /// Writes down words that are about to be said to a conversation that holds `saved`.
    pub(crate) fn said(&mut self, text: &str, saved: &Saved) {
        let held = saved.words.iter().filter(|w| *w == text).count();
        let waiting = self.pending.iter().filter(|w| w.text == text).count();
        self.pending.push(Words {
            text: text.to_owned(),
            before: held + waiting,
            heard: false,
        });
    }

    pub(crate) fn heard(&mut self, text: &str) {
        if let Some(words) = self.pending.iter_mut().find(|w| !w.heard && w.text == text) {
            words.heard = true;
        }
    }

    /// Words that are not to be said after all: taken back, given back or refused.
    pub(crate) fn forget(&mut self, text: &str) {
        if let Some(at) = self.pending.iter().rposition(|w| w.text == text) {
            self.pending.remove(at);
        }
    }

    /// Something is here that `saved` may hold by now.
    pub(crate) fn waits_for_omp(&self) -> bool {
        !self.notes.is_empty() || self.pending.iter().any(|w| w.heard)
    }

    /// Lets go of what the conversation holds: from here on omp keeps it.
    pub(crate) fn held(&mut self, saved: &Saved) {
        self.pending
            .retain(|w| saved.words.iter().filter(|s| **s == w.text).count() <= w.before);
        self.notes.retain(|n| !saved.notes.contains(&n.id));
    }

    pub(crate) fn read(folder: &Path) -> io::Result<Self> {
        Ok(serde_json::from_slice(&std::fs::read(
            folder.join("journal.json"),
        )?)?)
    }

    /// Whole or not at all: the runner can be stopped at any moment. For the runner's own user alone: the job it
    /// keeps names its models with the token that asks the server for them.
    pub(crate) fn write(&self, folder: &Path) -> io::Result<()> {
        let beside = folder.join("journal.new");
        // One left by a runner that stopped keeps the mode it was made with.
        match std::fs::remove_file(&beside) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options
            .open(&beside)?
            .write_all(&serde_json::to_vec(self)?)?;
        std::fs::rename(beside, folder.join("journal.json"))
    }
}

#[cfg(all(test, unix))]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn what_a_job_keeps_is_for_the_runners_user_alone() {
        let folder = std::env::temp_dir().join(format!("vera-journal-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("journal.new"), "left behind").unwrap();
        let job = Job {
            folder: folder.clone(),
            settings: None,
            models: Some("the token".into()),
            model: None,
            tools: Vec::new(),
            reach: Vec::new(),
            branch: None,
            in_place: true,
            approval: vera_omp::Approval::Always,
        };
        Journal::new(job).write(&folder).unwrap();
        let mode = std::fs::metadata(folder.join("journal.json"))
            .unwrap()
            .permissions()
            .mode();
        std::fs::remove_dir_all(&folder).unwrap();
        assert_eq!(mode & 0o777, 0o600);
    }
}
