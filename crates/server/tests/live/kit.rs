//! Server processes and devices for the tests.

use crate::fresh::Fresh;
use futures_util::{SinkExt, StreamExt};
use sqlx::ConnectOptions;
use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{net::TcpStream, time};
use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Error, Message, client::IntoClientRequest, http::header::AUTHORIZATION},
};
use vera_domain::conversation::{Conversation, Outcome};
use vera_protocol::{
    AccountId, ConversationId, DeviceKind, FromDevice, MessageId, Reach, Refusal, Space, SpaceId,
    Summary, ToDevice, VERSION,
};

/// Long enough for a busy machine and a database across a network; a test that waits it out has failed.
const PATIENCE: Duration = Duration::from_secs(20);

/// A `vera-server serve` of its own, killed when the test is over.
pub struct Server {
    pub process: Child,
    pub address: String,
    /// What it wrote in its log.
    pub log: Arc<Mutex<Vec<String>>>,
}

pub fn program(t: &Fresh) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_vera-server"));
    command
        .env("VERA_DATABASE", t.place.to_url_lossy().as_str())
        .env("VERA_GATE_PASSWORD", &t.passwords.gate)
        .env("VERA_APP_PASSWORD", &t.passwords.app)
        .env("VERA_URL", "http://localhost:8740")
        .env("VERA_KEYS_PASSWORD", &t.passwords.keys)
        .env("NO_COLOR", "1")
        .env("RUST_LOG", "info");
    command
}

impl Server {
    pub fn start(t: &Fresh) -> Self {
        Self::logging(t, "info")
    }

    pub fn logging(t: &Fresh, filter: &str) -> Self {
        let mut command = program(t);
        command
            .env("RUST_LOG", filter)
            .args(["serve", "--listen", "127.0.0.1:0"]);
        Self::spawn(command)
    }

    /// Runs `command`, which is a `serve`, until it says where it listens.
    pub fn spawn(command: Command) -> Self {
        Self::try_spawn(command).expect("the server ended before listening")
    }

    /// The same, or nothing when it ended first, as when its address was taken meanwhile.
    pub fn try_spawn(mut command: Command) -> Option<Self> {
        let mut process = command.stderr(Stdio::piped()).spawn().unwrap();
        let mut lines = BufReader::new(process.stderr.take().unwrap()).lines();
        let address = loop {
            let Some(line) = lines.next() else {
                let _ = process.wait();
                return None;
            };
            let line = line.unwrap();
            eprintln!("{line}");
            if let Some((_, address)) = line.split_once("listening on ") {
                break address.trim().to_string();
            }
        };
        // The pipe has to be emptied, or the server would stop at a full one.
        let log: Arc<Mutex<Vec<String>>> = Arc::default();
        let kept = log.clone();
        std::thread::spawn(move || {
            for line in lines.map_while(Result::ok) {
                if !line.contains("sqlx::query") {
                    eprintln!("{line}");
                }
                kept.lock().unwrap().push(line);
            }
        });
        Some(Self {
            process,
            address,
            log,
        })
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}

/// A new account with a session.
pub async fn person(t: &Fresh, name: &str) -> (AccountId, String) {
    let email = format!("{}@example.com", name.to_lowercase());
    let (account, _) = t.db.open_account(name, &email).await.unwrap();
    (account, session(t, account).await)
}

/// Another session of the account, as another of its devices has.
pub async fn session(t: &Fresh, account: AccountId) -> String {
    let opened = t.db.open_session(account, "Portatile", DeviceKind::Desktop);
    opened.await.unwrap().1
}

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// The socket, or the status of the answer that refused it.
pub async fn open(server: &Server, token: Option<&str>) -> Result<Socket, u16> {
    let mut request = format!("ws://{}/live", server.address)
        .into_client_request()
        .unwrap();
    if let Some(token) = token {
        let value = format!("Bearer {token}").parse().unwrap();
        request.headers_mut().insert(AUTHORIZATION, value);
    }
    match connect_async(request).await {
        Ok((socket, _)) => Ok(socket),
        Err(Error::Http(response)) => Err(response.status().as_u16()),
        Err(error) => panic!("cannot connect: {error}"),
    }
}

pub struct Device {
    socket: Socket,
    pub spaces: Vec<Space>,
    pub conversations: Vec<Summary>,
}

impl Device {
    /// A connection on which nothing was said yet.
    pub fn raw(socket: Socket) -> Self {
        Self {
            socket,
            spaces: Vec::new(),
            conversations: Vec::new(),
        }
    }

    /// Connects and takes the whole `Welcome`.
    pub async fn connect(server: &Server, token: &str) -> Self {
        let mut device = Self::raw(open(server, Some(token)).await.unwrap());
        device.send(&FromDevice::Hello { protocol: VERSION }).await;
        loop {
            match device.next().await {
                Some(ToDevice::Welcome {
                    spaces,
                    conversations,
                    more,
                    ..
                }) => {
                    device.spaces = spaces;
                    device.conversations.extend(conversations);
                    if !more {
                        return device;
                    }
                }
                other => panic!("expected a welcome, got {other:?}"),
            }
        }
    }

    pub fn listed(&self) -> Vec<ConversationId> {
        let mut ids: Vec<_> = self.conversations.iter().map(|c| c.id).collect();
        ids.sort();
        ids
    }

    pub async fn send(&mut self, message: &FromDevice) {
        let text = serde_json::to_string(message).unwrap();
        self.send_text(text).await;
    }

    pub async fn send_text(&mut self, text: String) {
        // A server that has closed shows when reading.
        let _ = self.socket.send(Message::text(text)).await;
    }

