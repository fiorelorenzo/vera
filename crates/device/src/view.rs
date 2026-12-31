//! What the page is told.

use serde::Serialize;
use ts_rs::TS;
use vera_domain::conversation::{Message, State};
use vera_protocol::{AccountId, Asked, ConversationId, MessageId, Refusal, Space, Summary};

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
    /// How many messages written here have reached the server since the core started.
    pub sent: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Listed {
    #[serde(flatten)]
    pub summary: Summary,
    /// Started here and not on the server yet.
    pub waiting: bool,
    /// How many messages written here have not reached the server yet.
    pub unsent: u32,
    /// The server has more of it than the copy: it is being caught up, or will be.
    pub behind: bool,
}

/// What the person had begun to write and not sent. It stays on the device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Draft {
    /// Nothing for the field that starts a new conversation.
    pub conversation: Option<ConversationId>,
    pub text: String,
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
    /// The conversation cannot be read from the copy: nothing else will be said of it.
    Unreadable,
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
