//! A stand-in for the server that follows the contract and can lose, delay, repeat and cut. It talks WebSocket over
//! lines in memory, so that the clock of a test can be paused, or over a real socket.

// Each file of tests uses a part of it.
#![allow(dead_code)]

use std::collections::{BTreeMap, HashMap};
use std::future::pending;
use std::io;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio::time::sleep;
use tokio_tungstenite::tungstenite::Message as Frame;
use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tokio_tungstenite::tungstenite::http::StatusCode;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use vera_device::{Config, Dialing, Key, Network, Stream};
use vera_domain::conversation::{Conversation, Message};
use vera_protocol::{
    AccountId, Agent, AgentId, Asked, Author, Character, Colour, Computer, ComputerId,
    ConversationId, Ending, Event, Figure, FromDevice, Look, MessageId, Now, Piece, Progress,
    Reach, Refusal, Role, Space, SpaceId, SpaceKind, Summary, TOO_MANY_CONNECTIONS, ToDevice,
    Unseen, What,
};

pub const TOKEN: &str = "a-token-for-tests";

/// Chance with a seed, so that a failure can be run again.
pub struct Chance(u64);

impl Chance {
    pub fn new(seed: u64) -> Self {
        Self(seed.max(1))
    }

    pub fn below(&mut self, limit: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % limit
    }
}

#[derive(Default, Clone, Copy)]
pub struct Faults {
    /// Out of a hundred frames, in either direction. `Welcome`, `Changed`, `Gone` and `Refused` are never lost.
    pub lose: u64,
    pub repeat: u64,
    /// The longest wait before a frame leaves the server, in milliseconds. Order is kept, as on a socket.
    pub delay: u64,
}

pub struct Talk {
    pub summary: Summary,
    pub events: Vec<Event>,
    /// The answer being written, with its text so far.
    pub writing: Option<(MessageId, String)>,
}

enum Down {
    Say(ToDevice),
    /// The line drops.
    Cut,
    /// The line stays and nothing passes, as in a tunnel.
    Silence,
    /// Closed as one connection too many.
    PutOut,
}

struct Line {
    device: String,
    down: mpsc::UnboundedSender<Down>,
}

pub struct World {
    pub account: AccountId,
    pub space: Space,
    /// The agents of the space, said after `Welcome`.
    pub agents: Vec<Agent>,
    pub talks: BTreeMap<ConversationId, Talk>,
    lines: Vec<Line>,
    pub faults: Faults,
    chance: Chance,
    /// Nobody can connect.
    pub unreachable: bool,
    /// Everything devices asked, with who asked.
    pub heard: Vec<(String, FromDevice)>,
    /// The `n` of each message taken.
    taken: HashMap<(ConversationId, MessageId), i64>,
    /// A `Say` whose text holds the word is refused this way, that many times.
    pub refuse: Vec<(String, Refusal, usize)>,
    /// Conversations in one part of `Welcome`.
    pub in_a_part: usize,
    /// Events in one answer to `Read`.
    pub in_a_page: usize,
    /// This many requests to `Read` are refused with `Later`.
    pub later_reads: usize,
    /// Says are read and not answered.
    pub mute: bool,
    /// Bytes a second in each direction, 0 for no limit.
    pub slow: u64,
    /// A text of `Welcome` that is changed on its way into another.
    pub garble: Option<(String, String)>,
    /// The line drops after this many parts of `Welcome`.
    pub welcome_cut_after: Option<usize>,
    /// The line drops when a `Say` arrives.
    pub drop_on_say: bool,
    /// The signs of life devices asked for, and the lines they tried to open.
    pub pings: usize,
    pub dials: usize,
}

#[derive(Clone)]
pub struct Stand(Arc<Mutex<World>>);

impl Stand {
    pub fn new(seed: u64) -> Self {
        Self(Arc::new(Mutex::new(World {
            account: AccountId::new(),
            space: Space {
                id: SpaceId::new(),
                kind: SpaceKind::Team,
                name: "Studio Nord".into(),
                role: Role::Member,
            },
            agents: Vec::new(),
            talks: BTreeMap::new(),
            lines: Vec::new(),
            faults: Faults::default(),
            chance: Chance::new(seed),
            unreachable: false,
            heard: Vec::new(),
            taken: HashMap::new(),
            refuse: Vec::new(),
            in_a_part: 2,
            in_a_page: 7,
            later_reads: 0,
            mute: false,
            slow: 0,
            garble: None,
            welcome_cut_after: None,
            drop_on_say: false,
            pings: 0,
            dials: 0,
        })))
    }

