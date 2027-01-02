//! A conversation as lines of text or of JSON, and where its work stands.

use std::collections::HashSet;

use serde_json::{Value, json};
use vera_device::Listed;
use vera_domain::conversation::{Did, Message, State, Work};
use vera_protocol::{Ask, Author, Ending, FileRef, How, MessageId, Notice, RequestId};

use crate::live::Live;

/// A message or a thing done, in the order the app draws them.
#[derive(Clone, Copy)]
pub enum Item<'a> {
    Message(&'a Message),
    Work(&'a Work),
}

pub fn timeline<'a>(messages: &'a [Message], work: &'a [Work]) -> Vec<Item<'a>> {
    let mut items = Vec::with_capacity(messages.len() + work.len());
    let mut work = work.iter().peekable();
    while let Some(one) = work.next_if(|one| one.after.is_none()) {
        items.push(Item::Work(one));
    }
    for message in messages {
        items.push(Item::Message(message));
        while let Some(one) = work.next_if(|one| one.after == Some(message.id)) {
            items.push(Item::Work(one));
        }
    }
    // After a message that is not here yet.
    items.extend(work.map(Item::Work));
    items
}

/// Where a reading starts: everything after the thing numbered `floor`, and after the messages `before` it.
#[derive(Default)]
pub struct Cut {
    floor: i64,
    before: HashSet<MessageId>,
}

impl Cut {
    /// After the last thing numbered `n` or less.
    pub fn since(items: &[Item], n: i64) -> Self {
        let at = items
            .iter()
            .rposition(|item| matches!(item, Item::Work(work) if work.n <= n))
            .map_or(0, |at| at + 1);
        let before = items[..at].iter().filter_map(|item| match item {
            Item::Message(message) => Some(message.id),
            Item::Work(_) => None,
        });
        Self {
            floor: n,
            before: before.collect(),
        }
    }

    /// The last turn: what was said since the turn before it ended, and all that followed.
    pub fn last_turn(items: &[Item]) -> Self {
        let mut ends = items.iter().rev().filter_map(|item| match item {
            Item::Work(work) if matches!(work.did, Did::Turn { .. }) => Some(work.n),
            _ => None,
        });
        let Some(last) = ends.next() else {
            return Self::default();
        };
        let said_since = items
            .iter()
            .rev()
            .take_while(|item| !matches!(item, Item::Work(work) if work.n == last))
            .any(|item| matches!(item, Item::Message(_)));
        let n = if said_since {
            last
        } else {
            ends.next().unwrap_or(0)
        };
        if n == 0 {
            Self::default()
        } else {
            Self::since(items, n)
        }
    }

    pub fn takes(&self, item: Item) -> bool {
        match item {
            Item::Message(message) => !self.before.contains(&message.id),
            Item::Work(work) => work.n > self.floor,
        }
    }
}

fn author(live: &Live, author: Author) -> String {
    match author {
        Author::Person(id) if Some(id) == live.list.account => "me".into(),
        Author::Person(_) => "somebody".into(),
        Author::Agent(id) => live
            .team
            .agents
            .iter()
            .find(|agent| agent.id == id)
            .map_or_else(|| "agent".into(), |agent| agent.name.clone()),
    }
}

/// One thing as a line of JSON and as a line of text.
pub fn line(live: &Live, item: Item) -> (Value, String) {
    match item {
        Item::Message(message) => {
            let mut text = format!("{}: {}", author(live, message.author), message.text);
            if !message.files.is_empty() {
                text = format!("{text} [files: {}]", named(&message.files));
            }
            (
                json!({ "message": message, "from": author(live, message.author) }),
                text,
            )
        }
        Item::Work(work) => (
            json!({ "work": work }),
            format!("{} {}", work.n, told(work)),
        ),
    }
}

fn first_line(text: &str) -> &str {
    text.lines().next().unwrap_or_default()
}

fn told(work: &Work) -> String {
    match &work.did {
        Did::Step {
            tool,
            intent,
            input,
            result,
            ..
        } => {
            let about = intent.as_deref().unwrap_or_else(|| first_line(input));
            match result {
                None => format!("step {tool}: {about}"),
                Some(result) => {
                    let how = if result.ok { "ok" } else { "failed" };
                    format!("step {tool} {how}: {about}")
                }
            }
        }
        Did::Helper { kind, state, .. } => format!("helper {kind}: {state:?}"),
        Did::Request {
            request,
            ask,
            closed,
        } => {
            let what = match ask {
                Ask::Permission { call, .. } => format!("permission {}: {call}", request.0),
                Ask::Question { questions } => {
                    let first = questions.first().map_or("", |q| q.text.as_str());
                    format!("question {}: {first}", request.0)
                }
                Ask::Folder { name, .. } => format!("folder {}: {name}", request.0),
                Ask::Unknown => format!("request {}", request.0),
            };
            match closed {
                None => format!("asks {what}"),
                Some(closed) => match &closed.how {
                    How::Decided { decision } => format!("{decision:?} {what}"),
                    How::Answered { .. } => format!("answered {what}"),
                    How::Dismissed => format!("left without answer {what}"),
                    How::Withdrawn | How::Unknown => format!("withdrawn {what}"),
                },
            }
        }
        Did::Stop { .. } => "stop".into(),
        Did::Offer { given, .. } => match given {
            Some(true) => "a rule was given".into(),
            Some(false) => "a rule was declined".into(),
            None => "a rule is proposed".into(),
        },
        Did::Judged { tool, asked, .. } => {
            let how = if *asked { "asked" } else { "let through" };
            format!("checked {tool}: {how}")
        }
        Did::Mode { mode, .. } => format!("mode {mode:?}"),
        Did::Turn { ending, error, .. } => match error {
            Some(error) => format!("turn {ending:?}: {error}"),
            None => format!("turn {ending:?}"),
        },
        Did::Notice { notice } => format!("notice {notice:?}"),
        Did::RunsLater { files } => format!("{} files that may run later changed", files.len()),
        Did::Changed {
            files,
            added,
            removed,
        } => format!("{files} files changed, +{added} -{removed}"),
        Did::Gave { files } => format!("gave {}", named(files)),
        Did::Unknown => "something this program is too old to show".into(),
    }
}

fn named(files: &[FileRef]) -> String {
    let names: Vec<&str> = files.iter().map(|file| file.name.as_str()).collect();
    names.join(", ")
}

/// What waits for the person's answer.
pub fn open_requests(work: &[Work]) -> impl Iterator<Item = (RequestId, &Ask)> {
    work.iter().filter_map(|one| match &one.did {
        Did::Request {
            request,
            ask,
            closed: None,
        } => Some((*request, ask)),
        _ => None,
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Standing {
    Working,
    /// Words were said and no computer can take them now.
    NoComputer,
    Waits,
    Done,
    Stopped,
    Failed(String),
}

/// Why words wait for something only the person can do in the app, or will never be answered.
fn fault(notice: &Notice) -> bool {
    matches!(
        notice,
        Notice::NoAccount
            | Notice::AskPlan { .. }
            | Notice::Account { .. }
            | Notice::GaveUp { .. }
            | Notice::NotResumed { .. }
            | Notice::NotDelivered { .. }
            | Notice::NotShared { .. }
    )
}

/// Where the conversation looked at stands.
pub fn standing(live: &Live, listed: &Listed) -> Standing {
    if listed.summary.yours && open_requests(&live.work).next().is_some() {
        return Standing::Waits;
    }
    if listed.summary.agent.is_none() {
        return Standing::Done;
    }
    let state = &live.state;
    let working = state.now.as_ref().is_some_and(|now| now.progress.working);
    let unsent = live
        .messages
        .iter()
        .any(|m| matches!(m.state, State::Waiting | State::Writing));
    if working || unsent {
        return Standing::Working;
    }
    let items = timeline(&live.messages, &live.work);
    // The last words the agent is to answer.
    let words = live.messages.iter().rev().find(|message| {
        matches!(message.author, Author::Person(_)) && !state.aside.contains(&message.id)
    });
    let after = words.map_or(0, |words| {
        let of_words = |item: &Item| matches!(item, Item::Message(m) if m.id == words.id);
        items.iter().position(of_words).map_or(0, |at| at + 1)
    });
    let since = &items[after..];
    let failed = since.iter().find_map(|item| match item {
        Item::Work(Work {
            did: Did::Notice { notice },
            ..
        }) if fault(notice) => Some(format!("{notice:?}")),
        _ => None,
    });
    if let Some(words) = words {
        if state.never_read.contains(&words.id) {
            return Standing::Stopped;
        }
        if let Some(pending) = state.pending.iter().find(|p| p.message == words.id) {
            if pending.held {
                return Standing::Stopped;
            }
            if let Some(failed) = failed {
                return Standing::Failed(failed);
            }
            let away = state.now.as_ref().is_some_and(|now| {
                now.without.is_some() || now.computer.as_ref().is_some_and(|c| !c.on)
            });
            return if away {
                Standing::NoComputer
            } else {
                Standing::Working
            };
        }
    }
    let turn = since.iter().rev().find_map(|item| match item {
        Item::Work(Work {
            did: Did::Turn { ending, error, .. },
            ..
        }) => Some((*ending, error)),
        _ => None,
    });
    match turn {
        Some((Ending::Done, _)) => Standing::Done,
        Some((Ending::Stopped, _)) => Standing::Stopped,
        Some((Ending::Failed, error)) => {
            Standing::Failed(error.clone().unwrap_or_else(|| "the turn failed".into()))
        }
        None => match failed {
            Some(failed) => Standing::Failed(failed),
            // Nothing was ever asked of it.
            None if words.is_none() => Standing::Done,
            None => Standing::Working,
        },
    }
}
