//! What changed and has not been passed on to one device. It is gathered while the device is being served, and each
//! conversation is in it once however often it changed: a device that is slow holds nothing back and costs no more.

use std::collections::{HashMap, HashSet};
use vera_database::Note;
use vera_protocol::{AccountId, ConversationId, MessageId, SpaceId};

/// One thing to pass on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Job {
    /// Whether the person sees it, and what it is now, has to be asked again.
    Changed(ConversationId),
    Events(ConversationId),
    /// Parts of an answer: from the byte of the first to the byte where the last one starts.
    Piece(ConversationId, MessageId, u64, u64),
    /// What is happening in it.
    Now(ConversationId),
    /// What is happening in all of them: asked once for a device that just connected.
    Nows,
    /// The agents, computers and programs of the person.
    Team,
    /// A device of the person is new and held, or no longer is.
    Devices,
    /// A difference the person asked for may be here.
    Looked(ConversationId),
}

#[derive(Default)]
pub struct News {
    /// The spaces of the person. What is of another is not for them.
    pub spaces: HashSet<SpaceId>,
    changed: HashSet<ConversationId>,
    events: HashSet<ConversationId>,
    /// Only what the list says of them changed. It follows their events, so that a device does not ask for what is on
    /// its way, and the parts of an answer go on.
    listed: HashSet<ConversationId>,
    pieces: HashMap<ConversationId, (MessageId, u64, u64)>,
    now: HashSet<ConversationId>,
    nows: bool,
    team: bool,
    devices: bool,
    looked: HashSet<ConversationId>,
}

impl News {
    /// Keeps a change that may concern `account`. Says whether it kept one.
    pub fn hear(&mut self, note: Note, account: AccountId) -> bool {
        match note {
            Note::Conversation {
                space,
                conversation,
            } if self.spaces.contains(&space) => self.changed(conversation),
            Note::Opening {
                conversation,
                account: whose,
            } if whose == account => self.changed(conversation),
            Note::Seen {
                account: whose,
                conversation,
            } if whose == account => {
                self.listed.insert(conversation);
            }
            Note::Ended {
                space,
                conversation,
            } if self.spaces.contains(&space) => {
                self.listed.insert(conversation);
            }
            Note::Event {
                space,
                conversation,
            } if self.spaces.contains(&space) => {
                self.events.insert(conversation);
            }
            Note::Now {
                space,
                conversation,
            } if self.spaces.contains(&space) => {
                self.now.insert(conversation);
            }
            Note::Computer { account: whose, .. } if whose == account => self.team = true,
            Note::Held { account: whose } if whose == account => self.devices = true,
            Note::Looked {
                account: whose,
                conversation,
            } if whose == account => {
                self.looked.insert(conversation);
            }
            Note::Program { account: whose } if whose == account => self.team = true,
            Note::Agent {
                account: whose,
                space,
            } if whose == account || self.spaces.contains(&space) => self.team = true,
            // While it is not known whether the person still sees it, no part of an answer is taken: parts may be
            // lost, and must not reach whom the conversation was just closed to.
            Note::Piece {
                space,
                conversation,
                message,
                from,
            } if self.spaces.contains(&space) && !self.changed.contains(&conversation) => {
                self.piece(conversation, message, from, from);
            }
            _ => return false,
        }
        true
    }

    fn changed(&mut self, conversation: ConversationId) {
        self.pieces.remove(&conversation);
        self.changed.insert(conversation);
    }

    fn piece(&mut self, conversation: ConversationId, message: MessageId, from: u64, upto: u64) {
        let kept = self
            .pieces
            .entry(conversation)
            .or_insert((message, from, upto));
        if kept.0 == message {
            *kept = (message, kept.1.min(from), kept.2.max(upto));
        } else {
            // The older answer is over, and its end says its whole text.
            *kept = (message, from, upto);
        }
    }

    /// Whether this is still to be asked again.
    pub fn is_changed(&self, conversation: ConversationId) -> bool {
        self.changed.contains(&conversation)
    }

    pub fn is_empty(&self) -> bool {
        self.changed.is_empty()
            && self.events.is_empty()
            && self.listed.is_empty()
            && self.pieces.is_empty()
            && self.now.is_empty()
            && !self.nows
            && !self.team
            && !self.devices
            && self.looked.is_empty()
    }

