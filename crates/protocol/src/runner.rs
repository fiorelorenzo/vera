//! What the server and the runner say to each other, on `GET /runner`: messages of their own, apart from the device's.
//!
//! The server gives a conversation to one computer at a time, with a `lease` that grows each time it does, and refuses
//! what carries an older one. What happens in a conversation the runner says as [`Report`]s numbered from 1 with no
//! gaps, keeps until the server has confirmed them, and says again after a cut: the server applies each one once. What
//! the person asked for the server sends as [`Order`]s, again after a cut until the runner reports them done, and the
//! runner does each one once. Pieces of an answer and [`Progress`] are not numbered: each takes the place of what was
//! missed.

use crate::{
    AccountId, ActionId, AgentId, Ask, ComputerId, ConversationId, Decision, Ending, FileDiff,
    FileRef, Machine, MessageId, Missing, Permissions, Piece, Progress, Refusal, Reply, RequestId,
    RuleId, Update, What,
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
    /// Whether the computer has something to do for a conversation it holds: words to give or answer, a turn, a
    /// helper, something behind that will wake it, a request waiting for its person, work left to take up. Said on
    /// each connection and at every change, before the reports that follow from it. Its token is given by this.
    Busy {
        conversation: ConversationId,
        lease: i64,
        busy: bool,
    },
    Stale {
        conversation: ConversationId,
        lease: i64,
    },
    /// The answer to [`ToRunner::Look`]. It is not numbered: a device that misses it asks again.
    Looked {
        conversation: ConversationId,
        lease: i64,
        path: String,
        whole: bool,
        unsaved: bool,
        /// Nothing when the file is not of the changes or cannot be read.
        file: Option<Box<FileDiff>>,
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
    /// Folders the person took back in the app: the computer drops them.
    Unshare { folders: Vec<String> },
    /// Every rule of the computer's person that holds on this computer, after the welcome and when they change.
    Rules { rules: Vec<Allowed> },
    /// The folder chosen for a conversation changed: it holds from the next words, as in `Hold`.
    Folder {
        conversation: ConversationId,
        lease: i64,
        folder: Option<String>,
    },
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
        /// The address this connection comes from, as the server sees it: behind a router, one the computer cannot
        /// know by itself.
        #[serde(default)]
        seen_at: Option<std::net::IpAddr>,
    },
    /// A conversation given to this computer now.
    Give { hold: Hold },
    /// The mode of a conversation the computer holds, or the model that decides in it, changed.
    Permissions {
        conversation: ConversationId,
        lease: i64,
        permissions: Permissions,
    },
    /// The accounts of a conversation the computer holds changed: which providers answer it, with which model, or a
    /// token where it had none.
    Models {
        conversation: ConversationId,
        lease: i64,
        models: Models,
    },
    Order {
        conversation: ConversationId,
        lease: i64,
        /// The one of the action of the person, or of their message: the same order again carries the same.
        order: ActionId,
        what: Order,
        /// The folder of the conversation now, as in `Hold`: words never run in one it has left.
        folder: Option<String>,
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
    /// Somebody looks at this file of the changes of a conversation.
    Look {
        conversation: ConversationId,
        lease: i64,
        path: String,
        whole: bool,
        unsaved: bool,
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

/// A rule as the computer that applies it holds it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Allowed {
    pub rule: RuleId,
    /// Only this agent's calls.
    pub agent: AgentId,
    /// The folder of the work it holds in.
    pub folder: String,
    /// See [`crate::Same::key`].
    pub key: String,
    /// See [`crate::Same::seen`]: as at the person's last yes.
    pub seen: String,
    /// Milliseconds since 1970.
    pub until: i64,
}

/// A conversation a computer has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hold {
    pub conversation: ConversationId,
    pub lease: i64,
    /// The last report of this lease the server applied: the runner numbers the next ones after it.
    pub reported: i64,
    pub agent: AgentId,
    /// The folder chosen for the job. The computer works in it only if it shares it. Nothing when none was chosen:
    /// its usual folder then.
    #[serde(default)]
    pub folder: Option<String>,
    /// Others of the space see the conversation and may write in it: in [`crate::Mode::Ask`] every change asks the
    /// person first.
    pub shared: bool,
    #[serde(default)]
    pub permissions: Permissions,
    /// A stop waits for this computer, with the `reported` of its [`Order::Stop`]. It comes before anything that was
    /// left is taken up again.
    pub stop: Option<i64>,
    /// The model accounts its job runs on. Nothing when the server has none for people to connect: the computer then
    /// uses the models it was set up with.
    #[serde(default)]
    pub models: Option<Models>,
}

/// The model accounts of the person a conversation belongs to, as its job reaches them: through the server, with a
/// token for this conversation alone. Held in memory only.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Models {
    /// Opens these providers at the server while the computer holds the conversation, which keeps it going. Nothing
    /// when no account of the person can answer now: their words wait.
    pub token: Option<String>,
    /// The names omp is given for the accounts of the chains, one for each: a provider's own, or `provider~id` for a
    /// further account of it.
    pub providers: Vec<String>,
    /// The models of each kind of work, as omp names them, `name/model`, first choice first.
    pub chains: Chains,
}

/// The chain of each kind of work of one conversation.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Chains {
    /// The conversation's own turns: a chat's or a job's.
    pub own: Vec<String>,
    pub complex: Vec<String>,
    pub simple: Vec<String>,
    pub reviewer: Vec<String>,
    pub check: Vec<String>,
}

/// Never the token: a message is written in logs as it is.
impl std::fmt::Debug for Models {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Models")
            .field("token", &self.token.as_ref().map(|_| "…"))
            .field("providers", &self.providers)
            .field("chains", &self.chains)
            .finish()
    }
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
        /// What came with them, which the computer takes from the server before it gives the words.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileRef>,
    },
    /// Words that wait for the work in hand to be done.
    Queue {
        message: MessageId,
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileRef>,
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
    /// The work that stopped because no model could answer goes on: one can now.
    Resume,
    /// The commits of the job, up to the one the person looked at, are brought into that branch of their project.
    Merge {
        commit: String,
        into: String,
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
    /// What the job changed, when that changes. The last one takes the place of the ones before.
    Review {
        review: Box<crate::Review>,
    },
    /// The order is done: it is not sent again.
    Done {
        order: ActionId,
    },
    /// The process that did the work is gone: whatever it had begun and not ended is over. What waits for the person
    /// stays: it is asked again when the work goes on.
    Broke,
}
