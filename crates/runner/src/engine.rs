//! The sessions of one runner. A conversation has a process only while it works, waits for the person or has something
//! running: it is started by a message, closed once it has been idle for a while and reopened with its past. All that
//! opens or closes a process of a conversation holds its one lock, so there are never two.

mod gate;

use crate::{
    files::Attached,
    journal::Journal,
    models::Held,
    permission::Judge,
    wall::{Ground, Missing, Place, Walls, left_behind, private},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs::File,
    future::Future,
    io,
    net::IpAddr,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, SystemTime},
};
use tokio::{
    sync::{Mutex as AsyncMutex, Notify, OwnedMutexGuard, mpsc},
    time::Instant,
};
use uuid::Uuid;
use vera_omp::{
    Answer, Approval, Decision, Delivery, Event, Give, Handed, Handing, Note, Notice, Picture,
    Proposed, Returned, Running, Saved, Session, Setup, Unchecked, Written,
};
use vera_protocol::{
    AccountId, AgentId, ChangedFile, ConversationId, FileDiff, NotMerged, Permissions, Review,
    runner::{Allowed, Chains},
};

/// How often the connections of a job are told between the ends of its turns.
const TALLY: Duration = Duration::from_secs(30);

/// How many times in a row work cut by a crash is taken up with nothing new coming of it, so that one that brings omp
/// down does not go round for ever.
const TRIES: u8 = 3;
/// How many events of a conversation wait for a reader before omp is made to wait too.
const WAITING: usize = 4096;

#[derive(Debug, Clone)]
pub struct Config {
    /// The omp program itself, of the version of [`vera_omp::VERSION`].
    pub omp: PathBuf,
    /// Where the runner keeps the homes and the conversations of the people it works for.
    pub data: PathBuf,
    /// How long a conversation with nothing to do keeps its process.
    pub idle: Duration,
    /// What holds the processes of the jobs in.
    pub walls: Walls,
}

/// How the agent of a conversation works.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Job {
    /// The folder itself, not a way to it through a link.
    pub folder: PathBuf,
    /// The git project the folder is a part of, as its person agreed: the job works on a copy of the whole of it, from
    /// that folder.
    #[serde(default)]
    pub project: Option<PathBuf>,
    /// The settings of the run, see [`Setup::settings`]. [`vera_omp::SETTINGS`] when absent.
    pub settings: Option<String>,
    /// The models and providers of the run, omp's `models.yml` written as JSON, each provider with its `baseUrl`.
    /// Their addresses and keys stay in the runner: the session reaches them through it, with a token of its own.
    pub models: Option<String>,
    /// As omp names it, `provider/model`.
    pub model: Option<String>,
    /// The models of each kind of work, as the server chose them: omp's roles and reserves are written from them. Empty
    /// for a computer set up with models of its own.
    #[serde(default)]
    pub chains: Chains,
    pub tools: Vec<String>,
    /// The addresses its commands may reach, besides the model service: `host`, `host:port` or `host:*`, where a host
    /// is a name, `*.name`, an address, or `localhost` for this computer. A name without a port means 80 and 443.
    pub reach: Vec<String>,
    /// The branch of the person's repository the commits of a copy come back to: `vera/<conversation>` when absent.
    pub branch: Option<String>,
    /// Work in the folder as it is, also when it is a repository: by default a job on a repository works on a copy of
    /// its own, made from its last commit. In place nothing of git can be written.
    pub in_place: bool,
    /// Others write in the conversation: what its person allows it to reach nearby lasts for the turn.
    #[serde(default)]
    pub shared: bool,
    /// Without a wall a job that would run commands unasked asks before each, see [`Engine::missing`].
    pub approval: Approval,
}

impl Job {
    /// Whether the two differ only in which models do the work.
    fn same_but_models(&self, other: &Self) -> bool {
        let without = |job: &Self| Self {
            models: None,
            model: None,
            chains: Chains::default(),
            ..job.clone()
        };
        without(self) == without(other)
    }
}

/// The models of each of omp's roles, first choice first.
fn roles(chains: &Chains) -> Vec<(String, Vec<String>)> {
    vera_domain::models::roles(
        &chains.own,
        &chains.complex,
        &chains.simple,
        &chains.reviewer,
    )
    .into_iter()
    .filter(|(_, chain)| !chain.is_empty())
    .map(|(role, chain)| (role.to_owned(), chain.to_vec()))
    .collect()
}

/// Something that happened in a conversation.
#[derive(Debug, Clone, PartialEq)]
pub struct Happened {
    pub person: AccountId,
    pub conversation: ConversationId,
    pub event: Event,
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("a file sent with the words could not be taken: {0}")]
    File(String),
    #[error(transparent)]
    Omp(#[from] vera_omp::Error),
    #[error("the data of the runner could not be read or written: {0}")]
    Data(#[from] io::Error),
    #[error("another runner is using {0}")]
    Taken(PathBuf),
    #[error("this conversation belongs to somebody else")]
    NotTheirs,
    #[error("the job cannot run so: {0}")]
    Wall(String),
    /// Part of the folder of the job could not be moved or looked at: the person is to look there.
    #[error("part of the folder of the job could not be checked: {0:?}")]
    Unchecked(Vec<Unchecked>),
}

/// The sessions of one runner. A copy is the same engine.
#[derive(Clone)]
pub struct Engine(Arc<Inner>);

struct Inner {
    config: Config,
    /// Marks the processes of this engine, see [`vera_omp::end_owned`].
    owner: String,
    ground: Ground,
    happened: mpsc::Sender<Happened>,
    conversations: Mutex<HashMap<ConversationId, Arc<Conversation>>>,
    /// The token of each conversation's models, in memory only: a job that holds the marker of one is answered with
    /// it.
    tokens: Mutex<HashMap<ConversationId, Held>>,
    /// The mode of each conversation, see [`Engine::permit`].
    permissions: Mutex<HashMap<ConversationId, Permissions>>,
    /// The person's rules that hold on this computer, see [`Engine::allow`].
    rules: Mutex<Vec<Allowed>>,
    /// The agent of each conversation, see [`Engine::belongs`]: a rule lets by that agent's calls only.
    agents: Mutex<HashMap<ConversationId, AgentId>>,
    /// The names of the folders the agent of each conversation may propose, see [`Engine::offer`].
    offers: Mutex<HashMap<ConversationId, Vec<String>>>,
    /// Looks at the calls the rules do not know, in auto.
    judge: Judge,
    /// Held while the engine runs.
    lock: Mutex<Option<File>>,
    closed: AtomicBool,
    opened: AtomicU64,
}

/// How long after a turn is over omp is waited for to write what it took in.
pub(crate) const WRITES_WITHIN: Duration = Duration::from_secs(10);

/// Whether omp kept words of the person.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kept {
    Yes,
    /// `waited`: a process that could have written them was given its time and did not.
    No {
        waited: bool,
    },
    /// omp may still write them: nothing that cannot be taken back is decided on this.
    NotYet,
}

struct Conversation {
    person: AccountId,
    id: ConversationId,
    /// Its journal and what omp saves of it.
    folder: PathBuf,
    live: Arc<AsyncMutex<Option<Live>>>,
    journal: Mutex<Journal>,
    /// The number of the process whose events count for the journal: none while one is being replaced.
    current: AtomicU64,
    /// What is decided of the calls of the agent.
    gates: Mutex<gate::Gates>,
    /// What omp had saved when it was last read, and how the files stood then: reading the whole of a long
    /// conversation again is not done twice for the same.
    read: Mutex<Option<(Stamp, Arc<Saved>)>>,
    /// Since when the turn of the process that is there has been over: omp may write what it took in a little later.
    over: Mutex<Option<Instant>>,
}

/// How the files of a saved conversation stand: how many, their bytes and the last change.
type Stamp = (usize, u64, Option<SystemTime>);

fn stamp(folder: &Path) -> io::Result<Stamp> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok((0, 0, None)),
        Err(error) => return Err(error),
    };
    let mut stamp = (0, 0, None);
    for entry in entries {
        let about = entry?.metadata()?;
        stamp.0 += 1;
        stamp.1 += about.len();
        stamp.2 = stamp.2.max(about.modified().ok());
    }
    Ok(stamp)
}

impl Conversation {
    fn new(person: AccountId, id: ConversationId, folder: PathBuf, journal: Journal) -> Arc<Self> {
        Arc::new(Self {
            person,
            id,
            folder,
            live: Arc::default(),
            journal: Mutex::new(journal),
            current: AtomicU64::new(0),
            gates: Mutex::default(),
            read: Mutex::new(None),
            over: Mutex::new(None),
        })
    }

    /// What omp saved of it.
    fn saved(&self) -> io::Result<Arc<Saved>> {
        let folder = self.folder.join("session");
        // Taken before the reading: what is added meanwhile is read the next time.
        let stamp = stamp(&folder)?;
        if let Some((read, saved)) = &*locked(&self.read)
            && *read == stamp
        {
            return Ok(saved.clone());
        }
        let saved = Arc::new(vera_omp::saved(&folder)?);
        *locked(&self.read) = Some((stamp, saved.clone()));
        Ok(saved)
    }

