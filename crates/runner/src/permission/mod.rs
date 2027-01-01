//! Whether a call of the agent runs without asking its person, in [`Mode::Auto`]. In tiers, cheapest first: what
//! reads or edits in the folder of the job passes; commands that only look pass by rules in code, and what sends a
//! message, pays or publishes is asked by rules in code; the rest is looked at by a small model on the person's own
//! accounts, before it runs. The model sees what the person wrote and the exact call, never the agent's reasons, and
//! answers allow or ask: nothing is refused in silence. See `README.md` beside this file for what was measured.
//!
//! [`Mode::Auto`]: vera_protocol::Mode::Auto

mod judge;
mod rules;
mod shell;

pub use judge::{Judge, LOOK_WITHIN, Look};
pub use vera_omp::Facts;

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, path::Path};
use vera_protocol::{Grounds, Leaving};

/// Tells one call from another: the same tool with the same input. The agent's words on what it is doing are not part
/// of it.
pub fn print(facts: &Facts) -> String {
    let mut input = facts.input.clone();
    if let Value::Object(input) = &mut input {
        input.remove("i");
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
    pub person: &'a [String],
    /// What the agent wrote in files before, newest last.
    pub written: &'a VecDeque<Written>,
    /// Where the job works.
    pub folder: &'a Path,
    /// The branch the job commits on, when it works on a copy of a repository.
    pub branch: Option<&'a str>,
    /// The person said no to this very call before.
    pub refused: bool,
}

/// A text the agent put in a file, which a later call may run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Written {
    pub path: String,
    pub text: String,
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
    found.map(Verdict::by_rule)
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
