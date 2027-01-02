//! The runner's line to the server: outward, one WebSocket, again and again for as long as the computer runs. Each
//! conversation the server gives to this computer has a task of its own, see [`conversation`].

mod book;
pub mod consent;
mod conversation;
pub(crate) use conversation::visible;
mod remote;

use crate::{Config, Engine, Error, Happened, Job};
use conversation::{Accounts, Conversation, In};
use futures_util::{SinkExt, StreamExt};
use remote::Remote;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::{mpsc, watch},
    task::JoinSet,
    time::{self, Instant},
};
use tokio_tungstenite::{
    Connector, client_async_tls_with_config,
    tungstenite::{
        self, Message,
        client::IntoClientRequest,
        http::{HeaderValue, StatusCode, header},
        protocol::frame::coding::CloseCode,
    },
};
use vera_omp::Event;
use vera_protocol::{
    AccountId, ComputerId, ConversationId, Ending, Machine, Missing, Mode, Permissions, Update,
    VERSION,
    runner::{FromRunner, Hold, Models, ToRunner},
};

/// The server is asked for a sign of life this often, and the line given up when none has come for longer.
const PING_EVERY: Duration = Duration::from_secs(5);
const SILENCE: Duration = Duration::from_secs(15);
/// The waits between two tries, growing from the first to the longest.
const FIRST_WAIT: Duration = Duration::from_millis(200);
const LONGEST_WAIT: Duration = Duration::from_secs(5);
/// Messages that wait to leave. Past this a conversation keeps what it has and tries again.
const LEAVING: usize = 256;

/// Whether the computer's person shares a folder for jobs to work in, and with which project.
pub type MayWork = Arc<dyn Fn(&Path) -> Option<Permit> + Send + Sync>;

/// The folders the computer's person shared to work in, beside the usual one, asked each time they are needed.
/// Nothing on a computer where folders are not shared: its agents propose none.
pub type SharedFolders = Arc<dyn Fn() -> Option<Vec<PathBuf>> + Send + Sync>;

/// A job may work in a folder.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Permit {
    /// The git project the folder is a part of, as its person agreed: the job works on a copy of it.
    pub project: Option<PathBuf>,
}

/// What a computer needs to run a person's agents for a server.
pub struct Link {
    /// `https://`, the host and the port. `http://` only towards this machine itself.
    pub server: String,
    /// The computer's.
    pub token: String,
    pub engine: Config,
    /// How jobs run on this computer: their folder, models, tools and how much they ask.
    pub job: Job,
    /// Whether a job may work in a folder chosen for it, asked when it is about to.
    pub may_work: MayWork,
    /// What an agent may propose to work in.
    pub shared_folders: SharedFolders,
    /// What the computer hears and says besides its jobs, when it is one that joined.
    pub host: Option<Host>,
}

/// The side of the link that is about the computer itself.
pub struct Host {
    /// Told at each welcome and refusal.
    pub heard: mpsc::UnboundedSender<Heard>,
    /// What the computer says of itself: sent after each welcome and when it changes.
    pub machine: watch::Receiver<Option<Machine>>,
    /// The trial of a new runner: the link ends at the first welcome, before anything the computer holds is touched.
    pub only_report: bool,
}

/// What the computer is told of as its link runs.
pub enum Heard {
    /// The server welcomed or refused it.
    Said {
        engine: Engine,
        /// The runner the server wants, when it says one.
        update: Option<Update>,
        /// Which computer of its person this one is, told at each welcome.
        computer: Option<ComputerId>,
    },
    /// A turn of a conversation ended well.
    Worked,
    /// The person took these folders back in the app.
    Unshare(Vec<String>),
}