    pub fn world(&self) -> MutexGuard<'_, World> {
        self.0.lock().unwrap()
    }

    /// The way of one device to this server.
    pub fn network(&self, device: &str) -> Way {
        Way {
            stand: self.clone(),
            device: device.into(),
        }
    }

    /// A new conversation, told to whoever is connected.
    pub fn talk(&self, title: &str) -> ConversationId {
        let mut world = self.world();
        let id = ConversationId::new();
        let summary = Summary {
            resumes_at: None,
            paying: false,
            mode: Default::default(),
            id,
            space: world.space.id,
            title: title.into(),
            reach: Reach::Space,
            last: 0,
            at: 0,
            agent: None,
            chat: false,
            origin: None,
            folder: None,
            unseen: None,
            yours: true,
            worker: None,
        };
        world.insert(summary);
        id
    }

    pub fn said(&self, talk: ConversationId, text: &str) -> MessageId {
        let message = MessageId::new();
        let author = Author::Person(AccountId::new());
        self.world().happen(
            talk,
            What::Said {
                message,
                author,
                text: text.into(),
                files: Vec::new(),
            },
        );
        message
    }

    /// An agent answers, piece by piece.
    pub async fn answer(&self, talk: ConversationId, words: usize, between: Duration) {
        let message = MessageId::new();
        let author = Author::Agent(AgentId::new());
        {
            let mut world = self.world();
            // One answer at a time in a conversation.
            match world.talks.get_mut(&talk) {
                Some(talk) if talk.writing.is_none() => {
                    talk.writing = Some((message, String::new()));
                }
                _ => return,
            }
            world.happen(talk, What::Began { message, author });
        }
        for word in 0..words {
            sleep(between).await;
            let mut world = self.world();
            let Some((_, text)) = world.talks.get_mut(&talk).and_then(|t| t.writing.as_mut())
            else {
                return;
            };
            let piece = Piece {
                message,
                from: text.len() as u64,
                text: format!("già {word} "),
            };
            text.push_str(&piece.text);
            world.tell(ToDevice::Piece {
                conversation: talk,
                piece,
            });
        }
        let mut world = self.world();
        let Some((_, text)) = world.talks.get_mut(&talk).and_then(|t| t.writing.take()) else {
            return;
        };
        world.happen(
            talk,
            What::Ended {
                message,
                text,
                how: Ending::Done,
            },
        );
    }

    /// A new agent of the space.
    pub fn agent(&self) -> AgentId {
        let mut world = self.world();
        let id = AgentId::new();
        let space = world.space.id;
        world.agents.push(Agent {
            id,
            name: "Mattia".into(),
            look: Look {
                colour: Colour::Blue,
                figure: Figure::Character(Character::Pebble),
            },
            space: Some(space),
        });
        id
    }

    /// Work ends in a conversation, and it is said to be news.
    pub fn ended(&self, talk: ConversationId, ending: Ending) {
        let mut world = self.world();
        let n = world.happen(
            talk,
            What::Turn {
                ending,
                error: None,
                model: None,
                usage: Default::default(),
                paid: None,
            },
        );
        world.unseen(talk, Some(Unseen { ending, n }));
    }

    /// An agent is at work, or not, on the computer of a conversation.
    pub fn working(&self, talk: ConversationId, working: bool) {
        let now = Now {
            without: None,
            computer: Some(Computer {
                id: ComputerId::new(),
                name: "Portatile".into(),
                on: true,
                waiting: false,
                since: 0,
                missing: None,
                machine: None,
            }),
            progress: Progress {
                working,
                ..Progress::default()
            },
        };
        self.world().tell(ToDevice::Now {
            conversation: talk,
            now,
        });
    }

    pub fn gone(&self, talk: ConversationId) {
        let mut world = self.world();
        world.talks.remove(&talk);
        world.tell(ToDevice::Gone { conversation: talk });
    }

    pub fn cut(&self, device: Option<&str>) {
        self.end(device, || Down::Cut);
    }

    pub fn put_out(&self, device: &str) {
        self.end(Some(device), || Down::PutOut);
    }

    pub fn silence(&self, device: Option<&str>) {
        self.end(device, || Down::Silence);
    }

    fn end(&self, device: Option<&str>, how: fn() -> Down) {
        self.world().lines.retain(|line| {
            let hit = device.is_none_or(|device| line.device == device);
            if hit {
                let _ = line.down.send(how());
            }
            !hit
        });
    }

    /// What the server holds of a conversation, as a device should draw it.
    pub fn messages(&self, talk: ConversationId) -> Vec<Message> {
        let mut conversation = Conversation::default();
        for event in &self.world().talks[&talk].events {
            conversation.event(event.clone());
        }
        conversation.messages().to_vec()
    }

    pub fn reads(&self, device: &str) -> Vec<(ConversationId, i64)> {
        self.world()
            .heard
            .iter()
            .filter_map(|(who, said)| match said {
                FromDevice::Read {
                    conversation,
                    after,
                } if who == device => Some((*conversation, *after)),
                _ => None,
            })
            .collect()
    }

    /// Serves one line until it ends.
    pub async fn serve<S: AsyncRead + AsyncWrite + Unpin>(self, line: S, device: String) {
        // The signature the library asks for.
        #[allow(clippy::result_large_err)]
        let check = |request: &Request, response: Response| {
            let bearer = format!("Bearer {TOKEN}");
            if request.uri().path() == "/live"
                && request
                    .headers()
                    .get("authorization")
                    .is_some_and(|given| given.as_bytes() == bearer.as_bytes())
            {
                Ok(response)
            } else {
                let mut refusal = ErrorResponse::new(None);
                *refusal.status_mut() = StatusCode::UNAUTHORIZED;
                Err(refusal)
            }
        };
        let Ok(mut socket) = tokio_tungstenite::accept_hdr_async(line, check).await else {
            return;
        };
        let (down, mut to_send) = mpsc::unbounded_channel();
        self.world().lines.push(Line {
            device: device.clone(),
            down: down.clone(),
        });
        loop {
            tokio::select! {
                frame = socket.next() => {
                    let Some(Ok(frame)) = frame else { return };
                    if matches!(frame, Frame::Ping(_)) {
                        self.world().pings += 1;
                    }
                    let Frame::Text(text) = frame else { continue };
                    let said: FromDevice = serde_json::from_str(&text).unwrap();
                    let times = {
                        let mut world = self.world();
                        world.heard.push((device.clone(), said.clone()));
                        if matches!(said, FromDevice::Hello { .. }) { 1 } else { world.times() }
                    };
                    for _ in 0..times {
                        self.world().answer_to(&said, &down);
                    }
                }
                Some(next) = to_send.recv() => match next {
                    Down::Cut => return,
                    Down::Silence => pending::<()>().await,
                    Down::PutOut => {
                        let close = CloseFrame {
                            code: TOO_MANY_CONNECTIONS.into(),
                            reason: "too many".into(),
                        };
                        let _ = socket.send(Frame::Close(Some(close))).await;
                        return;
                    }
                    Down::Say(say) => {
                        let (wait, times) = {
                            let mut world = self.world();
                            let delay = world.faults.delay;
                            let wait = if delay == 0 { 0 } else { world.chance.below(delay) };
                            let firm = matches!(
                                say,
                                ToDevice::Welcome { .. }
                                    | ToDevice::Changed { .. }
                                    | ToDevice::Gone { .. }
                                    | ToDevice::Refused { .. }
                            );
                            (wait, if firm { 1 } else { world.times() })
                        };
                        if wait > 0 {
                            sleep(Duration::from_millis(wait)).await;
                        }
                        let mut json = serde_json::to_string(&say).unwrap();
                        if matches!(say, ToDevice::Welcome { .. })
                            && let Some((from, to)) = &self.world().garble
                        {
                            json = json.replace(from, to);
                        }
                        for _ in 0..times {
                            if socket.send(Frame::text(json.clone())).await.is_err() {
                                return;
                            }
                        }
                    }
                },
            }
        }
    }
}

