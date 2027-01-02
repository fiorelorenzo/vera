//! One device's connection. Three things go on together: reading what the device sends, which also answers its
//! pings; hearing what changes; and serving, one request or change at a time. A few requests wait in the connection
//! and the rest in the network, and changes are gathered in `News`, so that a device that cannot keep up holds back
//! nothing but itself. Only serving ends a connection, and never halfway through work on the database.

use super::{
    news::{Job, News},
    shared::{Account, Closing, Seat, Shared, close},
};
use crate::limit::lock;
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
    future,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{
    sync::{Notify, SemaphorePermit, broadcast, mpsc, watch},
    time::{self, Instant, MissedTickBehavior},
};
use vera_database::{Database, Error, Look, Note, Session, StartWith};
use vera_protocol::{
    Asked, ConversationId, FromDevice, LONGEST_MESSAGE, LONGEST_TITLE, MOST_FILES, MessageId,
    Refusal, TOO_MANY_CONNECTIONS, ToDevice, VERSION, What, Where,
};

const HELLO_WITHIN: Duration = Duration::from_secs(10);
/// How long a device may take to receive one message.
const PATIENCE: Duration = Duration::from_secs(30);
/// How long a closing connection waits to say why.
const LAST_WORDS: Duration = Duration::from_secs(5);
/// A device that answered none of two of these is gone.
const PING_EVERY: Duration = Duration::from_secs(30);
/// Every this many, five minutes, the session says that it was used: what its person sees in their list of devices.
const USED_EVERY: u32 = 10;
/// Requests read and not yet done. With this many the device is not read any more until one is done.
const WAITING_REQUESTS: usize = 4;
/// Differences one device waits for at once.
const LOOKING: usize = 32;
/// Conversations in one part of a `Welcome`.
const WELCOME_PART: usize = 500;
/// The wait before a change is passed on again, when the database had no room for it.
const BUSY_AGAIN: Duration = Duration::from_millis(500);

/// The device connects again, and the next `Welcome` says what is so then.
const AGAIN: Closing = (close_code::RESTART, "connect again");
pub const TOO_MANY: Closing = (TOO_MANY_CONNECTIONS, "too many connections of this account");

/// Why a connection ends.
enum End {
    /// The device is gone, or cannot be reached.
    Left,
    Close(Closing),
    Failed(Error),
}

