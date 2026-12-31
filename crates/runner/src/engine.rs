//! The sessions of one runner. A conversation has a process only while it works, waits for the person or has something
//! running: it is started by a message, closed once it has been idle for a while and reopened with its past. All that
//! opens or closes a process of a conversation holds its one lock, so there are never two.

use crate::journal::Journal;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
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
use vera_omp::{Answer, Approval, Decision, Event, Note, Running, Session, Setup};
use vera_protocol::{AccountId, ConversationId};

/// How many times in a row a lost turn is taken up again, so that one that brings omp down does not go round for ever.
const TRIES: u8 = 2;
/// The settings of the product, in the data folder, for the jobs that bring none.
const SETTINGS_FILE: &str = "settings.yml";

#[derive(Debug, Clone)]
pub struct Config {
    /// The omp program itself, of the version of [`vera_omp::VERSION`].
    pub omp: PathBuf,
    /// Where the runner keeps the homes and the conversations of the people it works for.
    pub data: PathBuf,
    /// How long a conversation with nothing to do keeps its process.
    pub idle: Duration,
}

/// How the agent of a conversation works.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Job {
    pub folder: PathBuf,
    /// A ready configuration file with the settings of the run, see [`Setup::settings`]. [`vera_omp::SETTINGS`] when
    /// absent.
    pub settings: Option<PathBuf>,
    /// As omp names it, `provider/model`.
    pub model: Option<String>,
    pub tools: Vec<String>,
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
}

/// The sessions of one runner. A copy is the same engine.
#[derive(Clone)]
pub struct Engine(Arc<Inner>);

struct Inner {
    config: Config,
    /// Marks the processes of this engine, see [`vera_omp::end_owned`].
    owner: String,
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
}

struct Live {
    session: Arc<Session>,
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
        std::fs::write(data.join(SETTINGS_FILE), vera_omp::SETTINGS)?;
        let owner = data.display().to_string();
        let ending = owner.clone();
        tokio::task::spawn_blocking(move || vera_omp::end_owned(&ending))
            .await
            .map_err(io::Error::other)?;
        let (happened, received) = mpsc::channel(256);
        let found = found(&data)?;
        let engine = Self(Arc::new(Inner {
            config: Config { data, ..config },
            owner,
            happened,
            conversations: Mutex::new(found),
            lock: Mutex::new(Some(lock)),
            closed: AtomicBool::new(false),
            opened: AtomicU64::new(0),
        }));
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
        self.record(&conversation, |j| {
            j.job = job.clone();
            j.pending.push(text.to_owned());
        })?;
        let sent = match self.open(&conversation, &mut live, job).await {
            Ok(session) => match how {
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
                self.record(&conversation, |j| forget(j, text))?;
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
        let session = self.open(&conversation, &mut live, job).await?;
        session.note(note).await?;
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
            self.record(&conversation, |j| forget(j, text))?;
        }
        Ok(taken)
    }

