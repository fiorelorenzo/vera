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
pub const VERSION: u32 = 2;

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

mod models;
mod review;
pub mod runner;
mod work;

pub use models::*;
pub use review::*;
pub use work::*;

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
    /// One sign-in of one device.
    SessionId,
    InviteId,
    ComputerId,
    /// One permission or one question an agent asked.
    RequestId,
    /// One rule of a person, that lets a same act by without asking.
    RuleId,
    /// Chosen by a device for something its person does that is not a message, so that sending it twice does it once.
    ActionId,
    /// Chosen by whoever has the file, so that sending it twice does not keep two. One in its conversation.
    FileId,
);

/// A file of a conversation, as the server knows it: every word of this is the server's, never the sender's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FileRef {
    pub id: FileId,
    pub name: String,
    /// How many bytes it is.
    #[ts(type = "number")]
    pub bytes: u64,
    pub media: Media,
}

/// What the content of a file shows it to be, whatever its name says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Media {
    Png,
    Jpeg,
    Gif,
    Webp,
    Pdf,
    #[serde(other)]
    Other,
}

impl Media {
    /// A picture a screen can show and a model can see.
    #[must_use]
    pub fn is_picture(self) -> bool {
        matches!(self, Self::Png | Self::Jpeg | Self::Gif | Self::Webp)
    }

    #[must_use]
    pub fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
            Self::Webp => "image/webp",
            Self::Pdf => "application/pdf",
            Self::Other => "application/octet-stream",
        }
    }
}

/// The largest file, in bytes.
pub const LARGEST_FILE: u64 = 25 * 1024 * 1024;
/// The most files that leave with one message.
pub const MOST_FILES: usize = 10;
/// The largest part of a file sent at once, so that a slow line shows how far it got and goes on from there.
pub const FILE_PART: usize = 1024 * 1024;

/// What a part of a file sent to the server answers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Uploaded {
    /// How many bytes from the start the server holds: the next part begins there.
    pub held: u64,
    /// The file, once all of it is there.
    pub file: Option<FileRef>,
}

/// The scheme of the links that open the app: its identifier.
pub const APP_SCHEME: &str = "com.letsrebase.vera";

/// What a signed-in device is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum DeviceKind {
    Desktop,
    Phone,
    /// A program that is not the app, on a computer: `vera-line`.
    Program,
}

/// The system a device runs, as it says itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum System {
    Mac,
    Windows,
    Linux,
    Iphone,
    Android,
}

/// A device that is a program and not the app: the person is told of it where they work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ProgramDevice {
    pub id: SessionId,
    pub name: String,
}

/// One of the devices where a person is signed in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct DeviceSession {
    pub id: SessionId,
    pub name: String,
    pub kind: DeviceKind,
    /// Milliseconds since 1970, by the server's clock.
    #[ts(type = "number")]
    pub used_at: i64,
    #[ts(type = "number")]
    pub made_at: i64,
    /// The one that is asking.
    pub current: bool,
    /// A new device: until when passwords and connected accounts are closed to it. Milliseconds since 1970.
    #[ts(type = "number | null")]
    pub held_until: Option<i64>,
    /// Of one that is held: the system it says it runs.
    pub system: Option<System>,
    /// Of one that is held: whether it got in from the network that whoever asks is on now. Nothing when the server
    /// cannot tell.
    pub same_network: Option<bool>,
}

/// A computer that is still let in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LetIn {
    pub id: ComputerId,
    pub name: String,
}

/// What signing other devices out answers: the computers they had let in, which stay, for the person to decide about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SignedOut {
    pub computers: Vec<LetIn>,
}

/// What a person sees of their own account, from one of their devices.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Account {
    pub id: AccountId,
    pub name: String,
    pub email: String,
    pub passkeys: u32,
    /// Only the computer the server runs on lets this person in: there is no account to enter from elsewhere.
    pub local: bool,
    /// Recovery codes never used; nothing while none were ever made.
    pub codes_left: Option<u32>,
    /// When a recovery code was used, in the last week. Milliseconds since 1970.
    #[ts(type = "number | null")]
    pub code_used_at: Option<i64>,
    /// This device is new: until when passwords and connected accounts are closed to it. Milliseconds since 1970.
    #[ts(type = "number | null")]
    pub held_until: Option<i64>,
    /// While this device is held: whether another of the person's can say yes to it now.
    pub another: bool,
    /// New devices that wait for a yes, when this one may give it.
    pub waiting: Vec<DeviceSession>,
    /// When a fingerprint was last added from another device, if it was in the last week, in milliseconds since 1970.
    #[ts(type = "number | null")]
    pub finger_added_at: Option<i64>,
}