    /// Sends a ping of the protocol of WebSockets and waits for its answer.
    pub async fn ping(&mut self, payload: &'static str) {
        self.socket
            .send(Message::Ping(payload.into()))
            .await
            .unwrap();
        loop {
            let frame = time::timeout(Duration::from_secs(2), self.socket.next())
                .await
                .expect("the ping was not answered");
            match frame {
                Some(Ok(Message::Pong(answer))) => {
                    assert_eq!(answer, payload);
                    return;
                }
                // News sent by itself may come first.
                Some(Ok(Message::Ping(_) | Message::Text(_))) => {}
                other => panic!("expected a pong, got {other:?}"),
            }
        }
    }

    /// The next message, or `None` when the connection is over.
    pub async fn next(&mut self) -> Option<ToDevice> {
        loop {
            let frame = time::timeout(PATIENCE, self.socket.next())
                .await
                .expect("nothing came from the server");
            match frame {
                Some(Ok(Message::Text(text))) => return Some(serde_json::from_str(&text).unwrap()),
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
                _ => return None,
            }
        }
    }

    /// Reads until `wanted` gives something, and gives it with everything read before.
    pub async fn until<T>(
        &mut self,
        mut wanted: impl FnMut(&ToDevice) -> Option<T>,
    ) -> (T, Vec<ToDevice>) {
        let mut seen = Vec::new();
        loop {
            let message = self
                .next()
                .await
                .unwrap_or_else(|| panic!("the connection ended after {seen:?}"));
            let found = wanted(&message);
            seen.push(message);
            if let Some(found) = found {
                return (found, seen);
            }
        }
    }

    pub async fn closed(&mut self) -> Vec<ToDevice> {
        let mut seen = Vec::new();
        while let Some(message) = self.next().await {
            seen.push(message);
        }
        seen
    }

    /// Reads until the connection is closed, and gives the code it was closed with.
    pub async fn closed_with(&mut self) -> Option<u16> {
        loop {
            let frame = time::timeout(PATIENCE, self.socket.next())
                .await
                .expect("the connection was not closed");
            match frame {
                Some(Ok(Message::Close(frame))) => return frame.map(|f| f.code.into()),
                Some(Ok(_)) => {}
                _ => return None,
            }
        }
    }

    /// Why the request just sent was refused.
    pub async fn refusal(&mut self) -> Refusal {
        let why = |message: &ToDevice| match message {
            ToDevice::Refused { why, .. } => Some(*why),
            _ => None,
        };
        self.until(why).await.0
    }

    pub async fn start(&mut self, space: SpaceId, reach: Reach) -> ConversationId {
        let conversation = ConversationId::new();
        self.send(&FromDevice::Start {
            conversation,
            space,
            title: "Il catalogo di primavera".into(),
            reach,
            agent: None,
            chat: false,
            origin: None,
            folder: None,
        })
        .await;
        self.until(|m| (*m == ToDevice::Started { conversation }).then_some(()))
            .await;
        conversation
    }

    /// Sends a message and waits for its number.
    pub async fn say(&mut self, conversation: ConversationId, text: &str) -> i64 {
        let message = MessageId::new();
        self.send(&FromDevice::Say {
            conversation,
            message,
            text: text.into(),
            files: Vec::new(),
        })
        .await;
        self.taken(message).await
    }

    pub async fn taken(&mut self, sent: MessageId) -> i64 {
        let number = |m: &ToDevice| match m {
            ToDevice::Taken { message, n, .. } if *message == sent => Some(*n),
            _ => None,
        };
        self.until(number).await.0
    }
}

/// A conversation as the app holds it, filled by what arrives: it asks again for what it lacks.
#[derive(Default)]
pub struct Held(pub Conversation);

impl Held {
    /// What to send to the server after this message, if anything.
    pub fn take(&mut self, conversation: ConversationId, message: &ToDevice) -> Option<FromDevice> {
        let lacks = match message {
            ToDevice::Events {
                conversation: of,
                events,
                draft,
                more,
            } if *of == conversation => {
                let mut hole = *more;
                for event in events {
                    hole |= self.0.event(event.clone()) == Outcome::Hole;
                }
                if let Some(draft) = draft {
                    self.0.piece(draft);
                }
                hole
            }
            ToDevice::Piece {
                conversation: of,
                piece,
            } if *of == conversation => self.0.piece(piece) == Outcome::Hole,
            ToDevice::Changed {
                conversation: summary,
            } if summary.id == conversation => summary.last > self.0.last(),
            ToDevice::Welcome { conversations, .. } => conversations
                .iter()
                .any(|c| c.id == conversation && c.last > self.0.last()),
            _ => false,
        };
        lacks.then(|| FromDevice::Read {
            conversation,
            after: self.0.last(),
        })
    }

    /// Takes what arrives until `done`.
    pub async fn follow(
        &mut self,
        device: &mut Device,
        conversation: ConversationId,
        done: impl Fn(&Conversation) -> bool,
    ) {
        while !done(&self.0) {
            let message = device.next().await.expect("the connection ended");
            if let Some(ask) = self.take(conversation, &message) {
                device.send(&ask).await;
            }
        }
    }

    pub async fn read(&mut self, device: &mut Device, conversation: ConversationId) {
        let after = self.0.last();
        device
            .send(&FromDevice::Read {
                conversation,
                after,
            })
            .await;
    }

    pub fn texts(&self) -> Vec<&str> {
        self.0.messages().iter().map(|m| m.text.as_str()).collect()
    }
}

/// What the database holds, as a device that read it all from the start would.
pub async fn stored(t: &Fresh, who: AccountId, conversation: ConversationId) -> Conversation {
    let mut whole = Conversation::default();
    loop {
        let page = t.db.read(who, conversation, whole.last()).await.unwrap();
        for event in page.events {
            assert_eq!(whole.event(event), Outcome::Applied);
        }
        if !page.more {
            return whole;
        }
    }
}
