//! What a session says, and what it is answered, in our own words: no type of omp leaves this crate.

use serde::{Deserialize, Serialize};
use serde_json::Value;
pub use vera_protocol::{Ending, Grounds, Later, Notice, Same, Traffic, Unchecked, Why};

/// Something that happened in a session, in the order it did.
#[derive(Debug, Clone, PartialEq)]
pub enum Event {
    /// Words of the person entered the conversation: it has them now, and they need not be sent again.
    Heard(String),
    /// A turn began.
    Working,
    /// More of the answer that is being written.
    Text(String),
    /// One message of the agent, whole: it takes the place of the pieces since the one before.
    Said(String),
    /// The agent started to use a tool.
    Step(Step),
    /// And stopped.
    Stepped {
        id: String,
        ok: bool,
        output: String,
    },
    Helper(Helper),
    /// The agent waits for a yes or a no.
    Permission(Permission),
    /// The agent waits for an answer.
    Question(Question),
    /// The agent proposes a folder for the work: answered with [`crate::Session::proposed`].
    Propose(Proposal),
    /// A tool wants to reach outside what the job was given. Answered as a permission is, and for this call only.
    Outside(Outside),
    /// A call that has not run yet waits to be decided: answered with [`crate::Session::pass`].
    Gate(Gate),
    /// A call was let through or asked about by whoever decides for the person.
    Judged(Judged),
    /// A call that publishes the work was allowed and waits to be done: answered with
    /// [`crate::Session::tell_asked`].
    Publish {
        id: String,
        title: String,
        body: String,
    },
    /// What the job changed, once a turn is over: the list, never the content of a file.
    Review(Box<vera_protocol::Review>),
    /// The work was sent to the remote of the project, with a pull request where one could be opened.
    Published {
        branch: String,
        url: Option<String>,
    },
    /// Part of the folder of the job could not be moved or looked at: the job is stopped, and the person is to look
    /// there before using git in it.
    Unchecked(Vec<Unchecked>),
    /// Where the job connected since this was last said, and how much went each way.
    Connected(Vec<Traffic>),
    /// Nothing waits for the permission or the answer of this id any more.
    Withdrawn(String),
    /// The messages not read yet: the ones that enter the work, and the ones that wait their turn.
    Waiting {
        steering: Vec<String>,
        queued: Vec<String>,
    },
    /// What still runs when a turn is over.
    Behind(Vec<Running>),
    Notice(Notice),
    /// What the job has done that the person has to know before taking it. It comes before the end of the turn.
    Returned(Returned),
    /// The turn is over, and nothing will start it again by itself.
    Settled(Turn),
    /// The process is gone. `None` when it was asked to.
    Closed(Option<String>),
    /// The agent hands the person a file: answered with [`crate::Session::given`].
    Give(Give),
    /// The file of a [`Give`], read by whoever runs the session, on its way to the person.
    Handing(Handing),
}

/// A file the agent says it made for the person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Give {
    pub id: String,
    /// An absolute path, as the session names it.
    pub path: String,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Handing {
    /// The [`Give`] it answers.
    pub id: String,
    pub name: String,
    pub content: std::sync::Arc<Vec<u8>>,
}

/// Never the content: an event is written in logs as it is.
impl std::fmt::Debug for Handing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Handing")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("bytes", &self.content.len())
            .finish()
    }
}

/// What became of a file the agent handed over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Handed {
    Given,
    /// There is no such file, or it is not a file.
    NotAFile,
    /// It is not one of the job's own: outside its folder, or reached through a link.
    Outside,
    TooLarge,
    /// It did not reach the server.
    NotSent,
}

impl Handed {
    pub(crate) fn word(self) -> &'static str {
        match self {
            Self::Given => "given",
            Self::NotAFile => "not_a_file",
            Self::Outside => "outside",
            Self::TooLarge => "too_large",
            Self::NotSent => "not_sent",
        }
    }
}

/// How words reach a session.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Delivery {
    Say,
    Steer,
    Queue,
}

/// A picture that goes with words, by the path the session reads it at.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Picture {
    pub path: std::path::PathBuf,
    #[serde(rename = "mimeType")]
    pub mime: &'static str,
}

