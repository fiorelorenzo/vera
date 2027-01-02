//! What the link remembers of a conversation, beside what the engine does: what the server has not confirmed, what
//! it asked and was done, and what was passed on of what omp saved. It is written before anything it says leaves.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::Path,
};
use uuid::Uuid;
use vera_omp::Written;
use vera_protocol::Described;
use vera_protocol::{
    ActionId, AgentId, Decision, HelperState, MessageId, Reply, RequestId, Running,
    runner::{Part, Report},
};

/// Orders remembered, to do each once: the server gives one again only until it has the report that it is done.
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
    /// What omp saved up to here was passed on: how many calls of the conversation, and how many times each text of
    /// the agent was since the last of them, by its hash. What omp saved after these is reported after a restart.
    pub calls: u64,
    pub said: BTreeMap<u64, u32>,
    /// A turn was reported as begun, by anything it did, and not as over.
    pub underway: bool,
    /// The number of the last report that ended a turn: a stop asked before the server had it was for that turn.
    pub turned: i64,
    pub requests: Vec<Asking>,
    /// The folders the person said no to when the agent proposed them, in lower case.
    #[serde(default)]
    pub declined: BTreeSet<String>,
    /// They said no to one since their last words: nothing more is proposed for this work.
    #[serde(default)]
    pub quiet: bool,
    /// They said yes to one, and the work is to go on there.
    #[serde(default)]
    pub moving: bool,
    pub behind: Vec<Running>,
    pub helpers: BTreeMap<String, HelperState>,
    /// Whole inputs and outputs of steps not confirmed.
    pub wholes: VecDeque<Whole>,
    /// What the agent last said of its changes.
    #[serde(default)]
    pub described: Option<Described>,
    /// The hashes of the files and of the whole of the list of changes last reported.
    #[serde(default)]
    pub reviewed: (String, String),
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
    /// Its author took it back while it was not yet known whether the agent kept it.
    #[serde(default)]
    pub removing: bool,
    /// The order they came with, the latest when they were sent again.
    pub order: ActionId,
    /// As it was given to the agent.
    pub text: String,
    /// How many times what omp saved held the same text before these: more than that, and these were read.
    pub before: usize,
    /// The engine was given them: from then on, when it holds them no more, they are read or they are not.
    pub given: bool,
    /// omp took them in: the model has them once it answers.
    pub heard: bool,
    /// A process since lost had taken them in: the model may have been asked with them, so they cannot be said
    /// removed. Whether it read them is known when omp saved them or the next process takes them in.
    #[serde(default)]
    pub lost: bool,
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
    /// The name of the folder, when what is asked is to work in it.
    #[serde(default)]
    pub proposal: Option<String>,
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

impl Book {
    /// Keeps a report to be sent, and gives its number.
    pub fn report(&mut self, report: Report) -> i64 {
        self.next = self.next.max(1);
        let number = self.next;
        self.outbox.push_back((number, report));
        self.next += 1;
        number
    }

    /// The highest number a report of this lease was given.
    pub fn numbered(&self) -> i64 {
        (self.next - 1).max(0)
    }

    /// A call begins now: everything omp saved before it was passed on. Gives the name of its step.
    pub fn next_call(&mut self, id: &str) -> String {
        self.passed(self.calls + 1);
        step_name(id, self.calls)
    }

    /// The first `calls` calls were passed on, and so was everything omp saved before the last of them.
    pub fn passed(&mut self, calls: u64) {
        self.calls = calls;
        self.said.clear();
    }

    /// Where in what omp saved the things that may not have been passed on begin: after the last call that was.
    /// At the end when omp does not hold that call: it was lost before it saved it, and what it holds is older.
    pub fn missed(&self, history: &[Written]) -> usize {
        let Some(passed) = self.calls.checked_sub(1) else {
            return 0;
        };
        let mut calls = history
            .iter()
            .enumerate()
            .filter(|(_, one)| matches!(one, Written::Call { .. }));
        match calls.nth(usize::try_from(passed).unwrap_or(usize::MAX)) {
            Some((at, _)) => at + 1,
            None => history.len(),
        }
    }

    /// Takes everything omp saved as passed on.
    pub fn learn(&mut self, history: &[Written]) {
        let calls = history
            .iter()
            .filter(|one| matches!(one, Written::Call { .. }))
            .count();
        self.passed(calls as u64);
        for one in &history[self.missed(history)..] {
            if let Written::Said(text) = one {
                *self.said.entry(hashed(text)).or_default() += 1;
            }
        }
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
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)
                .inspect_err(|error| {
                    // What it held is then gone, and the server is told so.
                    tracing::error!("what was remembered of {name} is damaged: {error}");
                })
                .ok()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Whole or not at all: the runner can be stopped at any moment.
    pub fn write(&self, folder: &Path, name: Uuid) -> io::Result<()> {
        let file = folder.join(format!("{name}.json"));
        vera_omp::leftovers::keep(&file, &serde_json::to_vec(self)?)
    }
}

/// The name of the step of the `n`th call of a conversation, which omp knows as `id`. A model may give two calls one
/// id: each is a step of its own, and its input is kept, and allowed, as its own.
pub(crate) fn step_name(id: &str, n: u64) -> String {
    let mut end = id.len().min(150);
    while !id.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}~{n}", &id[..end])
}

/// The same for the same text, in this and in every later run of the program.
pub(crate) fn hashed(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(at: usize) -> Written {
        Written::Call {
            id: format!("call_{at}"),
            tool: "bash".into(),
            input: serde_json::Value::Null,
        }
    }

    #[test]
    fn however_long_the_conversation_nothing_passed_on_is_passed_on_again() {
        let mut history = Vec::new();
        let mut book = Book::default();
        for at in 0..5000 {
            history.push(Written::Said("ok".into()));
            *book.said.entry(hashed("ok")).or_default() += 1;
            history.push(call(at));
            book.next_call(&format!("call_{at}"));
        }
        assert_eq!(book.missed(&history), history.len());
        // What came after it is what is left to say.
        history.push(Written::Said("fatto".into()));
        history.push(call(5000));
        assert_eq!(book.missed(&history), 10_000);
        // And what is remembered for that does not grow with the conversation.
        assert!(serde_json::to_vec(&book).unwrap().len() < 1000);
    }

    #[test]
    fn a_book_that_starts_on_a_saved_conversation_takes_it_as_passed_on() {
        let history = [
            Written::Said("uno".into()),
            call(1),
            Written::Said("due".into()),
        ];
        let mut book = Book::default();
        book.learn(&history);
        assert_eq!(book.calls, 1);
        assert_eq!(book.said.get(&hashed("due")), Some(&1));
        assert_eq!(book.said.get(&hashed("uno")), None);
    }
}
