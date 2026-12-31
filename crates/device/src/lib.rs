//! The core of a device, the same on the desktop and on the phone: a copy of the conversations, the connection to the
//! server and the queue of what waits to leave. It knows nothing of the app around it.
//!
//! Everything is written to the copy before the page hears of it, so that closing the app at any moment loses nothing
//! that was on the screen.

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
pub use view::{Change, Connection, Listed, Listing, Problem, Returned};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the key does not open the copy on this device")]
    WrongKey,
    #[error("the copy on this device is damaged")]
    Damaged,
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
    /// `https://` or `http://`, the host and the port.
    pub server: String,
    /// Who this is, as the caller tells people apart. With the server it names the copy.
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
        let mut link = JoinSet::new();
        link.spawn(link::run(
            server,
            Arc::new(network),
            news,
            back.clone(),
            account,
        ));
        Ok(Self {
            commands,
            connection: watching,
            back,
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

    /// Writes a message. When this returns it is in the copy and will leave, in the order it was written.
    pub async fn say(
        &self,
        conversation: ConversationId,
        text: String,
    ) -> Result<MessageId, Error> {
        self.ask(|reply| Command::Say(conversation, text, reply))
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
