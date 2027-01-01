//! The runner's line to the server: outward, one WebSocket, again and again for as long as the computer runs. Each
//! conversation the server gives to this computer has a task of its own, see [`conversation`].

mod book;
pub mod consent;
mod conversation;

use crate::{Config, Engine, Error, Happened, Job};
use conversation::{Accounts, Conversation, In};
use futures_util::{SinkExt, StreamExt};
use std::{
    collections::HashMap,
    net::IpAddr,
    path::PathBuf,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    net::TcpStream,
    sync::mpsc,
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
use vera_protocol::{
    AccountId, ConversationId, Missing, VERSION,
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

/// What a computer needs to run a person's agents for a server.
pub struct Link {
    /// `https://`, the host and the port. `http://` only towards this machine itself.
    pub server: String,
    /// The computer's.
    pub token: String,
    pub engine: Config,
    /// How jobs run on this computer: their folder, models, tools and how much they ask.
    pub job: Job,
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
    Said(ToRunner),
    Cut,
}

/// The conversations of the computer and their tasks.
struct Conversations {
    engine: Engine,
    /// Where the server is, as the models of a job name it.
    server: String,
    job: Job,
    books: PathBuf,
    out: Out,
    person: Option<AccountId>,
    live: HashMap<ConversationId, mpsc::UnboundedSender<In>>,
    tasks: JoinSet<()>,
}

impl Conversations {
    fn tell(&mut self, conversation: ConversationId, what: In) {
        let Some(person) = self.person else { return };
        let to = self.live.entry(conversation).or_insert_with(|| {
            let (to, inbox) = mpsc::unbounded_channel();
            let one = Conversation::new(
                self.engine.clone(),
                person,
                conversation,
                self.job.clone(),
                self.books.clone(),
                self.out.clone(),
            );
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
            model: models.model,
        };
        self.tell(conversation, In::Accounts(accounts));
    }

    /// What is given is heard with its accounts first: nothing starts without them.
    fn held(&mut self, mut hold: Hold) {
        if let Some(models) = hold.models.take() {
            self.accounts(hold.conversation, models);
        }
        self.tell(hold.conversation, In::Held(hold));
    }

    async fn hear(&mut self, said: ToRunner) -> Result<(), Failed> {
        match said {
            ToRunner::Welcome { account, holds, .. } => {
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
            } => self.tell(conversation, In::Order { lease, order, what }),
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
            ToRunner::Refused { .. } => return Err(Failed::Outdated),
        }
        Ok(())
    }

    fn cut(&mut self) {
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

/// Runs the computer's agents for the server until `stop` is done, or the server will not have the computer.
pub async fn run(link: Link, stop: impl Future<Output = ()>) -> Result<(), Failed> {
    let mut server = Server::new(&link.server, &link.token)?;
    let (engine, happened) = Engine::start_held(link.engine).await?;
    server.missing = engine.missing().map(lacking);
    let books = engine.data().join("link");
    std::fs::create_dir_all(&books)?;
    let out = Out::default();
    let mut conversations = Conversations {
        engine,
        server: link.server.trim_end_matches('/').to_owned(),
        job: link.job,
        books,
        out: out.clone(),
        person: None,
        live: HashMap::new(),
        tasks: JoinSet::new(),
    };
    let ended = serve(server, &out, &mut conversations, happened, stop).await;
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
    stop: impl Future<Output = ()>,
) -> Result<(), Failed> {
    let (news, mut heard) = mpsc::channel(64);
    // It ends with this function.
    let mut line = JoinSet::new();
    line.spawn(connect(server, out.clone(), news));
    let mut stop = std::pin::pin!(stop);
    loop {
        tokio::select! {
            () = &mut stop => return Ok(()),
            got = heard.recv() => match got {
                Some(FromLine::Said(said)) => conversations.hear(said).await?,
                Some(FromLine::Cut) => conversations.cut(),
                // The line's task ends by itself only when the server will not have this computer.
                None => break,
            },
            // Not before the server has said whose they are: what is told while no line has been there yet waits.
            got = happened.recv(), if conversations.person.is_some() => {
                let Some(got) = got else { return Ok(()) };
                conversations.tell(got.conversation, In::Happened(got.event));
            }
        }
    }
    match line.join_next().await {
        Some(Ok(failed)) => Err(failed),
        _ => Ok(()),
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
        let address = address.trim_end_matches('/');
        let (scheme, rest) = address.split_once("://").ok_or(Failed::Address)?;
        let (scheme, usual) = match scheme {
            "http" => ("ws", 80),
            "https" => ("wss", 443),
            _ => return Err(Failed::Address),
        };
        let address = format!("{scheme}://{rest}/runner");
        let request = address
            .as_str()
            .into_client_request()
            .map_err(|_| Failed::Address)?;
        let host = request.uri().host().ok_or(Failed::Address)?;
        let host = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned();
        // The token would travel for anybody to read.
        let here = host == "localhost" || host.parse().is_ok_and(|ip: IpAddr| ip.is_loopback());
        if scheme == "ws" && !here {
            return Err(Failed::Address);
        }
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

/// What the wall of this computer lacks, as the protocol says it.
fn lacking(missing: &crate::Missing) -> Missing {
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
        if news.send(FromLine::Said(said)).await.is_err() {
            return Over::Lost;
        }
    }
}