#[derive(Debug, thiserror::Error)]
pub enum Failed {
    #[error(transparent)]
    Engine(#[from] Error),
    #[error("the data of the runner could not be read or written: {0}")]
    Data(#[from] std::io::Error),
    #[error("the address of the server or the token cannot be used")]
    Address,
    #[error("the server does not take this computer: it was removed, or the token is wrong")]
    Removed,
    #[error("this runner is too old for the server: update it")]
    Outdated,
}

/// Where the conversations put what leaves, while there is a line.
#[derive(Clone, Default)]
pub(crate) struct Out(Arc<Mutex<Option<mpsc::Sender<FromRunner>>>>);

impl Out {
    /// False when it did not leave: there is no line, or too much waits on it.
    pub(crate) fn send(&self, message: FromRunner) -> bool {
        let line = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        line.as_ref()
            .is_some_and(|line| line.try_send(message).is_ok())
    }

    /// Waits for room on the line. Nothing leaves when there is none: the next connection says again what is held.
    pub(crate) async fn put(&self, message: FromRunner) {
        let line = self
            .0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone();
        if let Some(line) = line {
            // A line that closed meanwhile is the same as none.
            let _ = line.send(message).await;
        }
    }

    pub(crate) fn set(&self, line: Option<mpsc::Sender<FromRunner>>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = line;
    }
}

/// From the line to the runner.
enum FromLine {
    Said(Box<ToRunner>),
    Cut,
}

/// The conversations of the computer and their tasks.
struct Conversations {
    engine: Engine,
    /// Where the server is, as the models of a job name it.
    server: String,
    job: Job,
    may_work: MayWork,
    shared_folders: SharedFolders,
    books: PathBuf,
    out: Out,
    /// Where files are fetched from and handed to.
    remote: Remote,
    person: Option<AccountId>,
    live: HashMap<ConversationId, mpsc::UnboundedSender<In>>,
    /// The mode of each conversation, as the server last said.
    modes: HashMap<ConversationId, Permissions>,
    tasks: JoinSet<()>,
}

impl Conversations {
    fn tell(&mut self, conversation: ConversationId, what: In) {
        let Some(person) = self.person else { return };
        let to = self.live.entry(conversation).or_insert_with(|| {
            let (to, inbox) = mpsc::unbounded_channel();
            let mut one = Conversation::new(
                self.engine.clone(),
                person,
                conversation,
                self.job.clone(),
                self.may_work.clone(),
                self.books.clone(),
                self.out.clone(),
                self.remote.clone(),
                to.downgrade(),
            );
            one.shared_folders = self.shared_folders.clone();
            self.tasks.spawn(one.run(inbox));
            to
        });
        // A task that panicked is gone with its inbox, and the panic is already printed.
        let _ = to.send(what);
    }

    /// The accounts the server gave a conversation: its token is held in memory, the rest goes with its job.
    fn accounts(&mut self, conversation: ConversationId, models: Models) {
        let listing = models.token.map(|token| {
            self.engine.hold_token(conversation, &token);
            crate::models::listing(&self.server, &models.providers)
        });
        let accounts = Accounts {
            listing,
            chains: models.chains,
        };
        self.tell(conversation, In::Accounts(accounts));
    }

    /// The engine takes it at once, also in the middle of a turn: what the server sends after it is decided by it.
    fn permit(&mut self, conversation: ConversationId, permissions: Permissions) {
        self.engine.permit(conversation, permissions.clone());
        self.modes.insert(conversation, permissions);
    }

    /// What is given is heard with its mode and accounts first: nothing starts without them.
    fn held(&mut self, mut hold: Hold) {
        self.permit(hold.conversation, std::mem::take(&mut hold.permissions));
        self.engine.belongs(hold.conversation, hold.agent);
        if let Some(models) = hold.models.take() {
            self.accounts(hold.conversation, models);
        }
        self.tell(hold.conversation, In::Held(hold));
    }

    async fn hear(&mut self, said: ToRunner) -> Result<(), Failed> {
        match said {
            ToRunner::Welcome {
                account,
                holds,
                seen_at,
                ..
            } => {
                if let Some(address) = seen_at {
                    self.engine.seen_at(address);
                }
                // The line uses one family of addresses: the server is asked over each, not to hold the line meanwhile.
                let (engine, server) = (self.engine.clone(), self.server.clone());
                tokio::spawn(async move {
                    for address in crate::computer::seen_from(&server).await {
                        engine.seen_at(address);
                    }
                });
                self.person = Some(account);
                let held: Vec<ConversationId> = holds.iter().map(|h| h.conversation).collect();
                // What this computer had and has no more: it must not go on by itself.
                let mut gone: Vec<ConversationId> = conversation::known(&self.books)?;
                gone.extend(self.engine.unfinished().into_iter().map(|(_, c)| c));
                gone.extend(self.live.keys().copied());
                gone.sort_unstable();
                gone.dedup();
                for conversation in gone {
                    if !held.contains(&conversation) {
                        self.tell(conversation, In::Lost);
                    }
                }
                for hold in holds {
                    self.held(hold);
                }
            }
            ToRunner::Give { hold } => self.held(hold),
            ToRunner::Folder {
                conversation,
                lease,
                folder,
            } => self.tell(conversation, In::Folder { lease, folder }),
            // For whoever keeps the computer's record, which the line has told.
            ToRunner::Unshare { .. } => {}
            ToRunner::Rules { rules } => self.engine.allow(rules),
            ToRunner::Permissions {
                conversation,
                permissions,
                ..
            } => self.permit(conversation, permissions),
            ToRunner::Models {
                conversation,
                models,
                ..
            } => self.accounts(conversation, models),
            ToRunner::Order {
                conversation,
                lease,
                order,
                what,
                folder,
            } => {
                let order = In::Order {
                    lease,
                    order,
                    what,
                    folder,
                };
                self.tell(conversation, order);
            }
            ToRunner::Ack {
                conversation,
                lease,
                seq,
            } => self.tell(conversation, In::Ack { lease, seq }),
            ToRunner::Stored {
                conversation,
                step,
                part,
                upto,
            } => self.tell(conversation, In::Stored { step, part, upto }),
            ToRunner::Lost { conversation } => self.tell(conversation, In::Lost),
            ToRunner::Look {
                conversation,
                lease,
                path,
                whole,
                unsaved,
            } => self.look(conversation, lease, path, (whole, unsaved)),
            ToRunner::Refused { .. } => return Err(Failed::Outdated),
        }
        Ok(())
    }

    /// Reads the difference of one file for who looks at it, apart from the work of the conversation.
    fn look(
        &mut self,
        conversation: ConversationId,
        lease: i64,
        path: String,
        (whole, unsaved): (bool, bool),
    ) {
        let Some(person) = self.person else { return };
        let (engine, out) = (self.engine.clone(), self.out.clone());
        self.tasks.spawn(async move {
            let found = engine
                .file_diff(person, conversation, &path, whole, unsaved)
                .await;
            let mut file = found.unwrap_or_else(|error| {
                tracing::warn!("{}: a file could not be read: {error}", conversation.0);
                None
            });
            // A file is what a job wrote: nothing in it hides or turns the order it is read in.
            let lines = file.iter_mut().flat_map(|file| &mut file.hunks);
            for line in lines.flat_map(|hunk| &mut hunk.lines) {
                line.text = conversation::visible(&line.text);
            }
            out.put(FromRunner::Looked {
                conversation,
                lease,
                path,
                whole,
                unsaved,
                file: file.map(Box::new),
            })
            .await;
        });
    }

    fn cut(&mut self) {
        // Nor take a rule back: everything is asked until it says them again.
        self.engine.allow(Vec::new());
        // Nobody can turn yolo off while the server is not heard: auto until it says again.
        for (conversation, permissions) in &self.modes {
            if permissions.mode == Mode::Yolo {
                let mode = Mode::Auto;
                self.engine.permit(*conversation, Permissions { mode });
            }
        }
        for to in self.live.values() {
            let _ = to.send(In::Cut);
        }
    }

    /// Everything stops, and nothing is left running for a computer that is not let in any more.
    async fn end(&mut self) {
        for (person, conversation) in self.engine.unfinished() {
            if let Err(error) = self.engine.let_go(person, conversation).await {
                tracing::warn!("{}: {error}", conversation.0);
            }
        }
        let all: Vec<ConversationId> = self.live.keys().copied().collect();
        for conversation in all {
            self.tell(conversation, In::Lost);
        }
    }

    async fn close(mut self) {
        for to in self.live.values() {
            let _ = to.send(In::Close);
        }
        self.live.clear();
        while self.tasks.join_next().await.is_some() {}
        self.engine.shutdown().await;
    }
}

/// The ports of this computer where services of Vera listen, as whoever installed them here told the runner: the
/// server knows of its database and account service, and a runner does not.
const SERVICE_PORTS: &str = "VERA_SERVICE_PORTS";

fn service_ports() -> Vec<u16> {
    let told = std::env::var(SERVICE_PORTS).unwrap_or_default();
    told.split(',')
        .filter_map(|port| port.trim().parse().ok())
        .collect()
}

/// Runs the computer's agents for the server until `stop` is done, or the server will not have the computer.
pub async fn run(link: Link, stop: impl Future<Output = ()>) -> Result<(), Failed> {
    let host = link.host;
    let mut server = Server::new(&link.server, &link.token)?;
    let (engine, happened) = Engine::start_held(link.engine).await?;
    server.missing = engine.missing().map(lacking);
    engine.joined_to(&link.server, &service_ports());
    let books = engine.data().join("link");
    std::fs::create_dir_all(&books)?;
    let out = Out::default();
    let mut conversations = Conversations {
        engine,
        server: link.server.trim_end_matches('/').to_owned(),
        job: link.job,
        may_work: link.may_work,
        shared_folders: link.shared_folders,
        books,
        out: out.clone(),
        remote: Remote::new(&link.server, &link.token),
        person: None,
        live: HashMap::new(),
        modes: HashMap::new(),
        tasks: JoinSet::new(),
    };
    let ended = serve(server, &out, &mut conversations, happened, host, stop).await;
    if matches!(ended, Err(Failed::Removed)) {
        conversations.end().await;
    }
    out.set(None);
    conversations.close().await;
    ended
}

async fn serve(
    server: Server,
    out: &Out,
    conversations: &mut Conversations,
    mut happened: mpsc::Receiver<Happened>,
    mut host: Option<Host>,
    stop: impl Future<Output = ()>,
) -> Result<(), Failed> {
    // Whether the line has been welcomed, and what the computer says of itself can leave.
    let mut welcomed = false;
    let mut changes = host.as_ref().map(|host| host.machine.clone());
    let (news, mut heard) = mpsc::channel(64);
    // It ends with this function.
    let mut line = JoinSet::new();
    line.spawn(connect(server, out.clone(), news));
    let mut stop = std::pin::pin!(stop);
    loop {
        tokio::select! {
            () = &mut stop => return Ok(()),
            got = heard.recv() => match got {
                Some(FromLine::Said(said)) => {
                    let said = *said;
                    let welcome = matches!(said, ToRunner::Welcome { .. });
                    if let Some(host) = &host
                        && let ToRunner::Welcome { update, .. } | ToRunner::Refused { update, .. } = &said
                    {
                        // Nobody may be listening: then nothing of the computer changes.
                        let computer = match &said {
                            ToRunner::Welcome { computer, .. } => Some(*computer),
                            _ => None,
                        };
                        let _ = host.heard.send(Heard::Said {
                            engine: conversations.engine.clone(),
                            update: update.clone(),
                            computer,
                        });
                        if welcome && host.only_report {
                            return Ok(());
                        }
                    }
                    if let (Some(host), ToRunner::Unshare { folders }) = (&host, &said) {
                        let _ = host.heard.send(Heard::Unshare(folders.clone()));
                    }
                    conversations.hear(said).await?;
                    if welcome {
                        welcomed = true;
                        if let Some(host) = &mut host {
                            tell_machine(out, &mut host.machine);
                        }
                    }
                }
                Some(FromLine::Cut) => {
                    welcomed = false;
                    conversations.cut();
                }
                // The line's task ends by itself only when the server will not have this computer.
                None => break,
            },
            changed = changed(&mut changes), if welcomed => {
                if changed && let Some(host) = &mut host {
                    tell_machine(out, &mut host.machine);
                }
            }
            // Not before the server has said whose they are: what is told while no line has been there yet waits.
            got = happened.recv(), if conversations.person.is_some() => {
                let Some(got) = got else { return Ok(()) };
                if let Some(host) = &host
                    && matches!(&got.event, Event::Settled(turn) if turn.ending == Ending::Done)
                {
                    let _ = host.heard.send(Heard::Worked);
                }
                conversations.tell(got.conversation, In::Happened(got.event));
            }
        }
    }
    match line.join_next().await {
        Some(Ok(failed)) => Err(failed),
        _ => Ok(()),
    }
}

/// Waits for the next change of what the computer says of itself. False when nothing will change it any more.
async fn changed(machine: &mut Option<watch::Receiver<Option<Machine>>>) -> bool {
    if let Some(receiver) = machine
        && receiver.changed().await.is_ok()
    {
        return true;
    }
    *machine = None;
    std::future::pending().await
}

/// Says what the computer is like now. One that does not leave is said again at the next welcome.
fn tell_machine(out: &Out, machine: &mut watch::Receiver<Option<Machine>>) {
    if let Some(machine) = machine.borrow_and_update().clone() {
        out.send(FromRunner::Machine { machine });
    }
}

/// Where the server is and who asks.
struct Server {
    /// Why commands are not walled in on this computer, said at each connection.
    missing: Option<Missing>,
    address: String,
    token: HeaderValue,
    host: String,
    port: u16,
    tls: Connector,
}

impl Server {
    fn new(address: &str, token: &str) -> Result<Self, Failed> {
        // `https` or, towards this machine alone, `http`: they become `wss` and `ws`.
        let address = crate::computer::address(address).ok_or(Failed::Address)?;
        let usual = if address.starts_with("https") {
            443
        } else {
            80
        };
        let address = format!("{}/runner", address.replacen("http", "ws", 1));
        let request = address
            .as_str()
            .into_client_request()
            .map_err(|_| Failed::Address)?;
        let host = request.uri().host().ok_or(Failed::Address)?;
        let host = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned();
        let port = request.uri().port_u16().unwrap_or(usual);
        let mut token =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| Failed::Address)?;
        token.set_sensitive(true);
        let roots = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.into(),
        };
        // Named here, as the device does. It is `ring`, which builds with no more tools.
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        let tls = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .map_err(|_| Failed::Address)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(Self {
            missing: None,
            address,
            token,
            host,
            port,
            tls: Connector::Rustls(Arc::new(tls)),
        })
    }
}

