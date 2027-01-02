//! An agent, the computer it runs on, and what it does while it works: the parts of a conversation that are not words.

use crate::{AccountId, AgentId, ComputerId, RuleId, SpaceId};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// An agent the person can give work to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Agent {
    pub id: AgentId,
    pub name: String,
    pub look: Look,
    /// The space it belongs to. Nothing when it is the person's own.
    pub space: Option<SpaceId>,
}

/// A look this program cannot draw, of an older one or of a newer one, is the one of an agent nobody chose for.
impl<'de> Deserialize<'de> for Agent {
    fn deserialize<D: serde::Deserializer<'de>>(from: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Sent {
            id: AgentId,
            name: String,
            look: serde_json::Value,
            space: Option<SpaceId>,
        }
        let sent = Sent::deserialize(from)?;
        Ok(Self {
            id: sent.id,
            name: sent.name,
            look: Look::deserialize(sent.look).unwrap_or_else(|_| Look::of(sent.id)),
            space: sent.space,
        })
    }
}

/// What a person chose for an agent, as `Face` draws it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Look {
    pub colour: Colour,
    #[serde(flatten)]
    #[ts(flatten)]
    pub figure: Figure,
}

impl Look {
    /// The look of an agent nobody chose one for: from its id, so that it is the same everywhere and two of a team
    /// rarely look alike. An id made later differs in its last bytes, which are random.
    #[must_use]
    pub fn of(id: AgentId) -> Self {
        let bytes = id.0.as_bytes();
        Self {
            colour: Colour::ALL[usize::from(bytes[14]) % Colour::ALL.len()],
            figure: Figure::Character(
                Character::ALL[usize::from(bytes[15]) % Character::ALL.len()],
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Colour {
    Yellow,
    Blue,
    Coral,
    Green,
    Pink,
    Cyan,
    Sand,
    Olive,
}

impl Colour {
    const ALL: [Self; 8] = [
        Self::Yellow,
        Self::Blue,
        Self::Coral,
        Self::Green,
        Self::Pink,
        Self::Cyan,
        Self::Sand,
        Self::Olive,
    ];
}

/// The drawings of the faces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Character {
    Pebble,
    Drop,
    Yarn,
    Crystal,
    Lantern,
    Cloud,
    Shell,
    Urchin,
    Jar,
    Flame,
    Boat,
    Magnet,
    Owl,
    Puffer,
    Moth,
    Axolotl,
}

impl Character {
    const ALL: [Self; 16] = [
        Self::Pebble,
        Self::Drop,
        Self::Yarn,
        Self::Crystal,
        Self::Lantern,
        Self::Cloud,
        Self::Shell,
        Self::Urchin,
        Self::Jar,
        Self::Flame,
        Self::Boat,
        Self::Magnet,
        Self::Owl,
        Self::Puffer,
        Self::Moth,
        Self::Axolotl,
    ];
}

/// A character, an abstract mark like a letter, or a picture of the person's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Figure {
    Character(Character),
    Mark(String),
    Picture(String),
}

/// Why what runs on a computer is not walled in. Each command and each write is then asked first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "missing", rename_all = "snake_case")]
#[ts(export)]
pub enum Missing {
    /// Linux.
    Bubblewrap,
    /// The system did not let the wall be made.
    Refused {
        why: String,
    },
    /// Commands are not walled in on this system yet.
    System {
        system: String,
    },
    Off,
    /// A job in a folder as it is: a new git folder there is moved aside after it appears and not refused.
    NewGitFolders,
    #[serde(other)]
    Unknown,
}

/// Something in the folder of a job that the person, their editor or their tools may run later.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Later {
    /// As it is, or was, in the folder of the job or in the repository.
    pub path: String,
    /// When it was made or last changed, in seconds since 1970.
    #[ts(type = "number")]
    pub at: u64,
    /// The name it has now beside where it was, when the runner moved it out of git's sight.
    pub aside: Option<String>,
}

/// A place a job connected to, and the bytes that went each way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Traffic {
    pub host: String,
    pub port: u16,
    #[ts(type = "number")]
    pub sent: u64,
    #[ts(type = "number")]
    pub received: u64,
}

/// A place in the folder of a job that the runner could not check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Unchecked {
    pub path: String,
    pub why: Why,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "why", content = "error", rename_all = "snake_case")]
#[ts(export)]
pub enum Why {
    /// Another folder is at the path of the job's: nothing in it was touched.
    Replaced,
    TooDeep,
    /// The system refused, in its words.
    Failed(String),
}

