//! One device's connection. Reading goes on while the server works, so that a ping is answered at once. Requests are
//! done one at a time: a few wait in the connection and the rest in the network, and what changes waits in the hub,
//! which has a limit too. A device that cannot keep up is let go: it connects again and asks for what it lacks.

use axum::{
    body::Bytes,
    extract::ws::{CloseFrame, Message, WebSocket, close_code},
};
use futures_util::{
    SinkExt, StreamExt,
    stream::{SplitSink, SplitStream},
};
use std::{
    collections::{HashMap, HashSet},
    convert::Infallible,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use tokio::{
    sync::{broadcast, mpsc},
    time::{self, Instant, MissedTickBehavior},
};
use vera_database::{Database, Error, Note, Session};
use vera_protocol::{Asked, ConversationId, FromDevice, Refusal, SpaceId, ToDevice, VERSION};

const HELLO_WITHIN: Duration = Duration::from_secs(10);
/// How long a device may take to receive one message.
const PATIENCE: Duration = Duration::from_secs(30);
/// A device that answered none of two of these is gone.
const PING_EVERY: Duration = Duration::from_secs(30);
/// Requests read and not yet done. With this many the device is not read any more until one is done.
const WAITING_REQUESTS: usize = 16;
/// Conversations in one part of a `Welcome`.
const WELCOME_PART: usize = 500;

/// Why a connection ends.
enum End {
    /// The device is gone, or cannot be reached.
    Left,
    Close(u16, &'static str),
    Failed(Error),
}

impl From<Error> for End {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

struct Device {
    socket: SplitSink<WebSocket, Message>,
    db: Database,
    session: Session,
    /// The spaces its person is in. A change to them ends the connection.
    spaces: HashSet<SpaceId>,
    /// What its person may see, with the number of the last event the device was told of in each.
    told: HashMap<ConversationId, i64>,
}

pub async fn serve(
    socket: WebSocket,
    db: Database,
    session: Session,
    notes: broadcast::Receiver<Note>,
) {
    let (socket, incoming) = socket.split();
    let mut device = Device {
        socket,
        db,
        session,
        spaces: HashSet::new(),
        told: HashMap::new(),
    };
    let heard = AtomicBool::new(false);
    let (requests, waiting) = mpsc::channel(WAITING_REQUESTS);
    // Only `run` ends the connection. Reading is stopped with it, work on the database is never stopped halfway.
    let ended = tokio::select! {
        never = read(incoming, requests, &heard) => match never {},
        ended = device.run(waiting, notes, &heard) => ended,
    };
    let Err(end) = ended;
    let (code, reason) = match end {
        End::Left => return,
        End::Close(code, reason) => (code, reason),
        End::Failed(error) => {
            tracing::error!("a connection failed: {error}");
            (close_code::ERROR, "connect again")
        }
    };
    let close = CloseFrame {
        code,
        reason: reason.into(),
    };
    // It is over whether or not the device hears it.
    let _ = device.put(Message::Close(Some(close))).await;
}

/// Reads what the device sends, which also answers its pings, and notes that it was heard. What ends the connection
/// waits its turn behind the requests that came before.
async fn read(
    mut incoming: SplitStream<WebSocket>,
    requests: mpsc::Sender<Result<FromDevice, End>>,
    heard: &AtomicBool,
) -> Infallible {
    loop {
        let frame = incoming.next().await;
        heard.store(true, Ordering::Relaxed);
        let request = match frame {
            Some(Ok(Message::Text(text))) => serde_json::from_str(&text)
                .map_err(|_| End::Close(close_code::POLICY, "not a message of the protocol")),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Binary(_))) => Err(End::Close(close_code::UNSUPPORTED, "text only")),
            Some(Ok(Message::Close(_)) | Err(_)) | None => Err(End::Left),
        };
        let last = request.is_err();
        // Sending fails only when `run` is over, and then this is stopped too.
        if requests.send(request).await.is_err() || last {
            std::future::pending::<()>().await;
        }
    }
}

impl Device {
    async fn run(
        &mut self,
        mut requests: mpsc::Receiver<Result<FromDevice, End>>,
        mut notes: broadcast::Receiver<Note>,
        heard: &AtomicBool,
    ) -> Result<Infallible, End> {
        let over = time::sleep(self.session.lasts);
        let first = time::timeout(HELLO_WITHIN, requests.recv()).await;
        self.hello(first.ok().flatten().ok_or(End::Left)??).await?;
        self.welcome().await?;
        let mut ping = time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut unanswered = 0;
        let mut over = std::pin::pin!(over);
        loop {
            tokio::select! {
                request = requests.recv() => self.answer(request.ok_or(End::Left)??).await?,
                note = notes.recv() => match note {
                    Ok(note) => self.tell(note).await?,
                    // Changes were lost, or this device fell too far behind.
                    Err(_) => return Err(End::Close(close_code::RESTART, "connect again")),
                },
                _ = ping.tick() => {
                    if heard.swap(false, Ordering::Relaxed) {
                        unanswered = 0;
                    }
                    if unanswered == 2 {
                        return Err(End::Left);
                    }
                    unanswered += 1;
                    self.put(Message::Ping(Bytes::new())).await?;
                }
                () = &mut over => return Err(End::Close(close_code::POLICY, "the session is over")),
            }
        }
    }

    async fn put(&mut self, message: Message) -> Result<(), End> {
        match time::timeout(PATIENCE, self.socket.send(message)).await {
            Ok(Ok(())) => Ok(()),
            _ => Err(End::Left),
        }
    }

    async fn send(&mut self, message: &ToDevice) -> Result<(), End> {
        let text = serde_json::to_string(message).expect("every message can be written as JSON");
        self.put(Message::Text(text.into())).await
    }

    async fn hello(&mut self, first: FromDevice) -> Result<(), End> {
        match first {
            FromDevice::Hello { protocol } if protocol >= VERSION => Ok(()),
            FromDevice::Hello { .. } => {
                let refused = ToDevice::Refused {
                    asked: Asked::Hello,
                    why: Refusal::Outdated,
                };
                self.send(&refused).await?;
                Err(End::Close(close_code::POLICY, "update the app"))
            }
            _ => Err(End::Close(close_code::POLICY, "hello comes first")),
        }
    }

    async fn welcome(&mut self) -> Result<(), End> {
        let account = self.session.account;
        let spaces = self.db.spaces(account).await?;
        self.spaces = spaces.iter().map(|space| space.id).collect();
        let mut rest = self.db.summaries(account).await?;
        self.told = rest.iter().map(|c| (c.id, c.last)).collect();
        loop {
            let later = rest.split_off(rest.len().min(WELCOME_PART));
            let more = !later.is_empty();
            let part = ToDevice::Welcome {
                account,
                spaces: spaces.clone(),
                conversations: rest,
                more,
            };
            self.send(&part).await?;
            if !more {
                return Ok(());
            }
            rest = later;
        }
    }

    async fn answer(&mut self, request: FromDevice) -> Result<(), End> {
        let account = self.session.account;
        match request {
            FromDevice::Hello { .. } => Err(End::Close(close_code::POLICY, "hello comes once")),
            FromDevice::Read {
                conversation,
                after,
            } => match self.db.read(account, conversation, after.max(0)).await {
                Ok(page) => {
                    // Up to the end: what it holds now need not be sent again by itself.
                    if !page.more
                        && let Some(last) = page.events.last()
                        && let Some(told) = self.told.get_mut(&conversation)
                    {
                        *told = last.n.max(*told);
                    }
                    let events = ToDevice::Events {
                        conversation,
                        events: page.events,
                        draft: page.draft,
                        more: page.more,
                    };
                    self.send(&events).await
                }
                Err(error) => {
                    self.refuse(Asked::Conversation { conversation }, error)
                        .await
                }
            },
            FromDevice::Start {
                conversation,
                space,
                title,
                reach,
            } => {
                let started = self
                    .db
                    .start(account, conversation, space, &title, reach)
                    .await;
                match started {
                    Ok(()) => self.send(&ToDevice::Started { conversation }).await,
                    Err(error) => {
                        self.refuse(Asked::Conversation { conversation }, error)
                            .await
                    }
                }
            }
            FromDevice::Say {
                conversation,
                message,
                text,
            } => match self.db.say(account, conversation, message, &text).await {
                Ok(n) => {
                    let taken = ToDevice::Taken {
                        conversation,
                        message,
                        n,
                    };
                    self.send(&taken).await
                }
                Err(error) => {
                    let asked = Asked::Message {
                        conversation,
                        message,
                    };
                    self.refuse(asked, error).await
                }
            },
        }
    }

    /// Tells the device why its request was not done. Anything else that went wrong ends the connection.
    async fn refuse(&mut self, asked: Asked, error: Error) -> Result<(), End> {
        let why = match error {
            Error::No(why) => why,
            Error::Busy => Refusal::Later,
            error => return Err(error.into()),
        };
        self.send(&ToDevice::Refused { asked, why }).await
    }

    /// Passes a change on to the device, if it concerns what its person may see.
    async fn tell(&mut self, note: Note) -> Result<(), End> {
        let account = self.session.account;
        match note {
            Note::Event { conversation } if self.told.contains_key(&conversation) => {
                self.events(conversation).await
            }
            Note::Piece { conversation, from } if self.told.contains_key(&conversation) => {
                match self.db.piece_at(account, conversation, from).await {
                    Ok(Some(piece)) => {
                        let piece = ToDevice::Piece {
                            conversation,
                            piece,
                        };
                        self.send(&piece).await
                    }
                    // The answer is over, or the conversation is gone: another change says so.
                    Ok(None) | Err(Error::No(_)) => Ok(()),
                    Err(error) => Err(error.into()),
                }
            }
            Note::Conversation {
                space,
                conversation,
            } if self.spaces.contains(&space) || self.told.contains_key(&conversation) => {
                match self.db.summary(account, conversation).await? {
                    Some(summary) => {
                        self.told.entry(conversation).or_insert(summary.last);
                        let changed = ToDevice::Changed {
                            conversation: summary,
                        };
                        self.send(&changed).await
                    }
                    None => self.gone(conversation).await,
                }
            }
            // The next `Welcome` says what is so now.
            Note::Membership { account: whose } if whose == account => {
                Err(End::Close(close_code::RESTART, "connect again"))
            }
            Note::Session { session } if session == self.session.id => {
                Err(End::Close(close_code::POLICY, "the session is closed"))
            }
            _ => Ok(()),
        }
    }

    /// Sends the events the device was not told of.
    async fn events(&mut self, conversation: ConversationId) -> Result<(), End> {
        let Some(&(mut after)) = self.told.get(&conversation) else {
            return Ok(());
        };
        loop {
            let page = match self
                .db
                .read(self.session.account, conversation, after)
                .await
            {
                Ok(page) => page,
                Err(Error::No(_)) => return self.gone(conversation).await,
                Err(error) => return Err(error.into()),
            };
            let Some(last) = page.events.last() else {
                return Ok(());
            };
            after = last.n;
            let more = page.more;
            let events = ToDevice::Events {
                conversation,
                events: page.events,
                draft: page.draft,
                more,
            };
            self.send(&events).await?;
            self.told.insert(conversation, after);
            if !more {
                return Ok(());
            }
        }
    }

    async fn gone(&mut self, conversation: ConversationId) -> Result<(), End> {
        match self.told.remove(&conversation) {
            Some(_) => self.send(&ToDevice::Gone { conversation }).await,
            None => Ok(()),
        }
    }
}