/// Why one connection is over.
enum Over {
    Lost,
    /// Closed because it was removed, or the same computer connected again: tried again after a while.
    PutOut,
    Failed(Failed),
}

/// What the wall of a computer lacks, as the protocol says it.
pub fn lacking(missing: &crate::Missing) -> Missing {
    match missing {
        crate::Missing::Bubblewrap => Missing::Bubblewrap,
        crate::Missing::Refused { why } => Missing::Refused { why: why.clone() },
        crate::Missing::System { system } => Missing::System {
            system: system.clone(),
        },
        crate::Missing::Off => Missing::Off,
        crate::Missing::NewGitFolders => Missing::NewGitFolders,
    }
}

/// Connects again and again. It returns only when the server will not have this computer.
async fn connect(server: Server, out: Out, news: mpsc::Sender<FromLine>) -> Failed {
    let mut wait = FIRST_WAIT;
    let mut put_out = false;
    loop {
        let began = Instant::now();
        match session(&server, &out, &news).await {
            Over::Failed(failed) => return failed,
            Over::Lost => put_out = false,
            // Asked at once whether it was removed; put out again, it waits, so that two runners with one token do
            // not push each other out all the time.
            Over::PutOut => {
                wait = if put_out { LONGEST_WAIT } else { FIRST_WAIT };
                put_out = true;
            }
        }
        out.set(None);
        if news.send(FromLine::Cut).await.is_err() {
            return Failed::Removed;
        }
        if began.elapsed() > SILENCE * 2 {
            wait = FIRST_WAIT;
        }
        time::sleep(wait).await;
        wait = (wait * 2).min(LONGEST_WAIT);
    }
}