/// The version of the runner a server wants its computers to have, and where its releases are.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Update {
    /// `0.2.0`: the release tagged `app-v0.2.0`.
    pub version: String,
    /// The address the releases are downloaded from: the files of one are at `<from>/app-v<version>/`.
    pub from: String,
}

/// The folder a job works in: one its computer shares.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct JobFolder {
    pub computer: ComputerId,
    pub path: String,
}

/// The computer an app runs on, as its own runner says it: asked on the computer and never through the server.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct LocalComputer {
    /// Nothing until the server first welcomed it.
    pub id: Option<ComputerId>,
    pub folders: Vec<SharedFolder>,
}

/// What the person is told of a folder before they share it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FolderLook {
    /// With no link on the way to it.
    pub path: String,
    pub repository: bool,
    /// The git project it is a part of, which a job there works on a copy of, whole and with its history.
    pub project: Option<String>,
    /// The folder already shared that holds it.
    pub inside: Option<String>,
    /// Keys or files of passwords are in it, which jobs would read.
    pub keys: bool,
    /// Programs its person runs are in it, which jobs could change.
    pub programs: bool,
    /// It is on a disk of the network.
    pub network: bool,
}

/// A computer of the person that runs agents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Computer {
    pub id: ComputerId,
    pub name: String,
    pub on: bool,
    /// Not on, yet heard from just now: it lacks something it runs jobs with, and says what in `machine`.
    #[serde(default)]
    pub waiting: bool,
    /// Since when it has been on, or off. Milliseconds since 1970.
    #[ts(type = "number")]
    pub since: i64,
    /// The protection this computer said it lacks when it last connected.
    pub missing: Option<Missing>,
    /// What it last said of itself. Nothing until it has.
    // Boxed: most of what carries a computer carries none.
    pub machine: Option<Box<Machine>>,
}

