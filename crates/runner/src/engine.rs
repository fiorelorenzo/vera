//! The sessions of one runner. A conversation has a process only while it works, waits for the person or has something
//! running: it is started by a message, closed once it has been idle for a while and reopened with its past. All that
//! opens or closes a process of a conversation holds its one lock, so there are never two.

use crate::{
    journal::Journal,
    wall::{Ground, Missing, Place, Walls, left_behind, private},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    future::Future,
    io,
    path::{Path, PathBuf},
    pin::Pin,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::sync::{Mutex as AsyncMutex, Notify, OwnedMutexGuard, mpsc};
use uuid::Uuid;
use vera_omp::{
    Answer, Approval, Decision, Event, Note, Returned, Running, Saved, Session, Setup, Unchecked,
};
use vera_protocol::{AccountId, ConversationId};

/// How many times in a row a lost turn is taken up again, so that one that brings omp down does not go round for ever.
const TRIES: u8 = 2;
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
    /// The settings of the run, see [`Setup::settings`]. [`vera_omp::SETTINGS`] when absent.
    pub settings: Option<String>,
    /// The models and providers of the run, omp's `models.yml` written as JSON, each provider with its `baseUrl`.
    /// Their addresses and keys stay in the runner: the session reaches them through it, with a token of its own.
    pub models: Option<String>,
    /// As omp names it, `provider/model`.
    pub model: Option<String>,
    pub tools: Vec<String>,
    /// The addresses its commands may reach, besides the model service: `host`, `host:port` or `host:*`, where a host
    /// is a name, `*.name`, an address, or `localhost` for this computer. A name without a port means 80 and 443.
    pub reach: Vec<String>,
    /// The branch of the person's repository the commits of a copy come back to: `vera/<conversation>` when absent.
    pub branch: Option<String>,
    /// Work in the folder as it is, also when it is a repository: by default a job on a repository works on a copy of
    /// its own, made from its last commit. In place nothing of git can be written.
    pub in_place: bool,
    /// Without a wall a job that would run commands unasked asks before each, see [`Engine::missing`].
    pub approval: Approval,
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
    /// Held while the engine runs.
    lock: Mutex<Option<File>>,
    closed: AtomicBool,
    opened: AtomicU64,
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
        })
    }

    /// What omp saved of it.
    fn saved(&self) -> io::Result<Saved> {
        vera_omp::saved(&self.folder.join("session"))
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

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Copy)]
enum How {
    Say,
    Steer,
    Queue,
}

