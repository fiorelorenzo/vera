//! The one place where the state of a device lives. It hears the app and the server one thing at a time, writes to
//! the copy first, then tells the page.

use std::collections::{HashMap, HashSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::{mpsc, oneshot, watch};
use tokio::task::{AbortHandle, JoinSet};
use tokio::time::{Instant, MissedTickBehavior, interval, sleep_until};
use uuid::Uuid;
use vera_domain::{
    conversation::{Conversation, Message, Outcome, State, breaks, chat_id, fresh, place},
    files,
};
use vera_protocol::{
    AccountId, ActionId, AgentId, Asked, Author, ConversationId, Ending, Event, FileDiff, FileId,
    FileRef, FromDevice, JobFolder, LARGEST_FILE, LONGEST_MESSAGE, LONGEST_TITLE, MOST_FILES,
    MessageId, Mode, Now, Piece, Reach, Refusal, RequestId, Space, SpaceId, SpaceKind, Summary,
    ToDevice, VERSION, What,
};

use crate::Error;
use crate::link::{FromLink, Out};
use crate::store::{Item, Store};
use crate::upload;
use crate::view::{
    Change, Connection, Detail, Draft, Held, Listed, ListedComputer, Listing, RefusedAction,
    Returned, Reviewed, Stands, Team, WorkChange, WorkPage, WorkState, changes, work_changes,
};

/// The page is told at most once in this time: once a picture.
const FRAME: Duration = Duration::from_millis(16);
/// Conversations read at the same time while catching up. The open ones are asked for beside these.
const READS: usize = 4;
/// A request without an answer is made again after this long on a line where nothing is arriving, and then after twice
/// as long each time.
const ASK_AGAIN: Duration = Duration::from_secs(10);
/// Bytes in a second that are more than signs of life: something long is on its way, and the answer may be behind it.
const ARRIVING: u64 = 256;
/// The longest wait after the server has said `Later` again and again.
const LONGEST_LATER: Duration = Duration::from_secs(60);

pub(crate) enum Command {
    List(mpsc::UnboundedSender<Listing>),
    Open(ConversationId, mpsc::UnboundedSender<Vec<Change>>),
    Start(New, oneshot::Sender<Result<ConversationId, Error>>),
    Chat(AgentId, oneshot::Sender<Result<ConversationId, Error>>),
    /// With `true` it waits for the agent's work in hand.
    Say(
        ConversationId,
        String,
        Option<ConversationId>,
        bool,
        oneshot::Sender<Result<MessageId, Error>>,
    ),
    Retry(
        ConversationId,
        String,
        oneshot::Sender<Result<MessageId, Error>>,
    ),
    Dismiss(Asked, oneshot::Sender<Result<(), Error>>),
    Drafts(oneshot::Sender<Result<Vec<Draft>, Error>>),
    SetDraft(Draft, oneshot::Sender<Result<(), Error>>),
    Comments(ConversationId, oneshot::Sender<Result<String, Error>>),
    SetComments(ConversationId, String, oneshot::Sender<Result<(), Error>>),
    Act(Act, oneshot::Sender<Result<(), Error>>),
    Work(ConversationId, mpsc::UnboundedSender<Vec<WorkChange>>),
    Team(mpsc::UnboundedSender<Team>),
    Detail(ConversationId, String, oneshot::Sender<Option<Detail>>),
    Review(ConversationId, oneshot::Sender<Option<Reviewed>>),
    ReviewFile(
        ConversationId,
        String,
        bool,
        bool,
        oneshot::Sender<Option<FileDiff>>,
    ),
    /// A file is put in a field.
    Attach(
        Option<ConversationId>,
        String,
        Vec<u8>,
        oneshot::Sender<Result<FileRef, Error>>,
    ),
    Detach(FileId, oneshot::Sender<Result<(), Error>>),
    MoveFiles(
        Option<ConversationId>,
        Option<ConversationId>,
        oneshot::Sender<Result<(), Error>>,
    ),
    /// The content of a file, when this device has it.
    Content(FileId, oneshot::Sender<Result<Option<Vec<u8>>, Error>>),
    /// A file that came from the server is kept.
    Keep(ConversationId, FileRef, Vec<u8>),
}

/// A conversation the person starts.
pub(crate) struct New {
    pub space: SpaceId,
    pub title: String,
    pub reach: Reach,
    pub agent: Option<AgentId>,
    pub origin: Option<ConversationId>,
    pub folder: Option<JobFolder>,
}

/// Something the person does in a conversation besides writing: the action it becomes, once its id is chosen.
pub(crate) struct Act {
    pub conversation: ConversationId,
    pub send: Box<dyn FnOnce(ConversationId, ActionId) -> FromDevice + Send>,
}

/// An item of the queue: its conversation and its own id.
type Key = (ConversationId, Uuid);

struct Chat {
    summary: Summary,
    /// The number of the last event in the copy.
    held: i64,
    /// The highest number heard of. While it is above `held` something is missing.
    known: i64,
    /// The program that wrote events of it that it could not understand.
    unread: Option<String>,
}

/// A conversation the page is looking at, and only those are kept in memory.
struct Open {
    id: ConversationId,
    talk: Conversation,
    watchers: Vec<Watcher>,
    work: Vec<WorkWatcher>,
}

struct WorkWatcher {
    to: mpsc::UnboundedSender<Vec<WorkChange>>,
    /// Nothing until the first group has left.
    page: Option<WorkPage>,
    state: WorkState,
}

struct Watcher {
    to: mpsc::UnboundedSender<Vec<Change>>,
    /// Nothing until the first group has left.
    page: Option<Vec<Held>>,
}

/// A `Read` that has not been answered.
struct Reading {
    after: i64,
    /// Since when nothing has been on its way.
    since: Instant,
    wait: Duration,
    /// The server said `Later`: it was answered, and what arrives now is not its answer.
    put_off: bool,
}

/// A `Welcome` that is still coming in parts.
#[derive(Default)]
struct Welcoming {
    /// What must not be forgotten when the last part is here.
    seen: HashSet<ConversationId>,
    spaces: Vec<Space>,
}

pub(crate) struct Engine {
    store: Store,
    account: Option<AccountId>,
    spaces: Vec<Space>,
    chats: HashMap<ConversationId, Chat>,
    /// What was asked for and is not confirmed, and what was refused, in the order it was written.
    queue: Vec<Item>,
    /// The requests that wait for the person, by conversation.
    asking: HashMap<ConversationId, HashSet<RequestId>>,
    /// How the last turn ended, until something else is asked of the agent.
    turns: HashMap<ConversationId, Ending>,
    /// The answers being written, each with how many bytes of its text are here.
    answers: HashMap<(ConversationId, MessageId), u64>,
    /// The one opened last is at the end.
    open: Vec<Open>,
    lists: Vec<mpsc::UnboundedSender<Listing>>,
    /// The list as the page has it, nothing when somebody new listens.
    listed: Option<Listing>,
    connection: watch::Sender<Connection>,
    /// Counts the times the server said that the person's devices changed.
    devices: watch::Sender<u32>,
    /// The line to the server, once it has said `Welcome`.
    out: Option<Out>,
    welcoming: Option<Welcoming>,
    /// The conversations asked for and not answered.
    reading: HashMap<ConversationId, Reading>,
    /// How many bytes had arrived on the line at the last tick.
    received: u64,
    /// The conversations whose text of an answer being written is to be asked for.
    unfinished: HashSet<ConversationId>,
    /// The conversations read again from the start on this connection: once is enough.
    mended: HashSet<ConversationId>,
    /// The head of the queue, while it waits for the server. One at a time: nothing overtakes it.
    sending: Option<(Key, Instant)>,
    /// Messages of the queue the server has taken since the core started.
    sent: u32,
    /// When the queue may move again after `Later`, and how many times in a row that was said.
    later: Option<Instant>,
    postponed: u32,
    changed: bool,
    drawn: Instant,
    team: Team,
    teams: Vec<mpsc::UnboundedSender<Team>>,
    /// The team as the page has it, nothing when somebody new listens.
    teamed: Option<Team>,
    /// What the server said is happening, on this connection.
    now: HashMap<ConversationId, Now>,
    /// Who waits for the whole of a step.
    details: HashMap<(ConversationId, String), Vec<oneshot::Sender<Option<Detail>>>>,
    /// Who waits for the list of what a job changed, and for the difference of a file of it.
    reviews: HashMap<ConversationId, Vec<oneshot::Sender<Option<Reviewed>>>>,
    diffs: HashMap<Wanted, Vec<oneshot::Sender<Option<FileDiff>>>>,
    /// Where files go.
    server: upload::Server,
    /// What the uploads say: the other end is taken by `run`.
    upload_news: (
        mpsc::UnboundedSender<upload::News>,
        Option<mpsc::UnboundedReceiver<upload::News>>,
    ),
    /// The one file on its way, of the head of the queue.
    uploading: Option<Uploading>,
    /// The files the server has all of, of messages that have still to leave.
    uploaded: HashSet<(ConversationId, FileId)>,
    /// Which file a refused message was refused for, by the message.
    refused_files: HashMap<MessageId, FileId>,
    /// What is known of the files of what waits in the queue.
    files: HashMap<FileId, FileRef>,
}

struct Uploading {
    key: Key,
    file: FileId,
    /// How many bytes of it the server holds.
    held: u64,
    task: AbortHandle,
}

/// A difference asked for: of which conversation, which file, and whether whole.
type Wanted = (ConversationId, String, bool, bool);

impl Engine {
    pub fn load(
        store: Store,
        connection: watch::Sender<Connection>,
        devices: watch::Sender<u32>,
        server: upload::Server,
    ) -> Result<Self, Error> {
        let chats = store
            .conversations()?
            .into_iter()
            .map(|(summary, held, unread)| {
                let known = summary.last.max(held);
                let chat = Chat {
                    summary,
                    held,
                    known,
                    unread,
                };
                (chat.summary.id, chat)
            })
            .collect();
        let answers = store
            .answers()?
            .into_iter()
            .map(|(conversation, message, until)| ((conversation, message), until))
            .collect();
        let mut asking: HashMap<ConversationId, HashSet<RequestId>> = HashMap::new();
        for (conversation, request) in store.asking()? {
            asking.entry(conversation).or_default().insert(request);
        }
        let turns = store.turns()?.into_iter().collect();
        let queue = store.queue()?;
        let mut files = HashMap::new();
        for id in queue.iter().flat_map(Item::files) {
            if let Some((_, file)) = store.file(*id)? {
                files.insert(*id, file);
            }
        }
        let (news, heard) = mpsc::unbounded_channel();
        Ok(Self {
            asking,
            turns,
            account: store.account()?,
            spaces: store.spaces()?,
            team: store.team()?,
            queue,
            files,
            server,
            upload_news: (news, Some(heard)),
            uploading: None,
            uploaded: HashSet::new(),
            refused_files: HashMap::new(),
            chats,
            answers,
            store,
            open: Vec::new(),
            lists: Vec::new(),
            listed: None,
            connection,
            devices,
            out: None,
            welcoming: None,
            reading: HashMap::new(),
            received: 0,
            unfinished: HashSet::new(),
            mended: HashSet::new(),
            sending: None,
            sent: 0,
            later: None,
            postponed: 0,
            changed: false,
            // What is opened first is shown at once, not a picture later.
            drawn: Instant::now()
                .checked_sub(FRAME)
                .unwrap_or_else(Instant::now),
            teams: Vec::new(),
            teamed: None,
            now: HashMap::new(),
            details: HashMap::new(),
            reviews: HashMap::new(),
            diffs: HashMap::new(),
        })
    }

    /// Runs until the app lets go of the device. `link` is the task of the connection, which ends with this one.
    pub async fn run(
        mut self,
        mut commands: mpsc::UnboundedReceiver<Command>,
        mut news: mpsc::Receiver<FromLink>,
        link: JoinSet<()>,
    ) {
        let mut tick = interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let Some(mut uploads) = self.upload_news.1.take() else {
            return;
        };
        loop {
            tokio::select! {
                Some(news) = uploads.recv() => {
                    if let Err(error) = self.hear_upload(news) {
                        tracing::error!(%error, "what became of a file could not be kept");
                    }
                    self.changed = true;
                }
                command = commands.recv() => {
                    let Some(command) = command else { break };
                    // Nothing on the screen comes from a draft, and one is written at each key.
                    self.changed |= !matches!(
                        command,
                        Command::Drafts(_)
                            | Command::SetDraft(..)
                            | Command::Comments(..)
                            | Command::SetComments(..)
                    );
                    self.command(command);
                }
                Some(news) = news.recv() => {
                    if let Err(error) = self.hear(news) {
                        tracing::error!(%error, "what the server said could not be kept");
                    }
                    self.changed = true;
                }
                _ = tick.tick() => self.tick(),
                () = sleep_until(self.drawn + FRAME), if self.changed => self.draw(),
            }
            self.pump();
        }
        drop(link);
    }

    fn command(&mut self, command: Command) {
        // A reply nobody waits for any more is not an error.
        match command {
            Command::List(to) => {
                self.lists.push(to);
                self.listed = None;
            }
            Command::Open(conversation, to) => {
                let watched = self.open(conversation).map(|open| {
                    let to = to.clone();
                    open.watchers.push(Watcher { to, page: None });
                });
                if let Err(error) = watched {
                    tracing::error!(%error, "a conversation could not be read from the copy");
                    drop(to.send(vec![Change::Unreadable]));
                }
            }
            Command::Work(conversation, to) => {
                let watched = self.open(conversation).map(|open| {
                    let watcher = WorkWatcher {
                        to,
                        page: None,
                        state: WorkState::default(),
                    };
                    open.work.push(watcher);
                });
                if let Err(error) = watched {
                    tracing::error!(%error, "a conversation could not be read from the copy");
                }
            }
            Command::Team(to) => {
                self.teams.push(to);
                self.teamed = None;
            }
            Command::Start(new, reply) => {
                drop(reply.send(self.start(ConversationId::new(), new, false)));
            }
            Command::Chat(agent, reply) => drop(reply.send(self.chat(agent))),
            Command::Say(conversation, text, field, later, reply) => {
                drop(reply.send(self.say(conversation, text, field, later)));
            }
            Command::Retry(conversation, text, reply) => {
                drop(reply.send(self.leave(conversation, text, None, false)));
            }
            Command::Dismiss(asked, reply) => drop(reply.send(self.dismiss(asked))),
            Command::Attach(field, name, content, reply) => {
                drop(reply.send(self.attach(field, &name, &content)));
            }
            Command::Detach(file, reply) => drop(reply.send(self.detach(file))),
            Command::MoveFiles(from, to, reply) => {
                drop(reply.send(self.store.write(|copy| copy.move_files(from, to))));
            }
            Command::Content(file, reply) => drop(reply.send(self.store.content(file))),
            Command::Keep(conversation, file, content) => {
                // One of a conversation that is gone leaves nothing behind.
                if self.chats.contains_key(&conversation)
                    && let Err(error) = self
                        .store
                        .write(|copy| copy.keep_file(conversation, false, &file, &content))
                {
                    tracing::error!(%error, "a file could not be kept");
                }
            }
            Command::Drafts(reply) => drop(reply.send(self.store.drafts())),
            Command::SetDraft(draft, reply) => drop(reply.send(self.set_draft(draft))),
            Command::Comments(id, reply) => drop(reply.send(self.store.comments(id))),
            Command::SetComments(id, text, reply) => {
                drop(reply.send(self.set_comments(id, &text)));
            }
            Command::Act(act, reply) => drop(reply.send(self.act(act))),
            Command::Review(conversation, reply) => {
                let Some(out) = &self.out else {
                    drop(reply.send(None));
                    return;
                };
                out.send(&FromDevice::Review { conversation });
                self.reviews.entry(conversation).or_default().push(reply);
            }
            Command::ReviewFile(conversation, path, whole, unsaved, reply) => {
                let Some(out) = &self.out else {
                    drop(reply.send(None));
                    return;
                };
                out.send(&FromDevice::ReviewFile {
                    conversation,
                    path: path.clone(),
                    whole,
                    unsaved,
                });
                let waiting = self
                    .diffs
                    .entry((conversation, path, whole, unsaved))
                    .or_default();
                // One that was given up waits no more.
                waiting.retain(|one| !one.is_closed());
                waiting.push(reply);
            }
            Command::Detail(conversation, step, reply) => {
                let Some(out) = &self.out else {
                    // Nothing to say without a line.
                    drop(reply.send(None));
                    return;
                };
                out.send(&FromDevice::Open {
                    conversation,
                    step: step.clone(),
                });
                self.details
                    .entry((conversation, step))
                    .or_default()
                    .push(reply);
            }
        }
    }

    fn set_draft(&mut self, draft: Draft) -> Result<(), Error> {
        // A conversation that is gone leaves nothing behind, also when its field was still open.
        if draft
            .conversation
            .is_some_and(|id| !self.chats.contains_key(&id))
        {
            return Err(Error::Unknown);
        }
        self.store.draft(&draft)
    }

    fn set_comments(&mut self, id: ConversationId, text: &str) -> Result<(), Error> {
        // As a draft: a conversation that is gone leaves nothing behind.
        if !self.chats.contains_key(&id) {
            return Err(Error::Unknown);
        }
        self.store.set_comments(id, text)
    }

    fn attach(
        &mut self,
        field: Option<ConversationId>,
        name: &str,
        content: &[u8],
    ) -> Result<FileRef, Error> {
        if field.is_some_and(|id| !self.chats.contains_key(&id)) {
            return Err(Error::Unknown);
        }
        let bytes = content.len() as u64;
        if bytes > LARGEST_FILE || self.store.attached(field)?.len() >= MOST_FILES {
            return Err(Error::TooLong);
        }
        let media = files::media(content);
        let file = FileRef {
            id: FileId::new(),
            name: files::name(name, media),
            bytes,
            media,
        };
        let field = field.unwrap_or(ConversationId(Uuid::nil()));
        self.store
            .write(|copy| copy.keep_file(field, true, &file, content))?;
        Ok(file)
    }

    /// The cross on a file in a field: one already in the queue stays with its message.
    fn detach(&mut self, file: FileId) -> Result<(), Error> {
        if self.queue.iter().any(|item| item.files().contains(&file)) {
            return Ok(());
        }
        self.store.write(|copy| copy.drop_file(file))?;
        self.store.scrub()
    }

    /// The conversation in memory, the one opened last.
    fn open(&mut self, id: ConversationId) -> Result<&mut Open, Error> {
        let open = match self.open.iter().position(|open| open.id == id) {
            Some(at) => self.open.remove(at),
            None => Open {
                id,
                talk: self.read(id)?,
                watchers: Vec::new(),
                work: Vec::new(),
            },
        };
        if self.answers.keys().any(|(of, _)| *of == id) {
            self.unfinished.insert(id);
        }
        self.open.push(open);
        let last = self.open.len() - 1;
        Ok(&mut self.open[last])
    }

    /// Queues something the person does in a conversation besides writing.
    fn act(&mut self, act: Act) -> Result<(), Error> {
        if !self.chats.contains_key(&act.conversation) {
            return Err(Error::Unknown);
        }
        let mut send = (act.send)(act.conversation, ActionId::new());
        // A stop is for the work there is on this screen now.
        if let FromDevice::Stop { after, .. } | FromDevice::SetMode { after, .. } = &mut send {
            *after = self.chats[&act.conversation].held;
        }
        if let FromDevice::Seen { n, .. } = &mut send {
            let chat = &self.chats[&act.conversation];
            // Nothing to say without news, when it was said already, or while the end is not on this device.
            match chat.summary.unseen {
                Some(end) if end.n <= chat.held && !self.shown(act.conversation, end.n) => {
                    *n = chat.held;
                }
                _ => return Ok(()),
            }
        }
        // Words taken back before they left never leave.
        if let FromDevice::TakeBack {
            conversation,
            message,
            ..
        } = send
        {
            let key = (conversation, message.0);
            if self.queue.iter().any(|item| item.key() == key) {
                self.store.write(|copy| copy.dequeue(key))?;
                self.unqueue(key);
            }
        }
        self.enqueue(send, None)
    }

    /// Puts in the queue, and empties in the same step the field it was written in.
    fn enqueue(&mut self, send: FromDevice, emptied: Option<Draft>) -> Result<(), Error> {
        let item = Item {
            send,
            at: now(),
            taken: None,
            refused: None,
        };
        self.store.write(|copy| {
            copy.enqueue(&item)?;
            for file in item.files() {
                copy.sent(*file, item.conversation())?;
            }
            emptied.as_ref().map_or(Ok(()), |draft| copy.draft(draft))
        })?;
        self.queue.push(item);
        Ok(())
    }

    /// A conversation as the copy has it.
    fn read(&self, id: ConversationId) -> Result<Conversation, Error> {
        let mut talk = Conversation::default();
        for event in self.store.events(id)? {
            talk.event(event);
        }
        for &(conversation, message) in self.answers.keys() {
            if conversation == id {
                for piece in self.store.pieces(conversation, message)? {
                    talk.piece(&piece);
                }
            }
        }
        Ok(talk)
    }

    /// Whether the server is going to hear that the conversation was shown up to `end` at least.
    fn shown(&self, conversation: ConversationId, end: i64) -> bool {
        self.queue.iter().any(|item| {
            matches!(item.send, FromDevice::Seen { conversation: of, n, .. } if of == conversation && n >= end)
        })
    }

    fn chat(&mut self, agent: AgentId) -> Result<ConversationId, Error> {
        // The one the server told of, which may have an id of before there were chats.
        let known = self
            .chats
            .values()
            .find(|chat| chat.summary.chat && chat.summary.agent == Some(agent));
        if let Some(chat) = known {
            return Ok(chat.summary.id);
        }
        let id = chat_id(self.account.ok_or(Error::Unknown)?, agent);
        if self.chats.contains_key(&id) {
            return Ok(id);
        }
        let agent = self.team.agents.iter().find(|known| known.id == agent);
        let agent = agent.ok_or(Error::Unknown)?;
        let own = || self.spaces.iter().find(|s| s.kind == SpaceKind::Personal);
        let space = agent.space.or_else(|| own().map(|space| space.id));
        let new = New {
            space: space.ok_or(Error::Unknown)?,
            title: String::new(),
            reach: Reach::Private,
            agent: Some(agent.id),
            origin: None,
            folder: None,
        };
        // A start that was refused before makes way for this one. What was written then is still given back.
        let key = (id, id.0);
        self.store.write(|copy| copy.dequeue(key))?;
        self.unqueue(key);
        self.start(id, new, true)
    }

    fn start(
        &mut self,
        conversation: ConversationId,
        new: New,
        chat: bool,
    ) -> Result<ConversationId, Error> {
        let New {
            space,
            title,
            reach,
            agent,
            origin,
            folder,
        } = new;
        if title.chars().count() > LONGEST_TITLE {
            return Err(Error::TooLong);
        }
        if !self.spaces.iter().any(|known| known.id == space) {
            return Err(Error::Unknown);
        }
        let at = now();
        let summary = Summary {
            resumes_at: None,
            paying: false,
            id: conversation,
            space,
            title: title.clone(),
            reach,
            last: 0,
            at,
            agent,
            // What the server gives it is not known until it has it.
            mode: Mode::default(),
            chat,
            origin,
            folder: folder.clone(),
            unseen: None,
            yours: true,
            worker: None,
        };
        let item = Item {
            send: FromDevice::Start {
                conversation,
                space,
                title,
                reach,
                agent,
                chat,
                origin,
                folder,
            },
            at,
            taken: None,
            refused: None,
        };
        self.store.write(|copy| {
            copy.conversation(&summary)?;
            copy.enqueue(&item)
        })?;
        self.queue.push(item);
        let kept = Chat {
            summary,
            held: 0,
            known: 0,
            unread: None,
        };
        self.chats.insert(conversation, kept);
        Ok(conversation)
    }

    fn say(
        &mut self,
        conversation: ConversationId,
        text: String,
        field: Option<ConversationId>,
        later: bool,
    ) -> Result<MessageId, Error> {
        self.leave(conversation, text, Some(emptied(field)), later)
    }

    /// Puts a message in the queue, and empties what it was written in where it was written at all.
    fn leave(
        &mut self,
        conversation: ConversationId,
        text: String,
        written: Option<Draft>,
        later: bool,
    ) -> Result<MessageId, Error> {
        if text.len() > LONGEST_MESSAGE {
            return Err(Error::TooLong);
        }
        if !self.chats.contains_key(&conversation) {
            return Err(Error::Unknown);
        }
        let message = MessageId::new();
        // The files of the field the words were written in leave with them.
        let attached = match &written {
            Some(field) => self.store.attached(field.conversation)?,
            None => Vec::new(),
        };
        let files: Vec<FileId> = attached.iter().map(|file| file.id).collect();
        self.files
            .extend(attached.into_iter().map(|file| (file.id, file)));
        let send = match later {
            false => FromDevice::Say {
                conversation,
                message,
                text,
                files,
            },
            true => FromDevice::Queue {
                conversation,
                message,
                text,
                files,
            },
        };
        // Together, so that a stop in between cannot leave the text both waiting to leave and in its field.
        self.enqueue(send, written)?;
        Ok(message)
    }

    /// Takes something out of the queue, or out of what was refused. What had already left may still arrive.
    fn dismiss(&mut self, asked: Asked) -> Result<(), Error> {
        match asked {
            Asked::Message {
                conversation,
                message,
            } => {
                let key = (conversation, message.0);
                let files: Vec<FileId> = self
                    .queue
                    .iter()
                    .filter(|item| item.key() == key && item.taken.is_none())
                    .flat_map(Item::files)
                    .copied()
                    .collect();
                self.store.write(|copy| {
                    for file in files {
                        copy.drop_file(file)?;
                    }
                    copy.dequeue(key)
                })?;
                self.unqueue(key);
            }
            // It only ever existed here, so it goes with everything written into it.
            Asked::Conversation { conversation } if self.starting(conversation) => {
                let all: Vec<Key> = self
                    .queue
                    .iter()
                    .map(Item::key)
                    .filter(|key| key.0 == conversation)
                    .collect();
                self.store.write(|copy| {
                    copy.forget(conversation)?;
                    copy.draft(&emptied(Some(conversation)))?;
                    copy.drop_files(conversation, true, &[])?;
                    all.iter().try_for_each(|key| copy.dequeue(*key))
                })?;
                all.into_iter().for_each(|key| self.unqueue(key));
                self.drop_chat(conversation);
            }
            Asked::Conversation { conversation } => {
                let key = (conversation, conversation.0);
                // Of one that was refused, what was begun in it is kept until the refusal is let go.
                let gone = !self.chats.contains_key(&conversation);
                self.store.write(|copy| {
                    if gone {
                        copy.draft(&emptied(Some(conversation)))?;
                        copy.drop_files(conversation, true, &[])?;
                    }
                    copy.dequeue(key)
                })?;
                self.unqueue(key);
            }
            Asked::Action {
                conversation,
                action,
            } => {
                let key = (conversation, action.0);
                self.store.write(|copy| copy.dequeue(key))?;
                self.unqueue(key);
            }
            Asked::Hello => {}
        }
        // The removal is done whatever happens to the log beside the copy: to say that it failed would have the page take
        // the text out of the field it moved it to.
        if let Err(error) = self.store.scrub() {
            tracing::warn!(%error, "what was removed may still be in the log of the copy");
        }
        Ok(())
    }

    fn hear(&mut self, news: FromLink) -> Result<(), Error> {
        match news {
            FromLink::State(state) => {
                if state != Connection::Online {
                    self.out = None;
                    self.forget_the_line();
                }
                self.connection.send_replace(state);
                Ok(())
            }
            FromLink::Joined {
                account,
                spaces,
                conversations,
                more,
                out,
            } => {
                self.forget_the_line();
                self.store.write(|copy| copy.account(account))?;
                self.account = Some(account);
                self.received = out.received();
                self.out = Some(out);
                self.unfinished = self.answers.keys().map(|(of, _)| *of).collect();
                self.welcoming = Some(Welcoming::default());
                // Online only once the list is taken in: whoever reads it then, as `vera-line` does before it acts,
                // must not be shown the one of before, however slow the disk.
                let taken = self.welcome(spaces, conversations, more);
                self.connection.send_replace(Connection::Online);
                taken
            }
            FromLink::Said(said) => match said {
                ToDevice::Welcome {
                    spaces,
                    conversations,
                    more,
                    ..
                } => self.welcome(spaces, conversations, more),
                ToDevice::Events {
                    conversation,
                    events,
                    draft,
                    more,
                } => {
                    self.events(conversation, events, more)?;
                    // The text so far starts from 0: if it does not fit, the end of the answer will decide.
                    if let Some(draft) = draft {
                        self.piece(conversation, &draft)?;
                    }
                    Ok(())
                }
                ToDevice::Piece {
                    conversation,
                    piece,
                } => {
                    if self.piece(conversation, &piece)? == Outcome::Hole {
                        self.unfinished.insert(conversation);
                    }
                    Ok(())
                }
                ToDevice::Changed { conversation } => {
                    self.seen(conversation.id);
                    self.learn(vec![conversation])
                }
                ToDevice::Gone { conversation } => self.forget(conversation, Refusal::Unknown),
                ToDevice::Started { conversation } => {
                    self.seen(conversation);
                    self.started(conversation)
                }
                ToDevice::Taken {
                    conversation,
                    message,
                    n,
                } => self.taken((conversation, message.0), n),
                ToDevice::Refused { asked, why } => self.refused(asked, why),
                ToDevice::Done {
                    conversation,
                    action,
                } => self.done((conversation, action.0)),
                ToDevice::Detail {
                    conversation,
                    step,
                    input,
                    output,
                } => {
                    let waiting = self.details.remove(&(conversation, step));
                    for reply in waiting.into_iter().flatten() {
                        let detail = Detail {
                            input: input.clone(),
                            output: output.clone(),
                        };
                        drop(reply.send(Some(detail)));
                    }
                    Ok(())
                }
                ToDevice::Review {
                    conversation,
                    review,
                    at,
                } => {
                    let waiting = self.reviews.remove(&conversation);
                    for reply in waiting.into_iter().flatten() {
                        drop(reply.send(Some(Reviewed {
                            review: review.as_deref().cloned(),
                            at,
                        })));
                    }
                    Ok(())
                }
                ToDevice::ReviewFile {
                    conversation,
                    path,
                    whole,
                    unsaved,
                    file,
                } => {
                    let waiting = self.diffs.remove(&(conversation, path, whole, unsaved));
                    for reply in waiting.into_iter().flatten() {
                        drop(reply.send(file.as_deref().cloned()));
                    }
                    Ok(())
                }
                ToDevice::Now { conversation, now } => {
                    self.now.insert(conversation, now);
                    Ok(())
                }
                ToDevice::Team {
                    agents,
                    computers,
                    programs,
                } => {
                    self.team = Team {
                        agents,
                        computers,
                        programs,
                    };
                    self.store.write(|copy| copy.team(&self.team))
                }
                ToDevice::Devices => {
                    self.devices.send_modify(|times| *times += 1);
                    Ok(())
                }
                ToDevice::Unknown => Ok(()),
            },
        }
    }

    /// What was waiting for an answer on the line that is gone waits no more.
    fn forget_the_line(&mut self) {
        self.stop_upload();
        self.welcoming = None;
        self.reading.clear();
        self.mended.clear();
        self.sending = None;
        self.later = None;
        self.postponed = 0;
        self.now.clear();
        for reply in std::mem::take(&mut self.details).into_values().flatten() {
            drop(reply.send(None));
        }
        for reply in std::mem::take(&mut self.reviews).into_values().flatten() {
            drop(reply.send(None));
        }
        for reply in std::mem::take(&mut self.diffs).into_values().flatten() {
            drop(reply.send(None));
        }
    }

    /// News of a conversation while the welcome is still coming: it may be too new to be in a part.
    fn seen(&mut self, conversation: ConversationId) {
        if let Some(welcoming) = &mut self.welcoming {
            welcoming.seen.insert(conversation);
        }
    }

    /// One part of everything the person may see. What was in none is forgotten after the last.
    fn welcome(
        &mut self,
        spaces: Vec<Space>,
        conversations: Vec<Summary>,
        more: bool,
    ) -> Result<(), Error> {
        let Some(welcoming) = &mut self.welcoming else {
            return Ok(());
        };
        welcoming
            .seen
            .extend(conversations.iter().map(|summary| summary.id));
        for space in spaces {
            if !welcoming.spaces.iter().any(|known| known.id == space.id) {
                welcoming.spaces.push(space);
            }
        }
        self.learn(conversations)?;
        if more {
            return Ok(());
        }
        let Some(Welcoming { seen, spaces }) = self.welcoming.take() else {
            return Ok(());
        };
        self.store.write(|copy| copy.spaces(&spaces))?;
        self.spaces = spaces;
        let gone: Vec<ConversationId> = self
            .chats
            .keys()
            .filter(|id| !seen.contains(id) && !self.starting(**id))
            .copied()
            .collect();
        for id in gone {
            self.forget(id, Refusal::Unknown)?;
        }
        // What an older program could not understand is read again by this one.
        let reader = reader();
        let stale: Vec<ConversationId> = self
            .chats
            .values()
            .filter(|chat| chat.unread.as_ref().is_some_and(|by| *by != reader))
            .map(|chat| chat.summary.id)
            .collect();
        stale.into_iter().try_for_each(|id| self.reset(id))
    }

    /// Takes in conversations as the server describes them.
    fn learn(&mut self, mut summaries: Vec<Summary>) -> Result<(), Error> {
        for summary in &mut summaries {
            if let Some(chat) = self.chats.get(&summary.id) {
                summary.last = summary.last.max(chat.held);
            }
        }
        self.store.write(|copy| {
            for summary in &summaries {
                let known = self.chats.get(&summary.id);
                if known.is_none_or(|chat| chat.summary != *summary) {
                    copy.conversation(summary)?;
                }
            }
            Ok(())
        })?;
        for summary in summaries {
            let chat = self.chats.entry(summary.id).or_insert_with(|| Chat {
                summary: summary.clone(),
                held: 0,
                known: 0,
                unread: None,
            });
            chat.known = chat.known.max(summary.last);
            chat.summary = summary;
        }
        Ok(())
    }

    /// Erases what is held of a conversation, which is then read again from the start.
    fn reset(&mut self, conversation: ConversationId) -> Result<(), Error> {
        self.store.write(|copy| copy.empty(conversation))?;
        if let Some(chat) = self.chats.get_mut(&conversation) {
            chat.held = 0;
            chat.unread = None;
        }
        self.drop_text(conversation);
        self.drop_standing(conversation);
        Ok(())
    }

    fn drop_standing(&mut self, conversation: ConversationId) {
        self.asking.remove(&conversation);
        self.turns.remove(&conversation);
    }

    /// Erases a conversation the person no longer sees. What they wrote and had not left is given back.
    fn forget(&mut self, conversation: ConversationId, why: Refusal) -> Result<(), Error> {
        let of_it = || {
            self.queue
                .iter()
                .filter(|item| item.conversation() == conversation && item.refused.is_none())
        };
        // Actions have nothing of the person's to give back.
        let back: Vec<Key> = of_it()
            .filter(|i| i.to_send() && i.action().is_none())
            .map(Item::key)
            .collect();
        let done: Vec<Key> = of_it()
            .filter(|i| i.taken.is_some() || i.action().is_some())
            .map(Item::key)
            .collect();
        // Never on the server: what was begun in it is the person's and has no other copy.
        let never_there = self.starting(conversation);
        // The files of what is given back go with it.
        let kept: Vec<FileId> = self
            .queue
            .iter()
            .filter(|item| back.contains(&item.key()) || item.refused.is_some())
            .flat_map(Item::files)
            .copied()
            .collect();
        self.store.write(|copy| {
            copy.forget(conversation)?;
            if !never_there {
                copy.draft(&emptied(Some(conversation)))?;
            }
            copy.drop_files(conversation, !never_there, &kept)?;
            back.iter().try_for_each(|key| copy.refused(*key, why))?;
            done.iter().try_for_each(|key| copy.dequeue(*key))
        })?;
        for item in &mut self.queue {
            if back.contains(&item.key()) {
                item.refused = Some(why);
            }
        }
        if self.sending.is_some_and(|(key, _)| back.contains(&key)) {
            self.sending = None;
        }
        done.into_iter().for_each(|key| self.unqueue(key));
        self.drop_chat(conversation);
        self.store.scrub()
    }

    fn drop_chat(&mut self, conversation: ConversationId) {
        self.chats.remove(&conversation);
        self.drop_standing(conversation);
        self.drop_text(conversation);
    }

    /// Lets go of the text of a conversation in memory.
    fn drop_text(&mut self, conversation: ConversationId) {
        self.answers.retain(|(of, _), _| *of != conversation);
        self.reading.remove(&conversation);
        self.unfinished.remove(&conversation);
        if let Some(open) = self.open.iter_mut().find(|open| open.id == conversation) {
            open.talk = Conversation::default();
        }
    }

    fn events(
        &mut self,
        conversation: ConversationId,
        events: Vec<Event>,
        more: bool,
    ) -> Result<(), Error> {
        let Some(chat) = self.chats.get_mut(&conversation) else {
            return Ok(());
        };
        // Only what starts right after the number asked for, or is empty, answers the request that is waiting. News
        // sent by itself and the late answer to an older request leave it waiting.
        let answer = self.reading.get(&conversation).is_some_and(|reading| {
            events
                .first()
                .is_none_or(|event| event.n == reading.after + 1)
        });
        let joins = events.first().is_some_and(|event| event.n <= chat.held + 1);
        let reached = events.last().map_or(0, |event| event.n);
        let empty = events.is_empty();
        if joins && reached > chat.held {
            let mut held = chat.held;
            let mut unread = chat.unread.is_some();
            let mut summary = chat.summary.clone();
            let queue = &self.queue;
            // The events that are new, each with whether its message was there before it.
            let (new, broken) = self.store.write(|copy| {
                let mut new: Vec<(&Event, bool)> = Vec::new();
                let mut broken = false;
                for event in &events {
                    if place(held, event.n) != Outcome::Applied {
                        continue;
                    }
                    let known = match &event.what {
                        What::Said { message, .. }
                        | What::Began { message, .. }
                        | What::Ended { message, .. } => {
                            copy.has_message(conversation, *message)?
                        }
                        _ => false,
                    };
                    if breaks(&event.what, known, unread) {
                        broken = true;
                        break;
                    }
                    copy.event(conversation, event)?;
                    match &event.what {
                        What::Said { message, .. } | What::Began { message, .. } => {
                            let key = (conversation, message.0);
                            if queue.iter().any(|item| item.key() == key) {
                                copy.dequeue(key)?;
                            }
                            if !known && matches!(event.what, What::Began { .. }) {
                                copy.answer_began(conversation, *message)?;
                            }
                        }
                        What::Ended { message, .. } => {
                            copy.answer_ended(conversation, *message)?;
                        }
                        What::Unknown => {
                            unread = true;
                            copy.unread(conversation, &reader())?;
                        }
                        _ => {}
                    }
                    held = event.n;
                    summary.at = summary.at.max(event.at);
                    new.push((event, known));
                }
                summary.last = summary.last.max(held);
                copy.conversation(&summary)?;
                Ok((new, broken))
            })?;
            chat.summary = summary;
            chat.held = held;
            chat.known = chat.known.max(reached);
            if unread && chat.unread.is_none() {
                chat.unread = Some(reader());
            }
            for (event, known) in new {
                match event.what {
                    What::Said { message, .. } => {
                        self.count_sent((conversation, message.0));
                        self.unqueue((conversation, message.0));
                    }
                    What::Began { message, .. } => {
                        self.unqueue((conversation, message.0));
                        if !known {
                            self.answers.insert((conversation, message), 0);
                        }
                    }
                    What::Ended { message, .. } => {
                        self.answers.remove(&(conversation, message));
                    }
                    What::Asked { request, .. } => {
                        self.asking.entry(conversation).or_default().insert(request);
                    }
                    What::Closed { request, .. } => {
                        if let Some(waiting) = self.asking.get_mut(&conversation) {
                            waiting.remove(&request);
                        }
                    }
                    What::Turn { ending, .. } => {
                        self.turns.insert(conversation, ending);
                    }
                    What::Pending { .. } => {
                        self.turns.remove(&conversation);
                    }
                    _ => {}
                }
            }
            // A stop still waiting here for work that has ended since is not sent.
            let turned = events
                .iter()
                .rev()
                .find(|e| e.n <= held && matches!(e.what, What::Turn { .. }))
                .map(|e| e.n);
            if let Some(turned) = turned {
                let over: Vec<Key> = self
                    .queue
                    .iter()
                    .filter(|item| {
                        item.conversation() == conversation
                            && matches!(item.send, FromDevice::Stop { after, .. } if after < turned)
                    })
                    .map(Item::key)
                    .collect();
                for key in over {
                    self.store.write(|copy| copy.dequeue(key))?;
                    self.unqueue(key);
                }
            }
            if let Some(open) = self.open.iter_mut().find(|open| open.id == conversation) {
                // It holds what the copy held before, and applies by the same rules.
                for event in events.into_iter().filter(|event| event.n <= held) {
                    open.talk.event(event);
                }
            }
            if broken {
                tracing::warn!("an answer ended that had not begun");
                if self.mended.insert(conversation) {
                    return self.reset(conversation);
                }
                // Read from the start already: the server's list is at fault, and asking again gives the same.
                self.reading.remove(&conversation);
                if let Some(chat) = self.chats.get_mut(&conversation) {
                    chat.known = chat.held;
                }
                return Ok(());
            }
        }
        let Some(chat) = self.chats.get_mut(&conversation) else {
            return Ok(());
        };
        chat.known = chat.known.max(reached);
        if more {
            chat.known = chat.known.max(chat.held + 1);
        }
        if answer {
            self.reading.remove(&conversation);
            self.unfinished.remove(&conversation);
            // The server has nothing further, whatever was said before.
            if empty && !more {
                chat.known = chat.held;
            }
        }
        Ok(())
    }

    fn piece(&mut self, conversation: ConversationId, piece: &Piece) -> Result<Outcome, Error> {
        // Not begun yet here, or over already: the events decide.
        let Some(until) = self.answers.get_mut(&(conversation, piece.message)) else {
            return Ok(Outcome::Known);
        };
        let more = match fresh(*until, piece) {
            Ok(more) => more,
            Err(outcome) => return Ok(outcome),
        };
        let next = *until + more.len() as u64;
        self.store.piece(conversation, piece.message, next, more)?;
        *until = next;
        if let Some(open) = self.open.iter_mut().find(|open| open.id == conversation) {
            open.talk.piece(piece);
        }
        Ok(Outcome::Applied)
    }

    fn started(&mut self, conversation: ConversationId) -> Result<(), Error> {
        if self.starting(conversation) {
            let key = (conversation, conversation.0);
            self.store.write(|copy| copy.dequeue(key))?;
            self.unqueue(key);
            self.postponed = 0;
        }
        Ok(())
    }

    fn taken(&mut self, key: Key, n: i64) -> Result<(), Error> {
        if self.sending.is_some_and(|(sending, _)| sending == key) {
            self.sending = None;
            self.postponed = 0;
        }
        let Some(chat) = self.chats.get_mut(&key.0) else {
            return Ok(());
        };
        let Some(item) = self.queue.iter_mut().find(|item| item.key() == key) else {
            return Ok(());
        };
        chat.known = chat.known.max(n);
        if item.to_send() {
            self.sent += 1;
        }
        if chat.held >= n {
            self.store.write(|copy| copy.dequeue(key))?;
            self.unqueue(key);
        } else {
            // It stays on the screen until its event is here.
            self.store.write(|copy| copy.taken(key, n))?;
            item.taken = Some(n);
        }
        Ok(())
    }

    /// The server has an action.
    fn done(&mut self, key: Key) -> Result<(), Error> {
        if self.sending.is_some_and(|(sending, _)| sending == key) {
            self.sending = None;
            self.postponed = 0;
        }
        // What was shown stays shown, without waiting to be told so.
        let shown = self.queue.iter().find(|item| item.key() == key);
        let shown = match shown.map(|item| &item.send) {
            Some(&FromDevice::Seen { n, .. }) => self.chats.get_mut(&key.0).filter(|chat| {
                let end = chat.summary.unseen;
                end.is_some_and(|end| end.n <= n)
            }),
            _ => None,
        };
        let shown = shown.map(|chat| {
            chat.summary.unseen = None;
            &chat.summary
        });
        self.store.write(|copy| {
            shown.map_or(Ok(()), |summary| copy.conversation(summary))?;
            copy.dequeue(key)
        })?;
        self.unqueue(key);
        Ok(())
    }

    /// Whether an item of the queue is the person's answer to a request.
    fn answering(&self, key: (ConversationId, uuid::Uuid)) -> bool {
        self.queue.iter().any(|item| {
            item.key() == key
                && matches!(
                    item.send,
                    FromDevice::Decide { .. }
                        | FromDevice::WorkIn { .. }
                        | FromDevice::Answer { .. }
                        | FromDevice::Dismiss { .. }
                )
        })
    }

    fn refused(&mut self, asked: Asked, why: Refusal) -> Result<(), Error> {
        match asked {
            Asked::Action {
                conversation,
                action,
            } => {
                let key = (conversation, action.0);
                match why {
                    Refusal::Later => {
                        self.postpone(key);
                        Ok(())
                    }
                    // About something that is not there: the events say what is so.
                    Refusal::Unknown => self.done(key),
                    // Somebody answered first: an answer of the person's is said not to be the one that counted.
                    Refusal::Answered if !self.answering(key) => self.done(key),
                    _ => {
                        if self.sending.is_some_and(|(sending, _)| sending == key) {
                            self.sending = None;
                        }
                        if let Some(item) = self.queue.iter_mut().find(|item| item.key() == key) {
                            self.store.write(|copy| copy.refused(key, why))?;
                            item.refused = Some(why);
                        }
                        Ok(())
                    }
                }
            }
            Asked::Message {
                conversation,
                message,
            } => {
                let key = (conversation, message.0);
                if why == Refusal::Later {
                    self.postpone(key);
                    return Ok(());
                }
                if self.sending.is_some_and(|(sending, _)| sending == key) {
                    self.sending = None;
                }
                if let Some(item) = self.queue.iter_mut().find(|item| item.key() == key) {
                    self.store.write(|copy| copy.refused(key, why))?;
                    item.refused = Some(why);
                }
                Ok(())
            }
            // It was not started, and what was written into it is refused with it.
            Asked::Conversation { conversation } if self.starting(conversation) => {
                if why == Refusal::Later {
                    self.postpone((conversation, conversation.0));
                    return Ok(());
                }
                self.forget(conversation, why)
            }
            // The answers to a `Read`. After `Later` it is asked again once its wait is over, whatever else arrives.
            Asked::Conversation { conversation } if why == Refusal::Later => {
                if let Some(reading) = self.reading.get_mut(&conversation) {
                    reading.put_off = true;
                    reading.since = Instant::now();
                }
                Ok(())
            }
            Asked::Conversation { conversation } if why == Refusal::Unknown => {
                self.forget(conversation, why)
            }
            Asked::Conversation { conversation } => {
                self.reading.remove(&conversation);
                self.unfinished.remove(&conversation);
                if let Some(chat) = self.chats.get_mut(&conversation) {
                    chat.known = chat.held;
                }
                Ok(())
            }
            Asked::Hello => Ok(()),
        }
    }

    /// Counts a message that the server is now known to have, once.
    fn count_sent(&mut self, key: Key) {
        let waited = |item: &Item| item.key() == key && item.to_send() && !item.is_start();
        if self.queue.iter().any(waited) {
            self.sent += 1;
        }
    }

    /// The head of the queue stays where it is and leaves again after a wait that grows.
    fn postpone(&mut self, key: Key) {
        if self.sending.is_some_and(|(sending, _)| sending == key) {
            self.sending = None;
            self.wait_longer();
        }
    }

    /// Holds the queue for a while that grows each time.
    fn wait_longer(&mut self) {
        let wait = Duration::from_secs(1 << self.postponed.min(6)).min(LONGEST_LATER);
        self.later = Some(Instant::now() + wait);
        self.postponed += 1;
    }

    /// Started here and not on the server yet.
    fn starting(&self, conversation: ConversationId) -> bool {
        self.queue
            .iter()
            .any(|item| item.is_start() && item.to_send() && item.conversation() == conversation)
    }

    /// Takes an item out of the queue in memory. The copy has already been told.
    fn unqueue(&mut self, key: Key) {
        if self.uploading.as_ref().is_some_and(|up| up.key == key) {
            self.stop_upload();
        }
        for item in self.queue.iter().filter(|item| item.key() == key) {
            for file in item.files() {
                self.uploaded.remove(&(key.0, *file));
                self.files.remove(file);
            }
        }
        self.queue.retain(|item| item.key() != key);
        if self.sending.is_some_and(|(sending, _)| sending == key) {
            self.sending = None;
        }
    }

    /// Sends what can be sent: the head of the queue, its files before its words, and the requests for what is
    /// missing.
    fn pump(&mut self) {
        if self.out.is_none() {
            return;
        }
        let head = self
            .sending
            .is_none()
            .then(|| self.later.is_none_or(|at| at <= Instant::now()))
            .filter(|&free| free)
            .and_then(|_| self.queue.iter().find(|item| item.to_send()));
        let file = head.and_then(|item| {
            let key = item.key();
            let mut files = item.files().iter();
            let next = files.find(|file| !self.uploaded.contains(&(key.0, **file)))?;
            Some((key, *next))
        });
        match (file, head) {
            (Some((key, file)), _) => {
                if self.uploading.is_none()
                    && let Err(error) = self.upload(key, file)
                {
                    tracing::error!(%error, "a file of the copy could not be read");
                }
            }
            (None, Some(item)) => {
                if let Some(out) = &self.out {
                    out.send(&item.send);
                    self.sending = Some((item.key(), Instant::now()));
                }
            }
            (None, None) => {}
        }
        // The open conversations first, the one in front before the others.
        for at in (0..self.open.len()).rev() {
            let id = self.open[at].id;
            if self.lacks(id) {
                self.ask(id);
            }
        }
        while self.reading.len() < READS {
            let latest = self
                .chats
                .values()
                .filter(|chat| self.lacks(chat.summary.id))
                .max_by_key(|chat| chat.summary.at);
            let Some(id) = latest.map(|chat| chat.summary.id) else {
                break;
            };
            self.ask(id);
        }
    }

    /// Starts sending a file of the message `key`.
    fn upload(&mut self, key: Key, file: FileId) -> Result<(), Error> {
        let (Some(content), Some(known)) = (self.store.content(file)?, self.files.get(&file))
        else {
            let message = MessageId(key.1);
            let asked = Asked::Message {
                conversation: key.0,
                message,
            };
            return self.refused(asked, Refusal::Unknown);
        };
        let send = upload::send(
            self.server.clone(),
            key,
            file,
            known.name.clone(),
            content,
            self.upload_news.0.clone(),
        );
        self.uploading = Some(Uploading {
            key,
            file,
            held: 0,
            task: tokio::spawn(send).abort_handle(),
        });
        Ok(())
    }

    fn stop_upload(&mut self) {
        if let Some(uploading) = self.uploading.take() {
            uploading.task.abort();
        }
    }

    fn hear_upload(&mut self, news: upload::News) -> Result<(), Error> {
        let Some(uploading) = &mut self.uploading else {
            return Ok(());
        };
        if (uploading.key, uploading.file) != (news.key, news.file) {
            return Ok(());
        }
        match news.went {
            upload::Went::Held(held) => {
                uploading.held = held;
                return Ok(());
            }
            upload::Went::Done => {
                self.uploaded.insert((news.key.0, news.file));
                self.postponed = 0;
            }
            upload::Went::Later => self.wait_longer(),
            upload::Went::No(why) => {
                self.uploading = None;
                let asked = Asked::Message {
                    conversation: news.key.0,
                    message: MessageId(news.key.1),
                };
                self.refused_files.insert(MessageId(news.key.1), news.file);
                return self.refused(asked, why);
            }
        }
        self.uploading = None;
        Ok(())
    }

    /// How much of the files of an item has left, out of 100. Nothing for one with no files.
    fn progress(&self, item: &Item) -> Option<u8> {
        let key = item.key();
        let (mut whole, mut gone) = (0, 0);
        for file in item.files() {
            let bytes = self.files.get(file).map_or(0, |file| file.bytes);
            whole += bytes;
            if self.uploaded.contains(&(key.0, *file)) {
                gone += bytes;
            } else if let Some(up) = &self.uploading
                && (up.key, up.file) == (key, *file)
            {
                gone += up.held.min(bytes);
            }
        }
        (!item.files().is_empty())
            .then(|| u8::try_from((gone * 100).checked_div(whole).unwrap_or(100)).unwrap_or(100))
    }

    /// The messages of a conversation that have not arrived back from the server, as the page draws them.
    fn waiting(&self, conversation: ConversationId) -> Vec<Message> {
        // Nothing can be written before the server has said once who the person is.
        let Some(account) = self.account else {
            return Vec::new();
        };
        self.queue
            .iter()
            .filter(|item| item.refused.is_none() && item.conversation() == conversation)
            .filter_map(|item| {
                let (message, text) = item.words()?;
                Some(Message {
                    id: message,
                    author: Author::Person(account),
                    at: item.at,
                    text: text.into(),
                    state: State::Waiting,
                    files: self.files_of(item),
                    sending: self.progress(item),
                })
            })
            .collect()
    }

    fn files_of(&self, item: &Item) -> Vec<FileRef> {
        let known = |file| self.files.get(file).cloned();
        item.files().iter().filter_map(known).collect()
    }

    /// Whether something of a conversation has to be asked for.
    fn lacks(&self, id: ConversationId) -> bool {
        self.chats
            .get(&id)
            .is_some_and(|chat| chat.held < chat.known || self.unfinished.contains(&id))
            && !self.reading.contains_key(&id)
            && !self.starting(id)
    }

    fn ask(&mut self, id: ConversationId) {
        if let (Some(out), Some(chat)) = (&self.out, self.chats.get(&id)) {
            out.send(&FromDevice::Read {
                conversation: id,
                after: chat.held,
            });
            let reading = Reading {
                after: chat.held,
                since: Instant::now(),
                wait: ASK_AGAIN,
                put_off: false,
            };
            self.reading.insert(id, reading);
        }
    }

    /// Makes again the requests that had no answer, unless an answer may still be on its way, and those put off.
    fn ask_again(&mut self) {
        let Some(out) = &self.out else { return };
        let received = out.received();
        let arriving = received - self.received >= ARRIVING;
        self.received = received;
        let now = Instant::now();
        if arriving && let Some((_, since)) = &mut self.sending {
            *since = now;
        }
        for (id, reading) in &mut self.reading {
            if arriving && !reading.put_off {
                reading.since = now;
            } else if reading.since.elapsed() >= reading.wait
                && let Some(chat) = self.chats.get(id)
            {
                reading.after = chat.held;
                reading.since = now;
                reading.wait = (reading.wait * 2).min(LONGEST_LATER);
                reading.put_off = false;
                out.send(&FromDevice::Read {
                    conversation: *id,
                    after: chat.held,
                });
            }
        }
    }

    fn tick(&mut self) {
        self.ask_again();
        if let Some((key, since)) = self.sending {
            let length = self
                .queue
                .iter()
                .find(|item| item.key() == key)
                .and_then(Item::words)
                .map_or(0, |(_, text)| text.len());
            // A long message on a slow line is given its time.
            if since.elapsed() > ASK_AGAIN + Duration::from_secs(length as u64 / 4096) {
                self.sending = None;
            }
        }
        for open in &mut self.open {
            open.watchers.retain(|watcher| !watcher.to.is_closed());
            open.work.retain(|watcher| !watcher.to.is_closed());
        }
        self.open
            .retain(|open| !open.watchers.is_empty() || !open.work.is_empty());
        self.lists.retain(|list| !list.is_closed());
        self.teams.retain(|team| !team.is_closed());
    }

    /// Tells the page everything that changed since the last time.
    fn draw(&mut self) {
        self.changed = false;
        self.drawn = Instant::now();
        if !self.lists.is_empty() {
            let listing = self.listing();
            if self.listed.as_ref() != Some(&listing) {
                self.lists.retain(|to| to.send(listing.clone()).is_ok());
                self.listed = Some(listing);
            }
        }
        let waiting: Vec<_> = self.open.iter().map(|open| self.waiting(open.id)).collect();
        for (open, waiting) in self.open.iter_mut().zip(waiting) {
            for watcher in &mut open.watchers {
                let first = watcher.page.is_none();
                let page = watcher.page.get_or_insert_default();
                let mut group = changes(page, open.talk.messages(), &waiting);
                // The first group is sent even for an empty conversation: the page learns that there is nothing.
                if first && group.is_empty() {
                    group.push(Change::From {
                        from: 0,
                        messages: Vec::new(),
                    });
                }
                if !group.is_empty() {
                    // A page that has gone is noticed at the next tick.
                    drop(watcher.to.send(group));
                }
            }
            if open.work.is_empty() {
                continue;
            }
            let state = work_state(&self.queue, &self.now, open);
            for watcher in &mut open.work {
                let first = watcher.page.is_none();
                let page = watcher
                    .page
                    .get_or_insert_with(|| WorkPage::end_of(open.talk.work()));
                let mut group = work_changes(page, open.talk.work(), open.talk.revisions());
                // What is left before it follows, a part a picture.
                if !first && let Some(part) = page.earlier(open.talk.work(), open.talk.revisions())
                {
                    group.push(part);
                }
                self.changed |= page.start > 0;
                if first || watcher.state != state {
                    watcher.state.clone_from(&state);
                    group.push(WorkChange::State {
                        state: state.clone(),
                    });
                }
                if !group.is_empty() {
                    drop(watcher.to.send(group));
                }
            }
        }
        if !self.teams.is_empty() && self.teamed.as_ref() != Some(&self.team) {
            self.teams.retain(|to| to.send(self.team.clone()).is_ok());
            self.teamed = Some(self.team.clone());
        }
    }

    /// What the list says of a conversation with an agent, from what the copy and the server's last word hold.
    fn stands(&self, chat: &Chat) -> Option<Stands> {
        let id = chat.summary.id;
        chat.summary.agent?;
        if self
            .asking
            .get(&id)
            .is_some_and(|waiting| !waiting.is_empty())
        {
            // A question to somebody else does not wait for this person, and what waits is not at work either.
            return chat.summary.yours.then_some(Stands::Asks);
        }
        if self.now.get(&id).is_some_and(|now| now.progress.working) {
            return Some(Stands::Working);
        }
        if chat.summary.resumes_at.is_some() {
            return Some(Stands::Waits);
        }
        self.turns.get(&id).map(|ending| match ending {
            Ending::Done => Stands::Done,
            Ending::Stopped => Stands::Stopped,
            Ending::Failed => Stands::Failed,
        })
    }

    fn listing(&self) -> Listing {
        let mut unsent: HashMap<ConversationId, u32> = HashMap::new();
        for item in &self.queue {
            if item.to_send() && item.words().is_some() {
                *unsent.entry(item.conversation()).or_default() += 1;
            }
        }
        let mut conversations: Vec<Listed> = self
            .chats
            .values()
            .map(|chat| {
                let id = chat.summary.id;
                let mut summary = chat.summary.clone();
                // Shown here, and the server has still to hear it.
                summary.unseen = summary.unseen.filter(|end| !self.shown(id, end.n));
                // A conversation that is gone from here is not pointed at.
                summary.origin = summary.origin.filter(|from| self.chats.contains_key(from));
                let now = self.now.get(&id);
                let computer = now.and_then(|now| now.computer.as_ref());
                Listed {
                    summary,
                    waiting: self.starting(id),
                    unsent: unsent.get(&id).copied().unwrap_or_default(),
                    behind: chat.held < chat.known,
                    computer: computer.map(|computer| ListedComputer {
                        id: computer.id,
                        name: computer.name.clone(),
                        on: computer.on,
                    }),
                    stands: self.stands(chat),
                }
            })
            .collect();
        conversations.sort_unstable_by_key(|listed| {
            std::cmp::Reverse((listed.summary.at, listed.summary.id))
        });
        let returned = self
            .queue
            .iter()
            .filter_map(|item| {
                let why = item.refused?;
                let (asked, text) = match &item.send {
                    FromDevice::Say {
                        conversation,
                        message,
                        text,
                        ..
                    }
                    | FromDevice::Queue {
                        conversation,
                        message,
                        text,
                        ..
                    } => (
                        Asked::Message {
                            conversation: *conversation,
                            message: *message,
                        },
                        text,
                    ),
                    FromDevice::Start {
                        conversation,
                        title,
                        ..
                    } => (
                        Asked::Conversation {
                            conversation: *conversation,
                        },
                        title,
                    ),
                    // Actions refused are beside the work of their conversation.
                    _ => return None,
                };
                let refused_file = match &asked {
                    Asked::Message { message, .. } => self.refused_files.get(message).copied(),
                    _ => None,
                };
                Some(Returned {
                    refused_file,
                    asked,
                    conversation: item.conversation(),
                    text: text.clone(),
                    files: self.files_of(item),
                    why,
                })
            })
            .collect();
        Listing {
            account: self.account,
            spaces: self.spaces.clone(),
            conversations,
            returned,
            sent: self.sent,
        }
    }
}

/// What a draft is written as to be forgotten.
fn emptied(field: Option<ConversationId>) -> Draft {
    Draft {
        conversation: field,
        text: String::new(),
        files: Vec::new(),
    }
}

/// What stands beside the work of an open conversation.
fn work_state(queue: &[Item], now: &HashMap<ConversationId, Now>, open: &Open) -> WorkState {
    // That a conversation was shown is not something done in it.
    let actions = || {
        queue.iter().filter(|item| {
            item.conversation() == open.id
                && item.action().is_some()
                && !matches!(item.send, FromDevice::Seen { .. })
        })
    };
    WorkState {
        pending: open.talk.pending().to_vec(),
        never_read: open.talk.never_read().to_vec(),
        aside: open.talk.aside().to_vec(),
        behind: open.talk.behind().to_vec(),
        now: now.get(&open.id).cloned(),
        sending: actions()
            .filter(|item| item.to_send())
            .map(|item| item.send.clone())
            .collect(),
        refused: actions()
            .filter_map(|item| {
                Some(RefusedAction {
                    send: item.send.clone(),
                    why: item.refused?,
                })
            })
            .collect(),
    }
}

/// The program that reads now, as written beside what it could not understand.
fn reader() -> String {
    format!("{VERSION} {}", env!("CARGO_PKG_VERSION"))
}

fn now() -> i64 {
    // A clock before 1970 is a broken clock: the time is only shown until the server gives its own.
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis() as i64)
}