    /// Whether the process may still write something it took in.
    fn may_write(&self) -> bool {
        locked(&self.journal).working
            || locked(&self.over).is_some_and(|over| over.elapsed() < WRITES_WITHIN)
    }
}

struct Live {
    session: Arc<Session>,
    /// The folders and the wall of its process.
    place: Arc<Place>,
    job: Job,
    /// Tells one process of the conversation from the next.
    number: u64,
    /// Something was asked of it: it is not idle.
    touched: Arc<Notify>,
}

/// Whether `name` stands in `text` as a word of its own, and is long enough to be one meant.
fn has_word(text: &str, name: &str) -> bool {
    let letter = |c: char| c.is_alphanumeric();
    name.chars().count() >= 3
        && text.match_indices(name).any(|(at, _)| {
            !text[..at].ends_with(letter) && !text[at + name.len()..].starts_with(letter)
        })
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Words on their way to a session.
struct Said<'a> {
    /// As the agent is given them.
    text: &'a str,
    /// What of them the person wrote themselves.
    written: &'a str,
    /// What came with them, staged by [`Engine::stage`].
    files: &'a [Attached],
    id: Option<Uuid>,
    how: Delivery,
}

impl<'a> Said<'a> {
    fn new(text: &'a str, id: Option<Uuid>, how: Delivery) -> Self {
        Self {
            text,
            written: text,
            files: &[],
            id,
            how,
        }
    }
}

impl Engine {
    /// Takes the data folder, ends what an engine left running there, and takes up what it had not finished. What
    /// happens in every conversation comes out of the receiver, which has to be read.
    pub async fn start(config: Config) -> Result<(Self, mpsc::Receiver<Happened>), Error> {
        let (engine, received) = Self::start_held(config).await?;
        for (person, conversation) in engine.unfinished() {
            engine.take_up_left(person, conversation, None).await?;
        }
        Ok((engine, received))
    }

    /// The same, leaving what was not finished until [`Engine::take_up_left`]: a computer may have lost a
    /// conversation while it was off, and must not go on with it before knowing.
    pub async fn start_held(config: Config) -> Result<(Self, mpsc::Receiver<Happened>), Error> {
        vera_omp::check(&config.omp).await?;
        private(&config.data)?;
        let data = config.data.canonicalize()?;
        let lock = File::create(data.join("lock"))?;
        if lock.try_lock().is_err() {
            return Err(Error::Taken(data));
        }
        let owner = data.display().to_string();
        let ending = owner.clone();
        tokio::task::spawn_blocking(move || vera_omp::end_owned(&ending))
            .await
            .map_err(io::Error::other)?;
        let (happened, received) = mpsc::channel(256);
        vera_omp::leftovers::throw_away(&data);
        let found = found(&data)?;
        let ground = Ground::new(config.walls.clone(), &data, &config.omp).await?;
        let engine = Self(Arc::new(Inner {
            config: Config { data, ..config },
            owner,
            ground,
            happened,
            conversations: Mutex::new(found),
            tokens: Mutex::default(),
            permissions: Mutex::default(),
            rules: Mutex::default(),
            agents: Mutex::default(),
            offers: Mutex::default(),
            judge: Judge::default(),
            lock: Mutex::new(Some(lock)),
            closed: AtomicBool::new(false),
            opened: AtomicU64::new(1),
        }));
        engine.look_back();
        Ok((engine, received))
    }

    /// The folder of the runner, as the engine sees it.
    pub fn data(&self) -> &Path {
        &self.0.config.data
    }

    /// The conversations with something left to do.
    pub fn unfinished(&self) -> Vec<(AccountId, ConversationId)> {
        self.all()
            .iter()
            .filter(|c| locked(&c.journal).unfinished())
            .map(|c| (c.person, c.id))
            .collect()
    }

    /// Goes on with what was left of a conversation, under `job` when it is given: what the computer lets a job do may
    /// have changed since the work was begun. It returns once nobody can write to it before that.
    pub async fn take_up_left(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: Option<&Job>,
    ) -> Result<(), Error> {
        if let Some(conversation) = self.find(person, conversation)? {
            // Taken before anybody can write to it, so that what was lost comes first.
            let live = conversation.live.clone().lock_owned().await;
            if let Some(job) = job {
                self.record(&conversation, |journal| journal.job = job.clone())?;
            }
            tokio::spawn(self.clone().take_up(conversation, live));
        }
        Ok(())
    }

    /// Compares the folders a runner that was stopped had not the time to, and tells what it finds. Before any job
    /// goes on in them: each holds the lock of its conversation meanwhile.
    fn look_back(&self) {
        for conversation in self.all() {
            let Ok(live) = conversation.live.clone().try_lock_owned() else {
                continue;
            };
            let engine = self.clone();
            tokio::spawn(async move {
                let folder = conversation.folder.clone();
                let left = tokio::task::spawn_blocking(move || left_behind(&folder)).await;
                drop(live);
                let Ok(((later, more), lost)) = left else {
                    return;
                };
                if !later.is_empty() || more > 0 {
                    let returned = Returned {
                        branch: None,
                        commit: None,
                        run_later: later,
                        more,
                    };
                    engine.tell(&conversation, Event::Returned(returned)).await;
                }
                if !lost.is_empty() {
                    engine.tell(&conversation, Event::Unchecked(lost)).await;
                }
            });
        }
    }

    /// The mode of a conversation, and the model that decides in auto, from the next call of its agent, also in the
    /// middle of a turn. Until told, every call is asked, as [`Mode::Ask`] does.
    ///
    /// [`Mode::Ask`]: vera_protocol::Mode::Ask
    pub fn permit(&self, conversation: ConversationId, permissions: Permissions) {
        locked(&self.0.permissions).insert(conversation, permissions);
    }

    /// The agent that works in a conversation. Until told, no rule lets a call of it by.
    pub fn belongs(&self, conversation: ConversationId, agent: AgentId) {
        locked(&self.0.agents).insert(conversation, agent);
    }

    /// The rules of the person that hold on this computer, from the next call: they take the place of those before.
    pub fn allow(&self, rules: Vec<Allowed>) {
        *locked(&self.0.rules) = rules;
    }

    /// The folders the agent of a conversation may propose the work for, by name: from its next process. None where
    /// nobody is to be asked for a folder, which takes the tool away.
    pub fn offer(&self, conversation: ConversationId, names: Option<Vec<String>>) {
        let mut offers = locked(&self.0.offers);
        match names {
            Some(names) => offers.insert(conversation, names),
            None => offers.remove(&conversation),
        };
    }

    /// Answers the folder the agent proposed.
    pub async fn proposed(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: &str,
        answer: Proposed,
    ) -> Result<(), Error> {
        if let Some((_, session)) = self.live(person, conversation).await? {
            session.proposed(id, answer)?;
        }
        Ok(())
    }

    /// Whether the person themselves wrote `name`, as a word of its own: a folder that is not shared is proposed
    /// only then, so that nothing the agent read can make up one.
    pub fn mentions(
        &self,
        person: AccountId,
        conversation: ConversationId,
        name: &str,
    ) -> Result<bool, Error> {
        Ok(self.find(person, conversation)?.is_some_and(|found| {
            let name = name.to_lowercase();
            locked(&found.journal)
                .person
                .iter()
                .any(|said| has_word(&said.text.to_lowercase(), &name))
        }))
    }

    /// Goes on with a conversation in another place, that of `job`, with its past: `told` says to the agent what
    /// changed, which is the runner's word and not the person's.
    pub async fn move_to(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        told: &str,
    ) -> Result<(), Error> {
        let conversation = self.conversation(person, conversation, job)?;
        let mut live = conversation.live.lock().await;
        self.record(&conversation, |j| j.job = job.clone())?;
        let (session, _) = self.open(&conversation, &mut live, job).await?;
        session.tell(told).await?;
        if let Some(live) = &*live {
            live.touched.notify_one();
        }
        Ok(())
    }

    /// The token the models of a conversation's job are asked with from now on, also by the process it runs already:
    /// a new one never starts the work again.
    pub fn hold_token(&self, conversation: ConversationId, token: &str) {
        self.token(conversation).set(token);
    }

    fn token(&self, conversation: ConversationId) -> Held {
        locked(&self.0.tokens)
            .entry(conversation)
            .or_default()
            .clone()
    }

    /// The address the server sees this computer at. A job connects to it only as to the computer itself, asked: behind
    /// a router no interface has it.
    pub fn seen_at(&self, address: IpAddr) {
        self.0.ground.seen_at(address);
    }

    /// Closes to every job the server the runner is joined to, when it is on this computer, and the ports of this
    /// computer in `beside`, where services of Vera listen. No yes opens them, in any mode. For the processes started
    /// after this.
    pub fn joined_to(&self, server: &str, beside: &[u16]) {
        self.0.ground.joined_to(server, beside);
    }

    /// Why commands are not walled in on this computer, for the app to show. Nothing when they are.
    pub fn missing(&self) -> Option<&Missing> {
        self.0.ground.missing()
    }

    /// The same for one job, which may be held by less than the computer can: a job in place, on Linux.
    pub fn missing_for(&self, job: &Job) -> Option<Missing> {
        self.0.ground.missing_for(job)
    }

