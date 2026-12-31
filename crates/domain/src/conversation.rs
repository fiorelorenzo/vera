//! A conversation as a device holds it: built from the events, and never with a hole in it.

use serde::Serialize;
use ts_rs::TS;
use vera_protocol::{Author, Ending, Event, MessageId, Piece, What};

/// What the page draws.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Message {
    pub id: MessageId,
    pub author: Author,
    /// Milliseconds since 1970.
    #[ts(type = "number")]
    pub at: i64,
    pub text: String,
    pub state: State,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum State {
    Writing,
    Over(Ending),
}

/// What became of something that arrived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Applied,
    /// It was here already: a second delivery changes nothing.
    Known,
    /// Something before it is missing. Ask again for what comes after [`Conversation::last`].
    Hole,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Conversation {
    last: i64,
    messages: Vec<Message>,
}

impl Conversation {
    /// The number of the last event it holds, 0 when it is empty.
    pub fn last(&self) -> i64 {
        self.last
    }

    pub fn messages(&self) -> &[Message] {
        &self.messages
    }

    pub fn event(&mut self, event: Event) -> Outcome {
        if event.n <= self.last {
            return Outcome::Known;
        }
        if event.n != self.last + 1 {
            return Outcome::Hole;
        }
        self.last = event.n;
        let at = event.at;
        match event.what {
            What::Said {
                message,
                author,
                text,
            } => self.messages.push(Message {
                id: message,
                author,
                at,
                text,
                state: State::Over(Ending::Done),
            }),
            What::Began { message, author } => self.messages.push(Message {
                id: message,
                author,
                at,
                text: String::new(),
                state: State::Writing,
            }),
            What::Ended { message, text, how } => {
                if let Some(message) = self.find(message) {
                    message.text = text;
                    message.state = State::Over(how);
                }
            }
            What::Unknown => {}
        }
        Outcome::Applied
    }

    /// The text grows as it is written. A piece that comes after the end, or a second time, changes nothing.
    pub fn piece(&mut self, piece: &Piece) -> Outcome {
        let Some(message) = self.find(piece.message) else {
            return Outcome::Hole;
        };
        if message.state != State::Writing {
            return Outcome::Known;
        }
        let have = message.text.len() as u64;
        if piece.from > have {
            return Outcome::Hole;
        }
        // The first bytes may be here already, when a piece is sent again after an interruption.
        match piece.text.get((have - piece.from) as usize..) {
            Some(fresh) if !fresh.is_empty() => {
                message.text.push_str(fresh);
                Outcome::Applied
            }
            _ => Outcome::Known,
        }
    }

    /// The message being written is always among the last ones.
    fn find(&mut self, id: MessageId) -> Option<&mut Message> {
        self.messages.iter_mut().rev().find(|m| m.id == id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vera_protocol::{AccountId, AgentId};

    fn said(n: i64, text: &str) -> Event {
        Event {
            n,
            at: n,
            what: What::Said {
                message: MessageId::new(),
                author: Author::Person(AccountId::new()),
                text: text.into(),
            },
        }
    }

    fn answer() -> (Conversation, MessageId) {
        let (mut talk, message) = (Conversation::default(), MessageId::new());
        let author = Author::Agent(AgentId::new());
        talk.event(Event {
            n: 1,
            at: 1,
            what: What::Began { message, author },
        });
        (talk, message)
    }

    fn piece(message: MessageId, from: u64, text: &str) -> Piece {
        Piece {
            message,
            from,
            text: text.into(),
        }
    }

    #[test]
    fn a_hole_is_refused_and_a_repetition_ignored() {
        let mut talk = Conversation::default();
        let first = said(1, "one");
        assert_eq!(talk.event(first.clone()), Outcome::Applied);
        assert_eq!(talk.event(first), Outcome::Known);
        assert_eq!(talk.event(said(3, "three")), Outcome::Hole);
        assert_eq!((talk.last(), talk.messages().len()), (1, 1));
        assert_eq!(talk.event(said(2, "two")), Outcome::Applied);
    }

    #[test]
    fn pieces_join_also_when_some_come_twice() {
        let (mut talk, message) = answer();
        assert_eq!(talk.piece(&piece(message, 0, "Perché")), Outcome::Applied);
        assert_eq!(talk.piece(&piece(message, 0, "Perché")), Outcome::Known);
        assert_eq!(
            talk.piece(&piece(message, 0, "Perché no")),
            Outcome::Applied
        );
        assert_eq!(talk.piece(&piece(message, 99, "?")), Outcome::Hole);
        assert_eq!(talk.messages()[0].text, "Perché no");
    }

    #[test]
    fn the_end_decides_the_text() {
        let (mut talk, message) = answer();
        talk.piece(&piece(message, 0, "Half an ans"));
        talk.event(Event {
            n: 2,
            at: 2,
            what: What::Ended {
                message,
                text: "The whole answer.".into(),
                how: Ending::Stopped,
            },
        });
        assert_eq!(talk.piece(&piece(message, 11, "wer")), Outcome::Known);
        assert_eq!(talk.messages()[0].text, "The whole answer.");
        assert_eq!(talk.messages()[0].state, State::Over(Ending::Stopped));
    }
}