impl World {
    /// How many times a frame arrives: not at all, once, or twice.
    fn times(&mut self) -> usize {
        let dice = self.chance.below(100);
        if dice < self.faults.lose {
            0
        } else if dice < self.faults.lose + self.faults.repeat {
            2
        } else {
            1
        }
    }

    fn insert(&mut self, summary: Summary) {
        self.tell(ToDevice::Changed {
            conversation: summary.clone(),
        });
        self.talks.insert(
            summary.id,
            Talk {
                summary,
                events: Vec::new(),
                writing: None,
            },
        );
    }

    fn unseen(&mut self, talk: ConversationId, unseen: Option<Unseen>) {
        if let Some(held) = self.talks.get_mut(&talk) {
            held.summary.unseen = unseen;
            let conversation = held.summary.clone();
            self.tell(ToDevice::Changed { conversation });
        }
    }

    /// Says something to every device.
    pub fn tell(&mut self, say: ToDevice) {
        self.lines
            .retain(|line| line.down.send(Down::Say(say.clone())).is_ok());
    }

    /// Adds an event to a conversation and tells whoever is there.
    pub fn happen(&mut self, talk: ConversationId, what: What) -> i64 {
        let Some(held) = self.talks.get_mut(&talk) else {
            return 0;
        };
        let n = held.summary.last + 1;
        let event = Event {
            n,
            at: 1_798_761_600_000 + n,
            what,
        };
        held.summary.last = n;
        held.summary.at = event.at;
        held.events.push(event.clone());
        self.tell(ToDevice::Events {
            conversation: talk,
            events: vec![event],
            draft: None,
            more: false,
        });
        n
    }

