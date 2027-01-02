//! What the page is told.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use vera_domain::conversation::{Did, Message, Pending, State, Work};
use vera_protocol::{
    AccountId, Agent, Ask, Asked, Computer, ComputerId, ConversationId, FileId, FileRef,
    FromDevice, MessageId, Now, ProgramDevice, Refusal, Review, Running, Space, Summary,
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
    /// The computer it was given to, as the server last said on this line.
    pub computer: Option<ListedComputer>,
    /// Where the work of its agent stands, when it has one and there is something to say.
    pub stands: Option<Stands>,
}

/// As much of a computer as a list shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct ListedComputer {
    pub id: ComputerId,
    pub name: String,
    pub on: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Stands {
    /// It waits for the person.
    Asks,
    /// It stopped at the limit of a plan and goes on by itself: `resumes_at` says when.
    Waits,
    Working,
    Done,
    Stopped,
    Failed,
}

/// What the person had begun to write and not sent. It stays on the device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Draft {
    /// Nothing for the field that starts a new conversation.
    pub conversation: Option<ConversationId>,
    pub text: String,
    /// The files attached in the field, in their order.
    pub files: Vec<FileRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Returned {
    pub asked: Asked,
    pub conversation: ConversationId,
    /// The text of the message, or the title of the conversation that was not started.
    pub text: String,
    /// The files of the message, which are still on this device.
    pub files: Vec<FileRef>,
    pub why: Refusal,
    /// The one the server refused, when it was a file. Not kept: after the app starts again it is not said.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub refused_file: Option<FileId>,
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

/// The agents the person can give work to, their computers, and the programs that are signed in as them.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Team {
    pub agents: Vec<Agent>,
    pub computers: Vec<Computer>,
    // A copy written before there were any has none.
    #[serde(default)]
    pub programs: Vec<ProgramDevice>,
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
    /// What comes before all the page holds. A long conversation is drawn from its end, then a part at a time.
    Earlier { work: Vec<Work> },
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

/// What a job changed, as the server holds it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Reviewed {
    /// Nothing when nothing was ever said of it.
    pub review: Option<Review>,
    /// When the computer said it. Milliseconds since 1970.
    #[ts(type = "number | null")]
    pub at: Option<i64>,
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
    /// What was asked is on the server, and there is no line to it.
    Offline,
}

impl From<&Error> for Problem {
    fn from(error: &Error) -> Self {
        match error {
            Error::WrongKey => Self::WrongKey,
            Error::InUse => Self::InUse,
            Error::Unknown => Self::Unknown,
            Error::TooLong => Self::TooLong,
            Error::Offline => Self::Offline,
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
    sending: Option<u8>,
}

impl Held {
    fn of(message: &Message) -> Self {
        Self {
            id: message.id,
            state: message.state,
            length: message.text.len(),
            sending: message.sending,
        }
    }
}

/// The most things, and roughly the most bytes of them, that travel to the page in one part.
const PART_WORK: usize = 100;
const PART_BYTES: usize = 128 * 1024;

/// What the page holds of the work: the number and revision of each thing from place `start` to the end.
#[derive(Default)]
pub(crate) struct WorkPage {
    pub start: usize,
    held: Vec<(i64, u32)>,
}

/// Where the part that ends before place `end` begins.
fn part(work: &[Work], end: usize) -> usize {
    let mut bytes = 0;
    let mut start = end;
    while start > 0 && end - start < PART_WORK && bytes < PART_BYTES {
        start -= 1;
        bytes += weight(&work[start]);
    }
    start
}

/// About how many bytes one takes: its long texts, and what every one has.
fn weight(work: &Work) -> usize {
    256 + match &work.did {
        Did::Step { input, result, .. } => {
            input.len() + result.as_ref().map_or(0, |result| result.output.len())
        }
        Did::Request {
            ask: Ask::Permission { call, .. },
            ..
        } => call.len(),
        _ => 0,
    }
}

impl WorkPage {
    /// A page that is to show the end of `work` first.
    pub fn end_of(work: &[Work]) -> Self {
        Self {
            start: part(work, work.len()),
            held: Vec::new(),
        }
    }

    /// The part before what the page holds, when there is one.
    pub fn earlier(&mut self, work: &[Work], revisions: &[u32]) -> Option<WorkChange> {
        if self.start == 0 {
            return None;
        }
        let start = part(work, self.start);
        let numbers = work[start..self.start]
            .iter()
            .zip(&revisions[start..self.start])
            .map(|(one, &revision)| (one.n, revision));
        self.held.splice(0..0, numbers);
        let part = work[start..self.start].to_vec();
        self.start = start;
        Some(WorkChange::Earlier { work: part })
    }
}

/// Brings `page` up to `work`.
pub(crate) fn work_changes(
    page: &mut WorkPage,
    work: &[Work],
    revisions: &[u32],
) -> Vec<WorkChange> {
    let mut changes = Vec::new();
    // The conversation was read again and is another list: the page starts over from its end.
    let first = work.get(page.start).map(|one| one.n);
    if page.start > work.len() || page.held.first().is_some_and(|held| Some(held.0) != first) {
        *page = WorkPage::end_of(work);
    }
    let start = page.start;
    let (work, revisions) = (&work[start..], &revisions[start..]);
    let page = &mut page.held;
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
        if held.id == message.id && held.state == message.state && held.sending == message.sending {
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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use vera_protocol::AccountId;

    fn steps(count: i64) -> Vec<Work> {
        let step = |n| Work {
            n,
            at: n,
            after: None,
            did: Did::Stop {
                by: AccountId::new(),
            },
        };
        (1..=count).map(step).collect()
    }

    /// What a page holds after `changes`, as the app applies them.
    fn apply(page: &mut Vec<Work>, changes: Vec<WorkChange>) {
        for change in changes {
            match change {
                WorkChange::From { from, work } => {
                    page.truncate(from as usize);
                    page.extend(work);
                }
                WorkChange::Set { at, work } => page[at as usize] = work,
                WorkChange::Earlier { work } => drop(page.splice(0..0, work)),
                WorkChange::State { .. } => {}
            }
        }
    }

    #[test]
    fn a_long_conversation_is_drawn_from_its_end_and_then_a_part_at_a_time() {
        let mut work = steps(1000);
        let mut revisions = vec![0; 1000];
        let mut held = WorkPage::end_of(&work);
        let mut page = Vec::new();
        apply(&mut page, work_changes(&mut held, &work, &revisions));
        assert_eq!(page, &work[900..]);
        let mut parts = 0;
        while let Some(part) = held.earlier(&work, &revisions) {
            assert!(matches!(&part, WorkChange::Earlier { work } if work.len() <= PART_WORK));
            apply(&mut page, vec![part]);
            parts += 1;
            // What changes meanwhile is told at its place in what the page holds.
            revisions[999] += 1;
            apply(&mut page, work_changes(&mut held, &work, &revisions));
            assert_eq!(page, &work[work.len() - page.len()..]);
        }
        assert_eq!((parts, &page), (9, &work));
        // Read again from the start, and shorter: it is drawn over from its end.
        work = steps(300);
        for one in &mut work {
            one.n += 5000;
        }
        revisions = vec![0; 300];
        apply(&mut page, work_changes(&mut held, &work, &revisions));
        assert_eq!(page, &work[200..]);
    }
}
