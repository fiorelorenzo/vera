//! What the link remembers of a conversation, beside what the engine does: what the server has not confirmed, what
//! it asked and was done, and what was passed on of what omp saved. It is written before anything it says leaves.

use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    hash::{DefaultHasher, Hash, Hasher},
    io,
    path::Path,
};
use uuid::Uuid;
use vera_omp::Written;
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
    /// What omp saved up to here was passed on: the last call reported, and how many times each text of the agent
    /// was since, by its hash. What omp saved after these and was not is reported after a restart.
    pub mark: Option<String>,
    pub said: BTreeMap<u64, u32>,
    /// A turn, a step, a helper or something behind was reported and its end was not.
    pub underway: bool,
    /// The number of the last report that ended a turn: a stop asked before the server had it was for that turn.
    pub turned: i64,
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
    /// The engine was given them: from then on, when it holds them no more, they are read or they are not.
    pub given: bool,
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

    /// A call was passed on: everything omp saved before it was too.
    pub fn passed_call(&mut self, id: &str) {
        self.mark = Some(id.to_owned());
        self.said.clear();
    }

    /// What omp saved that may not have been passed on: all that follows the last call that was. Nothing when omp
    /// does not hold that call: it was lost before it saved it, and what it holds is older.
    pub fn missed<'a>(&self, history: &'a [Written]) -> &'a [Written] {
        let Some(mark) = &self.mark else {
            return history;
        };
        match history
            .iter()
            .rposition(|one| matches!(one, Written::Call { id, .. } if id == mark))
        {
            Some(at) => &history[at + 1..],
            None => &[],
        }
    }

    /// Takes everything omp saved as passed on.
    pub fn learn(&mut self, history: &[Written]) {
        self.said.clear();
        self.mark = None;
        let last = history
            .iter()
            .rposition(|one| matches!(one, Written::Call { .. }));
        if let Some(Written::Call { id, .. }) = last.map(|at| &history[at]) {
            self.mark = Some(id.clone());
        }
        for one in &history[last.map_or(0, |at| at + 1)..] {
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
        let beside = folder.join(format!("{name}.new"));
        std::fs::write(&beside, serde_json::to_vec(self)?)?;
        std::fs::rename(beside, folder.join(format!("{name}.json")))
    }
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
            book.passed_call(&format!("call_{at}"));
        }
        assert!(book.missed(&history).is_empty());
        // What came after it is what is left to say.
        history.push(Written::Said("fatto".into()));
        history.push(call(5000));
        assert_eq!(book.missed(&history), &history[10_000..]);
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
        assert_eq!(book.mark.as_deref(), Some("call_1"));
        assert_eq!(book.said.get(&hashed("due")), Some(&1));
        assert_eq!(book.said.get(&hashed("uno")), None);
    }
}