async fn session(server: &Server, out: &Out, news: &mpsc::Sender<FromLine>) -> Over {
    let Ok(mut request) = server.address.as_str().into_client_request() else {
        return Over::Failed(Failed::Address);
    };
    request
        .headers_mut()
        .insert(header::AUTHORIZATION, server.token.clone());
    let opened = time::timeout(SILENCE, async {
        let tcp = TcpStream::connect((server.host.as_str(), server.port)).await?;
        tcp.set_nodelay(true)?;
        client_async_tls_with_config(request, tcp, None, Some(server.tls.clone())).await
    });
    let socket = match opened.await {
        Ok(Ok((socket, _))) => socket,
        Ok(Err(tungstenite::Error::Http(answer)))
            if answer.status() == StatusCode::UNAUTHORIZED =>
        {
            return Over::Failed(Failed::Removed);
        }
        _ => return Over::Lost,
    };
    let (mut sink, mut stream) = socket.split();
    let (line, mut leaving) = mpsc::channel(LEAVING);
    let hello = FromRunner::Hello {
        protocol: VERSION,
        missing: server.missing.clone(),
    };
    if line.try_send(hello).is_err() {
        return Over::Lost;
    }
    out.set(Some(line));
    // Writing has its own task, so that a slow upload does not stop the reading. It ends with this connection.
    let mut writer = JoinSet::new();
    writer.spawn(async move {
        let mut ping = time::interval(PING_EVERY);
        loop {
            let frame = tokio::select! {
                message = leaving.recv() => match message {
                    Some(message) => match serde_json::to_string(&message) {
                        Ok(json) => Message::text(json),
                        Err(error) => {
                            tracing::error!("a message could not be written: {error}");
                            continue;
                        }
                    },
                    None => return,
                },
                _ = ping.tick() => Message::Ping(Default::default()),
            };
            if sink.send(frame).await.is_err() {
                return;
            }
        }
    });
    loop {
        let frame = tokio::select! {
            frame = time::timeout(SILENCE, stream.next()) => frame,
            _ = writer.join_next() => return Over::Lost,
        };
        let text = match frame {
            Ok(Some(Ok(Message::Text(text)))) => text,
            Ok(Some(Ok(Message::Close(Some(close))))) if close.code == CloseCode::Policy => {
                return Over::PutOut;
            }
            Ok(Some(Ok(Message::Close(_)) | Err(_)) | None) | Err(_) => return Over::Lost,
            Ok(Some(Ok(_))) => continue,
        };
        let said = match serde_json::from_str::<ToRunner>(&text) {
            Ok(said) => said,
            Err(error) => {
                tracing::warn!("the server said something this runner does not know: {error}");
                continue;
            }
        };
        if news.send(FromLine::Said(Box::new(said))).await.is_err() {
            return Over::Lost;
        }
    }
}
