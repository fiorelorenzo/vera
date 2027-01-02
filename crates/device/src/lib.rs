//! The core of a device, the same on the desktop and on the phone: a copy of the conversations, the connection to the
//! server and the queue of what waits to leave. It knows nothing of the app around it.
//!
//! Everything is written to the copy before the page hears of it, so that closing the app at any moment loses nothing
//! that was on the screen.
//!
//! A copy belongs to one account on one server, and [`Config::account`] names it: the account id and never the token,
//! which changes, so that a copy named after it would be left behind with whatever still waited in it. [`Gate`] signs
//! the person in and out and opens it.

mod account;
mod engine;
mod gate;
// A phone runs no agents of its own.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod here;
#[cfg(feature = "keychain")]
mod keychain;
mod link;
mod models;
mod standing;
mod store;
mod view;

use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio::task::{JoinHandle, JoinSet};
use vera_protocol::{
    AgentId, Asked, ConversationId, Decision, FileDiff, FromDevice, JobFolder, MessageId, Mode,
    Reach, Reply, RequestId, SpaceId,
};

use engine::{Act, Command, Engine, New};
use link::Server;
use store::Store;

pub use account::Failure;
pub use gate::{Access, Entrance, Gate, Note as AccessNote, Owner, Settings, Using, Vault};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use here::{Connect, Connecting, Here, Runner};
#[cfg(feature = "keychain")]
pub use keychain::Keychain;
pub use link::{Dialing, Network, Stream, Tcp};
pub use models::{SigningIn, Started};
pub use standing::{Standing, Todo, Unfinished};
pub use store::Key;
pub use view::{
    Change, Connection, Detail, Draft, Listed, ListedComputer, Listing, Problem, RefusedAction,
    Returned, Reviewed, Stands, Team, WorkChange, WorkState,
};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the key does not open the copy on this device")]
    WrongKey,
    #[error("the copy on this device is damaged")]
    Damaged,
    #[error("the copy on this device is open in another program")]
    InUse,
    #[error("the copy on this device could not be read or written")]
    Storage(#[from] rusqlite::Error),
    #[error("the folder of the copy could not be made")]
    Folder(#[from] std::io::Error),
    #[error("the system gave no random bytes")]
    Random,
    #[error("the address of the server or the token cannot be used")]
    Address,
    #[error("there is no such conversation or space here")]
    Unknown,
    #[error("the text is too long")]
    TooLong,
    #[error("the core of the device has stopped")]
    Closed,
}

pub struct Config {
    /// Where the copies are kept.
    pub folder: PathBuf,
    /// `https://`, the host and the port. `http://` only towards this machine itself.
    pub server: String,
    /// Who this is, as the caller tells people apart: with the server it names the copy. The account id once there is
    /// sign-in, never the token.
    pub account: String,
    pub token: String,
    /// The key of this copy.
    pub key: Key,
}

/// The name of the copy of one account on one server, also good to file its key under.
pub fn copy_name(server: &str, account: &str) -> String {
    let digest = Sha256::new()
        .chain_update(server.trim_end_matches('/'))
        .chain_update([0])
        .chain_update(account)
        .finalize();
    digest
        .iter()
        .take(16)
        .fold(String::new(), |mut name, byte| {
            // Writing into a string cannot fail.
            let _ = write!(name, "{byte:02x}");
            name
        })
}

/// A running device. Dropping it stops the connection; nothing needs to be saved first.
pub struct Device {
    commands: mpsc::UnboundedSender<Command>,
    connection: watch::Receiver<Connection>,
    devices: watch::Receiver<u32>,
    back: Arc<Notify>,
    seen: watch::Sender<bool>,
    engine: JoinHandle<()>,
}

impl Device {
    /// Opens the copy and starts to connect. It has to be called inside a Tokio runtime.
    pub fn open(config: Config) -> Result<Self, Error> {
        Self::open_over(config, Tcp)
    }

    /// The same, over lines opened by `network`.
    pub fn open_over(config: Config, network: impl Network) -> Result<Self, Error> {
        let server = Server::new(&config.server, &config.token)?;
        std::fs::create_dir_all(&config.folder)?;
        let name = copy_name(&config.server, &config.account);
        let store = Store::open(&config.folder.join(format!("{name}.db")), &config.key)?;
        let account = store.account()?;
        let (connection, watching) = watch::channel(Connection::Connecting);
        let (devices, changed_devices) = watch::channel(0);
        let engine = Engine::load(store, connection, devices)?;
        let (commands, commanded) = mpsc::unbounded_channel();
        let (news, heard) = mpsc::channel(64);
        let back = Arc::new(Notify::new());
        let (seen, looking) = watch::channel(true);
        let mut link = JoinSet::new();
        link.spawn(link::run(
            server,
            Arc::new(network),
            news,
            back.clone(),
            looking,
            account,
        ));
        Ok(Self {
            commands,
            connection: watching,
            devices: changed_devices,
            back,
            seen,
            engine: tokio::spawn(engine.run(commanded, heard, link)),
        })
    }

    /// Where the connection stands, now and after every change.
    pub fn connection(&self) -> watch::Receiver<Connection> {
        self.connection.clone()
    }

    /// Counts up each time the person's devices change: a new one waits, or a hold was lifted.
    pub fn devices(&self) -> watch::Receiver<u32> {
        self.devices.clone()
    }

    /// The list of conversations: the whole of it at once, then again whenever it changes.
    pub fn list(&self) -> mpsc::UnboundedReceiver<Listing> {
        let (to, list) = mpsc::unbounded_channel();
        // A core that has stopped drops the sender, and the receiver says that it is over.
        drop(self.commands.send(Command::List(to)));
        list
    }

    /// The messages of a conversation, those waiting at the end. The first group starts from place 0 with all that is
    /// in the copy; while the receiver lives, this conversation is asked for before the others.
    pub fn conversation(&self, id: ConversationId) -> mpsc::UnboundedReceiver<Vec<Change>> {
        let (to, groups) = mpsc::unbounded_channel();
        drop(self.commands.send(Command::Open(id, to)));
        groups
    }

    /// Starts a conversation. It is in the list at once, waiting until the server has it.
    pub async fn start(
        &self,
        space: SpaceId,
        title: String,
        reach: Reach,
    ) -> Result<ConversationId, Error> {
        let new = New {
            space,
            title,
            reach,
            agent: None,
            origin: None,
            folder: None,
        };
        self.ask(|reply| Command::Start(new, reply)).await
    }

    /// Starts a conversation in which an agent works.
    pub async fn start_with(
        &self,
        space: SpaceId,
        title: String,
        reach: Reach,
        agent: AgentId,
    ) -> Result<ConversationId, Error> {
        let new = New {
            space,
            title,
            reach,
            agent: Some(agent),
            origin: None,
            folder: None,
        };
        self.ask(|reply| Command::Start(new, reply)).await
    }

    /// Starts a job. One asked from another conversation says so to whoever reads both, and one with a folder works
    /// there, on its computer.
    pub async fn start_job(
        &self,
        space: SpaceId,
        title: String,
        reach: Reach,
        agent: AgentId,
        origin: Option<ConversationId>,
        folder: Option<JobFolder>,
    ) -> Result<ConversationId, Error> {
        let new = New {
            space,
            title,
            reach,
            agent: Some(agent),
            origin,
            folder,
        };
        self.ask(|reply| Command::Start(new, reply)).await
    }

    /// The person's chat with an agent: the one there is, or one started now, which is in the list at once. Every
    /// device of theirs starts the same one, also without a line. `Unknown` for an agent this device was not told of.
    pub async fn chat(&self, agent: AgentId) -> Result<ConversationId, Error> {
        self.ask(|reply| Command::Chat(agent, reply)).await
    }

    /// The person was shown the conversation as this device has it: work that ended in it is news no longer, on any
    /// device of theirs. Nothing happens while its end is not here yet, so it is called again as the conversation
    /// changes.
    pub async fn seen(&self, conversation: ConversationId) -> Result<(), Error> {
        // The engine puts in the last event it holds.
        self.act(conversation, |conversation, action| FromDevice::Seen {
            conversation,
            action,
            n: 0,
        })
        .await
    }

    /// Writes a message. When this returns it is in the copy and will leave, in the order it was written. To an agent
    /// at work it corrects the work at once. The draft of the field it was written in is gone with it: `field` is `None`
    /// for the one that starts a conversation.
    pub async fn say(
        &self,
        conversation: ConversationId,
        text: String,
        field: Option<ConversationId>,
    ) -> Result<MessageId, Error> {
        self.ask(|reply| Command::Say(conversation, text, field, false, reply))
            .await
    }

    /// Writes what was not typed in any field, as the words that ask for another try: no draft is touched.
    pub async fn retry(
        &self,
        conversation: ConversationId,
        text: String,
    ) -> Result<MessageId, Error> {
        self.ask(|reply| Command::Retry(conversation, text, reply))
            .await
    }

    /// Everything that was begun and not sent.
    pub async fn drafts(&self) -> Result<Vec<Draft>, Error> {
        self.ask(Command::Drafts).await
    }

    /// The comments on changes that were written here and not sent, as they were given. Empty when there are none.
    pub async fn comments(&self, conversation: ConversationId) -> Result<String, Error> {
        self.ask(|reply| Command::Comments(conversation, reply))
            .await
    }

    /// Keeps them on this device, in place of what was there.
    pub async fn set_comments(
        &self,
        conversation: ConversationId,
        text: String,
    ) -> Result<(), Error> {
        self.ask(|reply| Command::SetComments(conversation, text, reply))
            .await
    }

    /// Keeps what is in the field of a conversation, or of the one that starts a new one. An empty text forgets it.
    pub async fn set_draft(
        &self,
        conversation: Option<ConversationId>,
        text: String,
    ) -> Result<(), Error> {
        self.ask(|reply| Command::SetDraft(Draft { conversation, text }, reply))
            .await
    }

    /// Writes a message that waits until the agent's work in hand is done.
    pub async fn queue(
        &self,
        conversation: ConversationId,
        text: String,
        field: Option<ConversationId>,
    ) -> Result<MessageId, Error> {
        self.ask(|reply| Command::Say(conversation, text, field, true, reply))
            .await
    }

    /// Lets a queued message enter the work now. Like every action, it is in the copy when this returns and leaves
    /// when it can; until the server has it, [`WorkState::sending`] shows it.
    pub async fn send_now(
        &self,
        conversation: ConversationId,
        message: MessageId,
    ) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            FromDevice::SendNow {
                conversation,
                action,
                message,
            }
        })
        .await
    }

    /// Takes back a message the agent has not read.
    pub async fn take_back(
        &self,
        conversation: ConversationId,
        message: MessageId,
    ) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            FromDevice::TakeBack {
                conversation,
                action,
                message,
            }
        })
        .await
    }

    /// Stops the agent's work.
    pub async fn stop(&self, conversation: ConversationId) -> Result<(), Error> {
        // The engine puts in the last event it holds when the person pressed.
        self.act(conversation, |conversation, action| FromDevice::Stop {
            conversation,
            action,
            after: 0,
        })
        .await
    }

    /// Yes or no to the call of one permission, once.
    pub async fn decide(
        &self,
        conversation: ConversationId,
        request: RequestId,
        decision: Decision,
    ) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            FromDevice::Decide {
                conversation,
                action,
                request,
                decision,
            }
        })
        .await
    }

    /// The answers to a question.
    pub async fn answer(
        &self,
        conversation: ConversationId,
        request: RequestId,
        answers: Vec<Reply>,
    ) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            FromDevice::Answer {
                conversation,
                action,
                request,
                answers,
            }
        })
        .await
    }

    /// Leaves a question without an answer.
    pub async fn dismiss_question(
        &self,
        conversation: ConversationId,
        request: RequestId,
    ) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            FromDevice::Dismiss {
                conversation,
                action,
                request,
            }
        })
        .await
    }

    /// Changes the mode of a conversation, from the next call of its agent.
    pub async fn set_mode(&self, conversation: ConversationId, mode: Mode) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            // The engine puts in the last event it holds when the person chose.
            FromDevice::SetMode {
                conversation,
                action,
                mode,
                after: 0,
            }
        })
        .await
    }

    /// Chooses where the agent of a conversation works from its next words; with none, the computer's usual folder.
    pub async fn set_folder(
        &self,
        conversation: ConversationId,
        folder: Option<JobFolder>,
    ) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            FromDevice::SetFolder {
                conversation,
                action,
                folder: folder.clone(),
            }
        })
        .await
    }

    /// Stops one thing that runs behind.
    pub async fn stop_running(
        &self,
        conversation: ConversationId,
        running: String,
    ) -> Result<(), Error> {
        self.act(conversation, move |conversation, action| {
            FromDevice::StopRunning {
                conversation,
                action,
                running,
            }
        })
        .await
    }

    /// The whole input and output of a step that was too long for its events. Nothing without a line.
    pub async fn open_step(
        &self,
        conversation: ConversationId,
        step: String,
    ) -> Result<Option<Detail>, Error> {
        let (reply, answer) = oneshot::channel();
        self.commands
            .send(Command::Detail(conversation, step, reply))
            .map_err(|_| Error::Closed)?;
        answer.await.map_err(|_| Error::Closed)
    }

    /// What the job of a conversation changed, as its computer last said it. Nothing without a line.
    pub async fn review(&self, conversation: ConversationId) -> Result<Option<Reviewed>, Error> {
        let (reply, answer) = oneshot::channel();
        self.commands
            .send(Command::Review(conversation, reply))
            .map_err(|_| Error::Closed)?;
        answer.await.map_err(|_| Error::Closed)
    }

    /// The difference of one file of it, from the computer. Nothing without a line, or when the computer cannot give
    /// it now. With no answer it waits: whoever asks gives up when they will.
    pub async fn review_file(
        &self,
        conversation: ConversationId,
        path: String,
        whole: bool,
        unsaved: bool,
    ) -> Result<Option<FileDiff>, Error> {
        let (reply, answer) = oneshot::channel();
        self.commands
            .send(Command::ReviewFile(
                conversation,
                path,
                whole,
                unsaved,
                reply,
            ))
            .map_err(|_| Error::Closed)?;
        answer.await.map_err(|_| Error::Closed)
    }

    /// Brings the commits of the job, up to the one looked at, into that branch of the person's project, on its
    /// computer.
    pub async fn merge(
        &self,
        conversation: ConversationId,
        commit: String,
        into: String,
    ) -> Result<(), Error> {
        self.act(conversation, |conversation, action| FromDevice::Merge {
            conversation,
            action,
            commit,
            into,
        })
        .await
    }

    /// The agents and computers of the person: now, then again whenever they change.
    pub fn team(&self) -> mpsc::UnboundedReceiver<Team> {
        let (to, team) = mpsc::unbounded_channel();
        drop(self.commands.send(Command::Team(to)));
        team
    }

    /// What the agent does in a conversation: the first group has all that is in the copy, then what changes.
    pub fn work(&self, id: ConversationId) -> mpsc::UnboundedReceiver<Vec<WorkChange>> {
        let (to, groups) = mpsc::unbounded_channel();
        drop(self.commands.send(Command::Work(id, to)));
        groups
    }

    async fn act(
        &self,
        conversation: ConversationId,
        send: impl FnOnce(ConversationId, vera_protocol::ActionId) -> FromDevice + Send + 'static,
    ) -> Result<(), Error> {
        let act = Act {
            conversation,
            send: Box::new(send),
        };
        self.ask(|reply| Command::Act(act, reply)).await
    }

    /// Removes a message or a new conversation that is waiting, or one that was refused.
    pub async fn dismiss(&self, asked: Asked) -> Result<(), Error> {
        self.ask(|reply| Command::Dismiss(asked, reply)).await
    }

    /// The system says that the network is back: there is no reason to wait any longer.
    pub fn network_back(&self) {
        self.back.notify_one();
    }

    /// Whether somebody is looking at the app. While nobody is, the line is kept with rare questions, so that a phone
    /// is not kept awake.
    pub fn in_view(&self, seen: bool) {
        self.seen
            .send_if_modified(|was| std::mem::replace(was, seen) != seen);
    }

    /// Stops and lets go of the copy.
    pub async fn close(self) {
        drop(self.commands);
        // An error here is a panic of the core, already printed by it.
        let _ = self.engine.await;
    }

    async fn ask<T>(
        &self,
        command: impl FnOnce(oneshot::Sender<Result<T, Error>>) -> Command,
    ) -> Result<T, Error> {
        let (reply, answer) = oneshot::channel();
        self.commands
            .send(command(reply))
            .map_err(|_| Error::Closed)?;
        answer.await.map_err(|_| Error::Closed)?
    }
}