    /// The next thing to do: what a person sees first, then events, which say what the pieces belong to.
    pub fn next(&mut self) -> Option<Job> {
        if let Some(&conversation) = self.changed.iter().next() {
            self.changed.remove(&conversation);
            return Some(Job::Changed(conversation));
        }
        if let Some(&conversation) = self.events.iter().next() {
            self.events.remove(&conversation);
            return Some(Job::Events(conversation));
        }
        if let Some(&conversation) = self.listed.iter().next() {
            self.listed.remove(&conversation);
            return Some(Job::Changed(conversation));
        }
        if std::mem::take(&mut self.devices) {
            return Some(Job::Devices);
        }
        if std::mem::take(&mut self.team) {
            return Some(Job::Team);
        }
        if std::mem::take(&mut self.nows) {
            return Some(Job::Nows);
        }
        if let Some(&conversation) = self.now.iter().next() {
            self.now.remove(&conversation);
            return Some(Job::Now(conversation));
        }
        if let Some(&conversation) = self.looked.iter().next() {
            self.looked.remove(&conversation);
            return Some(Job::Looked(conversation));
        }
        let &conversation = self.pieces.keys().next()?;
        let (message, from, upto) = self.pieces.remove(&conversation)?;
        Some(Job::Piece(conversation, message, from, upto))
    }

    /// Keeps a thing that could not be done now.
    pub fn again(&mut self, job: Job) {
        match job {
            Job::Changed(conversation) => self.changed(conversation),
            Job::Events(conversation) => {
                self.events.insert(conversation);
            }
            Job::Now(conversation) => {
                self.now.insert(conversation);
            }
            Job::Nows => self.nows = true,
            Job::Team => self.team = true,
            Job::Devices => self.devices = true,
            Job::Looked(conversation) => {
                self.looked.insert(conversation);
            }
            Job::Piece(conversation, message, from, upto) => {
                // Not over a newer answer's, and not while the conversation has to be asked again.
                let newer = self
                    .pieces
                    .get(&conversation)
                    .is_some_and(|kept| kept.0 != message);
                if !newer && !self.changed.contains(&conversation) {
                    self.piece(conversation, message, from, upto);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn a_thousand_changes_of_a_conversation_are_one_thing_to_do() {
        let (space, conversation, message) =
            (SpaceId::new(), ConversationId::new(), MessageId::new());
        let account = AccountId::new();
        let mut news = News::default();
        news.spaces.insert(space);
        for from in 0..1000 {
            let piece = Note::Piece {
                space,
                conversation,
                message,
                from,
            };
            assert!(news.hear(piece, account));
            assert!(news.hear(
                Note::Event {
                    space,
                    conversation
                },
                account
            ));
        }
        assert_eq!(news.next(), Some(Job::Events(conversation)));
        assert_eq!(news.next(), Some(Job::Piece(conversation, message, 0, 999)));
        assert_eq!(news.next(), None);
    }

    #[test]
    fn an_end_of_work_follows_its_events_and_cuts_no_answer() {
        let (space, conversation, message) =
            (SpaceId::new(), ConversationId::new(), MessageId::new());
        let account = AccountId::new();
        let mut news = News::default();
        news.spaces.insert(space);
        let piece = Note::Piece {
            space,
            conversation,
            message,
            from: 0,
        };
        news.hear(piece, account);
        let ended = Note::Ended {
            space,
            conversation,
        };
        assert!(news.hear(ended, account));
        let event = Note::Event {
            space,
            conversation,
        };
        news.hear(event, account);
        assert_eq!(news.next(), Some(Job::Events(conversation)));
        assert_eq!(news.next(), Some(Job::Changed(conversation)));
        assert_eq!(news.next(), Some(Job::Piece(conversation, message, 0, 0)));
        assert!(news.is_empty());
    }

    #[test]
    fn nothing_of_other_spaces_is_kept_and_nothing_of_an_answer_in_doubt() {
        let (space, conversation, message) =
            (SpaceId::new(), ConversationId::new(), MessageId::new());
        let account = AccountId::new();
        let mut news = News::default();
        news.spaces.insert(space);
        let other = Note::Event {
            space: SpaceId::new(),
            conversation,
        };
        assert!(!news.hear(other, account));
        let piece = Note::Piece {
            space,
            conversation,
            message,
            from: 0,
        };
        news.hear(piece, account);
        let closed = Note::Opening {
            conversation,
            account,
        };
        news.hear(closed, account);
        assert!(!news.hear(piece, account));
        assert_eq!(news.next(), Some(Job::Changed(conversation)));
        assert!(news.is_empty());
    }
}