    fn answer_to(&mut self, said: &FromDevice, down: &mpsc::UnboundedSender<Down>) {
        let reply = |say| drop(down.send(Down::Say(say)));
        match said {
            FromDevice::Hello { .. } => {
                let all: Vec<Summary> = self.talks.values().map(|t| t.summary.clone()).collect();
                let mut parts: Vec<&[Summary]> = all.chunks(self.in_a_part).collect();
                if parts.is_empty() {
                    parts.push(&[]);
                }
                let count = parts.len();
                let agents = self.agents.clone();
                for (at, part) in parts.into_iter().enumerate() {
                    if self.welcome_cut_after == Some(at) {
                        let _ = down.send(Down::Cut);
                        return;
                    }
                    reply(ToDevice::Welcome {
                        account: self.account,
                        spaces: if at == 0 {
                            vec![self.space.clone()]
                        } else {
                            Vec::new()
                        },
                        conversations: part.to_vec(),
                        more: at + 1 < count,
                    });
                }
                if !agents.is_empty() {
                    reply(ToDevice::Team {
                        programs: Vec::new(),
                        agents,
                        computers: Vec::new(),
                    });
                }
            }
            &FromDevice::Read {
                conversation,
                after,
            } => {
                let Some(talk) = self.talks.get(&conversation) else {
                    reply(ToDevice::Refused {
                        asked: Asked::Conversation { conversation },
                        why: Refusal::Unknown,
                    });
                    return;
                };
                if self.later_reads > 0 {
                    self.later_reads -= 1;
                    reply(ToDevice::Refused {
                        asked: Asked::Conversation { conversation },
                        why: Refusal::Later,
                    });
                    return;
                }
                let mut rest = talk.events.iter().filter(|e| e.n > after);
                let events: Vec<Event> = rest.by_ref().take(self.in_a_page).cloned().collect();
                let more = rest.next().is_some();
                let draft = talk
                    .writing
                    .as_ref()
                    .filter(|_| !more)
                    .map(|(message, text)| Piece {
                        message: *message,
                        from: 0,
                        text: text.clone(),
                    });
                reply(ToDevice::Events {
                    conversation,
                    events,
                    draft,
                    more,
                });
            }
            FromDevice::Start {
                conversation,
                space,
                title,
                reach,
                agent,
                chat,
                origin,
                folder,
            } => {
                if *space != self.space.id {
                    reply(ToDevice::Refused {
                        asked: Asked::Conversation {
                            conversation: *conversation,
                        },
                        why: Refusal::Unknown,
                    });
                    return;
                }
                if !self.talks.contains_key(conversation) {
                    self.insert(Summary {
                        mode: Default::default(),
                        id: *conversation,
                        space: *space,
                        title: title.clone(),
                        reach: *reach,
                        last: 0,
                        at: 0,
                        agent: *agent,
                        chat: *chat,
                        origin: *origin,
                        folder: folder.clone(),
                        unseen: None,
                        resumes_at: None,
                        paying: false,
                        yours: true,
                        worker: None,
                    });
                }
                reply(ToDevice::Started {
                    conversation: *conversation,
                });
            }
            FromDevice::Say {
                conversation,
                message,
                text,
                ..
            } => {
                if self.drop_on_say {
                    let _ = down.send(Down::Cut);
                }
                if self.mute || self.drop_on_say {
                    return;
                }
                let (conversation, message) = (*conversation, *message);
                let asked = Asked::Message {
                    conversation,
                    message,
                };
                if let Some((_, why, left)) = self
                    .refuse
                    .iter_mut()
                    .find(|(word, _, left)| *left > 0 && text.contains(word.as_str()))
                {
                    *left -= 1;
                    let why = *why;
                    reply(ToDevice::Refused { asked, why });
                    return;
                }
                if !self.talks.contains_key(&conversation) {
                    reply(ToDevice::Refused {
                        asked,
                        why: Refusal::Unknown,
                    });
                    return;
                }
                let n = match self.taken.get(&(conversation, message)) {
                    Some(&n) => n,
                    None => {
                        let what = What::Said {
                            message,
                            author: Author::Person(self.account),
                            text: text.clone(),
                            files: Vec::new(),
                        };
                        let n = self.happen(conversation, what);
                        self.taken.insert((conversation, message), n);
                        n
                    }
                };
                reply(ToDevice::Taken {
                    conversation,
                    message,
                    n,
                });
            }
            &FromDevice::Seen {
                conversation,
                action,
                n,
            } => {
                let end = self.talks.get(&conversation).and_then(|t| t.summary.unseen);
                if end.is_some_and(|end| end.n <= n) {
                    self.unseen(conversation, None);
                }
                reply(ToDevice::Done {
                    conversation,
                    action,
                });
            }
            // What only a server with agents answers.
            _ => {}
        }
    }
}

