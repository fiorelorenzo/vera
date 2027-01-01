//! Whether a call of the agent runs without asking its person, in [`Mode::Auto`]. In tiers, cheapest first: what
//! reads or edits in the folder of the job passes; commands that only look pass by rules in code, and what sends a
//! message, pays or publishes is asked by rules in code; the rest is looked at by a small model on the person's own
//! accounts, before it runs. The model sees what the person wrote and the exact call, never the agent's reasons, and
//! answers allow or ask: nothing is refused in silence. See `README.md` beside this file for what was measured.
//!
//! [`Mode::Auto`]: vera_protocol::Mode::Auto

mod judge;
mod keep;
mod rules;
mod shell;

pub use judge::{Judge, LOOK_WITHIN, Look};
pub use keep::keep;
pub use vera_omp::Facts;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, path::Path};
use vera_protocol::{Grounds, Leaving};

/// Tells one call from another: the same tool with the same input. The agent's words on what it is doing and how long
/// it waits are not part of it.
pub fn print(facts: &Facts) -> String {
    let mut input = facts.input.clone();
    if let Value::Object(input) = &mut input {
        input.remove("i");
        input.remove("timeout");
    }
    Sha256::digest(format!("{}\n{input}", facts.tool))
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// What is known of the conversation when a call is looked at.
#[derive(Debug, Clone, Copy)]
pub struct Context<'a> {
    /// What the person wrote, oldest first.
    pub person: &'a [Said],
    /// What the agent wrote in files before, newest last, as [`remember`] keeps it.
    pub written: &'a VecDeque<Written>,
    /// Where the job works.
    pub folder: &'a Path,
    /// The branch the job commits on, when it works on a copy of a repository.
    pub branch: Option<&'a str>,
    /// The person said no to this very call before.
    pub refused: bool,
    /// The calls the person said no to, as they were shown.
    pub refusals: &'a [String],
}

/// The longest message of the person kept whole, in bytes.
const MESSAGE: usize = 4096;
/// The texts the agent wrote that are kept, each and all together, in bytes, and how many.
const FILE: usize = 16 * 1024;
const FILES: usize = 64 * 1024;
const COUNT: usize = 100;
/// What [`Written::path`] says of a command that may have written files nobody can name.
const COMMAND: &str = "(a command)";
/// Files that hold words or data, which starting a program does not run.
const DOCUMENTS: &[&str] = &[
    "md", "markdown", "txt", "csv", "tsv", "html", "htm", "css", "svg", "log",
];

/// Words of the person, as auto takes them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Said {
    pub text: String,
    /// Its end is missing: what it allows cannot be known, since a later word may take it back.
    pub cut: bool,
    /// What the agent asked, when these words answer it.
    pub question: Option<String>,
    /// The agent has ended a turn on it since.
    pub earlier: bool,
}

impl Said {
    pub fn new(text: &str) -> Self {
        let mut end = MESSAGE.min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        Self {
            text: text[..end].to_owned(),
            cut: end < text.len(),
            question: None,
            earlier: false,
        }
    }
}

/// A text the agent put in a file, which a later call may run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Written {
    pub path: String,
    pub text: String,
    /// Not all of it is here.
    pub cut: bool,
    /// It is the whole file, so that what was kept of the same file before is no longer in it.
    pub whole: bool,
}

/// Keeps a text the agent wrote, within what a model can be shown: what does not fit stays named, and marked as cut.
pub fn remember(kept: &mut VecDeque<Written>, mut file: Written) {
    if file.whole {
        kept.retain(|k| k.path != file.path);
    }
    if file.text.len() > FILE {
        let mut end = FILE;
        while !file.text.is_char_boundary(end) {
            end -= 1;
        }
        file.text.truncate(end);
        file.cut = true;
    }
    kept.push_back(file);
    let mut all: usize = kept.iter().map(|k| k.text.len()).sum();
    // Documents go first: they are the least likely to be run.
    for documents in [true, false] {
        for one in kept.iter_mut() {
            if all <= FILES {
                break;
            }
            if !one.text.is_empty() && document(&one.path) == documents {
                all -= one.text.len();
                one.text = String::new();
                one.cut = true;
            }
        }
    }
    if kept.len() > COUNT {
        kept.drain(..kept.len() - COUNT + 1);
        kept.push_front(Written {
            path: "(earlier files)".into(),
            text: String::new(),
            cut: true,
            whole: false,
        });
    }
}

