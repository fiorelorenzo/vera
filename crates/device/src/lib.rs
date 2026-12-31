//! The core of a device, the same on the desktop and on the phone: a copy of the conversations, the connection to the
//! server and the queue of what waits to leave. It knows nothing of the app around it.
//!
//! Everything is written to the copy before the page hears of it, so that closing the app at any moment loses nothing
//! that was on the screen.
//!
//! A copy belongs to one account on one server, and [`Config::account`] names it. Once sign-in exists that name is the
//! account id and never the token: a token changes, and a copy named after it would be left behind with whatever still
//! waited in it.

mod engine;
mod link;
mod store;
mod view;

use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::Arc;

use sha2::{Digest, Sha256};
use tokio::sync::{Notify, mpsc, oneshot, watch};
use tokio::task::{JoinHandle, JoinSet};
use vera_protocol::{Asked, ConversationId, MessageId, Reach, SpaceId};

use engine::{Command, Engine};
use link::Server;
use store::Store;

pub use link::{Dialing, Network, Stream, Tcp};
pub use store::Key;
pub use view::{Change, Connection, Draft, Listed, Listing, Problem, Returned};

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
        let engine = Engine::load(store, connection)?;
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
            back,
            seen,
            engine: tokio::spawn(engine.run(commanded, heard, link)),
        })
    }

    /// Where the connection stands, now and after every change.
    pub fn connection(&self) -> watch::Receiver<Connection> {
        self.connection.clone()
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
        self.ask(|reply| Command::Start(space, title, reach, reply))
            .await
    }

    /// Writes a message. When this returns it is in the copy and will leave, in the order it was written, and the
    /// draft of the field it was written in is gone with it: `field` is `None` for the one that starts a conversation.
    pub async fn say(
        &self,
        conversation: ConversationId,
        text: String,
        field: Option<ConversationId>,
    ) -> Result<MessageId, Error> {
        self.ask(|reply| Command::Say(conversation, text, field, reply))
            .await
    }

    /// Everything that was begun and not sent.
    pub async fn drafts(&self) -> Result<Vec<Draft>, Error> {
        self.ask(Command::Drafts).await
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
