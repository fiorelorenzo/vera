//! A conversation as a device holds it: built from the events, and never with a hole in it.
//!
//! The words are its [`Message`]s. What an agent did besides writing is its [`Conversation::work`], each thing placed
//! after a message.

use std::collections::HashMap;
use std::collections::hash_map::Entry;

use serde::Serialize;
use sha2::{Digest, Sha256};
use ts_rs::TS;
use uuid::Uuid;
use vera_protocol::{
    AccountId, Act, AgentId, Ask, Author, ConversationId, Ending, Event, Grounds, HelperState, How,
    Later, MessageId, Mode, Notice, Paid, Piece, RequestId, Running, Usage, What, Where,
};

/// The id of the chat of a person with an agent. Every device and the server work it out by themselves, so that two
/// devices that start the chat without a line start the same one.
pub fn chat_id(person: AccountId, agent: AgentId) -> ConversationId {
    let digest = Sha256::new()
        .chain_update(b"vera chat")
        .chain_update(person.0)
        .chain_update(agent.0)
        .finalize();
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&digest[..16]);
    ConversationId(Uuid::new_v8(bytes))
}

/// Only a chat has an id made so: the other ids say when they were made.
pub fn is_chat_id(id: ConversationId) -> bool {
    id.0.get_version_num() == 8
}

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
    /// What was sent with the words.
    pub files: Vec<vera_protocol::FileRef>,
    /// While it waits: how much of its files has left, out of 100.
    pub sending: Option<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum State {
    /// Written on this device and not taken by the server yet.
    Waiting,
    Writing,
    Over(Ending),
}

/// Something an agent did, or that happened to its work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Work {
    /// The number of the event that began it.
    #[ts(type = "number")]
    pub n: i64,
    /// Milliseconds since 1970.
    #[ts(type = "number")]
    pub at: i64,
    /// The message it comes after. Nothing before the first one.
    pub after: Option<MessageId>,
    #[serde(flatten)]
    #[ts(flatten)]
    pub did: Did,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "did", rename_all = "snake_case")]
#[ts(export)]
pub enum Did {
    Step {
        step: String,
        tool: String,
        intent: Option<String>,
        input: String,
        /// The input was shortened.
        more: bool,
        /// Nothing while it runs.
        result: Option<StepResult>,
    },
    Helper {
        helper: String,
        kind: String,
        about: Option<String>,
        state: HelperState,
    },
    /// A permission or a question.
    Request {
        request: RequestId,
        ask: Ask,
        /// Nothing while it waits for the person.
        closed: Option<Closed>,
    },
    Stop {
        by: AccountId,
    },
    /// A rule proposed after the person said yes to the same act again and again.
    Offer {
        request: RequestId,
        act: Act,
        folder: String,
        /// When the rule would end, in milliseconds since 1970.
        #[ts(type = "number")]
        until: i64,
        /// Their answer: nothing while it waits.
        given: Option<bool>,
    },
    /// In auto or yolo, one call was let through or asked about: shown when the person wants to see it.
    Judged {
        tool: String,
        input: String,
        asked: bool,
        grounds: Grounds,
        #[ts(type = "number")]
        ms: u64,
        model: Option<String>,
        #[ts(type = "number")]
        cost_micros: u64,
    },
    Mode {
        mode: Mode,
        by: AccountId,
    },
    Turn {
        ending: Ending,
        error: Option<String>,
        model: Option<String>,
        usage: Usage,
        paid: Option<Paid>,
    },
    Notice {
        notice: Notice,
    },
    RunsLater {
        files: Vec<Later>,
    },
    /// What the job changed is not what it was: the line that opens it.
    Changed {
        files: u32,
        added: u32,
        removed: u32,
    },
    /// Files the agent made for the person.
    Gave {
        files: Vec<vera_protocol::FileRef>,
    },
    /// Something this app is too old to understand: the page says that something is there.
    Unknown,
}

/// What a step gave.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct StepResult {
    pub ok: bool,
    pub output: String,
    pub more: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Closed {
    pub how: How,
    pub by: Option<Where>,
    #[ts(type = "number")]
    pub at: i64,
}

/// A message of a person the agent has not read yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Pending {
    pub message: MessageId,
    /// It waits for the work in hand to be done.
    pub later: bool,
    /// The work it waited for was stopped, or could not go on: it leaves only when its author sends it.
    pub held: bool,
    /// Its author is taking it back, and its computer has not answered yet.
    pub removing: bool,
}

/// What tells apart the things that later events add to.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Key {
    Step(String),
    Helper(String),
    Request(RequestId),
    Offer(RequestId),
}

/// What became of something that arrived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    Applied,
    /// It was here already: a second delivery changes nothing.
    Known,
    /// Something before it is missing. Ask again for what comes after [`Conversation::last`].
    Hole,
    /// The end of an answer that never began here: the conversation has to be read again from 0.
    Broken,
}

