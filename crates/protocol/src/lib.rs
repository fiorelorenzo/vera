//! What the app, the server and the runner say to each other.
//!
//! A conversation is a list of events numbered from 1 with no gaps, and the server gives the numbers. A device that
//! holds number 12 asks for what comes after 12, whatever happened to its connection in between. The pieces of an
//! answer that is still being written are not events: they travel beside the list and the finished text replaces them.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

/// Grows when an older app could no longer understand the server.
pub const VERSION: u32 = 1;

/// What a program says of itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct About {
    pub version: String,
    pub protocol: u32,
}

impl About {
    /// `version` is the one of the program that answers: `env!("CARGO_PKG_VERSION")`.
    pub fn new(version: &str) -> Self {
        Self {
            version: version.into(),
            protocol: VERSION,
        }
    }
}

macro_rules! ids {
    ($($(#[$about:meta])* $name:ident),+ $(,)?) => {$(
        $(#[$about])*
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, TS)]
        #[ts(export)]
        pub struct $name(pub Uuid);

        impl $name {
            /// Ids made later sort later, which keeps the indexes of the database compact.
            #[allow(clippy::new_without_default)]
            pub fn new() -> Self {
                Self(Uuid::now_v7())
            }
        }
    )+};
}
ids!(
    AccountId,
    /// Every record has one: a person's own space, or a team's.
    SpaceId,
    ConversationId,
    /// Chosen by whoever writes the message, so that sending it twice does not make two.
    MessageId,
    AgentId,
);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", content = "id", rename_all = "snake_case")]
#[ts(export)]
pub enum Author {
    Person(AccountId),
    Agent(AgentId),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Event {
    /// Its place in the conversation, from 1.
    #[ts(type = "number")]
    pub n: i64,
    /// Milliseconds since 1970, by the server's clock.
    #[ts(type = "number")]
    pub at: i64,
    #[serde(flatten)]
    pub what: What,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "what", rename_all = "snake_case")]
#[ts(export)]
pub enum What {
    /// A message that was whole from the start.
    Said {
        message: MessageId,
        author: Author,
        text: String,
    },
    /// An agent starts to answer. Its pieces follow outside the list.
    Began { message: MessageId, author: Author },
    /// The answer is over, with its whole text.
    Ended {
        message: MessageId,
        text: String,
        how: Ending,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Ending {
    Done,
    /// The person stopped it.
    Stopped,
    Failed,
}

/// A part of an answer that is still being written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Piece {
    pub message: MessageId,
    /// How many bytes of UTF-8 come before it. A device that has fewer missed something.
    #[ts(type = "number")]
    pub from: u64,
    pub words: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_reads_back_as_it_was_written() {
        let message = MessageId::new();
        let event = Event {
            n: 7,
            at: 1_798_761_600_000,
            what: What::Said {
                message,
                author: Author::Person(AccountId::new()),
                text: "Perché no?".into(),
            },
        };
        let json = serde_json::to_value(&event).unwrap();
        assert_eq!(json["what"], "said");
        assert_eq!(json["author"]["kind"], "person");
        assert_eq!(serde_json::from_value::<Event>(json).unwrap(), event);
    }
}