/// What the app sends to turn the code it got back from the browser into a session. `verifier` is the secret whose
/// SHA-256, in URL-safe base64, was in the address it opened: only the app that asked holds it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Exchange {
    pub code: String,
    pub verifier: String,
    pub name: String,
    pub kind: DeviceKind,
}

/// Who the person of an install of everything on one machine is, as the server says it on the owner's socket: nobody
/// before the first time they are let in.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Owner {
    pub name: Option<String>,
}

/// What the app sends on the owner's socket to be let in, with no account to make first. `name` is the person's, read
/// only the first time; `device` is how their list of devices calls this one.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EnterAsOwner {
    pub name: Option<String>,
    pub device: String,
    /// What the device is. A program never makes the account.
    pub kind: DeviceKind,
    /// Of the mails, `it` or `en`.
    pub language: String,
}

/// A new session, given once.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewSession {
    pub token: String,
    pub account: AccountId,
}

/// The ways a server offers to get in, asked before anybody is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct WaysIn {
    /// Six numbers by mail.
    pub mail: bool,
    /// The outside accounts, by what the provider is called, such as "Google".
    pub outside: Option<String>,
}

/// Asks for the six numbers. `challenge` is the SHA-256, in URL-safe base64, of the secret of the app that asks: only
/// it can type them.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AskNumbers {
    pub email: String,
    pub challenge: String,
    /// Of the mail, `it` or `en`.
    pub language: String,
}

/// What proves the mailbox of whoever enters.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Proof {
    /// The six numbers mailed to them.
    Numbers(String),
    /// The code the browser brought back from the outside provider.
    Outside(String),
}

/// Getting in with the mail or an outside account.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Enter {
    pub proof: Proof,
    /// The secret behind the challenge the numbers or the journey outside were asked with.
    pub verifier: String,
    /// Of a new person, asked only when nothing else says it.
    pub name: Option<String>,
    /// How the person's other devices will call this one.
    pub device: String,
    pub kind: DeviceKind,
    /// The system it runs, for the question to the devices of before.
    pub system: Option<System>,
    /// The invitation whose link opened the app.
    pub invite: Option<String>,
    /// What this device was given when it signed itself out.
    pub known: Option<String>,
    /// Of a new account's mails, `it` or `en`.
    pub language: String,
}

/// What getting in came to.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "is", rename_all = "snake_case")]
pub enum Entered {
    In {
        token: String,
        account: AccountId,
        /// The team whose invitation was taken on the way in.
        team: Option<String>,
        /// The invitation was left as it is: it is offered once this device may take it.
        waits: bool,
    },
    /// A new person: their name is asked.
    Name,
}

/// What whoever holds the link of an invitation is shown.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Invitation {
    pub email: String,
    /// The team, when it is to one.
    pub team: Option<String>,
    /// Who invited into the team.
    pub by: Option<String>,
}

/// An invitation taken by whoever is in already.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Joined {
    pub team: Option<String>,
}

/// The word a device keeps after signing itself out, to come back as it left.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Left {
    pub device: String,
}

/// Six numbers, or the code of a saved fingerprint, typed or brought back.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Code {
    pub code: String,
}

/// A fingerprint kept for an account, as the passkey it is.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Passkey {
    /// In URL-safe base64.
    pub id: String,
    /// Milliseconds since 1970.
    #[ts(type = "number")]
    pub made_at: i64,
    #[ts(type = "number | null")]
    pub used_at: Option<i64>,
}

/// Recovery codes, shown once.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Codes {
    pub codes: Vec<String>,
}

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
    #[serde(flatten, deserialize_with = "readable")]
    pub what: What,
}