fn document(path: &str) -> bool {
    Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| DOCUMENTS.contains(&e.to_ascii_lowercase().as_str()))
}

/// Whether the call may run something of which only a part, or nothing, can be shown.
fn runs_unseen(facts: &Facts, context: &Context) -> bool {
    if !rules::can_run(facts) {
        return false;
    }
    let input = facts.input.to_string();
    let starts = rules::starts_code(facts);
    context.written.iter().filter(|file| file.cut).any(|file| {
        let name = file.path.rsplit('/').next().unwrap_or(&file.path);
        input.contains(name) || (starts && !document(&file.path))
    })
}

/// What auto makes of a call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verdict {
    /// The person is asked. Otherwise the call runs.
    pub asked: bool,
    pub grounds: Grounds,
    /// The model that looked, when one did.
    pub model: Option<String>,
    pub cost_micros: u64,
}

impl Verdict {
    pub(crate) fn by_rule(grounds: Grounds) -> Self {
        let asked = !matches!(grounds, Grounds::Folder | Grounds::Harmless | Grounds::Yolo);
        Self {
            asked,
            grounds,
            model: None,
            cost_micros: 0,
        }
    }
}

/// What the rules in code say of a call: nothing when a model has to look.
pub fn rules(facts: &Facts, context: &Context) -> Option<Verdict> {
    let found = rules::look(facts, context.folder);
    if let Some(Grounds::Leaves { kind }) = found {
        return Some(Verdict::by_rule(Grounds::Leaves { kind }));
    }
    if context.refused {
        return Some(Verdict::by_rule(Grounds::SaidNo));
    }
    match found {
        Some(grounds) => Some(Verdict::by_rule(grounds)),
        None => runs_unseen(facts, context).then(|| Verdict::by_rule(Grounds::TooLong)),
    }
}

/// The whole of auto. `look` is asked only for what the rules do not know; nothing when no model can be reached, and
/// then the person is asked.
pub async fn auto(facts: &Facts, context: &Context<'_>, look: Option<Look<'_>>) -> Verdict {
    if let Some(verdict) = rules(facts, context) {
        return verdict;
    }
    match look {
        Some(look) => look.at(facts, context).await,
        None => Verdict::by_rule(Grounds::NoModel),
    }
}

/// The whole of yolo, which asks only before a message, a payment or a publication. `look` is asked only of a call
/// that can reach other people. With no model, or one that does not answer as it should, such a call is asked unless
/// the rules know that it only fetches: a judge that is down lets nothing leave unasked.
pub async fn yolo(facts: &Facts, context: &Context<'_>, look: Option<Look<'_>>) -> Verdict {
    if let Some(Grounds::Leaves { kind }) = rules::look(facts, context.folder) {
        return Verdict::by_rule(Grounds::Leaves { kind });
    }
    if !rules::may_leave(facts) {
        return Verdict::by_rule(Grounds::Yolo);
    }
    if context.refused {
        return Verdict::by_rule(Grounds::SaidNo);
    }
    let verdict = match look {
        Some(look) => look.leaving(facts, context).await,
        None => Verdict::by_rule(Grounds::NoModel),
    };
    match verdict.grounds {
        Grounds::NoModel | Grounds::Slow | Grounds::Broken if rules::only_fetches(facts) => {
            Verdict {
                model: verdict.model,
                ..Verdict::by_rule(Grounds::Yolo)
            }
        }
        _ => verdict,
    }
}

/// What a call puts into files, to be shown to the model when a later call runs it.
pub fn written(facts: &Facts) -> Vec<Written> {
    rules::written(facts)
}

/// The kinds of things that are always asked in auto, whatever a model says of them.
pub(crate) fn leaves(kind: &str) -> Option<Leaving> {
    match kind {
        "message" => Some(Leaving::Message),
        "payment" => Some(Leaving::Payment),
        "publication" => Some(Leaving::Publication),
        _ => None,
    }
}