/// What a computer says of itself, for the page that shows it: when it connects and when something of it changes.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Machine {
    /// Of the runner.
    pub version: String,
    /// The system and its version, as it names itself.
    pub system: String,
    /// Nothing when the system does not tell, as a server does not.
    pub power: Option<Power>,
    /// After how many minutes of nothing to do it goes to sleep. Nothing when it never does or the system does not tell.
    pub sleeps_after: Option<u32>,
    /// Bytes free on the disk the runner keeps its things on.
    #[ts(type = "number | null")]
    pub free: Option<u64>,
    /// The folders its jobs may use, as its person chose them on the computer.
    pub folders: Vec<SharedFolder>,
    /// The version the runner tried to move to and came back from, until one is taken.
    pub update_failed: Option<String>,
    /// Why the computer cannot run agents yet, as a file or a folder that is not there, or its omp that could not be
    /// brought: it waits, and goes on trying.
    pub engine_missing: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Power {
    pub battery: bool,
    /// Of the battery, when the system says it.
    pub percent: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SharedFolder {
    pub path: String,
    /// Jobs work here, and write. The others they only read.
    pub work: bool,
    /// The computer's own work folder, which is not taken back.
    #[serde(default)]
    pub usual: bool,
    /// It is a git project: a job works on a copy of it, which comes back as commits. In any other it writes directly.
    #[serde(default)]
    pub repository: bool,
    /// It is not there as it was chosen: jobs do not see it.
    pub missing: bool,
    /// Why it is there and jobs are not given it, when they are not.
    #[serde(default)]
    pub not_shared: Option<NotShared>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum NotShared {
    /// Something in it a program listens on: a socket or a pipe.
    Socket,
    /// The rules of what can be given refuse it now.
    Rules,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum HelperState {
    Working,
    Done,
    Failed,
    Stopped,
}

/// A command or a helper that goes on behind the work.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Running {
    pub id: String,
    /// `bash` for a command, `task` for a helper.
    pub kind: String,
    pub label: String,
    /// Milliseconds since 1970.
    #[ts(type = "number")]
    pub since: i64,
    /// The agent goes on when it ends. A command left behind wakes nobody.
    pub wakes: bool,
}

/// What the agent or its computer has to say, as a kind that each app words in the person's language. The `why` of one
/// is the error as the program gave it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "notice", rename_all = "snake_case")]
#[ts(export)]
pub enum Notice {
    /// The work was cut off `tries` times in a row with nothing new, and was left there.
    GaveUp { tries: u32 },
    /// The work that was cut off could not be taken up again.
    NotResumed { why: String },
    /// Words could not be given to the agent after `tries` tries. They are held.
    NotDelivered { tries: u32, why: String },
    /// Something the person asked, or the runner does for them, could not be done.
    Failed { why: String },
    /// Something the computer said could not be kept: the conversation lacks it.
    Skipped,
    /// The model did not answer and is tried again.
    Retrying { why: String },
    /// Another model answers instead. The computer says the two as omp names them, and the server words them as their
    /// names, says why and whether the one that goes on is paid by use.
    FellBack {
        #[serde(default)]
        from: String,
        to: String,
        #[serde(default)]
        why: Option<Fault>,
        #[serde(default)]
        paid: bool,
    },
    /// The first choice answers again.
    Back { to: String },
    /// Words of the program that runs the agent.
    Said { error: bool, text: String },
    /// Something the agent's program said or sent was too large and was left out.
    TooLarge,
    /// Where the job connected since this was last said, the ones it sent most to first: a long list is several of
    /// these. Where nothing went, it only tried. Never what was sent.
    Connected { to: Vec<Traffic> },
    /// The job tried to reach more places than are kept: what is over is refused.
    TooManyPlaces { to: String },
    /// More files that may run later changed than are listed.
    MoreRunsLater { more: u32 },
    /// Too much already waits for the person to answer: this connection was refused without asking.
    /// `again` when it is that this was asked too often in this turn, and nothing may be waiting.
    TooManyAsks { to: String, again: bool },
    /// The commits of the job are on a branch of the person's repository, up to this one.
    Committed { branch: String, commit: String },
    /// The person had the commits of the job brought into their project.
    Merged { branch: String, into: String },
    /// They were not: the project is as it was.
    NotMerged { why: crate::NotMerged },
    /// The branch of the job was pushed, with a pull request where one could be opened.
    Published { url: Option<String>, branch: String },
    /// Part of the folder of the job could not be moved or looked at: the job is stopped, and the person is to look
    /// there before using git in it.
    Unchecked { places: Vec<Unchecked> },
    /// The folder chosen for the job is not one the computer shares: nothing was done in it, or anywhere else.
    NotShared { folder: String },
    /// The job asks for tools Vera does not give yet: it works without them.
    ToolsMissing { tools: Vec<String> },
    /// The job was stopped: a tool wrote somewhere else than its call was taken to mean.
    JobStopped { tool: String, wrote: String },
    /// The person has no model account connected: their words wait until they connect one.
    NoAccount,
    /// The conversation is a team's and the team cannot pay yet: the words wait until their author says their own
    /// plan may serve the team's conversations (`POST /api/spaces/{space}/plan`, taken back with `DELETE`). Asked once
    /// for each team, and again after it is taken back or they leave the team.
    AskPlan { space: SpaceId },
    /// No account of theirs can answer in place of one that cannot: with none,
    /// the words wait or the work stops there.
    Account {
        provider: String,
        fault: Fault,
        /// An account of theirs paid by use could go on, and does not because they have not said it may.
        #[serde(default)]
        paid_off: bool,
        /// The provider as people call it.
        #[serde(default)]
        name: String,
        /// Which account, when they have more than one of the provider.
        #[serde(default)]
        account: Option<String>,
        /// The account is paid by use, and not by a plan.
        #[serde(default)]
        by_use: bool,
    },
    /// The job went on by itself `tries` times and stopped at the limit each time: it waits for its person now.
    StillLimited { tries: u32 },
    /// The work starts on a model paid by use, since no plan can do it and the person said it may.
    PaidNow { to: String },
    /// The disk of the computer is full: what was to be done could not be written, and waits.
    DiskFull,
    /// Something this app is too old to understand.
    #[serde(other)]
    Unknown,
}

/// Why an account cannot answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "is", rename_all = "snake_case")]
#[ts(export)]
pub enum Fault {
    /// Its sign-in ended or its key is refused: the person connects it again in Models and accounts.
    Ended,
    /// The limit of its plan is reached until then, in milliseconds since 1970 where the provider said.
    Limited {
        #[ts(type = "number | null")]
        back_at: Option<i64>,
    },
    /// The person removed it.
    Removed,
    /// Whoever runs the server switched its provider off.
    Off,
    /// The provider or the account service did not answer.
    Unreachable,
    /// The account has this model no more.
    Gone,
}

/// How much the agent of a conversation does before it asks its person.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Mode {
    /// It decides by itself what to allow, and asks in doubt.
    #[default]
    Auto,
    /// Only a message, a payment or a publication is asked.
    Yolo,
    /// Every command is asked, and every write where the job asks for it.
    Ask,
}

/// The mode of a conversation. As a person's defaults, what new conversations take.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Permissions {
    pub mode: Mode,
}

