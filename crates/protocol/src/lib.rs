//! What the app, the server and the runner say to each other.
//!
//! A conversation is a list of events numbered from 1 with no gaps, and the server gives the numbers. A device that
//! holds number 12 asks for what comes after 12, whatever happened to its connection in between. The pieces of an
//! answer that is still being written are not events: they travel beside the list and the finished text replaces them.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

/// Grows when an older app could no longer understand the server. New kinds of event and of message do not need it: an
/// app that does not know them reads `Unknown` and goes on.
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
    /// Something this app is too old to understand. It still counts as an event, so that the list has no hole, and the
    /// app reads the conversation again once it is updated.
    #[serde(other)]
    Unknown,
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
    pub text: String,
}

/// What a person is in a space. A person's own space has one owner and nobody else.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Role {
    Owner,
    Admin,
    Member,
    /// Sees only what was opened to them. Has no agent and no tool.
    Guest,
}

/// Who else in its space may see a record. A guest of the space sees only what is opened to them, one record at a
/// time.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Reach {
    /// Its author alone. Not the administrator either.
    Private,
    /// The members of the space.
    Space,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SpaceKind {
    /// Of one person, for good.
    Personal,
    Team,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Space {
    pub id: SpaceId,
    pub kind: SpaceKind,
    pub name: String,
    /// What the person who asked is in it.
    pub role: Role,
}

/// A conversation as it appears in a list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Summary {
    pub id: ConversationId,
    pub space: SpaceId,
    pub title: String,
    pub reach: Reach,
    /// The number of its last event, 0 when it is empty. A device that holds fewer asks for the rest.
    #[ts(type = "number")]
    pub last: i64,
    /// When something last happened in it. Milliseconds since 1970.
    #[ts(type = "number")]
    pub at: i64,
}

/// From a device to the server.
///
/// Everything that writes carries an id chosen by the device, and sending it again answers the same without doing it
/// twice. The id of a conversation is one in the whole of Vera, the id of a message is one in its conversation. An id
/// that already belongs to somebody else is `Refused` as `Unknown`: nothing says that it exists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "do", rename_all = "snake_case")]
#[ts(export)]
pub enum FromDevice {
    /// The first message of every connection.
    Hello { protocol: u32 },
    /// What comes after event `after`. The device asks again while the answer says that there is more.
    Read {
        conversation: ConversationId,
        #[ts(type = "number")]
        after: i64,
    },
    Start {
        conversation: ConversationId,
        space: SpaceId,
        title: String,
        reach: Reach,
    },
    Say {
        conversation: ConversationId,
        message: MessageId,
        text: String,
    },
}

/// From the server to a device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "is", rename_all = "snake_case")]
#[ts(export)]
pub enum ToDevice {
    /// Everything the person may see today, in one or more parts. After the last part the device forgets every
    /// conversation that was in none: it was deleted, or the person was removed from its space.
    Welcome {
        account: AccountId,
        spaces: Vec<Space>,
        conversations: Vec<Summary>,
        /// Another part follows.
        more: bool,
    },
    /// A conversation that is new, or whose title or reach changed.
    Changed { conversation: Summary },
    /// The person may not see it any more.
    Gone { conversation: ConversationId },
    /// Events in order. They answer a `Read`, and come by themselves when something happens.
    Events {
        conversation: ConversationId,
        events: Vec<Event>,
        /// The text so far of an answer that is being written, with the last events only.
        draft: Option<Piece>,
        more: bool,
    },
    Piece {
        conversation: ConversationId,
        piece: Piece,
    },
    /// The conversation exists on the server.
    Started { conversation: ConversationId },
    /// The message is in the conversation, as event `n`.
    Taken {
        conversation: ConversationId,
        message: MessageId,
        #[ts(type = "number")]
        n: i64,
    },
    /// Trying again gives the same answer, except for `Refusal::Later`.
    Refused { asked: Asked, why: Refusal },
    /// Something this app is too old to understand. It is ignored.
    #[serde(other)]
    Unknown,
}

/// Which request a refusal is about.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum Asked {
    Hello,
    Conversation {
        conversation: ConversationId,
    },
    Message {
        conversation: ConversationId,
        message: MessageId,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Refusal {
    /// This app is too old for the server. It has to be updated.
    Outdated,
    /// It does not exist, or the person may not see it: the two are not told apart.
    Unknown,
    /// The person sees it but may not do this.
    NotAllowed,
    TooLong,
    /// Not now: the server is busy, or this device asks too much. What was refused can be sent again.
    Later,
}

/// The code a WebSocket is closed with when its account has too many connections: this one was the oldest, or the
/// same session connected again. A device closed with it does not connect again by itself: it would close another,
/// which would close a third, for ever.
pub const TOO_MANY_CONNECTIONS: u16 = 4001;

/// The longest text of one message, in bytes of UTF-8.
pub const LONGEST_MESSAGE: usize = 256 * 1024;
/// The longest title, in characters.
pub const LONGEST_TITLE: usize = 200;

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

    #[test]
    fn a_message_names_what_it_is() {
        let conversation = ConversationId::new();
        let read = FromDevice::Read {
            conversation,
            after: 12,
        };
        let json = serde_json::to_value(&read).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "do": "read", "conversation": conversation, "after": 12 })
        );
        let refused = ToDevice::Refused {
            asked: Asked::Conversation { conversation },
            why: Refusal::NotAllowed,
        };
        let json = serde_json::to_string(&refused).unwrap();
        assert_eq!(serde_json::from_str::<ToDevice>(&json).unwrap(), refused);
    }

    #[test]
    fn an_older_app_survives_what_it_does_not_know() {
        let event = r#"{"n":3,"at":5,"what":"painted","colour":"red"}"#;
        let read: Event = serde_json::from_str(event).unwrap();
        assert_eq!((read.n, read.what), (3, What::Unknown));
        let message = r#"{"is":"weather","sky":["clear"]}"#;
        assert_eq!(
            serde_json::from_str::<ToDevice>(message).unwrap(),
            ToDevice::Unknown
        );
    }
}
