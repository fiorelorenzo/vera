//! What the runner has to remember of a conversation to go on after it is stopped: what omp saved says what was said,
//! not what was still to happen.

use crate::Job;
use serde::{Deserialize, Serialize};
use std::{io, path::Path};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Journal {
    pub job: Job,
    /// A turn is running.
    pub working: bool,
    /// Words of the person that omp has not taken in yet.
    pub pending: Vec<String>,
    /// Helpers at work.
    pub helpers: Vec<String>,
    /// How many times in a row the turn was lost.
    pub lost: u8,
}

impl Journal {
    pub(crate) fn new(job: Job) -> Self {
        Self {
            job,
            working: false,
            pending: Vec::new(),
            helpers: Vec::new(),
            lost: 0,
        }
    }

    /// Something was left to do.
    pub(crate) fn unfinished(&self) -> bool {
        self.working || !self.pending.is_empty()
    }

    pub(crate) fn read(folder: &Path) -> io::Result<Self> {
        Ok(serde_json::from_slice(&std::fs::read(
            folder.join("journal.json"),
        )?)?)
    }

    /// Whole or not at all: the runner can be stopped at any moment.
    pub(crate) fn write(&self, folder: &Path) -> io::Result<()> {
        let beside = folder.join("journal.new");
        std::fs::write(&beside, serde_json::to_vec(self)?)?;
        std::fs::rename(beside, folder.join("journal.json"))
    }
}