/// What leaves the person's hands and is always asked in auto, also when they asked for it: they see what goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Leaving {
    Message,
    Payment,
    Publication,
}

/// Why a call went on, or why the person is asked about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "by", rename_all = "snake_case")]
#[ts(export)]
pub enum Grounds {
    /// Reading or editing in the folder of the job.
    Folder,
    /// A command that only looks or changes files of the folder, known so by a rule.
    Harmless,
    /// A message, a payment or a publication.
    Leaves { kind: Leaving },
    /// A branch of the job is pushed to a remote of the project, and a pull request opened there.
    Publishes(Box<Publication>),
    /// The model that looked at it, with its reason in a few words.
    Model { why: String },
    /// No model could be reached, and the rules do not know the call.
    NoModel,
    /// The model did not answer in time.
    Slow,
    /// What the model answered could not be read.
    Broken,
    /// The call, or what it may run, is too long to be looked at whole.
    TooLong,
    /// It changes a file with no repository behind it, and a copy of it cannot be kept first.
    Unkept,
    /// The person said no to this very call before.
    SaidNo,
    /// The person's own settings ask for it.
    YourRule,
    /// Yolo: it sends nothing out of the person's hands, so far as can be told.
    Yolo,
    /// A rule of the person's covers it: the same act they said yes to.
    Rule { rule: RuleId },
}

/// One act, exactly, as a rule covers it: a command that only looks the same is another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "act", rename_all = "snake_case")]
#[ts(export)]
pub enum Act {
    /// This command line, written so.
    Command { line: String },
    /// Any change to this file, named from the folder of the work.
    Change { file: String },
}

/// What a yes to a call could be repeated for, as the computer that asks says it. Only what a rule may cover has one:
/// nothing that pays, writes to others, publishes or reaches out of the folder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Same {
    pub act: Act,
    /// The folder of the work, on the computer that asks.
    pub folder: String,
    /// Tells this act from every other: two that have the same are the same act.
    pub key: String,
    /// What the code of the folder holds, for a command: a rule passes while it is what was last said yes to.
    pub seen: String,
}

/// How long a rule lasts from the yes that gave it.
pub const RULE_DAYS: u32 = 30;
/// How many yeses to the same act before a rule is proposed.
pub const YESES: u32 = 3;

/// A rule of the person, as their settings list it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Rule {
    pub id: RuleId,
    pub act: Act,
    pub folder: String,
    /// The name of the computer it holds on.
    pub computer: String,
    /// The name of the agent it lets by.
    pub agent: String,
    /// When it ends, in milliseconds since 1970.
    #[ts(type = "number")]
    pub until: i64,
    /// How many times it let a call by.
    #[ts(type = "number")]
    pub used: u64,
}

/// What publishing the work of a job does, as the person is asked about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Publication {
    /// Where git sends it, without what signs in.
    pub address: String,
    pub branch: String,
    /// The repository on GitHub the pull request is opened on; none when the person opens it there.
    pub repository: Option<String>,
    /// The job's commits go as one.
    pub squashed: bool,
    /// What was pushed there before is replaced.
    pub replaces: bool,
    /// The messages of the commits that go: the list does not show them.
    pub messages: Vec<String>,
}

/// How long a yes to a connection near the computer lasts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Lasts {
    /// Until the turn ends: others write in the conversation.
    Turn,
    /// While the job's process runs, on the network the computer is on now.
    Running,
}