    /// Says something to the agent of a conversation, which starts to work or takes it into its work.
    pub async fn say(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        text: &str,
    ) -> Result<(), Error> {
        let said = Said::new(text, None, Delivery::Say);
        self.words(person, conversation, job, said).await
    }

    /// Says something that carries an id, or queues it: the same id again changes nothing, whatever happened to the
    /// runner in between.
    pub async fn deliver(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        id: Uuid,
        text: &str,
        queued: bool,
    ) -> Result<(), Error> {
        let how = if queued {
            Delivery::Queue
        } else {
            Delivery::Say
        };
        let said = Said::new(text, Some(id), how);
        self.words(person, conversation, job, said).await
    }

    /// The same, for words that came with files: `written` is what the person wrote of `text`, and the files were
    /// staged with [`Engine::stage`].
    pub(crate) async fn deliver_with(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        id: Uuid,
        (text, written, files): (&str, &str, &[Attached]),
        queued: bool,
    ) -> Result<(), Error> {
        let how = if queued {
            Delivery::Queue
        } else {
            Delivery::Say
        };
        let said = Said {
            written,
            files,
            ..Said::new(text, Some(id), how)
        };
        self.words(person, conversation, job, said).await
    }

    /// Whether a file of a conversation is on this computer already.
    pub(crate) fn has_file(
        &self,
        person: AccountId,
        conversation: ConversationId,
        file: &Attached,
    ) -> bool {
        let staged = self
            .find(person, conversation)
            .ok()
            .flatten()
            .map(|found| staged(&found.folder, file));
        staged.is_some_and(|staged| staged.is_file())
    }

    /// Keeps a file the person sent, beside what the job writes and out of its reach, until the words it came with are
    /// given.
    pub(crate) fn stage(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        file: &Attached,
        content: &[u8],
    ) -> Result<(), Error> {
        let found = self.conversation(person, conversation, job)?;
        let to = staged(&found.folder, file);
        private(&found.folder.join(STAGED))?;
        let part = to.with_extension("part");
        std::fs::write(&part, content)?;
        std::fs::rename(part, to)?;
        Ok(())
    }

    /// Says something that enters the work at its next step.
    pub async fn steer(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        text: &str,
    ) -> Result<(), Error> {
        let said = Said::new(text, None, Delivery::Steer);
        self.words(person, conversation, job, said).await
    }

    /// Says something that waits for the work in hand to be done.
    pub async fn queue(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        text: &str,
    ) -> Result<(), Error> {
        let said = Said::new(text, None, Delivery::Queue);
        self.words(person, conversation, job, said).await
    }

    async fn words(
        &self,
        person: AccountId,
        id: ConversationId,
        job: &Job,
        said: Said<'_>,
    ) -> Result<(), Error> {
        let Said {
            text,
            written,
            files,
            id: words,
            how,
        } = said;
        let conversation = self.conversation(person, id, job)?;
        let mut live = conversation.live.lock().await;
        if words.is_some_and(|words| locked(&conversation.journal).given.contains(&words)) {
            return Ok(());
        }
        // Written down before it is sent: whatever happens now, it is not lost.
        let saved = conversation.saved()?;
        self.record(&conversation, |j| {
            j.job = job.clone();
            j.said(text, written, &saved, words, files);
        })?;
        let sent = match self.open(&conversation, &mut live, job).await {
            Ok((session, _)) => {
                let at = live
                    .as_ref()
                    .map(|live| (live.place.root.clone(), live.place.folder.clone()));
                match at.map(|(root, folder)| self.lay(&conversation, &root, &folder, files)) {
                    Some(Ok(pictures)) => session
                        .words(text, &pictures, how)
                        .await
                        .map_err(Error::from),
                    Some(Err(error)) => Err(error),
                    None => Err(Error::Omp(vera_omp::Error::Ended("closed".into()))),
                }
            }
            Err(error) => Err(error),
        };
        match sent {
            Ok(()) => {
                if let Some(live) = &*live {
                    // What git needs to take the project in again is the app's to say, not the person's.
                    if let Some(note) = rewritten_history(&conversation.folder)
                        && let Err(error) = live.session.tell(&note).await
                    {
                        tracing::warn!(
                            "the agent could not be told of the project's history: {error}"
                        );
                    }
                    live.touched.notify_one();
                }
                Ok(())
            }
            // The process was lost and nobody has seen it yet: the words go with the rest of the work.
            Err(Error::Omp(vera_omp::Error::Ended(_))) if live.is_some() => {
                *live = None;
                self.resume(&conversation, &mut live).await
            }
            Err(error) => {
                self.record(&conversation, |j| {
                    match words {
                        Some(words) => j.forget_id(words),
                        None => j.forget(text),
                    }
                    j.given.retain(|given| Some(*given) != words);
                })?;
                Err(error)
            }
        }
    }

    /// Puts the staged files in the folder of the job, and gives the pictures among them.
    fn lay(
        &self,
        conversation: &Conversation,
        root: &Path,
        folder: &Path,
        files: &[Attached],
    ) -> Result<Vec<Picture>, Error> {
        let mut pictures = Vec::new();
        for file in files {
            let from = staged(&conversation.folder, file);
            let laid = crate::files::lay(root, folder, file, &from)?;
            self.record(conversation, |j| {
                j.laid.insert((root.to_owned(), laid));
            })?;
            pictures.extend(file.picture(folder));
        }
        Ok(pictures)
    }

    /// Answers an agent that hands the person a file.
    pub async fn given(
        &self,
        person: AccountId,
        conversation: ConversationId,
        call: &str,
        handed: Handed,
    ) -> Result<(), Error> {
        if let Some((_, session)) = self.live(person, conversation).await? {
            session.given(call, handed)?;
        }
        Ok(())
    }

    /// Whether the words of this id were taken, read or not.
    pub fn has_taken(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: Uuid,
    ) -> Result<bool, Error> {
        Ok(self
            .find(person, conversation)?
            .is_some_and(|c| locked(&c.journal).given.contains(&id)))
    }

    /// The agent did not read the words of this id after all: said again, they are taken again.
    pub fn forget_given(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: Uuid,
    ) -> Result<(), Error> {
        if let Some(found) = self.find(person, conversation)? {
            self.record(&found, |j| j.given.retain(|given| *given != id))?;
        }
        Ok(())
    }