/// What an older app cannot read, a new kind or a new value inside a known one, is [`What::Unknown`]: the event still
/// counts, and the message that carries it is not lost with all the others in it.
fn readable<'de, D: serde::Deserializer<'de>>(from: D) -> Result<What, D::Error> {
    let value = serde_json::Value::deserialize(from)?;
    Ok(What::deserialize(value).unwrap_or(What::Unknown))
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
        /// What was sent with the words.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileRef>,
    },
    /// An agent hands the person files it made.
    Gave { files: Vec<FileRef> },
    /// An agent starts to answer. Its pieces follow outside the list.
    Began { message: MessageId, author: Author },
    /// The answer is over, with its whole text.
    Ended {
        message: MessageId,
        text: String,
        how: Ending,
    },
    /// A message of a person waits for the agent to read it. With `later` it waits for the work in hand to be done
    /// first; said again without it, it enters the work now.
    Pending { message: MessageId, later: bool },
    /// A message for the people of the conversation: it was not written by the person the agent works for, and the
    /// agent does not receive it.
    Aside { message: MessageId },
    /// The agent has read it.
    Heard { message: MessageId },
    /// Its author asked to take it back, and the computer that has it has not said yet whether the agent read it.
    Removing { message: MessageId },
    /// Its author took it back before the agent read it.
    Removed { message: MessageId },
    /// The work was stopped, or could not go on, before the agent read it: it waits for its author, who sends it with
    /// `SendNow` or takes it back.
    Held { message: MessageId },
    /// The computer that had it was lost before it said whether the agent read it.
    Unread { message: MessageId },
    /// The agent started to use a tool.
    Step {
        step: String,
        tool: String,
        /// What the agent says it is doing.
        intent: Option<String>,
        /// The input, shortened when it is long. `Open` gives the whole.
        input: String,
        more: bool,
    },
    /// And stopped.
    Stepped {
        step: String,
        ok: bool,
        output: String,
        more: bool,
    },
    /// A helper began, or ended. Its progress meanwhile is in [`Now`].
    Helper {
        helper: String,
        kind: String,
        about: Option<String>,
        state: HelperState,
    },
    /// The agent waits for the person.
    Asked { request: RequestId, ask: Ask },
    /// It waits no more.
    Closed {
        request: RequestId,
        how: How,
        /// Nothing when nobody decided: it was withdrawn.
        by: Option<Where>,
    },
    /// What runs behind the work, all of it, when it changes.
    Behind { running: Vec<Running> },
    /// The person stopped the work.
    Stop { by: AccountId },
    /// In auto or yolo, one call was let through or asked about, before it ran.
    Judged {
        tool: String,
        /// The command, the path or the input of the call, shortened.
        input: String,
        asked: bool,
        grounds: Grounds,
        /// How long the look took.
        #[ts(type = "number")]
        ms: u64,
        /// The model that looked, when one did, and what it cost at list prices.
        model: Option<String>,
        #[ts(type = "number")]
        cost_micros: u64,
    },
    /// The person changed the mode of the conversation.
    Mode { mode: Mode, by: AccountId },
    /// The person said yes to the same act again and again: a rule for it is proposed, once for this request.
    Offered {
        request: RequestId,
        act: Act,
        folder: String,
        /// When the rule would end, in milliseconds since 1970.
        #[ts(type = "number")]
        until: i64,
    },
    /// Their answer to it.
    Ruled { request: RequestId, given: bool },
    /// A turn of the agent is over: why, and what it cost.
    Turn {
        ending: Ending,
        error: Option<String>,
        /// As `provider/model`.
        model: Option<String>,
        usage: Usage,
        paid: Option<Paid>,
    },
    /// Something the agent or its computer has to say, such as another model taking over.
    Notice { notice: Notice },
    /// The work changed files that something on the computer may run later: the person is to look at them.
    RunsLater { files: Vec<Later> },
    /// What the job changed is not what it was: this many files, and lines where they can be counted. The list
    /// itself is asked with `Review`.
    Changed {
        files: u32,
        added: u32,
        removed: u32,
    },
    /// Something this app is too old to understand. It still counts as an event, so that the list has no hole, and the
    /// app reads the conversation again once it is updated.
    #[serde(other)]
    Unknown,
}

