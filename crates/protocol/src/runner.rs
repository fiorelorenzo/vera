//! What the server and the runner say to each other, on `GET /runner`: messages of their own, apart from the device's.
//!
//! The server gives a conversation to one computer at a time, with a `lease` that grows each time it does, and refuses
//! what carries an older one. What happens in a conversation the runner says as [`Report`]s numbered from 1 with no
//! gaps, keeps until the server has confirmed them, and says again after a cut: the server applies each one once. What
//! the person asked for the server sends as [`Order`]s, again after a cut until the runner reports them done, and the
//! runner does each one once. Pieces of an answer and [`Progress`] are not numbered: each takes the place of what was
//! missed.

use crate::{
    AccountId, ActionId, AgentId, Ask, ComputerId, ConversationId, Decision, Ending, Machine,
    MessageId, Missing, Piece, Progress, Refusal, Reply, RequestId, Update, What,
};
use serde::{Deserialize, Serialize};

/// The longest input or output of a step carried by its event, in bytes. The whole of a longer one travels apart.
pub const LONGEST_SHORT: usize = 4 * 1024;
/// The longest whole input or output of a step that is kept, in bytes.
pub const LONGEST_WHOLE: usize = 1024 * 1024;
/// The longest part of a whole that travels at once, so that it does not hold the words back.
pub const LONGEST_PART: usize = 32 * 1024;

/// From the runner to the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub enum FromRunner {
    /// The first message of every connection.
    Hello {
        protocol: u32,
        #[serde(default)]
        missing: Option<Missing>,
    },
    /// What the computer says of itself, after the welcome and when it changes.
    Machine { machine: Machine },
    Report {
        conversation: ConversationId,
        lease: i64,
        seq: i64,
        report: Report,
    },
    /// Part of the answer being written, or all of it so far after a cut.
    Piece {
        conversation: ConversationId,
        lease: i64,
        piece: Piece,
    },
    Progress {
        conversation: ConversationId,
        lease: i64,
        progress: Progress,
    },
    /// What the folder of the runner holds of this conversation is behind what the server was told: it was deleted,
    /// or brought back from a copy. The server gives the conversation anew.
    Stale {
        conversation: ConversationId,
        lease: i64,
    },
    /// A part of the whole input or output of a step, confirmed with [`ToRunner::Stored`].
    Whole {
        conversation: ConversationId,
        lease: i64,
        step: String,
        part: Part,
        /// How many bytes come before it.
        from: u64,
        text: String,
    },
}

/// From the server to the runner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "is", rename_all = "snake_case")]
pub enum ToRunner {
    /// Every conversation this computer has, at the start of each connection. Any other the runner knows is not its
    /// own any more.
    Welcome {
        computer: ComputerId,
        /// Whose computer it is.
        account: AccountId,
        holds: Vec<Hold>,
        /// The runner the server wants, when it says one.
        #[serde(default)]
        update: Option<Update>,
    },
    /// A conversation given to this computer now.
    Give { hold: Hold },
    Order {
        conversation: ConversationId,
        lease: i64,
        /// The one of the action of the person, or of their message: the same order again carries the same.
        order: ActionId,
        what: Order,
    },
    /// Every report up to `seq` is applied.
    Ack {
        conversation: ConversationId,
        lease: i64,
        seq: i64,
    },
    Stored {
        conversation: ConversationId,
        step: String,
        part: Part,
        /// Bytes held from the start.
        upto: u64,
    },
    /// Not yours, or not yours any more: stop it and forget it.
    Lost { conversation: ConversationId },
    Refused {
        why: Refusal,
        /// With it, a runner that is too old can still move to the one the server wants.
        #[serde(default)]
        update: Option<Update>,
    },
}

/// A conversation a computer has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hold {
    pub conversation: ConversationId,
    pub lease: i64,
    /// The last report of this lease the server applied: the runner numbers the next ones after it.
    pub reported: i64,
    pub agent: AgentId,
    /// Others of the space see the conversation and may write in it: every change asks the person first.
    pub shared: bool,
    /// A stop waits for this computer, with the `reported` of its [`Order::Stop`]. It comes before anything that was
    /// left is taken up again.
    pub stop: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Part {
    Input,
    Output,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "do", rename_all = "snake_case")]
pub enum Order {
    /// Words of a person, which enter the work at its next step or start it.
    Say {
        message: MessageId,
        text: String,
    },
    /// Words that wait for the work in hand to be done.
    Queue {
        message: MessageId,
        text: String,
    },
    /// A queued message enters the work now.
    SendNow {
        message: MessageId,
    },
    /// A message not read yet is not to be read.
    TakeBack {
        message: MessageId,
    },
    /// Stops the work that was there when it was asked. A turn that ended after report `reported`, the last the server
    /// had then, was that work: there is nothing to stop.
    Stop {
        reported: i64,
    },
    Decide {
        request: RequestId,
        decision: Decision,
    },
    Answer {
        request: RequestId,
        answers: Vec<Reply>,
    },
    Dismiss {
        request: RequestId,
    },
    /// Stop one thing that runs behind.
    StopRunning {
        running: String,
    },
}

/// One thing that happened in a conversation, in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "report", rename_all = "snake_case")]
pub enum Report {
    /// An event of the conversation. Only the kinds a runner may add are taken, see [`What::from_runner`].
    Add {
        what: What,
    },
    /// An answer that will never be finished, ended with the text the server has.
    Cut {
        message: MessageId,
        how: Ending,
    },
    Asked {
        request: RequestId,
        ask: Ask,
    },
    /// The words given by this order were not read and will not be by themselves: they are held for their author. It
    /// names the order, so that one said late of words sent again since changes nothing.
    Held {
        order: ActionId,
    },
    /// Nothing waits for it any more.
    Withdrawn {
        request: RequestId,
    },
    /// The order is done: it is not sent again.
    Done {
        order: ActionId,
    },
    /// The process that did the work is gone: whatever it had begun and not ended is over. What waits for the person
    /// stays: it is asked again when the work goes on.
    Broke,
}