impl Engine {
    /// Takes the data folder, ends what an engine left running there, and takes up what it had not finished. What
    /// happens in every conversation comes out of the receiver, which has to be read.
    pub async fn start(config: Config) -> Result<(Self, mpsc::Receiver<Happened>), Error> {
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
        let found = found(&data)?;
        for conversation in found.values() {
            // What a runner that was stopped had not the time to take away.
            let _ = std::fs::remove_dir_all(conversation.folder.join("run"));
        }
        let ground = Ground::new(config.walls.clone(), &data, &config.omp).await?;
        let engine = Self(Arc::new(Inner {
            config: Config { data, ..config },
            owner,
            ground,
            happened,
            conversations: Mutex::new(found),
            lock: Mutex::new(Some(lock)),
            closed: AtomicBool::new(false),
            opened: AtomicU64::new(1),
        }));
        engine.look_back();
        let unfinished: Vec<_> = locked(&engine.0.conversations)
            .values()
            .filter(|c| locked(&c.journal).unfinished())
            .cloned()
            .collect();
        for conversation in unfinished {
            // Taken before anybody can write to it, so that what was lost comes first.
            let live = conversation.live.clone().lock_owned().await;
            tokio::spawn(engine.clone().take_up(conversation, live));
        }
        Ok((engine, received))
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
                let Ok((later, lost)) = left else {
                    return;
                };
                if !later.is_empty() {
                    let returned = Returned {
                        branch: None,
                        commit: None,
                        run_later: later,
                    };
                    engine.tell(&conversation, Event::Returned(returned)).await;
                }
                if !lost.is_empty() {
                    engine.tell(&conversation, Event::Unchecked(lost)).await;
                }
            });
        }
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
        self.words(person, conversation, job, text, How::Say).await
    }

    /// Says something that enters the work at its next step.
    pub async fn steer(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        text: &str,
    ) -> Result<(), Error> {
        self.words(person, conversation, job, text, How::Steer)
            .await
    }

    /// Says something that waits for the work in hand to be done.
    pub async fn queue(
        &self,
        person: AccountId,
        conversation: ConversationId,
        job: &Job,
        text: &str,
    ) -> Result<(), Error> {
        self.words(person, conversation, job, text, How::Queue)
            .await
    }

    async fn words(
        &self,
        person: AccountId,
        id: ConversationId,
        job: &Job,
        text: &str,
        how: How,
    ) -> Result<(), Error> {
        let conversation = self.conversation(person, id, job)?;
        let mut live = conversation.live.lock().await;
        // Written down before it is sent: whatever happens now, it is not lost.
        let saved = conversation.saved()?;
        self.record(&conversation, |j| {
            j.job = job.clone();
            j.said(text, &saved);
        })?;
        let sent = match self.open(&conversation, &mut live, job).await {
            Ok((session, _)) => match how {
                How::Say => session.say(text).await,
                How::Steer => session.steer(text).await,
                How::Queue => session.queue(text).await,
            }
            .map_err(Error::from),
            Err(error) => Err(error),
        };
        match sent {
            Ok(()) => {
                if let Some(live) = &*live {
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
                self.record(&conversation, |j| j.forget(text))?;
                Err(error)
            }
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
        let waiting = match &*live {
            Some(open) => {
                open.touched.notify_one();
                open.session.stop().await?
            }
            // Without a process, everything that was still to be said.
            None => locked(&conversation.journal)
                .pending
                .iter()
                .map(|w| w.text.clone())
                .collect(),
        };
        self.record(&conversation, |j| {
            j.working = false;
            j.helpers.clear();
            j.lost = 0;
            waiting.iter().for_each(|text| j.forget(text));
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
        if let Some((_, session)) = self.live(person, conversation).await? {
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
        if let Some((_, session)) = self.live(person, conversation).await? {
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
        if locked(&found.journal).unfinished() {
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
            if open.job == *job {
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
        let place = Arc::new(self.0.ground.place(&conversation.folder, job).await?);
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
        };
        let (session, events) = Session::start(&setup).await?;
        let session = Arc::new(session);
        let number = self.0.opened.fetch_add(1, Ordering::Relaxed);
        let touched = Arc::new(Notify::new());
        conversation.current.store(number, Ordering::SeqCst);
        tokio::spawn(self.clone().forward(
            conversation.clone(),
            number,
            events,
            touched.clone(),
            place.clone(),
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
                session.queue(&text).await?;
            }
        }
        let saved = conversation.saved()?;
        self.record(conversation, |j| j.held(&saved))?;
        let notes = locked(&conversation.journal).notes.clone();
        for note in &notes {
            session.note(note).await?;
        }
        Ok((session, true))
    }

    /// Passes on what a session says, keeps the journal, and lets the session go once it has been idle long enough.
    async fn forward(
        self,
        conversation: Arc<Conversation>,
        number: u64,
        mut events: mpsc::Receiver<Event>,
        touched: Arc<Notify>,
        place: Arc<Place>,
    ) {
        // The journal is kept as events come, whether or not somebody reads them yet.
        let mut unread = VecDeque::new();
        let mut over = false;
        let mut halted = false;
        while !over || !unread.is_empty() {
            tokio::select! {
                event = events.recv(), if !over && unread.len() < WAITING => match event {
                    Some(event) => {
                        if conversation.current.load(Ordering::SeqCst) == number
                            && let Err(error) = self.keep(&conversation, &event)
                        {
                            unread.push_back(notice(Error::Data(error).to_string()));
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
                        // At the end of a turn, and of a process however it ends.
                        if matches!(event, Event::Settled(_) | Event::Closed(_)) {
                            match place.returned().await {
                                Ok((returned, unseen)) => {
                                    unread.extend(returned.map(Event::Returned));
                                    lost.extend(unseen);
                                }
                                Err(error) => unread.push_back(notice(error.to_string())),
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
                room = self.0.happened.reserve(), if !unread.is_empty() => match room {
                    Ok(room) => {
                        if let Some(event) = unread.pop_front() {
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
                () = touched.notified() => {}
                () = tokio::time::sleep(self.0.config.idle), if !over => {
                    tokio::spawn(self.clone().rest(conversation.clone(), number));
                }
            }
        }
    }

    /// Writes down what an event changes of what is left to do.
    fn keep(&self, conversation: &Conversation, event: &Event) -> io::Result<()> {
        // A process that is being closed says its turn is over: for the journal it was cut off.
        let closing = self.0.closed.load(Ordering::SeqCst);
        self.record(conversation, |j| match event {
            Event::Heard(text) => j.heard(text),
            Event::Working => j.working = true,
            Event::Helper(helper) => {
                j.helpers.retain(|h| *h != helper.id);
                if helper.state == vera_omp::HelperState::Working {
                    j.helpers.push(helper.id.clone());
                }
            }
            Event::Settled(_) if !closing => {
                j.working = false;
                j.helpers.clear();
                j.lost = 0;
            }
            _ => {}
        })?;
        // omp saves a conversation from its first answer on.
        if matches!(
            event,
            Event::Said(_) | Event::Step(_) | Event::Stepped { .. } | Event::Settled(_)
        ) && locked(&conversation.journal).waits_for_omp()
        {
            let saved = conversation.saved()?;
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
        }
    }

    /// Ends the place of a process that is gone, and tells what of its folder could not be checked.
    async fn leave(&self, conversation: &Conversation, place: &Arc<Place>) {
        let place = place.clone();
        // A walk of the folder of the job, not work for the runtime.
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
        let cleared = self.record(&conversation, |j| {
            j.working = false;
            j.pending.clear();
            j.notes.clear();
            j.helpers.clear();
            j.lost = 0;
        });
        if let Err(error) = cleared {
            self.tell(&conversation, notice(Error::Data(error).to_string()))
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
            let text = format!("The work could not be taken up again: {error}");
            self.tell(&conversation, notice(text)).await;
        }
    }

    /// Opens a conversation whose work was cut off, tells the agent what was cut, and says again what it never got.
    async fn resume(
        &self,
        conversation: &Arc<Conversation>,
        live: &mut Option<Live>,
    ) -> Result<(), Error> {
        let saved = conversation.saved()?;
        self.record(conversation, |j| {
            j.held(&saved);
            // What the lost process had taken in and not saved, it has lost.
            j.pending.iter_mut().for_each(|w| w.heard = false);
        })?;
        let journal = locked(&conversation.journal).clone();
        if journal.lost >= TRIES {
            self.record(conversation, |j| {
                j.working = false;
                j.pending.clear();
                j.notes.clear();
                j.helpers.clear();
                j.lost = 0;
            })?;
            let mut text =
                format!("The work was cut off {TRIES} times in a row, and is left there.");
            for words in &journal.pending {
                text.push_str("\nNot read: ");
                text.push_str(&words.text);
            }
            self.tell(conversation, notice(text)).await;
            return Ok(());
        }
        self.record(conversation, |j| j.lost += 1)?;
        let (session, _) = self.open(conversation, live, &journal.job).await?;
        let told = journal.working && saved.spoken;
        if told {
            session.tell(&cut_off(&saved.cut, &journal.helpers)).await?;
            self.record(conversation, |j| j.helpers.clear())?;
        } else if journal.pending.is_empty() {
            self.record(conversation, |j| j.working = false)?;
        }
        for (at, words) in journal.pending.iter().enumerate() {
            if at == 0 && !told {
                session.say(&words.text).await?;
            } else {
                session.queue(&words.text).await?;
            }
        }
        Ok(())
    }
}

/// Idle, with nothing running behind it.
async fn free(session: &Session) -> bool {
    matches!(session.is_idle().await, Ok(true))
        && matches!(session.running().await, Ok(running) if running.is_empty())
}

fn notice(text: String) -> Event {
    Event::Notice { error: true, text }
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
fn cut_off(calls: &[String], helpers: &[String]) -> String {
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