impl From<Error> for End {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

/// What waits to be answered. What is too long is not kept while it waits.
#[derive(Debug, PartialEq)]
enum Queued {
    Request(FromDevice),
    TooLong(Asked),
}

fn admit(request: FromDevice) -> Queued {
    match request {
        FromDevice::Say {
            conversation,
            message,
            ref text,
            ref files,
        }
        | FromDevice::Queue {
            conversation,
            message,
            ref text,
            ref files,
        } if text.len() > LONGEST_MESSAGE || files.len() > MOST_FILES => {
            Queued::TooLong(Asked::Message {
                conversation,
                message,
            })
        }
        FromDevice::Start {
            conversation,
            ref title,
            ..
        } if title.chars().count() > LONGEST_TITLE => {
            Queued::TooLong(Asked::Conversation { conversation })
        }
        request => Queued::Request(request),
    }
}

/// Which request a refusal of this one is about.
fn asked(request: &FromDevice) -> Asked {
    match *request {
        FromDevice::Hello { .. } => Asked::Hello,
        FromDevice::Read { conversation, .. }
        | FromDevice::Start { conversation, .. }
        | FromDevice::Open { conversation, .. }
        | FromDevice::Review { conversation }
        | FromDevice::ReviewFile { conversation, .. } => Asked::Conversation { conversation },
        FromDevice::Say {
            conversation,
            message,
            ..
        }
        | FromDevice::Queue {
            conversation,
            message,
            ..
        } => Asked::Message {
            conversation,
            message,
        },
        FromDevice::SendNow {
            conversation,
            action,
            ..
        }
        | FromDevice::TakeBack {
            conversation,
            action,
            ..
        }
        | FromDevice::Stop {
            conversation,
            action,
            ..
        }
        | FromDevice::Decide {
            conversation,
            action,
            ..
        }
        | FromDevice::Answer {
            conversation,
            action,
            ..
        }
        | FromDevice::Dismiss {
            conversation,
            action,
            ..
        }
        | FromDevice::StopRunning {
            conversation,
            action,
            ..
        }
        | FromDevice::AnswerOffer {
            conversation,
            action,
            ..
        }
        | FromDevice::WorkIn {
            conversation,
            action,
            ..
        }
        | FromDevice::SetMode {
            conversation,
            action,
            ..
        }
        | FromDevice::SetFolder {
            conversation,
            action,
            ..
        }
        | FromDevice::Merge {
            conversation,
            action,
            ..
        }
        | FromDevice::Seen {
            conversation,
            action,
            ..
        } => Asked::Action {
            conversation,
            action,
        },
    }
}

/// The changes gathered for one device, and the word that there are some.
#[derive(Default)]
struct Inbox {
    news: Mutex<News>,
    some: Notify,
}

struct Device {
    socket: SplitSink<WebSocket, Message>,
    db: Database,
    session: Session,
    shared: Arc<Shared>,
    account: Arc<Account>,
    /// Set from outside the queue of requests and changes, so that it holds before the next of either.
    closing: watch::Receiver<Option<Closing>>,
    /// What its person may see, with the number of the last event the device was told of in each.
    told: HashMap<ConversationId, i64>,
    /// The person was told of an agent or a computer, and is told when there is none any more.
    team_told: bool,
    /// The differences asked of a computer and not here yet.
    looking: HashSet<(ConversationId, String, bool, bool)>,
}

pub async fn serve(
    socket: WebSocket,
    db: Database,
    session: Session,
    notes: broadcast::Receiver<Note>,
    shared: Arc<Shared>,
    seat: Seat,
) {
    let (socket, incoming) = socket.split();
    let mut device = Device {
        socket,
        db,
        session,
        shared,
        account: seat.account.clone(),
        closing: seat.closing.subscribe(),
        told: HashMap::new(),
        team_told: false,
        looking: HashSet::new(),
    };
    let inbox = Inbox::default();
    let heard = AtomicBool::new(false);
    let (requests, waiting) = mpsc::channel(WAITING_REQUESTS);
    let ended = tokio::select! {
        never = read(incoming, requests, &heard) => match never {},
        never = hear(notes, session, &inbox, &seat.closing) => match never {},
        ended = device.run(waiting, &inbox, &heard) => ended,
    };
    let Err(end) = ended;
    let (code, reason) = match end {
        End::Left => return,
        End::Close(closing) => closing,
        // What the person may do changed while their request was being done. The device asks again.
        End::Failed(Error::Refused) => {
            tracing::warn!("refused by the database halfway: the connection is closed");
            AGAIN
        }
        End::Failed(error) => {
            tracing::error!("a connection failed: {error}");
            (close_code::ERROR, "connect again")
        }
    };
    let last = Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }));
    // It is over whether or not the device hears it.
    let _ = time::timeout(LAST_WORDS, device.socket.send(last)).await;
}

/// Reads what the device sends, which also answers its pings, and notes that it was heard. What ends the connection
/// waits its turn behind the requests that came before.
async fn read(
    mut incoming: SplitStream<WebSocket>,
    requests: mpsc::Sender<Result<Queued, End>>,
    heard: &AtomicBool,
) -> Infallible {
    loop {
        let frame = incoming.next().await;
        heard.store(true, Ordering::Relaxed);
        let request = match frame {
            Some(Ok(Message::Text(text))) => serde_json::from_str(&text)
                .map(admit)
                .map_err(|_| End::Close((close_code::POLICY, "not a message of the protocol"))),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Binary(_))) => Err(End::Close((close_code::UNSUPPORTED, "text only"))),
            Some(Ok(Message::Close(_)) | Err(_)) | None => Err(End::Left),
        };
        let last = request.is_err();
        // Sending fails only when `run` is over, and then this is stopped too.
        if requests.send(request).await.is_err() || last {
            future::pending::<()>().await;
        }
    }
}