impl What {
    /// Whether a runner may add it to a conversation. The rest the server writes itself, for what a person did.
    pub fn from_runner(&self) -> bool {
        matches!(
            self,
            Self::Began { .. }
                | Self::Ended { .. }
                | Self::Heard { .. }
                | Self::Removed { .. }
                | Self::Unread { .. }
                | Self::Step { .. }
                | Self::Stepped { .. }
                | Self::Helper { .. }
                | Self::Judged { .. }
                | Self::Behind { .. }
                | Self::Turn { .. }
                | Self::Notice { .. }
                | Self::RunsLater { .. }
                | Self::Changed { .. }
                | Self::Gave { .. }
        )
    }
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

/// A computer with no browser asks to be let in.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AskJoin {
    pub name: String,
    /// Its system, and what it lacks to wall commands in: shown to whoever lets it in.
    #[serde(default)]
    pub system: Option<String>,
    #[serde(default)]
    pub missing: Option<Missing>,
}

/// What it is told: the code its person types on a device already signed in, and the secret with which it comes back
/// for its session.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinStarted {
    pub code: String,
    pub secret: String,
    pub seconds: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinSecret {
    pub secret: String,
}

/// A folder of a computer that its person takes back.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Unshare {
    pub folder: String,
}

/// The code a person types, to see which computer shows it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinCode {
    pub code: String,
}

/// The computer that shows a code, for its person to see before letting it in.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct JoinAsking {
    /// What the person says yes to: this request and no other, also if its code were given again.
    pub request: Uuid,
    pub name: String,
    pub system: Option<String>,
    pub missing: Option<Missing>,
    /// The network address it asked from.
    pub address: String,
    /// Milliseconds since 1970, by the server's clock.
    #[ts(type = "number")]
    pub asked_at: i64,
}

/// Lets in the computer that was looked at.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Approve {
    pub request: Uuid,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Approved {
    pub name: String,
}

/// A new agent of the person's own.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewAgent {
    pub name: String,
    pub look: Look,
}

/// The agent that was made.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Made {
    pub id: AgentId,
}

/// What the program that keeps an install of everything running on this computer found wrong, for Oggi.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(default)]
#[ts(export)]
pub struct Upkeep {
    /// Today's copy of the database did not work.
    pub copy_failed: bool,
    /// The disk is nearly full.
    pub disk_low: bool,
}

/// What `vera-runner join --app` says to the app that runs it, a JSON line for each step, on its output. What went
/// wrong it says on its errors, in the person's language, and its exit code says which kind it was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "step", rename_all = "snake_case")]
pub enum Joining {
    /// The engine is being downloaded, in bytes.
    Downloading { done: u64, whole: Option<u64> },
    /// The code of the computer, which the app lets in once its person says yes.
    Code { code: String },
    /// Let in: the service is being set up.
    Connected { name: String },
    /// The service runs the computer from now on.
    Running,
}

/// How an agent looks from now on.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewLook {
    pub look: Look,
}

/// A page of the server to open in the browser, good once and for a few minutes.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Page {
    pub url: String,
}

/// An invitation to a space. The answer is the same whoever the address belongs to.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Invite {
    pub email: String,
    pub role: Role,
    /// Of the mail, `it` or `en`.
    pub language: String,
}

/// An invitation not yet taken.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingInvite {
    pub id: InviteId,
    pub email: String,
    pub role: Role,
    /// Milliseconds since 1970, by the server's clock.
    pub ends: i64,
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
    /// The agent that works in it, when one does.
    pub agent: Option<AgentId>,
    /// How much its agent does before it asks.
    #[serde(default)]
    pub mode: Mode,
    /// The person this is told to started it: its agent works for them, and they alone steer it.
    #[serde(default = "mine")]
    pub yours: bool,
    /// Who works in it, told to who did not start it: their team may not have that agent.
    #[serde(default)]
    pub worker: Option<Box<work::Agent>>,
    /// It is the continuous chat of its author with its agent, of which there is one. The others are jobs.
    #[serde(default)]
    pub chat: bool,
    /// The conversation it was started from, told only to who reads that one too.
    #[serde(default)]
    pub origin: Option<ConversationId>,
    /// The folder chosen for the job, told only to who started it: a path of their disk.
    #[serde(default)]
    pub folder: Option<JobFolder>,
    /// Work that ended in it and that no device of this person has shown yet.
    #[serde(default)]
    pub unseen: Option<Unseen>,
    /// The job stopped at the limit of a plan and goes on by itself at this time, in milliseconds since 1970. Told to
    /// who started it alone: it is about their accounts.
    #[serde(default)]
    #[ts(type = "number | null")]
    pub resumes_at: Option<i64>,
    /// Its person said this one may go on with what is paid by use, and can take that back. Told to them alone.
    #[serde(default)]
    pub paying: bool,
}