pub struct Way {
    stand: Stand,
    device: String,
}

impl Network for Way {
    fn dial(&self, _host: &str, _port: u16) -> Dialing {
        let (stand, device) = (self.stand.clone(), self.device.clone());
        Box::pin(async move {
            let (unreachable, slow) = {
                let mut world = stand.world();
                world.dials += 1;
                (world.unreachable, world.slow)
            };
            if unreachable {
                return Err(io::ErrorKind::ConnectionRefused.into());
            }
            let (here, mut there) = tokio::io::duplex(1 << 20);
            if slow > 0 {
                // A narrow road in the middle, with room to wait in as the buffers of a system have.
                let (near, far) = tokio::io::duplex(1 << 20);
                let (from_device, to_device) = tokio::io::split(there);
                let (from_server, to_server) = tokio::io::split(near);
                tokio::spawn(trickle(from_device, to_server, slow));
                tokio::spawn(trickle(from_server, to_device, slow));
                there = far;
            }
            tokio::spawn(stand.serve(there, device));
            Ok(Box::new(here) as Box<dyn Stream>)
        })
    }
}

async fn trickle(mut from: impl AsyncRead + Unpin, mut to: impl AsyncWrite + Unpin, rate: u64) {
    let mut part = [0; 1024];
    while let Ok(count @ 1..) = from.read(&mut part).await {
        sleep(Duration::from_micros(count as u64 * 1_000_000 / rate)).await;
        if to.write_all(&part[..count]).await.is_err() {
            return;
        }
    }
}

/// The folder of one device, removed at the end of the test.
pub struct Folder(pub PathBuf);

impl Folder {
    pub fn new() -> Self {
        let path = std::env::temp_dir().join(format!("vera-device-{}", MessageId::new().0));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    pub fn config(&self) -> Config {
        Config {
            folder: self.0.clone(),
            server: "http://127.0.0.1:1".into(),
            account: "luca".into(),
            token: TOKEN.into(),
            key: Key::new([7; 32]),
        }
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
