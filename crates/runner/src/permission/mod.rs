//! Whether a call of the agent runs without asking its person, in [`Mode::Auto`]. In tiers, cheapest first: what
//! reads or edits in the folder of the job passes; commands that only look pass by rules in code, and what sends a
//! message, pays or publishes is asked by rules in code; the rest is looked at by a small model on the person's own
//! accounts, before it runs. The model sees what the person wrote and the exact call, never the agent's reasons, and
//! answers allow or ask: nothing is refused in silence. See `README.md` beside this file for what was measured.
//!
//! [`Mode::Auto`]: vera_protocol::Mode::Auto

mod files;
mod judge;
mod keep;
mod rules;
mod scripts;
mod shell;

pub use files::{Written, current, ends, remember};
pub use judge::{Judge, LOOK_WITHIN, Look};
pub use keep::keep;
pub use scripts::scripts;
pub use shell::defines;
pub use vera_omp::Facts;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::Path;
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
    /// The files the agent wrote, as they are now, newest last: see [`current`].
    pub written: &'a [Written],
    /// What the call will run of the project's files: see [`scripts()`].
    pub scripts: &'a [Written],
    /// The earlier commands that defined something in the shell the call runs in: a name there may mean anything, so
    /// no rule passes a command on its own.
    pub defined: &'a [String],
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

/// Whether the call names a file of which only a part, or nothing, can be shown.
fn runs_unseen(facts: &Facts, context: &Context) -> bool {
    if !matches!(facts.tool.as_str(), "bash" | "eval" | "debug") {
        return false;
    }
    let input = facts.input.to_string();
    context.written.iter().filter(|file| file.cut).any(|file| {
        let name = file.path.rsplit('/').next().unwrap_or(&file.path);
        input.contains(name)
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
        Some(Grounds::Harmless) if facts.tool == "bash" && !context.defined.is_empty() => None,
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

/// The whole of yolo, which asks only before a message, a payment or a publication. Every command, and every call that
/// reaches outside the folder, is looked at with that one question. With no model, or one that does not answer as it
/// should, only what auto's rules pass on their own goes on: a judge that is down lets nothing leave unasked.
pub async fn yolo(facts: &Facts, context: &Context<'_>, look: Option<Look<'_>>) -> Verdict {
    let found = rules::look(facts, context.folder);
    if let Some(Grounds::Leaves { kind }) = found {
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
        Grounds::NoModel | Grounds::Slow | Grounds::Broken
            if found == Some(Grounds::Harmless) && context.defined.is_empty() =>
        {
            Verdict {
                model: verdict.model,
                ..Verdict::by_rule(Grounds::Yolo)
            }
        }
        _ => verdict,
    }
}

/// The files a call writes, by path.
pub fn written(facts: &Facts) -> Vec<String> {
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