fn mine() -> bool {
    true
}

/// An end of work to put in front of a person.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Unseen {
    pub ending: Ending,
    /// The number of the event it ended with: a later one is another end.
    #[ts(type = "number")]
    pub n: i64,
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
        #[serde(default)]
        agent: Option<AgentId>,
        /// The chat of the person with the agent: its id is worked out from the two, so that every device starts the
        /// same one. It is private and has no title.
        #[serde(default)]
        chat: bool,
        /// The conversation this one is started from.
        #[serde(default)]
        origin: Option<ConversationId>,
        /// The folder a job works in, on the computer that is to run it.
        #[serde(default)]
        folder: Option<JobFolder>,
    },
    /// Words of the person. To an agent at work they correct the work at once.
    Say {
        conversation: ConversationId,
        message: MessageId,
        text: String,
        /// Files that leave with the words, sent to the server before them, in order.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileId>,
    },
    /// Words that wait until the work in hand is done.
    Queue {
        conversation: ConversationId,
        message: MessageId,
        text: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        files: Vec<FileId>,
    },
    /// A queued message of theirs enters the work now.
    SendNow {
        conversation: ConversationId,
        action: ActionId,
        message: MessageId,
    },
    /// A message of theirs that the agent has not read is not to be read.
    TakeBack {
        conversation: ConversationId,
        action: ActionId,
        message: MessageId,
    },
    /// Stops the work at once and keeps what was done. Messages that waited their turn are held.
    Stop {
        conversation: ConversationId,
        action: ActionId,
        /// The number of the last event the device held when the person pressed: a turn that ended after it was the
        /// work meant, and nothing that came later is stopped.
        #[ts(type = "number")]
        after: i64,
    },
    /// Yes or no to the call of one permission, once.
    Decide {
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        decision: Decision,
    },
    /// The answers to a question.
    Answer {
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        answers: Vec<Reply>,
    },
    /// Leaves a question without an answer.
    Dismiss {
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
    },
    /// Stops one thing that runs behind.
    StopRunning {
        conversation: ConversationId,
        action: ActionId,
        running: String,
    },
    /// Yes to the folder the agent proposed in this request: the work of the conversation goes on there. A no is
    /// `Decide` with `deny`. Only the author of the conversation.
    WorkIn {
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        folder: JobFolder,
    },
    /// The answer to a rule proposed in `Offered`. Only the author of the conversation.
    AnswerOffer {
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        given: bool,
    },
    /// Changes the mode of a conversation, from the next call of its agent. Only its author.
    SetMode {
        conversation: ConversationId,
        action: ActionId,
        mode: Mode,
        /// The number of the last event the device held when the person chose, as in `Stop`: a mode that lets more by
        /// is not set over a change of mode they had not seen.
        #[ts(type = "number")]
        after: i64,
    },
    /// The folder the agent of a conversation works in from its next words, on the computer that has the
    /// conversation, or none: the usual one of that computer then. Only its author.
    SetFolder {
        conversation: ConversationId,
        action: ActionId,
        folder: Option<JobFolder>,
    },
    /// The whole input and output of a step.
    Open {
        conversation: ConversationId,
        step: String,
    },
    /// What the job of a conversation changed. Only its author.
    Review { conversation: ConversationId },
    /// The difference of one file of it. `whole` with the lines that did not change.
    ReviewFile {
        conversation: ConversationId,
        path: String,
        whole: bool,
        /// Of what no commit holds.
        unsaved: bool,
    },
    /// Brings the commits of the job into the branch checked out in the person's project. Only its author.
    Merge {
        conversation: ConversationId,
        action: ActionId,
        /// The commit and the branch the person looked at.
        commit: String,
        into: String,
    },
    /// This device has shown the conversation up to event `n`: work that ended by then is news no longer, on any
    /// device of the person.
    Seen {
        conversation: ConversationId,
        action: ActionId,
        #[ts(type = "number")]
        n: i64,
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
    Refused {
        asked: Asked,
        #[serde(deserialize_with = "refusal")]
        why: Refusal,
    },
    /// The server has the action. What it changed comes as events.
    Done {
        conversation: ConversationId,
        action: ActionId,
    },
    /// The answer to `Open`. Both are nothing for a step that is not there or may not be seen.
    Detail {
        conversation: ConversationId,
        step: String,
        input: Option<String>,
        output: Option<String>,
    },
    /// The answer to `Review`. Nothing when nothing was ever said of it.
    Review {
        conversation: ConversationId,
        review: Option<Box<Review>>,
        /// When the computer said it. Milliseconds since 1970.
        #[ts(type = "number | null")]
        at: Option<i64>,
    },
    /// The answer to `ReviewFile`. Nothing when it cannot be had now: the computer is off, or the file is not of
    /// the changes.
    ReviewFile {
        conversation: ConversationId,
        path: String,
        whole: bool,
        unsaved: bool,
        file: Option<Box<FileDiff>>,
    },
    /// What is happening now in a conversation with an agent.
    Now {
        conversation: ConversationId,
        now: Now,
    },
    /// The agents the person can give work to and their computers, all of them, whenever they change.
    Team {
        agents: Vec<Agent>,
        computers: Vec<Computer>,
        /// The programs that are signed in as the person.
        #[serde(default)]
        programs: Vec<ProgramDevice>,
    },
    /// A device of the person is new and waits for a yes, or no longer does: what is said of the account is read
    /// again.
    Devices,
    /// Something this app is too old to understand. It is ignored.
    #[serde(other)]
    Unknown,
}