/// The rule of the numbering, for whoever holds everything up to `last` and is handed event `n`.
pub fn place(last: i64, n: i64) -> Outcome {
    if n <= last {
        Outcome::Known
    } else if n == last + 1 {
        Outcome::Applied
    } else {
        Outcome::Hole
    }
}

/// Whether `what` does not fit what came before it. `known` says whether its message is there already. After something
/// this app could not read (`unread`), the beginning may have been in it.
pub fn breaks(what: &What, known: bool, unread: bool) -> bool {
    matches!(what, What::Ended { .. }) && !known && !unread
}

/// What a piece adds to a text of `have` bytes, or why it adds nothing.
pub fn fresh(have: u64, piece: &Piece) -> Result<&str, Outcome> {
    if piece.from > have {
        return Err(Outcome::Hole);
    }
    // The first bytes may be here already, when a piece is sent again after an interruption.
    let seen = usize::try_from(have - piece.from).unwrap_or(usize::MAX);
    if seen >= piece.text.len() {
        return Err(Outcome::Known);
    }
    // In the middle of a character: what is held is not what the server has before this piece.
    piece.text.get(seen..).ok_or(Outcome::Hole)
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Conversation {
    last: i64,
    messages: Vec<Message>,
    /// Where each message is, so that one is found at once among thousands.
    places: HashMap<MessageId, usize>,
    /// It has an event this app could not read.
    unread: bool,
    work: Vec<Work>,
    /// How many times each thing of `work` changed, so that a page is told only of those.
    revisions: Vec<u32>,
    keys: HashMap<Key, usize>,
    pending: Vec<Pending>,
    /// Messages of people the agent never read, because the work ended.
    never_read: Vec<MessageId>,
    /// Messages of people other than the one the agent works for: the agent was not given them.
    aside: Vec<MessageId>,
    behind: Vec<Running>,
}

impl Conversation {
    /// The number of the last event it holds, 0 when it is empty.
    pub fn last(&self) -> i64 {
        self.last
    }

    pub fn messages(&self) -> &[Message] {
        &self.messages
    }

    pub fn work(&self) -> &[Work] {
        &self.work
    }

    /// One number for each thing of [`Conversation::work`], which grows when it changes.
    pub fn revisions(&self) -> &[u32] {
        &self.revisions
    }

    pub fn pending(&self) -> &[Pending] {
        &self.pending
    }

    pub fn never_read(&self) -> &[MessageId] {
        &self.never_read
    }

    pub fn aside(&self) -> &[MessageId] {
        &self.aside
    }

    pub fn behind(&self) -> &[Running] {
        &self.behind
    }

    pub fn event(&mut self, event: Event) -> Outcome {
        let outcome = place(self.last, event.n);
        if outcome != Outcome::Applied {
            return outcome;
        }
        let known =
            matches!(&event.what, What::Ended { message, .. } if self.places.contains_key(message));
        if breaks(&event.what, known, self.unread) {
            return Outcome::Broken;
        }
        self.last = event.n;
        let at = event.at;
        match event.what {
            What::Said {
                message,
                author,
                text,
                files,
            } => self.add(Message {
                id: message,
                author,
                at,
                text,
                state: State::Over(Ending::Done),
                files,
                sending: None,
            }),
            What::Began { message, author } => self.add(Message {
                id: message,
                author,
                at,
                text: String::new(),
                state: State::Writing,
                files: Vec::new(),
                sending: None,
            }),
            What::Ended { message, text, how } => {
                // What is over stays as it ended.
                if let Some(message) = self.find(message)
                    && message.state == State::Writing
                {
                    message.text = text;
                    message.state = State::Over(how);
                }
            }
            What::Pending { message, later } => {
                let pending = self.pending_of(message);
                pending.later = later;
                pending.held = false;
                pending.removing = false;
            }
            What::Removing { message } => self.pending_of(message).removing = true,
            What::Held { message } => {
                let pending = self.pending_of(message);
                pending.held = true;
                pending.removing = false;
            }
            What::Aside { message } => self.aside.push(message),
            What::Heard { message } => self.pending.retain(|p| p.message != message),
            What::Removed { message } => {
                self.pending.retain(|p| p.message != message);
                self.remove(message);
            }
            What::Unread { message } => {
                self.pending.retain(|p| p.message != message);
                self.never_read.push(message);
            }
            What::Step {
                step,
                tool,
                intent,
                input,
                more,
            } => self.did(
                Some(Key::Step(step.clone())),
                event.n,
                at,
                Did::Step {
                    step,
                    tool,
                    intent,
                    input,
                    more,
                    result: None,
                },
            ),
            What::Stepped {
                step,
                ok,
                output,
                more,
            } => self.change(&Key::Step(step), |did| {
                if let Did::Step { result, .. } = did {
                    *result = Some(StepResult { ok, output, more });
                }
            }),
            What::Helper {
                helper,
                kind,
                about,
                state,
            } => {
                let key = Key::Helper(helper.clone());
                if self.keys.contains_key(&key) {
                    self.change(&key, |did| {
                        if let Did::Helper { state: now, .. } = did {
                            *now = state;
                        }
                    });
                } else {
                    let did = Did::Helper {
                        helper,
                        kind,
                        about,
                        state,
                    };
                    self.did(Some(key), event.n, at, did);
                }
            }
            What::Asked { request, ask } => self.did(
                Some(Key::Request(request)),
                event.n,
                at,
                Did::Request {
                    request,
                    ask,
                    closed: None,
                },
            ),
            What::Closed { request, how, by } => self.change(&Key::Request(request), |did| {
                if let Did::Request { closed, .. } = did {
                    *closed = Some(Closed { how, by, at });
                }
            }),
            What::Offered {
                request,
                act,
                folder,
                until,
            } => self.did(
                Some(Key::Offer(request)),
                event.n,
                at,
                Did::Offer {
                    request,
                    act,
                    folder,
                    until,
                    given: None,
                },
            ),
            What::Ruled {
                request,
                given: yes,
            } => self.change(&Key::Offer(request), |did| {
                if let Did::Offer { given, .. } = did {
                    *given = Some(yes);
                }
            }),
            What::Behind { running } => self.behind = running,
            What::Stop { by } => self.did(None, event.n, at, Did::Stop { by }),
            What::Judged {
                tool,
                input,
                asked,
                grounds,
                ms,
                model,
                cost_micros,
            } => self.did(
                None,
                event.n,
                at,
                Did::Judged {
                    tool,
                    input,
                    asked,
                    grounds,
                    ms,
                    model,
                    cost_micros,
                },
            ),
            What::Mode { mode, by } => self.did(None, event.n, at, Did::Mode { mode, by }),
            What::Turn {
                ending,
                error,
                model,
                usage,
                paid,
            } => self.did(
                None,
                event.n,
                at,
                Did::Turn {
                    ending,
                    error,
                    model,
                    usage,
                    paid,
                },
            ),
            What::Notice { notice } => {
                self.did(None, event.n, at, Did::Notice { notice });
            }
            What::RunsLater { files } => {
                self.did(None, event.n, at, Did::RunsLater { files });
            }
            What::Changed {
                files,
                added,
                removed,
            } => {
                let changed = Did::Changed {
                    files,
                    added,
                    removed,
                };
                self.did(None, event.n, at, changed);
            }
            What::Gave { files } => self.did(None, event.n, at, Did::Gave { files }),
            What::Unknown => {
                self.unread = true;
                self.did(None, event.n, at, Did::Unknown);
            }
        }
        Outcome::Applied
    }

    /// What is said of a message the agent has not read, begun now when nothing was.
    fn pending_of(&mut self, message: MessageId) -> &mut Pending {
        let at = match self.pending.iter().position(|p| p.message == message) {
            Some(at) => at,
            None => {
                self.pending.push(Pending {
                    message,
                    later: false,
                    held: false,
                    removing: false,
                });
                self.pending.len() - 1
            }
        };
        &mut self.pending[at]
    }

    fn did(&mut self, key: Option<Key>, n: i64, at: i64, did: Did) {
        if let Some(key) = key {
            match self.keys.entry(key) {
                // Told twice: the first stays.
                Entry::Occupied(_) => return,
                Entry::Vacant(place) => {
                    place.insert(self.work.len());
                }
            }
        }
        let after = self.messages.last().map(|m| m.id);
        self.work.push(Work { n, at, after, did });
        self.revisions.push(0);
    }

    fn change(&mut self, key: &Key, change: impl FnOnce(&mut Did)) {
        if let Some(&at) = self.keys.get(key)
            && let Some(work) = self.work.get_mut(at)
        {
            change(&mut work.did);
            self.revisions[at] += 1;
        }
    }

    /// Takes a message away: it was never read.
    fn remove(&mut self, id: MessageId) {
        let Some(place) = self.places.remove(&id) else {
            return;
        };
        self.messages.remove(place);
        for other in self.places.values_mut() {
            if *other > place {
                *other -= 1;
            }
        }
        let before = place.checked_sub(1).map(|at| self.messages[at].id);
        for (work, revision) in self.work.iter_mut().zip(&mut self.revisions) {
            if work.after == Some(id) {
                work.after = before;
                *revision += 1;
            }
        }
    }

    /// An id that is there already does not make a second message.
    fn add(&mut self, message: Message) {
        if let Entry::Vacant(place) = self.places.entry(message.id) {
            place.insert(self.messages.len());
            self.messages.push(message);
        }
    }

    /// The text grows as it is written. A piece that comes after the end, or a second time, changes nothing.
    pub fn piece(&mut self, piece: &Piece) -> Outcome {
        let Some(message) = self.find(piece.message) else {
            return Outcome::Hole;
        };
        if message.state != State::Writing {
            return Outcome::Known;
        }
        match fresh(message.text.len() as u64, piece) {
            Ok(more) => {
                message.text.push_str(more);
                Outcome::Applied
            }
            Err(outcome) => outcome,
        }
    }

    fn find(&mut self, id: MessageId) -> Option<&mut Message> {
        self.places
            .get(&id)
            .and_then(|&at| self.messages.get_mut(at))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(n: i64, text: &str) -> Event {
        Event {
            n,
            at: n,
            what: What::Said {
                message: MessageId::new(),
                author: Author::Person(AccountId::new()),
                text: text.into(),
                files: Vec::new(),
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
    fn what_the_agent_did_is_placed_after_the_message_before_it() {
        let mut talk = Conversation::default();
        let message = MessageId::new();
        let author = Author::Person(AccountId::new());
        let request = RequestId::new();
        let happen = |talk: &mut Conversation, what| {
            let n = talk.last() + 1;
            assert_eq!(talk.event(Event { n, at: n, what }), Outcome::Applied);
        };
        let text = "Elenca le pagine".into();
        happen(
            &mut talk,
            What::Said {
                message,
                author,
                text,
                files: Vec::new(),
            },
        );
        happen(
            &mut talk,
            What::Pending {
                message,
                later: true,
            },
        );
        let ask = Ask::Permission {
            step: None,
            call: "bash ls".into(),
            input: r#"{"command":"ls"}"#.into(),
            reaches: Vec::new(),
            lasts: None,
            cut: None,
            why: None,
            same: None,
        };
        happen(&mut talk, What::Asked { request, ask });
        assert_eq!(talk.work()[0].after, Some(message));
        happen(
            &mut talk,
            What::Closed {
                request,
                how: How::Withdrawn,
                by: None,
            },
        );
        assert!(matches!(
            talk.work()[0].did,
            Did::Request {
                closed: Some(_),
                ..
            }
        ));
        assert_eq!(talk.revisions(), [1]);
        // Taken back: it is gone, and what came after it is after nothing.
        happen(&mut talk, What::Removed { message });
        assert!(talk.messages().is_empty() && talk.pending().is_empty());
        assert_eq!(talk.work()[0].after, None);
        happen(&mut talk, What::Unknown);
        assert_eq!(talk.work()[1].did, Did::Unknown);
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

    #[test]
    fn an_id_that_comes_twice_is_one_message_and_two_events() {
        let (mut talk, message) = answer();
        let author = Author::Agent(AgentId::new());
        let again = |n, what| Event { n, at: n, what };
        let began = again(2, What::Began { message, author });
        assert_eq!(talk.event(began), Outcome::Applied);
        let text = "Other".into();
        let said = again(
            3,
            What::Said {
                message,
                author,
                text,
                files: Vec::new(),
            },
        );
        assert_eq!(talk.event(said), Outcome::Applied);
        assert_eq!((talk.last(), talk.messages().len()), (3, 1));
        assert_eq!(talk.messages()[0].state, State::Writing);
    }

    #[test]
    fn only_a_message_being_written_can_end() {
        let ended = |n, message| Event {
            n,
            at: n,
            what: What::Ended {
                message,
                text: "Changed".into(),
                how: Ending::Failed,
            },
        };
        let mut talk = Conversation::default();
        talk.event(said(1, "one"));
        let first = talk.messages()[0].id;
        assert_eq!(talk.event(ended(2, first)), Outcome::Applied);
        assert_eq!(talk.messages()[0].text, "one");
        // An end without a beginning is not a hole, which would be asked for again and again.
        assert_eq!(talk.event(ended(3, MessageId::new())), Outcome::Broken);
        assert_eq!(talk.last(), 2);
        // Unless the beginning may have been something this app cannot read.
        talk.event(Event {
            n: 3,
            at: 3,
            what: What::Unknown,
        });
        assert_eq!(talk.event(ended(4, MessageId::new())), Outcome::Applied);
        assert_eq!((talk.last(), talk.messages().len()), (4, 1));
    }

    #[test]
    fn a_piece_from_the_middle_of_a_character_is_a_hole() {
        let (mut talk, message) = answer();
        talk.piece(&piece(message, 0, "Perch"));
        assert_eq!(talk.piece(&piece(message, 4, "é!")), Outcome::Hole);
        assert_eq!(talk.messages()[0].text, "Perch");
    }
}