/// What a turn left for the person to look at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Returned {
    /// The branch of their repository that now holds the commits of the job, and the last of them: none for a job in
    /// place.
    pub branch: Option<String>,
    pub commit: Option<String>,
    /// What the job changed that the person, their editor or their tools may run later: to look at before the work is
    /// accepted. Every git folder that appeared in a folder worked in place is here, also once it was moved aside.
    pub run_later: Vec<Later>,
    /// How many more there are than are listed: a job can make as many as it likes.
    pub more: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Gate {
    pub id: String,
    pub facts: Facts,
}

/// A call as the extension in the session describes it, before it runs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Facts {
    /// omp's id of the call.
    pub call: String,
    pub tool: String,
    pub input: Value,
    /// Made by a helper of the agent.
    #[serde(default)]
    pub helper: bool,
    /// The person's settings ask for this tool.
    #[serde(default)]
    pub ruled: bool,
    /// Where a write goes, links followed.
    #[serde(default)]
    pub writes: Vec<String>,
    /// The paths and addresses of the call outside the folder of the job.
    #[serde(default)]
    pub outside: Vec<String>,
    /// What of `outside` is asked of a person where every call is asked, since no wall holds it.
    #[serde(default)]
    pub away: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Judged {
    pub tool: String,
    /// The command, the path or the input of the call.
    pub input: String,
    pub asked: bool,
    pub grounds: Grounds,
    pub ms: u64,
    pub model: Option<String>,
    pub cost_micros: u64,
}

/// What a tool wants to reach outside the folder and the addresses of its job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Outside {
    pub id: String,
    pub tool: String,
    /// Paths and addresses, as the tool was given them.
    pub reaches: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Step {
    pub id: String,
    pub tool: String,
    /// What the agent says it is doing.
    pub intent: Option<String>,
    pub input: Value,
}

/// A part of the work that another worker does beside the job.
#[derive(Debug, Clone, PartialEq)]
pub struct Helper {
    pub id: String,
    pub kind: String,
    pub about: Option<String>,
    pub state: HelperState,
    /// Tools it has used so far.
    pub steps: u64,
    /// The tool it is using now.
    pub doing: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HelperState {
    Working,
    Done,
    Failed,
    Stopped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Permission {
    pub id: String,
    /// The step it is about.
    pub step: Option<String>,
    /// The call, as it would happen.
    pub call: String,
    /// Why it is asked, when whoever decides for the person asks it.
    pub why: Option<Grounds>,
    /// What a yes could be repeated for, when a rule may cover it.
    pub same: Option<Same>,
}

/// A folder the agent proposes, by the name it was given.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proposal {
    pub id: String,
    pub name: String,
}

/// What the agent reads of its proposal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Proposed {
    /// The work moves there.
    Yes,
    No,
    /// It works there already.
    Here,
    /// No folder of that name is shared and the person did not name it.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Deny,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Question {
    pub id: String,
    pub questions: Vec<Asked>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asked {
    pub id: String,
    pub text: String,
    pub header: Option<String>,
    pub options: Vec<Choice>,
    /// More than one option may be chosen.
    pub multi: bool,
    /// The place of the option the agent suggests.
    pub recommended: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub label: String,
    pub description: Option<String>,
}

/// The answer to one question of a [`Question`], in the same order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Answer {
    pub id: String,
    /// Labels of the options chosen.
    pub chosen: Vec<String>,
    /// Words of the person's own.
    pub other: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Running {
    pub id: String,
    /// `bash` for a command, `task` for a helper.
    pub kind: String,
    pub label: String,
    pub seconds: u64,
    /// The agent goes on when it ends. A command left behind wakes nobody.
    pub wakes: bool,
}

/// A message of another job of the person.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub from: String,
    pub title: String,
    pub text: String,
    /// It waits for an answer, so it wakes the job.
    pub asks: bool,
}

/// What a turn did and cost.
#[derive(Debug, Clone, PartialEq)]
pub struct Turn {
    pub ending: Ending,
    pub error: Option<String>,
    /// As `provider/model`.
    pub model: Option<String>,
    pub usage: Usage,
    /// How the model was paid for, when omp says so.
    pub paid: Option<Paid>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Usage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// Tokens of the helpers. omp does not say how they split.
    pub helpers: u64,
    /// At list prices, helpers included.
    pub cost_usd: f64,
    pub premium_requests: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Paid {
    /// An account the person signed in with, as with a subscription.
    Account,
    /// A key, paid by use.
    Key,
}

/// How much the agent does before it asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Approval {
    /// Asks before anything that changes something.
    Always,
    /// Edits files by itself and asks before commands.
    Commands,
    /// Asks nothing.
    Never,
}