/// A reason an older app does not know is a no.
fn refusal<'de, D: serde::Deserializer<'de>>(from: D) -> Result<Refusal, D::Error> {
    let value = serde_json::Value::deserialize(from)?;
    Ok(Refusal::deserialize(value).unwrap_or(Refusal::NotAllowed))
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
    Action {
        conversation: ConversationId,
        action: ActionId,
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
    /// The account keeps as many bytes of files as it may.
    NoRoom,
    /// Not now: the server is busy, or this device asks too much. What was refused can be sent again.
    Later,
    /// The request was answered already: its `Closed` event says from where.
    Answered,
    /// This device is new: it reads, and does not put agents to work until a device from before says yes.
    Held,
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
                files: Vec::new(),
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
        // A new value inside a kind it knows: that event it cannot read, and it reads the rest of the message.
        let conversation = ConversationId::new();
        let helper = MessageId::new();
        let events = serde_json::json!({ "is": "events", "conversation": conversation, "draft": null, "more": false,
        "events": [
            { "n": 1, "at": 1, "what": "helper", "helper": "a", "kind": "task", "about": null, "state": "asleep" },
            { "n": 2, "at": 2, "what": "heard", "message": helper },
        ] });
        let ToDevice::Events { events, .. } = serde_json::from_value(events).unwrap() else {
            panic!("not events");
        };
        let read: Vec<What> = events.into_iter().map(|e| e.what).collect();
        assert_eq!(read, [What::Unknown, What::Heard { message: helper }]);
        let refused =
            serde_json::json!({ "is": "refused", "asked": { "kind": "hello" }, "why": "moon" });
        assert_eq!(
            serde_json::from_value::<ToDevice>(refused).unwrap(),
            ToDevice::Refused {
                asked: Asked::Hello,
                why: Refusal::NotAllowed
            }
        );
        let agent = serde_json::json!({ "id": AgentId::new(), "name": "Elia", "space": null,
            "look": { "colour": "ultraviolet", "shape": "circle", "eyes": "two" } });
        let agent = serde_json::from_value::<Agent>(agent).unwrap();
        assert_eq!(agent.look, Look::of(agent.id));
        // The same id, the same face; ids that end differently, different ones.
        let [first, second] = [1, 2].map(|last| Look::of(AgentId(Uuid::from_u128(last))));
        assert_ne!(first, second);
    }
}