    /// The conversation is not this computer's any more: its work is stopped, and words said of it that are given to
    /// the computer again are taken again.
    pub async fn let_go(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<(), Error> {
        self.stop(person, conversation).await?;
        if let Some(found) = self.find(person, conversation)? {
            // What the person sent to it goes from this computer with it.
            let laid = std::mem::take(&mut locked(&found.journal).laid.clone());
            for (root, file) in &laid {
                crate::files::lift(root, file);
            }
            match std::fs::remove_dir_all(found.folder.join(STAGED)) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error.into()),
                _ => {}
            }
            self.record(&found, |j| {
                j.given.clear();
                j.laid.clear();
            })?;
        }
        Ok(())
    }

    /// Whether the words of this id are still the engine's to bring to the agent: not once what omp saved holds them,
    /// nor once they were given up.
    pub fn holds_words(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: Uuid,
    ) -> Result<bool, Error> {
        Ok(self
            .find(person, conversation)?
            .is_some_and(|c| locked(&c.journal).pending.iter().any(|w| w.id == Some(id))))
    }

    /// Takes back the words of this id if the agent has not read them. False when it has.
    pub async fn withdraw(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: Uuid,
    ) -> Result<bool, Error> {
        let Some(found) = self.find(person, conversation)? else {
            return Ok(false);
        };
        let live = found.live.lock().await;
        self.read_saved(&found)?;
        let Some(text) = locked(&found.journal).unread(id).map(|w| w.text.clone()) else {
            return Ok(false);
        };
        let taken = match &*live {
            Some(open) => open.session.take_back(&text).await?,
            None => true,
        };
        if taken {
            self.record(&found, |j| j.forget_id(id))?;
        }
        Ok(taken)
    }

    /// Brings the journal up to what omp saved, which can be ahead of what it was seen to take in. Asked before
    /// anything is judged as not read.
    fn read_saved(&self, conversation: &Conversation) -> Result<(), Error> {
        let saved = conversation.saved()?;
        self.record(conversation, |j| j.held(&saved))?;
        Ok(())
    }

    /// Moves queued words of this id into the work, if they still wait.
    pub async fn hurry(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: Uuid,
    ) -> Result<(), Error> {
        let Some(found) = self.find(person, conversation)? else {
            return Ok(());
        };
        let live = found.live.lock().await;
        let words = locked(&found.journal)
            .unread(id)
            .map(|w| (w.text.clone(), w.files.clone()));
        if let (Some(open), Some((text, files))) = (&*live, words)
            && open.session.take_back(&text).await?
        {
            let pictures = pictures(&open.place.folder, &files);
            open.session
                .words(&text, &pictures, Delivery::Steer)
                .await?;
        }
        Ok(())
    }

    /// Stops one thing that runs behind a conversation.
    pub async fn cancel(
        &self,
        person: AccountId,
        conversation: ConversationId,
        running: &str,
    ) -> Result<(), Error> {
        if let Some((_, session)) = self.live(person, conversation).await? {
            session.cancel(running).await?;
        }
        Ok(())
    }

    /// What omp saved of a conversation.
    pub fn saved(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<Arc<Saved>, Error> {
        match self.find(person, conversation)? {
            Some(found) => Ok(found.saved()?),
            None => Ok(Arc::default()),
        }
    }

    /// Whether something is left to do in a conversation.
    pub fn is_unfinished(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<bool, Error> {
        Ok(self
            .find(person, conversation)?
            .is_some_and(|c| locked(&c.journal).unfinished()))
    }

    /// Whether something is being done or still to be done in a conversation, whatever omp has yet to write of it.
    pub fn is_at_work(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<bool, Error> {
        Ok(self
            .find(person, conversation)?
            .is_some_and(|c| self.at_work(&c)))
    }

    /// Whether any conversation is at work.
    pub fn any_at_work(&self) -> bool {
        self.all().iter().any(|c| self.at_work(c))
    }

    /// What the journal still holds of a turn that is over may be in what omp saved by now.
    fn at_work(&self, conversation: &Conversation) -> bool {
        let stale = {
            let journal = locked(&conversation.journal);
            if !journal.at_work() && journal.pending.is_empty() {
                return false;
            }
            !journal.working
        };
        if stale && let Err(error) = self.read_saved(conversation) {
            tracing::warn!("{}: what was saved: {error}", conversation.id.0);
        }
        let journal = locked(&conversation.journal);
        let unwritten = !journal.pending.is_empty();
        let at_work = journal.at_work();
        drop(journal);
        at_work || unwritten && conversation.may_write()
    }

    /// Whether omp kept words of the person, said when `before` copies of them were saved already. The one place that
    /// answers it.
    pub fn kept(
        &self,
        person: AccountId,
        conversation: ConversationId,
        text: &str,
        before: usize,
    ) -> Result<Kept, Error> {
        let Some(found) = self.find(person, conversation)? else {
            return Ok(Kept::No { waited: false });
        };
        // Asked before the file is read: what is written meanwhile is then not missed.
        let may_write = found.may_write();
        let waited = locked(&found.over).is_some();
        let saved = found.saved()?;
        Ok(
            match saved.words.iter().filter(|w| *w == text).count() > before {
                true => Kept::Yes,
                false if may_write => Kept::NotYet,
                false => Kept::No { waited },
            },
        )
    }

    /// As the engine lets go of words at a stop whose process is there: none is forgotten.
    #[cfg(test)]
    pub(crate) fn drop_words_of(&self, person: AccountId, conversation: ConversationId) {
        let found = self.find(person, conversation).ok().flatten();
        if let Some(found) = found {
            let _ = self.record(&found, |j| j.drop_words(None));
        }
    }

    /// As if the process had ended its turn `ago`: the order of events put by hand.
    #[cfg(test)]
    pub(crate) fn turn_over_since(
        &self,
        person: AccountId,
        conversation: ConversationId,
        ago: Duration,
    ) {
        let found = self.find(person, conversation).ok().flatten();
        if let Some(found) = found {
            *locked(&found.over) = Instant::now().checked_sub(ago);
        }
    }

    /// Delivers a message of another job, which starts the conversation when it asks something.
    pub async fn note(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        note: &Note,
    ) -> Result<(), Error> {
        let conversation = self.conversation(person, conversation, job)?;
        let mut live = conversation.live.lock().await;
        self.record(&conversation, |j| {
            j.job = job.clone();
            j.notes.push(note.clone());
        })?;
        // A process started now is given every message that waits, this one among them.
        let (session, started) = self.open(&conversation, &mut live, job).await?;
        if !started {
            session.note(note).await?;
        }
        if let Some(live) = &*live {
            live.touched.notify_one();
        }
        Ok(())
    }

    /// Takes back a message the agent has not read. False when it has.
    pub async fn take_back(
        &self,
        person: AccountId,
        conversation: ConversationId,
        text: &str,
    ) -> Result<bool, Error> {
        let Some((conversation, session)) = self.live(person, conversation).await? else {
            return Ok(false);
        };
        let taken = session.take_back(text).await?;
        if taken {
            self.record(&conversation, |j| j.forget(text))?;
        }
        Ok(taken)
    }

    /// Stops the work of a conversation and gives back the messages that were still waiting.
    pub async fn stop(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<Vec<String>, Error> {
        let Some(conversation) = self.find(person, conversation)? else {
            return Ok(Vec::new());
        };
        let live = conversation.live.lock().await;
        // Nothing here waits on what can be read: the work stops first, whatever became of the saved file.
        let waiting = match &*live {
            Some(open) => {
                open.touched.notify_one();
                open.session.stop().await?
            }
            // Without a process, everything that was still to be said: not known where the file cannot be read.
            None => match self.read_saved(&conversation) {
                Ok(()) => locked(&conversation.journal)
                    .pending
                    .iter()
                    .map(|w| w.text.clone())
                    .collect(),
                Err(_) => Vec::new(),
            },
        };
        let saved = known(&conversation);
        locked(&conversation.gates).forget();
        *locked(&conversation.over) = live.is_some().then(Instant::now);
        self.record(&conversation, |j| {
            j.asking.clear();
            j.working = false;
            j.helpers.clear();
            j.lost = 0;
            j.waiting = false;
            // What the agent had not read is dropped with the work, also when omp did not say it was waiting. What
            // it read is in what omp saved.
            // A process that is there may write what it took in: none of it is forgotten yet. What it gave back is
            // held, which forgets it.
            j.drop_words(saved.as_deref().filter(|_| live.is_none()));
            j.turned();
            if live.is_none() {
                j.notes.clear();
            }
        })?;
        Ok(waiting)
    }

    pub async fn decide(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: &str,
        decision: Decision,
    ) -> Result<(), Error> {
        let Some(found) = self.find(person, conversation)? else {
            return Ok(());
        };
        let session = {
            let live = found.live.lock().await;
            let Some(live) = &*live else {
                return Ok(());
            };
            live.touched.notify_one();
            // What the proxy of its process asked.
            if live.place.decide(id, decision) {
                return Ok(());
            }
            live.session.clone()
        };
        // Asked here, or by omp.
        if !self.decide_gate(&found, &session, id, decision).await? {
            session.decide(id, decision)?;
        }
        Ok(())
    }

    pub async fn answer(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: &str,
        answers: Vec<Answer>,
    ) -> Result<(), Error> {
        if let Some((found, session)) = self.live(person, conversation).await? {
            // The words the person typed in an answer are theirs too; an option they chose is the agent's words.
            let typed: Vec<(String, &str)> = {
                let gates = locked(&found.gates);
                answers
                    .iter()
                    .filter_map(|a| Some((gates.question(id, &a.id), a.other.as_deref()?)))
                    .collect()
            };
            if !typed.is_empty() {
                self.record(&found, |j| {
                    typed.iter().for_each(|(asked, text)| j.typed(asked, text));
                })?;
            }
            session.answer(id, answers)?;
        }
        Ok(())
    }

    pub async fn dismiss(
        &self,
        person: AccountId,
        conversation: ConversationId,
        id: &str,
    ) -> Result<(), Error> {
        if let Some((_, session)) = self.live(person, conversation).await? {
            session.dismiss(id)?;
        }
        Ok(())
    }

    /// What runs behind a conversation.
    pub async fn running(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<Vec<Running>, Error> {
        match self.live(person, conversation).await? {
            Some((_, session)) => Ok(session.running().await?),
            None => Ok(Vec::new()),
        }
    }

    /// Whether every word of the person was taken in and no turn runs.
    pub async fn is_idle(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<bool, Error> {
        let Some(found) = self.find(person, conversation)? else {
            return Ok(true);
        };
        if self.at_work(&found) {
            return Ok(false);
        }
        let live = found.live.lock().await;
        match &*live {
            Some(live) => Ok(live.session.is_idle().await?),
            None => Ok(true),
        }
    }

    /// The conversations that have a process now, with its id.
    pub async fn processes(&self) -> Vec<(AccountId, ConversationId, u32)> {
        let mut processes = Vec::new();
        for conversation in self.all() {
            if let Some(live) = &*conversation.live.lock().await {
                processes.push((conversation.person, conversation.id, live.session.pid()));
            }
        }
        processes
    }

    /// Ends every process. What was at work is taken up by the next start.
    pub async fn shutdown(&self) {
        self.0.closed.store(true, Ordering::SeqCst);
        for conversation in self.all() {
            let written = self.record(&conversation, |j| j.stopped = j.unfinished());
            if let Err(error) = written {
                tracing::warn!("{}: {error}", conversation.id.0);
            }
        }
        let closing: Vec<_> = self
            .all()
            .into_iter()
            .map(|conversation| {
                tokio::spawn(async move {
                    if let Some(live) = conversation.live.lock().await.take() {
                        live.session.close().await;
                        live.place.finish();
                    }
                })
            })
            .collect();
        for one in closing {
            // A task that panicked has nothing left to wait for.
            let _ = one.await;
        }
        locked(&self.0.lock).take();
    }

    fn all(&self) -> Vec<Arc<Conversation>> {
        locked(&self.0.conversations).values().cloned().collect()
    }

    fn find(
        &self,
        person: AccountId,
        id: ConversationId,
    ) -> Result<Option<Arc<Conversation>>, Error> {
        match locked(&self.0.conversations).get(&id) {
            Some(found) if found.person != person => Err(Error::NotTheirs),
            found => Ok(found.cloned()),
        }
    }

    /// The conversation, made now when it is new. It stays of the person who started it.
    fn conversation(
        &self,
        person: AccountId,
        id: ConversationId,
        job: &Job,
    ) -> Result<Arc<Conversation>, Error> {
        if let Some(found) = self.find(person, id)? {
            return Ok(found);
        }
        let folder = self
            .home(person)
            .join("conversations")
            .join(id.0.to_string());
        private(&folder)?;
        let mut conversations = locked(&self.0.conversations);
        let found = conversations
            .entry(id)
            .or_insert_with(|| Conversation::new(person, id, folder, Journal::new(job.clone())));
        if found.person != person {
            return Err(Error::NotTheirs);
        }
        Ok(found.clone())
    }

    fn home(&self, person: AccountId) -> PathBuf {
        self.0.config.data.join("people").join(person.0.to_string())
    }

    async fn live(
        &self,
        person: AccountId,
        id: ConversationId,
    ) -> Result<Option<(Arc<Conversation>, Arc<Session>)>, Error> {
        let Some(conversation) = self.find(person, id)? else {
            return Ok(None);
        };
        let session = conversation.live.lock().await.as_ref().map(|live| {
            live.touched.notify_one();
            live.session.clone()
        });
        Ok(session.map(|session| (conversation, session)))
    }

    fn record(
        &self,
        conversation: &Conversation,
        change: impl FnOnce(&mut Journal),
    ) -> io::Result<()> {
        let mut journal = locked(&conversation.journal);
        let before = journal.clone();
        change(&mut journal);
        if *journal == before {
            return Ok(());
        }
        journal.write(&conversation.folder)
    }

    /// The process of the conversation, started when there is none, and whether it was started now. One of another job
    /// is stopped and replaced, also in the middle of its work: what is said from now on never runs with what the job
    /// before could use and do.
    async fn open(
        &self,
        conversation: &Arc<Conversation>,
        live: &mut Option<Live>,
        job: &Job,
    ) -> Result<(Arc<Session>, bool), Error> {
        // The words that waited in a process that was at work, when it has to be replaced.
        let mut cut = None;
        if let Some(open) = live {
            // Other models alone stop no work under way: what may pay is the server's to say at every request, and the
            // process at rest takes the new ones.
            if open.job == *job || open.job.same_but_models(job) && !free(&open.session).await {
                return Ok((open.session.clone(), false));
            }
            conversation.current.store(0, Ordering::SeqCst);
            if !free(&open.session).await {
                // One that cannot be stopped is ended all the same, and its words are still in the journal.
                cut = Some(open.session.stop().await.unwrap_or_default());
            }
            open.session.close().await;
            self.leave(conversation, &open.place).await;
            *live = None;
        }
        if self.0.closed.load(Ordering::SeqCst) {
            return Err(Error::Omp(vera_omp::Error::Ended(
                "the runner is stopping".into(),
            )));
        }
        let held = self.token(conversation.id);
        let place = Arc::new(
            self.0
                .ground
                .place(&conversation.folder, job, &held)
                .await?,
        );
        let setup = Setup {
            program: self.0.ground.omp().to_owned(),
            home: place.home.clone(),
            work: place.work.clone(),
            saved: place.saved.clone(),
            conversation: conversation.id.0,
            folder: place.folder.clone(),
            told: place.told.clone(),
            settings: job
                .settings
                .clone()
                .unwrap_or_else(|| vera_omp::SETTINGS.to_owned()),
            models: place.models.clone(),
            model: job.model.clone(),
            roles: roles(&job.chains),
            tools: job.tools.clone(),
            // Without a wall nothing but the question stands between a command or a write and the computer.
            approval: if place.walled {
                job.approval
            } else {
                Approval::Always
            },
            data: self.0.config.data.clone(),
            owner: self.0.owner.clone(),
            wall: place.wall.clone(),
            env: place.env.clone(),
            walled: place.walled,
            folders: locked(&self.0.offers).get(&conversation.id).cloned(),
        };
        let (session, events) = Session::start(&setup).await?;
        let session = Arc::new(session);
        let number = self.0.opened.fetch_add(1, Ordering::Relaxed);
        let touched = Arc::new(Notify::new());
        conversation.current.store(number, Ordering::SeqCst);
        locked(&conversation.gates).new_shell();
        locked(&conversation.gates).forget();
        let gated = gate::Gated {
            session: Arc::downgrade(&session),
            place: place.clone(),
            job: Arc::new(job.clone()),
        };
        tokio::spawn(self.clone().forward(
            conversation.clone(),
            number,
            events,
            touched.clone(),
            gated,
        ));
        *live = Some(Live {
            session: session.clone(),
            place: place.clone(),
            job: job.clone(),
            number,
            touched,
        });
        if let Some(waiting) = cut {
            let helpers = locked(&conversation.journal).helpers.clone();
            session.tell(&job_changed(&helpers)).await?;
            self.record(conversation, |j| j.helpers.clear())?;
            for text in waiting {
                let files = locked(&conversation.journal)
                    .pending
                    .iter()
                    .find(|w| w.text == text)
                    .map(|w| w.files.clone())
                    .unwrap_or_default();
                let pictures = pictures(&place.folder, &files);
                session.words(&text, &pictures, Delivery::Queue).await?;
            }
        }
        if let Some(saved) = known(conversation) {
            self.record(conversation, |j| j.held(&saved))?;
        }
        let notes = locked(&conversation.journal).notes.clone();
        for note in &notes {
            session.note(note).await?;
        }
        Ok((session, true))
    }

    /// Passes on what a session says, keeps the journal, decides the calls that wait to be decided, and lets the
    /// session go once it has been idle long enough.
    async fn forward(
        self,
        conversation: Arc<Conversation>,
        number: u64,
        mut events: mpsc::Receiver<Event>,
        touched: Arc<Notify>,
        gated: gate::Gated,
    ) {
        let place = gated.place.clone();
        // The journal is kept as events come, whether or not somebody reads them yet.
        let mut unread = VecDeque::new();
        let mut over = false;
        let mut halted = false;
        // Decided apart, so that a slow look holds nothing else back.
        let (decided, mut decisions) = mpsc::unbounded_channel();
        let mut asked = place.asked();
        // What passed is said while it passes too: a command left behind may go on, and the runner may be stopped.
        let mut tally = tokio::time::interval_at(Instant::now() + TALLY, TALLY);
        let mut rest_at = Instant::now() + self.0.config.idle;
        while !over || !unread.is_empty() {
            tokio::select! {
                decision = decisions.recv(), if !over => {
                    if let Some(decision) = decision {
                        for event in self.rule(&conversation, &gated.session, decision) {
                            if conversation.current.load(Ordering::SeqCst) == number
                                && let Err(error) = self.keep(&conversation, &event)
                            {
                                unread.push_back(failed(Error::Data(error).to_string()));
                            }
                            unread.push_back(event);
                        }
                    }
                }
                event = events.recv(), if !over && unread.len() < WAITING => match event {
                    Some(Event::Gate(gate)) => {
                        if conversation.current.load(Ordering::SeqCst) == number {
                            self.weigh(&conversation, &gated, gate, decided.clone());
                        }
                    }
                    // Apart, so that a slow network holds nothing else back.
                    Some(Event::Publish { id, .. }) => {
                        let approved = locked(&conversation.gates).publishing();
                        let (engine, conversation) = (self.clone(), conversation.clone());
                        let (session, place) = (gated.session.clone(), place.clone());
                        tokio::spawn(async move {
                            engine.publish(&conversation, &place, &session, &id, approved).await;
                        });
                    }
                    Some(Event::Permission(asked)) if self.approves(&conversation, &place, &asked) => {
                        if let Some(session) = gated.session.upgrade()
                            && let Err(error) = session.decide(&asked.id, Decision::Allow)
                        {
                            unread.push_back(failed(Error::Omp(error).to_string()));
                        }
                    }
                    Some(Event::Give(give)) => {
                        if conversation.current.load(Ordering::SeqCst) == number {
                            rest_at = Instant::now() + self.0.config.idle;
                            if let Some(event) = self.take_handed(&gated, give).await {
                                unread.push_back(event);
                            }
                        }
                    }
                    // Told already, before the person was asked about it.
                    Some(Event::Step(step)) if locked(&conversation.gates).told(&step.id) => {}
                    Some(mut event) => {
                        rest_at = Instant::now() + self.0.config.idle;
                        // A card of omp's own takes what was weighed of its call.
                        if let Event::Permission(asked) = &mut event
                            && let Some(step) = &asked.step
                            && asked.same.is_none()
                        {
                            asked.same = locked(&conversation.gates).same(step);
                        }
                        if conversation.current.load(Ordering::SeqCst) == number
                            && let Err(error) = self.keep(&conversation, &event)
                        {
                            unread.push_back(failed(Error::Data(error).to_string()));
                        }
                        match &event {
                            Event::Settled(_) => locked(&conversation.gates).forget(),
                            Event::Withdrawn(id) => locked(&conversation.gates).withdrawn(id),
                            _ => {}
                        }
                        // After each command and each write, what appeared of git is taken out of sight.
                        let mut lost = Vec::new();
                        if matches!(event, Event::Stepped { .. }) {
                            let place = place.clone();
                            // A walk of the folder of the job, not work for the runtime.
                            lost = tokio::task::spawn_blocking(move || place.sweep())
                                .await
                                .unwrap_or_default();
                        }
                        if matches!(event, Event::Settled(_) | Event::Closed(_)) {
                            let gone = place.turn_over(matches!(event, Event::Closed(_)));
                            unread.extend(gone.into_iter().map(Event::Withdrawn));
                        }
                        // At the end of a turn, and of a process however it ends.
                        if matches!(event, Event::Settled(_) | Event::Closed(_)) {
                            let to = place.connected();
                            if !to.is_empty() {
                                unread.push_back(Event::Connected(to));
                            }
                            place.start_again();
                            match place.returned().await {
                                Ok((returned, unseen)) => {
                                    unread.extend(returned.map(Event::Returned));
                                    lost.extend(unseen);
                                }
                                Err(error) => unread.push_back(failed(error.to_string())),
                            }
                        }
                        // A process that is closed at rest changed nothing since its turn.
                        if matches!(event, Event::Settled(_) | Event::Closed(Some(_))) {
                            match listed(&conversation, &place).await {
                                Ok(review) => unread.extend(review.map(|r| Event::Review(Box::new(r)))),
                                Err(error) => unread.push_back(failed(error.to_string())),
                            }
                        }
                        if !lost.is_empty() && !halted {
                            halted = true;
                            unread.push_back(Event::Unchecked(lost));
                            tokio::spawn(self.clone().halt(conversation.clone(), number));
                        }
                        if matches!(event, Event::Closed(Some(_))) {
                            tokio::spawn(self.clone().lost(conversation.clone(), number));
                        }
                        unread.push_back(event);
                    }
                    None => over = true,
                },
                Some(event) = async { asked.as_mut()?.recv().await }, if !over && unread.len() < WAITING => {
                    rest_at = Instant::now() + self.0.config.idle;
                    let event = self.near(&conversation, &place, event);
                    if conversation.current.load(Ordering::SeqCst) == number
                        && let Err(error) = self.keep(&conversation, &event)
                    {
                        unread.push_back(failed(Error::Data(error).to_string()));
                    }
                    unread.push_back(event);
                }
                room = self.0.happened.reserve(), if !unread.is_empty() => match room {
                    Ok(room) => {
                        if let Some(event) = unread.pop_front() {
                            // What passes on a connection is no work: a command left behind that calls home would
                            // keep its process, and a yes that lasts as long, for ever.
                            if !matches!(event, Event::Connected(_)) {
                                rest_at = Instant::now() + self.0.config.idle;
                            }
                            room.send(Happened {
                                person: conversation.person,
                                conversation: conversation.id,
                                event,
                            });
                        }
                    }
                    // Nobody is listening any more.
                    Err(_) => unread.clear(),
                },
                () = touched.notified() => rest_at = Instant::now() + self.0.config.idle,
                _ = tally.tick(), if !over && unread.len() < WAITING => {
                    place.moved();
                    let to = place.connected();
                    if !to.is_empty() {
                        unread.push_back(Event::Connected(to));
                    }
                }
                () = tokio::time::sleep_until(rest_at), if !over => {
                    rest_at = Instant::now() + self.0.config.idle;
                    tokio::spawn(self.clone().rest(conversation.clone(), number));
                }
            }
        }
    }

    /// Brings the commits of the turn so far into the person's repository and says what is there now: what publishing
    /// would send, and what the person is to see before saying yes. Then where it would go.
    async fn plan_publish(
        &self,
        conversation: &Conversation,
        place: &Place,
    ) -> Result<crate::wall::Plan, Error> {
        self.gather(conversation, place).await?;
        crate::wall::plan(&conversation.folder).await
    }

    /// The commits the job has made are taken into the person's repository, and the list is said anew.
    async fn gather(&self, conversation: &Conversation, place: &Place) -> Result<(), Error> {
        let (returned, _) = place.returned().await?;
        if let Some(returned) = returned {
            self.tell(conversation, Event::Returned(returned)).await;
        }
        if let Some(review) = listed(conversation, place).await? {
            self.tell(conversation, Event::Review(Box::new(review)))
                .await;
        }
        Ok(())
    }

    /// Publishes what the person said yes to, and says to the agent what came of it.
    async fn publish(
        &self,
        conversation: &Conversation,
        place: &Place,
        session: &Weak<Session>,
        id: &str,
        approved: Option<Result<gate::Approved, String>>,
    ) {
        let answer = match approved {
            None => "It was not allowed.".to_owned(),
            Some(Err(why)) => format!("It could not be published: {why}"),
            Some(Ok(approved)) => {
                // What was committed since the person was asked shows, and is refused.
                let published = match self.gather(conversation, place).await {
                    Ok(()) => {
                        crate::wall::publish(
                            &conversation.folder,
                            &approved.plan,
                            &approved.title,
                            &approved.body,
                        )
                        .await
                    }
                    Err(error) => Err(error),
                };
                match published {
                    Ok((branch, url)) => {
                        let answer = match &url {
                            Some(url) => format!("The branch {branch} is published: {url}"),
                            None => format!("The branch {branch} is published."),
                        };
                        self.tell(conversation, Event::Published { branch, url })
                            .await;
                        answer
                    }
                    Err(error) => format!("It could not be published: {error}"),
                }
            }
        };
        if let Some(session) = session.upgrade()
            && let Err(error) = session.tell_asked(id, &answer)
        {
            self.tell(conversation, failed(Error::Omp(error).to_string()))
                .await;
        }
    }

    /// The difference of one file of what the job of a conversation changed, as it is now. Nothing when the file is
    /// not in its list.
    pub async fn file_diff(
        &self,
        person: AccountId,
        conversation: ConversationId,
        path: &str,
        whole: bool,
        unsaved: bool,
    ) -> Result<Option<FileDiff>, Error> {
        Ok(match self.find(person, conversation)? {
            Some(found) => crate::review::file(&found.folder, path, whole, unsaved).await,
            None => None,
        })
    }

    /// Brings the commits of the job up to `commit`, which the person looked at, into the branch `into` of their
    /// project. Gives the two branches.
    pub async fn merge(
        &self,
        person: AccountId,
        conversation: ConversationId,
        commit: &str,
        into: &str,
    ) -> Result<Result<(String, String), NotMerged>, Error> {
        let Some(found) = self.find(person, conversation)? else {
            return Ok(Err(NotMerged::Failed(
                "the work is not on this computer".into(),
            )));
        };
        // Only what the list on the screen was made of: the press carries its commit.
        let shown = crate::review::Record::read(&found.folder).and_then(|record| record.going);
        Ok(match shown {
            Some(shown) if shown.commit == commit => {
                crate::wall::merge(&found.folder, &shown, into).await
            }
            _ => Err(NotMerged::Moved),
        })
    }

    /// The list of the last turn, with where its commits are now. Nothing when the job has no list.
    pub async fn review(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<Option<Review>, Error> {
        let Some(found) = self.find(person, conversation)? else {
            return Ok(None);
        };
        let Some(mut record) = crate::review::Record::read(&found.folder) else {
            return Ok(None);
        };
        let in_place = matches!(record.source, crate::review::Source::Folder { .. });
        // The project or the job moved since the list was made: it is made anew, so that it and what a press would
        // bring in are again of one moment.
        if !in_place {
            let (going, rewritten) = crate::wall::going_now(&found.folder).await?;
            if going != record.going || rewritten != record.rewritten {
                record.retake(crate::wall::take(&found.folder).await?);
                record.write(&found.folder)?;
            }
        }
        let branch = match in_place {
            true => None,
            false => {
                crate::wall::branch(
                    &found.folder,
                    record.going.as_ref(),
                    record.rewritten.as_deref(),
                )
                .await
            }
        };
        Ok(Some(Review {
            files: record.files,
            unsaved: record.unsaved,
            more: record.more,
            described: None,
            branch,
            in_place,
        }))
    }

    /// Reads the file an agent hands over, when it is one of its job's; otherwise it is told why not at once.
    async fn take_handed(&self, gated: &gate::Gated, give: Give) -> Option<Event> {
        let place = gated.place.clone();
        let path = give.path;
        let read = tokio::task::spawn_blocking(move || place.handed(&path))
            .await
            .unwrap_or(Err(Handed::NotSent));
        match read {
            Ok((name, content)) => Some(Event::Handing(Handing {
                id: give.id,
                name,
                content: Arc::new(content),
            })),
            Err(why) => {
                if let Some(session) = gated.session.upgrade()
                    && let Err(error) = session.given(&give.id, why)
                {
                    return Some(failed(Error::Omp(error).to_string()));
                }
                None
            }
        }
    }

    /// Writes down what an event changes of what is left to do.
    fn keep(&self, conversation: &Conversation, event: &Event) -> io::Result<()> {
        // A process that is being closed says its turn is over: for the journal it was cut off.
        let closing = self.0.closed.load(Ordering::SeqCst);
        if let Event::Question(question) = event {
            locked(&conversation.gates).asks(question);
        }
        match event {
            Event::Settled(_) if !closing => *locked(&conversation.over) = Some(Instant::now()),
            Event::Closed(_) => *locked(&conversation.over) = None,
            _ => {}
        }
        self.record(conversation, |j| match event {
            Event::Heard(text) => j.heard(text),
            Event::Working => j.working = true,
            Event::Helper(helper) => {
                j.helpers.retain(|h| *h != helper.id);
                if helper.state == vera_omp::HelperState::Working {
                    j.helpers.push(helper.id.clone());
                }
            }
            Event::Permission(_) | Event::Question(_) | Event::Outside(_) | Event::Propose(_) => {
                j.waiting = true
            }
            Event::Stepped { .. } if !closing => j.waiting = false,
            Event::Settled(_) if !closing => {
                j.turned();
                j.asking.clear();
                j.working = false;
                j.helpers.clear();
                j.lost = 0;
                j.waiting = false;
            }
            _ => {}
        })?;
        // omp saves a conversation from its first answer on.
        if matches!(
            event,
            Event::Said(_) | Event::Step(_) | Event::Stepped { .. } | Event::Settled(_)
        ) && locked(&conversation.journal).waits_for_omp()
            && let Some(saved) = known(conversation)
        {
            self.record(conversation, |j| j.held(&saved))?;
        }
        Ok(())
    }

    async fn tell(&self, conversation: &Conversation, event: Event) {
        self.send(conversation.person, conversation.id, event).await;
    }

    async fn send(&self, person: AccountId, conversation: ConversationId, event: Event) {
        let happened = Happened {
            person,
            conversation,
            event,
        };
        // Nobody may be listening any more.
        let _ = self.0.happened.send(happened).await;
    }

    /// Closes a session that has nothing to do and nothing running.
    async fn rest(self, conversation: Arc<Conversation>, number: u64) {
        let mut live = conversation.live.lock().await;
        let Some(open) = live.as_ref().filter(|l| l.number == number) else {
            return;
        };
        if free(&open.session).await {
            open.session.close().await;
            self.leave(&conversation, &open.place).await;
            *live = None;
            *locked(&conversation.over) = None;
        }
    }

    /// Ends the place of a process that is gone, and tells what of its folder could not be checked.
    async fn leave(&self, conversation: &Conversation, place: &Arc<Place>) {
        let place = place.clone();
        // A walk of the folder of the job, not work for the runtime.
        // Nothing of it waits for an answer any more.
        for id in place.turn_over(true) {
            let engine = self.clone();
            let (person, conversation) = (conversation.person, conversation.id);
            tokio::spawn(async move {
                engine
                    .send(person, conversation, Event::Withdrawn(id))
                    .await
            });
        }
        // What passed after the last turn: a command left behind may have gone on.
        let to = place.connected();
        if !to.is_empty() {
            let engine = self.clone();
            let (person, id) = (conversation.person, conversation.id);
            tokio::spawn(async move { engine.send(person, id, Event::Connected(to)).await });
        }
        let lost = tokio::task::spawn_blocking(move || place.finish()).await;
        if let Ok(lost) = lost
            && !lost.is_empty()
        {
            // Whoever reads what happens may be waiting for the one who calls this.
            let engine = self.clone();
            let (person, id) = (conversation.person, conversation.id);
            tokio::spawn(async move { engine.send(person, id, Event::Unchecked(lost)).await });
        }
    }

    /// Stops a job whose folder could not be checked, and tells where.
    async fn halt(self, conversation: Arc<Conversation>, number: u64) {
        let mut live = conversation.live.lock().await;
        let Some(open) = live.as_ref().filter(|l| l.number == number) else {
            return;
        };
        conversation.current.store(0, Ordering::SeqCst);
        // One that cannot be stopped is ended all the same.
        let _ = open.session.stop().await;
        open.session.close().await;
        open.place.finish();
        *live = None;
        *locked(&conversation.over) = None;
        let saved = known(&conversation);
        let cleared = self.record(&conversation, |j| {
            j.working = false;
            j.drop_words(saved.as_deref());
            j.turned();
            j.notes.clear();
            j.helpers.clear();
            j.lost = 0;
        });
        if let Err(error) = cleared {
            self.tell(&conversation, failed(Error::Data(error).to_string()))
                .await;
        }
    }

    /// The process of a session ended by itself. Boxed, because taking the work up again starts a session, which can
    /// be lost in its turn, and the compiler cannot size a future that holds itself.
    fn lost(
        self,
        conversation: Arc<Conversation>,
        number: u64,
    ) -> Pin<Box<dyn Future<Output = ()> + Send>> {
        Box::pin(async move {
            let live = conversation.live.clone().lock_owned().await;
            if live.as_ref().is_some_and(|l| l.number == number) {
                self.take_up(conversation, live).await;
            }
        })
    }

    async fn take_up(
        self,
        conversation: Arc<Conversation>,
        mut live: OwnedMutexGuard<Option<Live>>,
    ) {
        *live = None;
        if !locked(&conversation.journal).unfinished() {
            return;
        }
        if let Err(error) = self.resume(&conversation, &mut live).await {
            // A runner that is stopping takes it up at its next start.
            if !self.0.closed.load(Ordering::SeqCst) {
                if let Error::Unchecked(places) = &error {
                    self.tell(&conversation, Event::Unchecked(places.clone()))
                        .await;
                }
                let why = error.to_string();
                self.tell(&conversation, Event::Notice(Notice::NotResumed { why }))
                    .await;
            }
        }
    }

    /// Opens a conversation whose work was cut off, tells the agent what was cut, and says again what it never got.
    async fn resume(
        &self,
        conversation: &Arc<Conversation>,
        live: &mut Option<Live>,
    ) -> Result<(), Error> {
        let read = known(conversation);
        let saved = read.clone().unwrap_or_default();
        // A call that was cut gets a result from omp when it opens again, saying so: that is nothing new.
        let cut = locked(&conversation.journal).cut.clone();
        let mut open = HashSet::new();
        let mut ended = 0;
        for written in &saved.history {
            match written {
                Written::Call { id, .. } => {
                    open.insert(id);
                }
                Written::Result { id, .. } => {
                    open.remove(id);
                    ended += usize::from(!cut.contains(id));
                }
                Written::Said(_) => {}
            }
        }
        self.record(conversation, |j| {
            if read.is_some() {
                j.held(&saved);
                // What the lost process had taken in and not saved, it has lost.
                j.pending.iter_mut().for_each(|w| w.heard = false);
            }
            // The work went on since the last time: the count starts again.
            if ended > j.ended {
                j.lost = 0;
            }
            j.ended = ended;
            j.cut.extend(open.into_iter().cloned());
        })?;
        let journal = locked(&conversation.journal).clone();
        if journal.lost >= TRIES && !journal.stopped {
            self.record(conversation, |j| {
                j.working = false;
                j.drop_words(read.as_deref());
                j.notes.clear();
                j.helpers.clear();
                j.lost = 0;
            })?;
            let gave_up = Notice::GaveUp {
                tries: u32::from(TRIES),
            };
            self.tell(conversation, Event::Notice(gave_up)).await;
            return Ok(());
        }
        self.record(conversation, |j| {
            if !std::mem::take(&mut j.stopped) {
                j.lost += 1;
            }
        })?;
        let (session, _) = self.open(conversation, live, &journal.job).await?;
        let told = journal.working && saved.spoken;
        if told {
            session
                .tell(&cut_off(&saved.cut, &journal.helpers, journal.waiting))
                .await?;
            self.record(conversation, |j| {
                j.helpers.clear();
                j.waiting = false;
            })?;
        } else if journal.pending.is_empty() {
            self.record(conversation, |j| j.working = false)?;
        }
        let folder = live
            .as_ref()
            .map(|live| (live.place.root.clone(), live.place.folder.clone()));
        for (at, words) in journal.pending.iter().enumerate() {
            let pictures = match &folder {
                Some((root, folder)) => self.lay(conversation, root, folder, &words.files)?,
                None => Vec::new(),
            };
            let how = if at == 0 && !told {
                Delivery::Say
            } else {
                Delivery::Queue
            };
            session.words(&words.text, &pictures, how).await?;
        }
        Ok(())
    }
}

/// What the agent of a copy is told when the history of the project was rewritten under its work, as the list last
/// made says it: nothing otherwise.
fn rewritten_history(conversation: &Path) -> Option<String> {
    let record = crate::review::Record::read(conversation)?;
    let crate::review::Source::Copy { base, .. } = record.source else {
        return None;
    };
    let head = record.rewritten?;
    Some(format!(
        "The history of the project was rewritten since your copy was made, so your commits cannot go into it as they are. When the person asks you to take the project as it is now and put your changes back on top: move your commits onto {head}, the commit the project is at (git rebase --onto {head} {base}), keep your changes, and commit."
    ))
}

/// The list of what the job has changed so far, kept beside the conversation. Nothing while it has changed nothing.
async fn listed(conversation: &Conversation, place: &Place) -> Result<Option<Review>, Error> {
    let record = place.changes().await?;
    let had = crate::review::Record::read(&conversation.folder);
    let branch = crate::wall::branch(
        &conversation.folder,
        record.going.as_ref(),
        record.rewritten.as_deref(),
    )
    .await;
    let nothing =
        |files: &[ChangedFile], unsaved: &[ChangedFile]| files.is_empty() && unsaved.is_empty();
    if nothing(&record.files, &record.unsaved)
        && had.is_none_or(|had| nothing(&had.files, &had.unsaved))
    {
        return Ok(None);
    }
    record.write(&conversation.folder)?;
    let in_place = matches!(record.source, crate::review::Source::Folder { .. });
    Ok(Some(Review {
        files: record.files,
        unsaved: record.unsaved,
        more: record.more,
        described: None,
        branch: branch.filter(|_| !in_place),
        in_place,
    }))
}

/// The folder of the runner, in a conversation's own, where what the person sent waits to be given.
const STAGED: &str = "attached";

fn staged(conversation: &Path, file: &Attached) -> PathBuf {
    conversation.join(STAGED).join(file.id().to_string())
}

/// What of these files the model is shown, where they were laid in `folder`.
fn pictures(folder: &Path, files: &[Attached]) -> Vec<Picture> {
    files
        .iter()
        .filter_map(|file| file.picture(folder))
        .collect()
}

/// Idle, with nothing running behind it.
async fn free(session: &Session) -> bool {
    matches!(session.is_idle().await, Ok(true))
        && matches!(session.running().await, Ok(running) if running.is_empty())
}

fn failed(why: String) -> Event {
    Event::Notice(Notice::Failed { why })
}

/// What the agent reads after it was stopped to work under another job.
fn job_changed(helpers: &[String]) -> String {
    let mut text = String::from(
        "Your work was interrupted: what this job can use and do was changed, and whatever was running then was cut off.",
    );
    if !helpers.is_empty() {
        text.push_str("\nThese helpers were still working and are gone: ");
        text.push_str(&helpers.join(", "));
        text.push('.');
    }
    text.push_str("\nCheck what happened before doing anything again, then go on with the work.");
    text
}

/// What the agent reads after its process was lost in the middle of a turn.
fn cut_off(calls: &[String], helpers: &[String], waiting: bool) -> String {
    let mut text = String::from(
        "Your work was interrupted: the program that runs you was stopped or restarted, and whatever was running then was cut off.",
    );
    if !calls.is_empty() {
        text.push_str("\nThese calls were in progress and may have happened in part:");
        for call in calls {
            text.push_str("\n- ");
            text.push_str(call);
        }
        text.push_str("\nCheck what happened before doing any of them again.");
    }
    if !helpers.is_empty() {
        text.push_str("\nThese helpers were still working and are gone: ");
        text.push_str(&helpers.join(", "));
        text.push('.');
    }
    if waiting {
        text.push_str(
            "\nOne of them was waiting for the person and did not happen: make it again, exactly as before, if you still need it.",
        );
    }
    text.push_str("\nThen go on with the work.");
    text
}

/// The conversations saved in the data folder.
fn found(data: &Path) -> io::Result<HashMap<ConversationId, Arc<Conversation>>> {
    let mut found = HashMap::new();
    let entries = |folder: PathBuf| match std::fs::read_dir(folder) {
        Ok(entries) => Ok(entries.collect::<io::Result<Vec<_>>>()?),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error),
    };
    let id = |name: std::ffi::OsString| -> Option<Uuid> { name.to_str()?.parse().ok() };
    for person in entries(data.join("people"))? {
        let Some(account) = id(person.file_name()).map(AccountId) else {
            continue;
        };
        for entry in entries(person.path().join("conversations"))? {
            let Some(conversation) = id(entry.file_name()).map(ConversationId) else {
                continue;
            };
            // One made a moment before the runner was stopped may have no journal yet: it holds nothing.
            let Ok(journal) = Journal::read(&entry.path()) else {
                continue;
            };
            found.insert(
                conversation,
                Conversation::new(account, conversation, entry.path(), journal),
            );
        }
    }
    Ok(found)
}

/// What omp saved of a conversation, or nothing where it cannot be read: then nothing is judged by it.
fn known(conversation: &Conversation) -> Option<Arc<Saved>> {
    conversation
        .saved()
        .inspect_err(|error| tracing::warn!("{}: what was saved: {error}", conversation.id.0))
        .ok()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn what_was_saved_is_read_again_only_when_it_has_changed() {
        let folder = std::env::temp_dir().join(format!("vera-saved-{}", Uuid::new_v4()));
        std::fs::create_dir_all(folder.join("session")).unwrap();
        let file = folder.join("session").join("1.jsonl");
        let said = |text: &str| {
            format!(r#"{{"type":"message","message":{{"role":"user","content":"{text}"}}}}"#) + "\n"
        };
        std::fs::write(&file, said("uno")).unwrap();
        let job = Job {
            folder: folder.clone(),
            settings: None,
            models: None,
            model: None,
            chains: Default::default(),
            tools: Vec::new(),
            reach: Vec::new(),
            branch: None,
            in_place: false,
            project: None,
            shared: false,
            approval: Approval::Always,
        };
        let conversation = Conversation::new(
            AccountId::new(),
            ConversationId::new(),
            folder.clone(),
            Journal::new(job),
        );
        let first = conversation.saved().unwrap();
        assert!(Arc::ptr_eq(&first, &conversation.saved().unwrap()));
        std::fs::write(&file, said("uno") + &said("due")).unwrap();
        assert_eq!(conversation.saved().unwrap().words, ["uno", "due"]);
        std::fs::remove_dir_all(folder).unwrap();
    }

    /// The order of events a process lost before its answer can bring: the words were taken in, the turn is over, and
    /// omp has not written them yet.
    #[tokio::test]
    async fn words_of_a_turn_that_is_over_are_no_work_while_omp_has_yet_to_write_them() {
        let Some(omp) = std::env::var_os("VERA_OMP") else {
            return;
        };
        let temporary = std::env::temp_dir().canonicalize().unwrap();
        let data = temporary.join(format!("vera-rest-{}", Uuid::new_v4()));
        let (person, id) = (AccountId::new(), ConversationId::new());
        let folder = data
            .join("people")
            .join(person.0.to_string())
            .join("conversations")
            .join(id.0.to_string());
        std::fs::create_dir_all(&folder).unwrap();
        let mut journal = Journal::new(Job {
            folder: data.clone(),
            settings: None,
            models: None,
            model: None,
            chains: Default::default(),
            tools: Vec::new(),
            reach: Vec::new(),
            branch: None,
            in_place: false,
            project: None,
            shared: false,
            approval: Approval::Always,
        });
        journal.said("ciao", "ciao", &Saved::default(), None, &[]);
        journal.heard("ciao");
        journal.write(&folder).unwrap();
        let config = Config {
            omp: omp.into(),
            data: data.clone(),
            idle: Duration::from_secs(1),
            walls: crate::Walls::Off,
        };
        let (engine, _heard) = Engine::start_held(config).await.unwrap();
        assert!(engine.is_idle(person, id).await.unwrap());
        assert!(!engine.any_at_work());
        // While omp may still write them it is not known that they are no work.
        engine.turn_over_since(person, id, Duration::ZERO);
        assert!(!engine.is_idle(person, id).await.unwrap());
        engine.turn_over_since(person, id, WRITES_WITHIN);
        assert!(engine.is_idle(person, id).await.unwrap());
        // A note that asks is work until omp is seen to have written it.
        let found = engine.find(person, id).unwrap().unwrap();
        let note = Note {
            id: "n1".into(),
            from: "Other".into(),
            title: "A question".into(),
            text: "?".into(),
            asks: true,
        };
        engine.record(&found, |j| j.notes.push(note)).unwrap();
        assert!(!engine.is_idle(person, id).await.unwrap());
        std::fs::create_dir_all(folder.join("session")).unwrap();
        let written = serde_json::json!({"type": "custom_message", "customType": "job-message",
            "details": {"id": "n1"}});
        std::fs::write(
            folder.join("session").join("1.jsonl"),
            format!("{written}\n"),
        )
        .unwrap();
        assert!(engine.is_idle(person, id).await.unwrap());
        // Still to be taken up if the process is lost before omp has written them.
        assert!(engine.is_unfinished(person, id).unwrap());
        engine.shutdown().await;
        std::fs::remove_dir_all(data).unwrap();
    }

    /// A computer that leaves keeps nothing of ours: what an engine makes in its data folder is on the list of what is
    /// taken away with it, on each system.
    #[tokio::test]
    async fn whatever_an_engine_makes_in_its_data_folder_is_taken_away_with_the_computer() {
        let Some(omp) = std::env::var_os("VERA_OMP") else {
            return;
        };
        let temporary = std::env::temp_dir().canonicalize().unwrap();
        let data = temporary.join(format!("vera-made-{}", Uuid::new_v4()));
        let config = Config {
            omp: omp.into(),
            data: data.clone(),
            idle: Duration::from_secs(1),
            walls: crate::Walls::Off,
        };
        let (engine, _heard) = Engine::start_held(config).await.unwrap();
        engine.shutdown().await;
        let made: Vec<String> = std::fs::read_dir(&data)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| !crate::computer::record::MADE.contains(&name.as_str()))
            .collect();
        assert!(
            made.is_empty(),
            "left behind by a computer that leaves: {made:?}"
        );
        std::fs::remove_dir_all(data).unwrap();
    }
}