/// What the agent waits for the person about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum Ask {
    /// A yes or a no to one call.
    Permission {
        /// The step it is about, whose whole input can be opened.
        step: Option<String>,
        /// What the computer calls it: a title, which may leave out anything.
        call: String,
        /// The input as the tool will get it, as JSON, made safe to read: characters that would hide text or change
        /// its order are written `\uXXXX`. A yes covers this call, not the state of the files it touches.
        input: String,
        /// The paths and addresses outside the job that the call would reach, when that is why it is asked. Then
        /// `call` names the tool, and a yes is for this call alone unless `lasts` says longer.
        #[serde(default)]
        reaches: Vec<String>,
        /// How long a yes opens what is reached, when it is a connection and not one call.
        #[serde(default)]
        lasts: Option<Lasts>,
        /// Part of the input is not in `input`: a yes is taken only after the person has opened the step and been
        /// given the whole, whose SHA-256 this is, in hexadecimal. Empty when nothing holds the whole.
        cut: Option<String>,
        /// Why auto asks, when it is auto that asks.
        #[serde(default)]
        why: Option<Grounds>,
        /// What a yes could be repeated for, when a rule may cover it.
        #[serde(default)]
        same: Option<Box<Same>>,
    },
    Question {
        questions: Vec<Query>,
    },
    /// The agent proposes the folder the work needs: a yes takes the work there, a no goes on without it. Nothing
    /// is chosen before the answer.
    Folder {
        /// The name the folder goes by.
        name: String,
        /// Where it is on the computer. Nothing when the computer does not share it: the person shares it first.
        path: Option<String>,
        /// The work would be on a copy of its git project, which comes back as commits. Otherwise it writes there.
        copy: bool,
    },
    /// Something this app is too old to understand.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Query {
    pub id: String,
    pub text: String,
    pub header: Option<String>,
    pub options: Vec<Choice>,
    /// More than one option may be chosen.
    pub multi: bool,
    /// The place of the option the agent suggests.
    pub recommended: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Choice {
    pub label: String,
    pub description: Option<String>,
}

/// The answer to one [`Query`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Reply {
    pub id: String,
    /// Labels of the options chosen.
    pub chosen: Vec<String>,
    /// Words of the person's own.
    pub other: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Decision {
    /// For this one call: what lets more go by is the mode of the conversation.
    Allow,
    Deny,
}

/// How a request ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[ts(export)]
pub enum How {
    Decided {
        decision: Decision,
    },
    Answered {
        answers: Vec<Reply>,
    },
    /// Left without an answer by the person.
    Dismissed,
    /// Nothing waits for it any more: the work was stopped, or the call it was about changed.
    Withdrawn,
    #[serde(other)]
    Unknown,
}

/// From where the person did something.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Where {
    pub account: AccountId,
    /// The name of the device, as the person's list of devices shows it.
    pub device: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Usage {
    #[ts(type = "number")]
    pub input: u64,
    #[ts(type = "number")]
    pub output: u64,
    #[ts(type = "number")]
    pub cache_read: u64,
    #[ts(type = "number")]
    pub cache_write: u64,
    /// Tokens of the helpers. omp does not say how they split.
    #[ts(type = "number")]
    pub helpers: u64,
    /// At list prices, helpers included, in millionths of a dollar.
    #[ts(type = "number")]
    pub cost_micros: u64,
    /// Premium requests, in hundredths.
    #[ts(type = "number")]
    pub premium_hundredths: u64,
}

/// How the model was paid for. Only a key counts towards a limit in money.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Paid {
    /// An account the person signed in with, as with a subscription.
    Account,
    /// A key, paid by use.
    Key,
}

/// What is happening now in a conversation with an agent. It changes often and is not part of the list of events: each
/// one takes the place of the one before.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Now {
    /// The computer the conversation was given to. Nothing when none of the person's has it. Words said while it is
    /// off wait for it.
    pub computer: Option<Computer>,
    /// Why there is no computer, told only to the person the agent works for. Nothing when there is one, and when one
    /// of theirs is given it with the next words.
    #[serde(default)]
    pub without: Option<Without>,
    #[serde(flatten)]
    #[ts(flatten)]
    pub progress: Progress,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Without {
    /// The person has no computer connected yet.
    NoneYet,
    /// The one that had it was removed.
    Removed,
    /// The agent is limited in this space: no computer is given its work there.
    Limited,
}

/// The part of [`Now`] that the runner says.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Progress {
    pub working: bool,
    /// The tool in use.
    pub doing: Option<Doing>,
    pub helpers: Vec<HelperNow>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Doing {
    pub tool: String,
    /// What the agent says it is doing.
    pub intent: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct HelperNow {
    pub helper: String,
    /// Tools it has used so far.
    #[ts(type = "number")]
    pub steps: u64,
    /// The tool it is using now.
    pub doing: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_look_is_written_as_the_face_takes_it() {
        let look = Look {
            colour: Colour::Coral,
            figure: Figure::Character(Character::Owl),
        };
        let json = serde_json::to_value(&look).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "colour": "coral", "character": "owl" })
        );
        assert_eq!(serde_json::from_value::<Look>(json).unwrap(), look);
    }
}