/// Takes every change as it comes, whatever the device is busy with, and says when the connection has to end: the
/// session is closed or over, or what the person is in a space changed.
async fn hear(
    mut notes: broadcast::Receiver<Note>,
    session: Session,
    inbox: &Inbox,
    closing: &watch::Sender<Option<Closing>>,
) -> Infallible {
    let over = time::sleep(session.lasts);
    let mut over = std::pin::pin!(over);
    let why = loop {
        let note = tokio::select! {
            note = notes.recv() => note,
            () = &mut over => break (close_code::POLICY, "the session is over"),
        };
        // Changes were lost.
        let Ok(note) = note else { break AGAIN };
        match note {
            Note::Session { session: closed } if closed == session.id => {
                break (close_code::POLICY, "the session is closed");
            }
            Note::Membership { account } if account == session.account => break AGAIN,
            note => {
                if lock(&inbox.news).hear(note, session.account) {
                    inbox.some.notify_one();
                }
            }
        }
    };
    close(closing, why);
    future::pending().await
}

/// Waits for a turn of the account in the database.
async fn turn(account: &Account) -> SemaphorePermit<'_> {
    account.turns.acquire().await.expect("it is never closed")
}

impl Device {
    async fn run(
        &mut self,
        mut requests: mpsc::Receiver<Result<Queued, End>>,
        inbox: &Inbox,
        heard: &AtomicBool,
    ) -> Result<Infallible, End> {
        let first = time::timeout(HELLO_WITHIN, requests.recv()).await;
        self.hello(first.ok().flatten().ok_or(End::Left)??).await?;
        self.welcome(inbox).await?;
        let mut ping = time::interval_at(Instant::now() + PING_EVERY, PING_EVERY);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut unanswered = 0;
        let mut pinged = 0;
        loop {
            self.still()?;
            tokio::select! {
                // The top of the loop says why.
                _ = self.closing.changed() => {}
                request = requests.recv() => {
                    let request = request.ok_or(End::Left)??;
                    self.still()?;
                    self.answer(request).await?;
                }
                () = inbox.some.notified() => self.pass_on(inbox).await?,
                _ = ping.tick() => {
                    if heard.swap(false, Ordering::Relaxed) {
                        unanswered = 0;
                    }
                    if unanswered == 2 {
                        return Err(End::Left);
                    }
                    unanswered += 1;
                    self.put(Message::Ping(Bytes::new())).await?;
                    pinged += 1;
                    if pinged % USED_EVERY == 0 {
                        let _turn = turn(&self.account).await;
                        match self.db.used(self.session.id).await {
                            // It says so again later.
                            Ok(()) | Err(Error::Busy) => {}
                            Err(error) => return Err(error.into()),
                        }
                    }
                }
            }
        }
    }

    /// Fails once the connection has to end.
    fn still(&self) -> Result<(), End> {
        match *self.closing.borrow() {
            Some(why) => Err(End::Close(why)),
            None => Ok(()),
        }
    }

    async fn put(&mut self, message: Message) -> Result<(), End> {
        self.still()?;
        let closing = &mut self.closing;
        let why = async {
            let why = closing
                .wait_for(Option::is_some)
                .await
                .ok()
                .and_then(|why| *why);
            match why {
                Some(why) => why,
                None => future::pending().await,
            }
        };
        tokio::select! {
            sent = time::timeout(PATIENCE, self.socket.send(message)) => match sent {
                Ok(Ok(())) => Ok(()),
                _ => Err(End::Left),
            },
            why = why => Err(End::Close(why)),
        }
    }

    async fn send(&mut self, message: &ToDevice) -> Result<(), End> {
        let text = serde_json::to_string(message).expect("every message can be written as JSON");
        self.put(Message::Text(text.into())).await
    }

    async fn hello(&mut self, first: Queued) -> Result<(), End> {
        match first {
            Queued::Request(FromDevice::Hello { protocol }) if protocol >= VERSION => Ok(()),
            Queued::Request(FromDevice::Hello { .. }) => {
                let refused = ToDevice::Refused {
                    asked: Asked::Hello,
                    why: Refusal::Outdated,
                };
                self.send(&refused).await?;
                Err(End::Close((close_code::POLICY, "update the app")))
            }
            _ => Err(End::Close((close_code::POLICY, "hello comes first"))),
        }
    }