    /// Stops the work of a conversation and gives back the messages that were still waiting.
    pub async fn stop(
        &self,
        person: AccountId,
        conversation: ConversationId,
    ) -> Result<Vec<String>, Error> {
        let Some((conversation, session)) = self.live(person, conversation).await? else {
            return Ok(Vec::new());
        };
        let waiting = session.stop().await?;
        self.record(&conversation, |j| {
            waiting.iter().for_each(|text| forget(j, text));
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
        let found = conversations.entry(id).or_insert_with(|| {
            Arc::new(Conversation {
                person,
                id,
                folder,
                live: Arc::default(),
                journal: Mutex::new(Journal::new(job.clone())),
            })
        });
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

    /// The process of the conversation, started when there is none or when the job changed while it was idle.
    async fn open(
        &self,
        conversation: &Arc<Conversation>,
        live: &mut Option<Live>,
        job: &Job,
    ) -> Result<Arc<Session>, Error> {
        if let Some(open) = live {
            if open.job == *job || !free(&open.session).await {
                return Ok(open.session.clone());
            }
            open.session.close().await;
            *live = None;
        }
        if self.0.closed.load(Ordering::SeqCst) {
            return Err(Error::Omp(vera_omp::Error::Ended(
                "the runner is stopping".into(),
            )));
        }
        let setup = Setup {
            program: self.0.config.omp.clone(),
            home: self.home(conversation.person).join("home"),
            saved: conversation.folder.join("session"),
            conversation: conversation.id.0,
            folder: job.folder.clone(),
            settings: job
                .settings
                .clone()
                .unwrap_or_else(|| self.0.config.data.join(SETTINGS_FILE)),
            model: job.model.clone(),
            tools: job.tools.clone(),
            approval: job.approval,
            owner: self.0.owner.clone(),
        };
        let (session, events) = Session::start(&setup).await?;
        let session = Arc::new(session);
        let number = self.0.opened.fetch_add(1, Ordering::Relaxed);
        let touched = Arc::new(Notify::new());
        tokio::spawn(
            self.clone()
                .forward(conversation.clone(), number, events, touched.clone()),
        );
        *live = Some(Live {
            session: session.clone(),
            job: job.clone(),
            number,
            touched,
        });
        Ok(session)
    }

    /// Passes on what a session says, keeps the journal, and lets the session go once it has been idle long enough.
    async fn forward(
        self,
        conversation: Arc<Conversation>,
        number: u64,
        mut events: mpsc::Receiver<Event>,
        touched: Arc<Notify>,
    ) {
        loop {
            let event = tokio::select! {
                event = events.recv() => event,
                () = touched.notified() => continue,
                () = tokio::time::sleep(self.0.config.idle) => {
                    tokio::spawn(self.clone().rest(conversation.clone(), number));
                    continue;
                }
            };
            let Some(event) = event else { break };
            // A process that is being closed says its turn is over: for the journal it was cut off.
            let closing = self.0.closed.load(Ordering::SeqCst);
            let kept = self.record(&conversation, |j| match &event {
                Event::Heard(text) => forget(j, text),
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
            });
            if let Err(error) = kept {
                self.tell(&conversation, notice(Error::Data(error).to_string()))
                    .await;
            }
            if matches!(event, Event::Closed(Some(_))) {
                tokio::spawn(self.clone().lost(conversation.clone(), number));
            }
            self.tell(&conversation, event).await;
        }
    }

    async fn tell(&self, conversation: &Conversation, event: Event) {
        let happened = Happened {
            person: conversation.person,
            conversation: conversation.id,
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
            *live = None;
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
        let journal = locked(&conversation.journal).clone();
        if journal.lost >= TRIES {
            self.record(conversation, |j| {
                j.working = false;
                j.pending.clear();
                j.helpers.clear();
                j.lost = 0;
            })?;
            let text = format!("The work was cut off {TRIES} times in a row, and is left there.");
            self.tell(conversation, notice(text)).await;
            return Ok(());
        }
        self.record(conversation, |j| j.lost += 1)?;
        let saved = vera_omp::saved(&conversation.folder.join("session"))?;
        let session = self.open(conversation, live, &journal.job).await?;
        let told = journal.working && saved.spoken;
        if told {
            session.tell(&cut_off(&saved.cut, &journal.helpers)).await?;
            self.record(conversation, |j| j.helpers.clear())?;
        } else if journal.pending.is_empty() {
            self.record(conversation, |j| j.working = false)?;
        }
        for (at, text) in journal.pending.iter().enumerate() {
            if at == 0 && !told {
                session.say(text).await?;
            } else {
                session.queue(text).await?;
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

fn forget(journal: &mut Journal, text: &str) {
    if let Some(at) = journal.pending.iter().position(|p| p == text) {
        journal.pending.remove(at);
    }
}

fn notice(text: String) -> Event {
    Event::Notice { error: true, text }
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

/// A folder of the runner, closed to everybody else on the computer.
fn private(folder: &Path) -> io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(folder)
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
                Arc::new(Conversation {
                    person: account,
                    id: conversation,
                    folder: entry.path(),
                    live: Arc::default(),
                    journal: Mutex::new(journal),
                }),
            );
        }
    }
    Ok(found)
}
