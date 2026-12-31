//! What the page is told.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use vera_domain::conversation::{Message, Pending, State, Work};
use vera_protocol::{
    AccountId, Agent, Asked, Computer, ConversationId, FromDevice, MessageId, Now, Refusal,
    Running, Space, Summary,
};

use crate::Error;

/// Where the connection to the server stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Connection {
    Connecting,
    Online,
    /// Waiting before the next try.
    Offline,
    /// The server does not accept the token, or it belongs to somebody else than the copy.
    SignedOut,
    /// The app is too old for the server.
    Outdated,
    /// The account has too many devices connected, and the server let this one go. It stays away until the person
    /// looks at it again or the network comes back.
    TooManyDevices,
}

/// The list of conversations, and beside it what belongs to no single one.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Listing {
    pub account: Option<AccountId>,
    pub spaces: Vec<Space>,
    /// The last one touched first.
    pub conversations: Vec<Listed>,
    /// What the server refused, kept until the page dismisses it.
    pub returned: Vec<Returned>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Listed {
    #[serde(flatten)]
    pub summary: Summary,
    /// Started here and not on the server yet.
    pub waiting: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Returned {
    pub asked: Asked,
    pub conversation: ConversationId,
    /// The text of the message, or the title of the conversation that was not started.
    pub text: String,
    pub why: Refusal,
}

/// How the messages of a conversation changed. Applied in order to what the page holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "change", rename_all = "snake_case")]
#[ts(export)]
pub enum Change {
    /// Everything from place `from` on is now `messages`.
    From { from: u32, messages: Vec<Message> },
    /// More text at the end of a message that is being written.
    Grew { message: MessageId, text: String },
}

/// The agents the person can give work to, and their computers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Team {
    pub agents: Vec<Agent>,
    pub computers: Vec<Computer>,
}

/// How what an agent does in a conversation changed. Applied in order to what the page holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "change", rename_all = "snake_case")]
#[ts(export)]
pub enum WorkChange {
    /// Everything from place `from` on is now `work`.
    From { from: u32, work: Vec<Work> },
    /// The one at place `at` changed.
    Set { at: u32, work: Work },
    /// What stands beside the list, whole.
    State { state: WorkState },
}

/// What stands now in a conversation with an agent, beside what was done.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct WorkState {
    /// Messages the agent has not read.
    pub pending: Vec<Pending>,
    /// Messages it never read, because the work ended.
    pub never_read: Vec<MessageId>,
    /// Messages for the people only: the agent was not given them.
    pub aside: Vec<MessageId>,
    pub behind: Vec<Running>,
    /// Nothing until the server has said it on this connection.
    pub now: Option<Now>,
    /// Actions written on this device and not confirmed by the server yet: not sent yet, never done.
    pub sending: Vec<FromDevice>,
    /// Actions the server refused, until the page dismisses them.
    pub refused: Vec<RefusedAction>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct RefusedAction {
    pub send: FromDevice,
    pub why: Refusal,
}

/// The whole input and output of a step.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Detail {
    pub input: Option<String>,
    pub output: Option<String>,
}

/// Why something the page asked for was not done.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Problem {
    SignedOut,
    /// The key in the keychain does not open the copy on this device.
    WrongKey,
    Unknown,
    TooLong,
    /// The copy on this device could not be read or written.
    Storage,
    /// The keychain of the system did not give the key of the copy.
    Keychain,
    /// Another program has the copy open.
    InUse,
}

impl From<&Error> for Problem {
    fn from(error: &Error) -> Self {
        match error {
            Error::WrongKey => Self::WrongKey,
            Error::InUse => Self::InUse,
            Error::Unknown => Self::Unknown,
            Error::TooLong => Self::TooLong,
            Error::Address => Self::SignedOut,
            Error::Damaged
            | Error::Storage(_)
            | Error::Folder(_)
            | Error::Random
            | Error::Closed => Self::Storage,
        }
    }
}

/// What the page holds of a message: enough to see that it changed without keeping its text twice.
pub(crate) struct Held {
    id: MessageId,
    state: State,
    length: usize,
}

impl Held {
    fn of(message: &Message) -> Self {
        Self {
            id: message.id,
            state: message.state,
            length: message.text.len(),
        }
    }
}

/// Brings `page`, the number and revision of each thing it holds, up to `work`.
pub(crate) fn work_changes(
    page: &mut Vec<(i64, u32)>,
    work: &[Work],
    revisions: &[u32],
) -> Vec<WorkChange> {
    let mut changes = Vec::new();
    let mut same = 0;
    for ((held, one), &revision) in page.iter_mut().zip(work).zip(revisions) {
        if held.0 != one.n {
            break;
        }
        if held.1 != revision {
            held.1 = revision;
            changes.push(WorkChange::Set {
                at: same as u32,
                work: one.clone(),
            });
        }
        same += 1;
    }
    if same != page.len() || same != work.len() {
        page.truncate(same);
        page.extend(
            work[same..]
                .iter()
                .zip(&revisions[same..])
                .map(|(w, &r)| (w.n, r)),
        );
        changes.push(WorkChange::From {
            from: same as u32,
            work: work[same..].to_vec(),
        });
    }
    changes
}

/// Brings `page` up to `messages` followed by `waiting`, and says what has to be sent for that.
pub(crate) fn changes(
    page: &mut Vec<Held>,
    messages: &[Message],
    waiting: &[Message],
) -> Vec<Change> {
    let mut changes = Vec::new();
    let total = messages.len() + waiting.len();
    let mut rest = None;
    for (place, (held, message)) in page
        .iter_mut()
        .zip(messages.iter().chain(waiting))
        .enumerate()
    {
        let length = message.text.len();
        if held.id == message.id && held.state == message.state {
            if held.length == length {
                continue;
            }
            // Only a text that is being written grows at its end.
            if let Some(more) = message
                .text
                .get(held.length..)
                .filter(|_| message.state == State::Writing)
            {
                changes.push(Change::Grew {
                    message: message.id,
                    text: more.into(),
                });
                held.length = length;
                continue;
            }
        }
        rest = Some(place);
        break;
    }
    let from = rest.unwrap_or(page.len().min(total));
    if rest.is_some() || page.len() != total {
        let fresh: Vec<Message> = messages.iter().chain(waiting).skip(from).cloned().collect();
        page.truncate(from);
        page.extend(fresh.iter().map(Held::of));
        changes.push(Change::From {
            from: from as u32,
            messages: fresh,
        });
    }
    changes
}
