//! What the link remembers of a conversation, beside what the engine does: what the server has not confirmed, what
//! it asked and was done, and what was passed on of what omp saved. It is written before anything it says leaves.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap, VecDeque},
    io,
    path::Path,
};
use uuid::Uuid;
use vera_protocol::{
    ActionId, AgentId, Decision, HelperState, MessageId, Reply, RequestId, Running,
    runner::{Part, Report},
};

/// Orders and steps remembered, to do and to report each once. Far past what one turn has.
const REMEMBERED: usize = 2000;

#[derive(Debug, Default, Serialize, Deserialize)]
pub(crate) struct Book {
    /// The server's, of when this computer was given the conversation.
    pub lease: i64,
    /// The agent that works in it.
    pub agent: Option<AgentId>,
    /// The number of the next report.
    next: i64,
    /// Reports the server has not confirmed, in order.
    pub outbox: VecDeque<(i64, Report)>,
    /// The answer begun and not ended.
    pub open: Option<MessageId>,
    /// Words of people that the agent has not read.
    pub words: BTreeMap<MessageId, Word>,
    /// Orders done.
    pub done: Ring<ActionId>,
    /// How many times each text of the agent was reported, by its hash: what omp saved and was not is reported after
    /// a restart.
    pub said: BTreeMap<u64, u32>,
    /// Calls reported as begun, and as ended.
    pub begun: Ring<String>,
    pub ended: Ring<String>,
    /// The hash of the input of each step begun and not ended.
    #[serde(default)]
    pub inputs: BTreeMap<String, u64>,
    pub requests: Vec<Asking>,
    pub behind: Vec<Running>,
    pub helpers: BTreeMap<String, HelperState>,
    /// Whole inputs and outputs of steps not confirmed.
    pub wholes: VecDeque<Whole>,
}

/// The last things of a kind, oldest forgotten first.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Ring<T>(VecDeque<T>);

impl<T> Default for Ring<T> {
    fn default() -> Self {
        Self(VecDeque::new())
    }
}

impl<T: PartialEq> Ring<T> {
    pub fn contains(&self, value: &T) -> bool {
        self.0.contains(value)
    }

    /// False when it was there.
    pub fn insert(&mut self, value: T) -> bool {
        if self.contains(&value) {
            return false;
        }
        if self.0.len() == REMEMBERED {
            self.0.pop_front();
        }
        self.0.push_back(value);
        true
    }
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Word {
    /// As it was given to the agent.
    pub text: String,
    /// How many times what omp saved held the same text before these: more than that, and these were read.
    pub before: usize,
}

/// A permission or a question of the agent that the person has not seen the end of.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Asking {
    pub request: RequestId,
    pub question: bool,
    /// Exactly what is asked: the same asked again after a restart is the same request, anything else is another.
    pub print: String,
    /// The tool of a permission.
    pub tool: Option<String>,
    /// The id of the live process that asks it, when one does.
    #[serde(skip)]
    pub live: Option<String>,
    /// The person's answer, given while nothing was asking: it goes to the same request when it is asked again.
    pub verdict: Option<Verdict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) enum Verdict {
    Decide(Decision),
    Answer(Vec<Reply>),
    Dismiss,
}

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Whole {
    pub step: String,
    pub part: Part,
    pub text: String,
    /// Bytes the server holds.
    pub stored: usize,
}

/// The name of the `n`th call of a conversation that a model gave the id `id`, from the first. Some give one again,
/// and each call is a step of its own: its input is kept, and allowed, as its own.
fn nth(id: &str, n: u32) -> String {
    match n {
        1 => id.to_owned(),
        _ => format!("{id}~{n}"),
    }
}

/// The names of the steps of what omp saved, read in order.
#[derive(Default)]
pub(crate) struct Names(HashMap<String, u32>);

impl Names {
    /// The name of the next call with this id.
    pub fn called(&mut self, id: &str) -> String {
        let n = self.0.entry(id.to_owned()).or_default();
        *n += 1;
        nth(id, *n)
    }

    /// The name of the last call with this id.
    pub fn of(&self, id: &str) -> String {
        nth(id, self.0.get(id).copied().unwrap_or(1))
    }
}

impl Book {
    /// The name of the step of a call that begins now: the one it had when it is the same call taken up again.
    pub fn name(&mut self, id: &str, input: u64) -> String {
        let mut n = 1;
        let mut name = nth(id, n);
        while self.begun.contains(&name)
            && (self.ended.contains(&name) || self.inputs.get(&name) != Some(&input))
        {
            n += 1;
            name = nth(id, n);
        }
        self.inputs.insert(name.clone(), input);
        name
    }

    /// The name of the last step begun with this id.
    pub fn latest(&self, id: &str) -> String {
        let mut n = 1;
        while self.begun.contains(&nth(id, n + 1)) {
            n += 1;
        }
        nth(id, n)
    }

    pub fn report(&mut self, report: Report) {
        self.next = self.next.max(1);
        self.outbox.push_back((self.next, report));
        self.next += 1;
    }

    pub fn confirm(&mut self, seq: i64) {
        while self.outbox.front().is_some_and(|(first, _)| *first <= seq) {
            self.outbox.pop_front();
        }
    }

    /// The server holds every report up to `reported`: the next ones are numbered after it, with no gap.
    pub fn number_after(&mut self, reported: i64) {
        self.confirm(reported);
        let mut next = reported + 1;
        for (seq, _) in &mut self.outbox {
            *seq = next;
            next += 1;
        }
        self.next = next;
    }

    pub fn read(folder: &Path, name: Uuid) -> io::Result<Option<Self>> {
        match std::fs::read(folder.join(format!("{name}.json"))) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes).ok()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Whole or not at all: the runner can be stopped at any moment.
    pub fn write(&self, folder: &Path, name: Uuid) -> io::Result<()> {
        let beside = folder.join(format!("{name}.new"));
        std::fs::write(&beside, serde_json::to_vec(self)?)?;
        std::fs::rename(beside, folder.join(format!("{name}.json")))
    }
}