    async fn welcome(&mut self, inbox: &Inbox) -> Result<(), End> {
        let account = self.session.account;
        let (spaces, mut rest) = loop {
            self.still()?;
            let all = async {
                let _turn = turn(&self.account).await;
                let spaces = self.db.spaces(account).await?;
                // Before the list is read, so that no change after it is taken for somebody else's.
                lock(&inbox.news).spaces = spaces.iter().map(|space| space.id).collect();
                Ok::<_, Error>((spaces, self.db.summaries(account).await?))
            };
            match all.await {
                Ok(all) => break all,
                Err(Error::Busy) => time::sleep(BUSY_AGAIN).await,
                Err(error) => return Err(error.into()),
            }
        };
        self.told = rest.iter().map(|c| (c.id, c.last)).collect();
        // Sent after the list, which they belong to.
        {
            let mut news = lock(&inbox.news);
            if rest.iter().any(|c| c.agent.is_some()) {
                news.again(Job::Nows);
            }
            news.again(Job::Team);
            inbox.some.notify_one();
        }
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

    async fn answer(&mut self, queued: Queued) -> Result<(), End> {
        let account = self.session.account;
        let request = match queued {
            Queued::Request(request) => request,
            Queued::TooLong(asked) => {
                let why = Refusal::TooLong;
                return self.send(&ToDevice::Refused { asked, why }).await;
            }
        };
        if !self
            .account
            .may_ask(matches!(request, FromDevice::Start { .. }))
        {
            let refused = ToDevice::Refused {
                asked: asked(&request),
                why: Refusal::Later,
            };
            return self.send(&refused).await;
        }
        let asked = asked(&request);
        // A device is held from when it enters, if at all, and a yes lifts it while it is connected.
        let seen = matches!(request, FromDevice::Seen { .. });
        if self.session.held_until.is_some()
            && (seen || self.works(&request).await?)
            && self.db.is_held(self.session.id).await?
        {
            // What happened stays new on the person's other devices: a device that waits marks nothing as read.
            if seen {
                return Ok(());
            }
            let why = Refusal::Held;
            return self.send(&ToDevice::Refused { asked, why }).await;
        }
        match request {
            FromDevice::Hello { .. } => Err(End::Close((close_code::POLICY, "hello comes once"))),
            FromDevice::Read {
                conversation,
                after,
            } => {
                let page = {
                    let _turn = turn(&self.account).await;
                    self.db.read(account, conversation, after.max(0)).await
                };
                match page {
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
                    Err(error) => self.refuse(asked, error).await,
                }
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
                let with = StartWith {
                    agent,
                    chat,
                    origin,
                    folder,
                };
                let started = {
                    let _turn = turn(&self.account).await;
                    self.db
                        .start_with(account, conversation, space, &title, reach, with)
                        .await
                };
                match started {
                    Ok(()) => self.send(&ToDevice::Started { conversation }).await,
                    Err(error) => self.refuse(asked, error).await,
                }
            }
            FromDevice::Say {
                conversation,
                message,
                text,
                files,
            } => {
                let said = {
                    let _turn = turn(&self.account).await;
                    self.db
                        .words(account, conversation, message, &text, &files, false)
                        .await
                };
                match said {
                    Ok(n) => self.taken(conversation, message, n).await,
                    Err(error) => self.refuse(asked, error).await,
                }
            }
            FromDevice::Queue {
                conversation,
                message,
                text,
                files,
            } => {
                let queued = {
                    let _turn = turn(&self.account).await;
                    self.db
                        .words(account, conversation, message, &text, &files, true)
                        .await
                };
                match queued {
                    Ok(n) => self.taken(conversation, message, n).await,
                    Err(error) => self.refuse(asked, error).await,
                }
            }
            // What a job changed comes from the person's computer: nothing of it to a device that waits for its yes,
            // and a no is said as nothing to be had, which is not a conversation that was refused.
            FromDevice::Review { conversation } => {
                let held = self.held().await?;
                let found = {
                    let _turn = turn(&self.account).await;
                    match held {
                        true => Ok(None),
                        false => self.db.review(account, conversation).await,
                    }
                };
                let (review, at) = match found {
                    Ok(found) => found.unzip(),
                    Err(Error::No(_)) => (None, None),
                    Err(error) => return self.refuse(asked, error).await,
                };
                self.send(&ToDevice::Review {
                    conversation,
                    review: review.map(Box::new),
                    at,
                })
                .await
            }
            FromDevice::ReviewFile {
                conversation,
                path,
                whole,
                unsaved,
            } => {
                let held = self.held().await?;
                let found = {
                    let _turn = turn(&self.account).await;
                    match held {
                        true => Ok(Look::Off),
                        false => {
                            self.db
                                .ask_diff(account, conversation, &path, whole, unsaved)
                                .await
                        }
                    }
                };
                let file = match found {
                    // More than a person opens at once: what is over is answered as not to be had, and asked again.
                    Ok(Look::Asked) if self.looking.len() < LOOKING => {
                        self.looking.insert((conversation, path, whole, unsaved));
                        return Ok(());
                    }
                    Ok(Look::Here(file)) => file,
                    Ok(Look::Asked | Look::Off) | Err(Error::No(_)) => None,
                    Err(error) => return self.refuse(asked, error).await,
                };
                self.send(&ToDevice::ReviewFile {
                    conversation,
                    path,
                    whole,
                    unsaved,
                    file,
                })
                .await
            }
            FromDevice::Open { conversation, step } => {
                let found = {
                    let _turn = turn(&self.account).await;
                    self.db.detail(account, conversation, &step).await
                };
                let (input, output) = match found {
                    Ok(found) => found,
                    Err(Error::No(_)) => (None, None),
                    Err(error) => return self.refuse(asked, error).await,
                };
                self.send(&ToDevice::Detail {
                    conversation,
                    step,
                    input,
                    output,
                })
                .await
            }
            action @ (FromDevice::SendNow { .. }
            | FromDevice::TakeBack { .. }
            | FromDevice::Stop { .. }
            | FromDevice::Decide { .. }
            | FromDevice::Answer { .. }
            | FromDevice::Dismiss { .. }
            | FromDevice::StopRunning { .. }
            | FromDevice::AnswerOffer { .. }
            | FromDevice::WorkIn { .. }
            | FromDevice::SetMode { .. }
            | FromDevice::SetFolder { .. }
            | FromDevice::Merge { .. }
            | FromDevice::Seen { .. }) => {
                let Asked::Action {
                    conversation,
                    action: id,
                } = asked
                else {
                    return Ok(());
                };
                let done = {
                    let _turn = turn(&self.account).await;
                    act(&self.db, self.session, action).await
                };
                match done {
                    Ok(()) => {
                        let done = ToDevice::Done {
                            conversation,
                            action: id,
                        };
                        self.send(&done).await
                    }
                    Err(error) => self.refuse(asked, error).await,
                }
            }
        }
    }

    /// Whether a request puts an agent to work, which spends the person's accounts and reaches their computers: what a
    /// new device does not do before its yes. Reading, writing to people and stopping are left to it.
    async fn works(&self, request: &FromDevice) -> Result<bool, End> {
        Ok(match request {
            FromDevice::Start { agent, chat, .. } => agent.is_some() || *chat,
            FromDevice::Say { conversation, .. } | FromDevice::Queue { conversation, .. } => {
                let _turn = turn(&self.account).await;
                let summary = self.db.summary(self.session.account, *conversation).await?;
                summary.is_some_and(|summary| summary.agent.is_some())
            }
            FromDevice::SendNow { .. }
            | FromDevice::Decide { .. }
            | FromDevice::Answer { .. }
            | FromDevice::Dismiss { .. }
            | FromDevice::AnswerOffer { .. }
            | FromDevice::WorkIn { .. }
            | FromDevice::SetMode { .. }
            | FromDevice::SetFolder { .. }
            | FromDevice::Merge { .. }
            // Only words that wait for an agent can be taken back: another device of the person wrote them.
            | FromDevice::TakeBack { .. } => true,
            FromDevice::Hello { .. }
            | FromDevice::Read { .. }
            | FromDevice::Open { .. }
            // Answered with nothing to a device that waits: see where they are.
            | FromDevice::Review { .. }
            | FromDevice::ReviewFile { .. }
            | FromDevice::Stop { .. }
            | FromDevice::StopRunning { .. }
            | FromDevice::Seen { .. } => false,
        })
    }

    /// Whether this device is new and waits for a yes.
    async fn held(&self) -> Result<bool, End> {
        Ok(self.session.held_until.is_some() && self.db.is_held(self.session.id).await?)
    }

    async fn taken(
        &mut self,
        conversation: ConversationId,
        message: MessageId,
        n: i64,
    ) -> Result<(), End> {
        let taken = ToDevice::Taken {
            conversation,
            message,
            n,
        };
        self.send(&taken).await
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

    /// Passes on one of the changes gathered. When the database has no room it is tried again: that says nothing
    /// against this connection.
    async fn pass_on(&mut self, inbox: &Inbox) -> Result<(), End> {
        let job = {
            let mut news = lock(&inbox.news);
            let job = news.next();
            if !news.is_empty() {
                inbox.some.notify_one();
            }
            job
        };
        let Some(job) = job else { return Ok(()) };
        match self.tell(job, inbox).await {
            Err(End::Failed(Error::Busy)) => {
                time::sleep(BUSY_AGAIN).await;
                lock(&inbox.news).again(job);
                inbox.some.notify_one();
                Ok(())
            }
            done => done,
        }
    }

    async fn tell(&mut self, job: Job, inbox: &Inbox) -> Result<(), End> {
        let account = self.session.account;
        match job {
            Job::Changed(conversation) => {
                let summary = {
                    let _turn = turn(&self.account).await;
                    self.db.summary(account, conversation).await?
                };
                match summary {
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
            Job::Devices => self.send(&ToDevice::Devices).await,
            Job::Looked(conversation) => {
                let wanted: Vec<(ConversationId, String, bool, bool)> = self
                    .looking
                    .iter()
                    .filter(|(of, ..)| *of == conversation)
                    .cloned()
                    .collect();
                for one in wanted {
                    let found = {
                        let _turn = turn(&self.account).await;
                        self.db
                            .diff_shown(account, conversation, &one.1, one.2, one.3)
                            .await
                    };
                    let file = match found {
                        Ok(Some(file)) => file,
                        // Still on its way, or no longer the person's to see.
                        Ok(None) | Err(Error::No(_)) => continue,
                        Err(error) => return Err(error.into()),
                    };
                    self.looking.remove(&one);
                    let (conversation, path, whole, unsaved) = one;
                    self.send(&ToDevice::ReviewFile {
                        conversation,
                        path,
                        whole,
                        unsaved,
                        file,
                    })
                    .await?;
                }
                Ok(())
            }
            Job::Events(conversation) => self.events(conversation, inbox).await,
            Job::Piece(conversation, message, from, upto) => {
                if !self.told.contains_key(&conversation) {
                    return Ok(());
                }
                let key = (conversation, message, from, upto);
                let read = async {
                    let _turn = turn(&self.account).await;
                    self.db
                        .pieces(account, conversation, message, from, upto)
                        .await
                };
                match self.shared.piece(key, read).await {
                    // It may have been closed to the person while it was read, perhaps by somebody else.
                    Ok(Some(piece)) if !lock(&inbox.news).is_changed(conversation) => {
                        let piece = ToDevice::Piece {
                            conversation,
                            piece,
                        };
                        self.send(&piece).await
                    }
                    // The answer is over, or the conversation is gone: another change says so.
                    Ok(_) | Err(Error::No(_)) => Ok(()),
                    Err(error) => Err(error.into()),
                }
            }
            Job::Now(conversation) => {
                if !self.told.contains_key(&conversation) {
                    return Ok(());
                }
                let now = {
                    let _turn = turn(&self.account).await;
                    self.db.now(account, conversation).await?
                };
                match now {
                    Some(now) => self.send(&ToDevice::Now { conversation, now }).await,
                    None => Ok(()),
                }
            }
            Job::Nows => {
                let all = {
                    let _turn = turn(&self.account).await;
                    self.db.nows(account).await?
                };
                for (conversation, now) in all {
                    if self.told.contains_key(&conversation) {
                        self.send(&ToDevice::Now { conversation, now }).await?;
                    }
                }
                Ok(())
            }
            Job::Team => {
                let (agents, computers, programs) = {
                    let _turn = turn(&self.account).await;
                    (
                        self.db.agents(account).await?,
                        self.db.computers(account).await?,
                        self.db.programs(account).await?,
                    )
                };
                let none = agents.is_empty() && computers.is_empty() && programs.is_empty();
                if none && !self.team_told {
                    return Ok(());
                }
                self.team_told = !none;
                self.send(&ToDevice::Team {
                    agents,
                    computers,
                    programs,
                })
                .await
            }
        }
    }

    /// Sends the events the device was not told of.
    async fn events(&mut self, conversation: ConversationId, inbox: &Inbox) -> Result<(), End> {
        let Some(&(mut after)) = self.told.get(&conversation) else {
            return Ok(());
        };
        loop {
            let page = {
                let _turn = turn(&self.account).await;
                self.db
                    .read(self.session.account, conversation, after)
                    .await
            };
            let page = match page {
                Ok(page) => page,
                Err(Error::No(_)) => return self.gone(conversation).await,
                Err(error) => return Err(error.into()),
            };
            let Some(last) = page.events.last() else {
                return Ok(());
            };
            after = last.n;
            let more = page.more;
            // Words for an agent that no computer has change nothing of the conversation's computer, which is when it
            // is otherwise said: why there is none has to follow them.
            let waits = page
                .events
                .iter()
                .any(|event| matches!(event.what, What::Pending { .. }));
            let events = ToDevice::Events {
                conversation,
                events: page.events,
                draft: page.draft,
                more,
            };
            self.send(&events).await?;
            self.told.insert(conversation, after);
            if waits {
                lock(&inbox.news).again(Job::Now(conversation));
                inbox.some.notify_one();
            }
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

/// Does one action of the person. A function of its own: the connection cannot be shared while the database works.
async fn act(db: &Database, session: Session, request: FromDevice) -> Result<(), Error> {
    let me = session.account;
    // From where, for what the others are told.
    let from = async || {
        Ok::<_, Error>(Where {
            account: me,
            device: db.device_name(session.id).await?,
        })
    };
    match request {
        FromDevice::SendNow {
            conversation,
            action,
            message,
        } => db.send_now(me, conversation, action, message).await,
        FromDevice::TakeBack {
            conversation,
            action,
            message,
        } => db.take_back_words(me, conversation, action, message).await,
        FromDevice::Stop {
            conversation,
            action,
            after,
        } => db.stop(me, conversation, action, after).await,
        FromDevice::Decide {
            conversation,
            action,
            request,
            decision,
        } => {
            let from = from().await?;
            db.decide(me, conversation, action, request, decision, &from)
                .await
        }
        FromDevice::Answer {
            conversation,
            action,
            request,
            answers,
        } => {
            let from = from().await?;
            db.answer(me, conversation, action, request, answers, &from)
                .await
        }
        FromDevice::Dismiss {
            conversation,
            action,
            request,
        } => {
            let from = from().await?;
            db.dismiss(me, conversation, action, request, &from).await
        }
        FromDevice::StopRunning {
            conversation,
            action,
            running,
        } => db.stop_running(me, conversation, action, &running).await,
        FromDevice::Merge {
            conversation,
            action,
            commit,
            into,
        } => db.merge(me, conversation, action, (commit, into)).await,
        FromDevice::WorkIn {
            conversation,
            action,
            request,
            folder,
        } => {
            let from = from().await?;
            db.work_in(me, conversation, action, request, folder, &from)
                .await
        }
        FromDevice::AnswerOffer {
            conversation,
            action,
            request,
            given,
        } => {
            db.answer_offer(me, conversation, action, request, given)
                .await
        }
        FromDevice::SetMode {
            conversation,
            action,
            mode,
            after,
        } => db.set_mode(me, conversation, action, mode, after).await,
        FromDevice::SetFolder {
            conversation,
            action,
            folder,
        } => db.set_folder(me, conversation, action, folder).await,
        // Sending it again changes nothing: nothing has to be remembered of the action.
        FromDevice::Seen {
            conversation, n, ..
        } => db.mark_seen(me, conversation, n).await,
        // Only actions come here.
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vera_protocol::{Reach, SpaceId};

    #[test]
    fn what_is_too_long_is_not_kept_while_it_waits() {
        let (conversation, message) = (ConversationId::new(), MessageId::new());
        let say = |length| FromDevice::Say {
            conversation,
            message,
            text: "a".repeat(length),
            files: Vec::new(),
        };
        let longest = say(LONGEST_MESSAGE);
        assert_eq!(admit(longest.clone()), Queued::Request(longest));
        let refused = Queued::TooLong(Asked::Message {
            conversation,
            message,
        });
        assert_eq!(admit(say(LONGEST_MESSAGE + 1)), refused);
        let start = FromDevice::Start {
            conversation,
            space: SpaceId::new(),
            title: "à".repeat(LONGEST_TITLE + 1),
            reach: Reach::Private,
            agent: None,
            chat: false,
            origin: None,
            folder: None,
        };
        let refused = Queued::TooLong(Asked::Conversation { conversation });
        assert_eq!(admit(start), refused);
    }
}
