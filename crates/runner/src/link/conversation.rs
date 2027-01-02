//! One conversation of the computer, on its own: it does what the server asks, in order, and turns what the engine
//! says into reports. Everything goes through its [`Book`] first.

use super::{
    MayWork, Out, SharedFolders,
    book::{Asking, Book, Verdict, Whole, Word, hashed, step_name},
    consent,
    remote::Remote,
};
use crate::{
    Approval, Engine, Event, Job, Kept,
    files::{Attached, noted},
    journal::told_by,
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, VecDeque},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::mpsc,
    time::{self, Instant},
};
use uuid::Uuid;
use vera_omp::{Handed, Handing, Proposed, Saved, Written};
use vera_protocol::{
    AccountId, ActionId, Ask, Author, ChangedFile, Choice, ConversationId, Decision, Described,
    Doing, Ending, FileRef, HelperNow, HelperState, LONGEST_MESSAGE, Later, MessageId, NotMerged,
    Notice, Paid, Piece, Progress, Query, Reply, RequestId, Review, Running, Subject, Usage, What,
    Why,
    runner::{
        Chains, FromRunner, Hold, LONGEST_PART, LONGEST_SHORT, LONGEST_WHOLE, Order, Part, Report,
    },
};

/// What the agent reads when its work goes on after no model could answer.
const GO_ON: &str = "Your work stopped because no model could answer. One can now: go on with the work where it stopped. \
    What was done is done, do not do it again.";
/// Pieces of an answer are gathered for this long, so that a fast model does not flood the phones.
const PIECES_EVERY: Duration = Duration::from_millis(150);
/// Reports on their way and not confirmed.
const IN_FLIGHT: i64 = 64;
/// How often what runs behind is looked at, while something does.
/// How soon what is not yet known, or not yet at rest, is asked again.
const LOOK_AGAIN: Duration = Duration::from_millis(500);
const LOOK_EVERY: Duration = Duration::from_secs(1);

/// How many times words are tried on the agent before they are held for their person, and the wait before the second.
const DELIVERIES: u32 = 3;
const DELIVER_AGAIN: Duration = Duration::from_millis(300);
/// The files one event lists as to be looked at, and the longest path of one, in bytes.
const FILES_A_NOTICE: usize = 100;
/// The longest name of a folder the agent may propose, in characters.
const LONGEST_NAME: usize = 200;
const LONGEST_PATH: usize = 1024;

/// The accounts of the conversation's person, as the server gave them.
pub(super) struct Accounts {
    /// The models of a job, see [`crate::model_listing`]. Nothing when no account can answer: words wait.
    pub listing: Option<String>,
    pub chains: Chains,
}

/// What reaches a conversation.
pub(super) enum In {
    /// Nothing is sent when the server has no accounts: then the jobs use what this computer was set up with.
    Accounts(Accounts),
    /// The server says that it is this computer's, on a new connection or just now.
    Held(Hold),
    /// It is not any more.
    Lost,
    /// The folder chosen for it changed.
    Folder {
        lease: i64,
        folder: Option<String>,
    },
    Order {
        lease: i64,
        order: ActionId,
        what: Order,
        /// The folder of the conversation as the order left the server.
        folder: Option<String>,
    },
    Ack {
        lease: i64,
        seq: i64,
    },
    Stored {
        step: String,
        part: Part,
        upto: u64,
    },
    /// The line is gone: nothing is sent until the server says again that the conversation is held.
    Cut,
    Happened(Event),
    /// The runner is stopping.
    Close,
    /// A file the agent handed over is on the server, or did not get there.
    Given {
        lease: i64,
        call: String,
        file: Option<FileRef>,
    },
}

struct Text {
    /// The answer being written, past what was ended in messages of its own.
    so_far: String,
    /// Bytes of it already sent.
    sent: usize,
    /// Bytes of the whole answer that went into messages ended for being too long.
    cut: usize,
}

pub(super) struct Conversation {
    engine: Engine,
    person: AccountId,
    id: ConversationId,
    /// How jobs run on this computer.
    job: Job,
    may_work: MayWork,
    /// The folders the person shared to work in, beside the usual one: what the agent may propose.
    pub(super) shared_folders: SharedFolders,
    /// The folder chosen for this one, in place of the computer's usual one.
    folder: Option<PathBuf>,
    /// The accounts of its person, when the server has any.
    accounts: Option<Accounts>,
    /// Words that wait for an account that can answer them, as the server asked them.
    ///
    /// Words of a person can be in these places of this computer, each leaving it in these ways:
    ///
    /// - on the line, not taken yet: a take back behind them removes them before they are given;
    /// - here, in `waiting`: never given to the engine, and their order not done;
    /// - in `book.words` (and in the engine's journal): given, and not known to be read;
    /// - in `set_aside`: said to be held in the turn underway, until the agent says after all that it took them.
    ///
    /// | | `waiting` | `book.words` |
    /// |---|---|---|
    /// | stop | held, order done | read, or held if the engine gives them back or never saved them |
    /// | not delivered | not there yet | held |
    /// | take back | removed, order done | removed, unless the agent may have read them |
    /// | send now | said instead of queued | the engine hurries them |
    /// | line lost, then back | dropped: the server asks again | kept |
    /// | moved to another computer, or this one removed | dropped | dropped |
    ///
    /// Dropping what waits is right only because the server's record is what comes back: whatever the runner changes in
    /// a waiting order, the server has to have changed too.
    ///
    /// Read or not is never judged without asking what omp saved, see `ask_saved`.
    waiting: Vec<(ActionId, Order)>,
    books: PathBuf,
    out: Out,
    remote: Remote,
    /// Its own inbox, for what ends beside it.
    itself: mpsc::WeakUnboundedSender<In>,
    book: Book,
    /// The book was here already: what omp saved and it does not have is to be reported.
    known: bool,
    /// The server was told that the folder holds less than it should: what it gives next starts anew.
    stale: bool,
    /// Words said to be held in the turn underway: the agent may say after all that it had taken them.
    set_aside: Vec<(MessageId, Word)>,
    /// What the server said of it, on the connection that is there.
    hold: Option<Hold>,
    /// Others write in it, as last said: also while the line is down.
    shared: bool,
    /// What was left to do has been taken up.
    started: bool,
    /// The journal holds work cut short, which is still to be taken up.
    left: bool,
    /// A turn is over and what runs behind it has not been looked at.
    unlooked: bool,
    /// Whether there is something to do, as last said on this connection.
    told_busy: Option<bool>,
    /// The last report put on the line.
    sent: i64,
    /// A part of a whole is on its way.
    storing: bool,
    /// When pieces and progress last left: they are gathered from then.
    gathered: Instant,
    text: Text,
    progress: Progress,
    progress_sent: Option<Progress>,
    /// Each call of this run, by the id omp gives it: the name of its step, its tool and its input.
    calls: HashMap<String, (String, String, String)>,
    /// The person stopped the work, and the turn is not over yet.
    stopping: bool,
    changed: bool,
    /// When to look at what runs behind.
    look: Option<Instant>,
    /// A file was written since the last list of changes.
    wrote: bool,
}

impl Conversation {
    #[allow(clippy::too_many_arguments)]
    pub(super) fn new(
        engine: Engine,
        person: AccountId,
        id: ConversationId,
        job: Job,
        may_work: MayWork,
        books: PathBuf,
        out: Out,
        remote: Remote,
        itself: mpsc::WeakUnboundedSender<In>,
    ) -> Self {
        let read = Book::read(&books, id.0).unwrap_or_else(|error| {
            tracing::error!("what is remembered of {} could not be read: {error}", id.0);
            None
        });
        let known = read.is_some();
        Self {
            engine,
            person,
            id,
            job,
            may_work,
            shared_folders: std::sync::Arc::new(|| None),
            folder: None,
            accounts: None,
            waiting: Vec::new(),
            books,
            out,
            remote,
            itself,
            book: read.unwrap_or_default(),
            known,
            stale: false,
            set_aside: Vec::new(),
            hold: None,
            shared: false,
            started: false,
            left: false,
            unlooked: false,
            told_busy: None,
            sent: 0,
            storing: false,
            gathered: Instant::now(),
            text: Text {
                so_far: String::new(),
                sent: 0,
                cut: 0,
            },
            progress: Progress::default(),
            progress_sent: None,
            calls: HashMap::new(),
            stopping: false,
            changed: false,
            look: None,
            wrote: false,
        }
    }

    pub(super) async fn run(mut self, mut inbox: mpsc::UnboundedReceiver<In>) {
        let mut waiting = VecDeque::new();
        loop {
            let look = self.look.unwrap_or_else(Instant::now);
            let next = self.gathered + PIECES_EVERY;
            tokio::select! {
                got = inbox.recv(), if waiting.is_empty() => match got {
                    Some(got) => waiting.push_back(got),
                    None => return,
                },
                () = std::future::ready(()), if !waiting.is_empty() => {}
                () = time::sleep_until(next), if self.gathering() => {}
                () = time::sleep_until(look), if self.look.is_some() => self.look_behind().await,
            }
            // All that has arrived is seen before the first of it is done.
            while let Ok(more) = inbox.try_recv() {
                waiting.push_back(more);
            }
            if let Some(got) = waiting.pop_front() {
                if matches!(got, In::Close) {
                    self.save();
                    return;
                }
                self.take(got, &waiting).await;
            }
            self.save();
            self.pump();
        }
    }

    /// Something that leaves in groups is waiting.
    fn gathering(&self) -> bool {
        self.hold.is_some()
            && (self.book.open.is_some() && self.text.sent < self.text.so_far.len()
                || self.progress_sent.as_ref() != Some(&self.progress))
    }

    async fn take(&mut self, got: In, waiting: &VecDeque<In>) {
        match got {
            In::Accounts(accounts) => self.accounts(accounts, waiting).await,
            In::Held(hold) => self.held(hold).await,
            // Words from now on run there: the job that differs replaces the one that is open.
            In::Folder { lease, folder } => {
                if lease == self.book.lease {
                    self.take_folder(folder).await;
                }
            }
            In::Lost => self.lost().await,
            In::Order {
                lease,
                order,
                what,
                folder,
            } => {
                if lease == self.book.lease {
                    self.take_folder(folder).await;
                }
                self.order(lease, order, what, waiting).await;
            }
            In::Ack { lease, seq } => {
                if lease == self.book.lease {
                    self.book.confirm(seq);
                    self.changed = true;
                }
            }
            In::Stored { step, part, upto } => {
                if let Some(whole) = self.book.wholes.front_mut()
                    && whole.step == step
                    && whole.part == part
                {
                    whole.stored = usize::try_from(upto).unwrap_or(usize::MAX);
                    if whole.stored >= whole.text.len() {
                        self.book.wholes.pop_front();
                    }
                    self.storing = false;
                    self.changed = true;
                }
            }
            In::Cut => self.hold = None,
            In::Happened(event) => self.happened(event).await,
            In::Close => {}
            In::Given { lease, call, file } => self.gave(lease, call, file).await,
        }
    }

    /// The folder of the conversation from now on. What was asked for in the one it leaves does not hold in another:
    /// the work that waits for an answer ends there, and its cards are withdrawn. A card that proposes a folder asks
    /// which one: a change of folder ends nothing of it, and one chosen from it may go by another name.
    async fn take_folder(&mut self, folder: Option<String>) {
        let folder = folder.map(PathBuf::from);
        if folder == self.folder {
            return;
        }
        if self
            .book
            .requests
            .iter()
            .any(|asking| asking.proposal.is_none())
        {
            self.stop().await;
        }
        self.folder = folder;
    }

    /// The folders that can be proposed, each by the name it goes by: its own, or with the one before it when two
    /// have the same.
    fn offerable(&self) -> Option<Vec<(String, PathBuf)>> {
        let folders = (self.shared_folders)()?;
        let named = folders.iter().map(|folder| {
            let name = last(folder, 1);
            let twice = folders
                .iter()
                .filter(|other| last(other, 1) == name)
                .count()
                > 1;
            (if twice { last(folder, 2) } else { name }, folder.clone())
        });
        Some(named.collect())
    }

    /// The card for a folder the agent proposes by name, or why there is none.
    fn card(&self, name: &str) -> Result<Ask, Proposed> {
        let key = name.to_lowercase();
        let Some(offerable) = self.offerable().filter(|_| !self.shared) else {
            return Err(Proposed::Unknown);
        };
        if key.is_empty() || key.chars().count() > LONGEST_NAME {
            return Err(Proposed::Unknown);
        }
        if self.book.quiet || self.book.declined.contains(&key) {
            return Err(Proposed::No);
        }
        let found = offerable
            .into_iter()
            .find(|(label, _)| label.to_lowercase() == key);
        match found {
            Some((_, folder)) if Some(&folder) == self.folder.as_ref() => Err(Proposed::Here),
            Some((name, folder)) => {
                let project = (self.may_work)(&folder).and_then(|permit| permit.project);
                Ok(Ask::Folder {
                    name,
                    copy: self.engine.missing().is_none()
                        && (project.is_some() || crate::wall::is_repository(&folder)),
                    // The folder and the one it is in, no more: a guest the conversation is shown to later reads
                    // no path of the computer.
                    path: Some(last(&folder, 2)),
                })
            }
            None => match self.engine.mentions(self.person, self.id, name) {
                Ok(true) => Ok(Ask::Folder {
                    name: name.to_owned(),
                    path: None,
                    copy: false,
                }),
                _ => Err(Proposed::Unknown),
            },
        }
    }

    /// The agent proposes a folder: the person is asked, or it is answered at once.
    async fn propose(&mut self, live: String, name: &str) {
        let name = visible(name.trim());
        // Proposed again after a restart: the same request, with the answer given meanwhile when there is one. The
        // folder may be the conversation's by now.
        let left = self.book.requests.iter().position(|r| {
            r.live.is_none()
                && r.proposal
                    .as_deref()
                    .is_some_and(|of| of.to_lowercase() == name.to_lowercase())
        });
        if let Some(at) = left {
            self.changed = true;
            match self.book.requests[at].verdict.take() {
                Some(verdict) => {
                    self.book.requests.remove(at);
                    self.save();
                    self.chosen(&live, &name, &verdict).await;
                }
                None => self.book.requests[at].live = Some(live),
            }
            return;
        }
        match self.card(&name) {
            Ok(ask) => {
                let print = format!("folder\n{name}");
                let tool = Some("propose_folder".to_owned());
                self.asked(live, tool, print, ask, Some(name)).await;
            }
            Err(answer) => self.answer_proposal(&live, answer).await,
        }
    }

    async fn answer_proposal(&mut self, live: &str, answer: Proposed) {
        let given = self
            .engine
            .proposed(self.person, self.id, live, answer)
            .await;
        if let Err(error) = given {
            self.failed(&error);
        }
    }

    /// The person's answer to the folder proposed. A yes is taken only for a folder they share now, which the
    /// conversation has by then.
    async fn chosen(&mut self, live: &str, name: &str, verdict: &Verdict) {
        let answer = if !matches!(verdict, Verdict::Decide(Decision::Allow)) {
            self.book.declined.insert(name.to_lowercase());
            self.book.quiet = true;
            Proposed::No
        } else if let Some(folder) = self.unshared() {
            self.notice(Notice::NotShared { folder });
            Proposed::No
        } else {
            self.book.moving = self.folder.is_some();
            Proposed::Yes
        };
        self.changed = true;
        self.answer_proposal(live, answer).await;
    }

    /// Takes the work to the folder the person said yes to, once the turn that proposed it is over.
    async fn move_on(&mut self) {
        let Some(folder) = self.folder.clone() else {
            self.book.moving = false;
            return;
        };
        if let Some(folder) = self.unshared() {
            self.book.moving = false;
            self.notice(Notice::NotShared { folder });
            return;
        }
        let job = self.job();
        let copy = match self.engine.missing().is_none()
            && (job.project.is_some() || crate::wall::is_repository(&folder))
        {
            true => ", on a copy of its git project: commit what you change there",
            false => "",
        };
        let told = format!(
            "The person said yes: you now work in the folder {}{copy}. Go on with what they asked.",
            named(&folder)
        );
        let moved = self.engine.move_to(self.person, self.id, &job, &told).await;
        if let Err(error) = moved {
            self.book.moving = false;
            self.failed(&error);
        }
        self.changed = true;
    }

    async fn held(&mut self, hold: Hold) {
        let numbered = match hold.lease == self.book.lease {
            true => self.book.numbered(),
            false => 0,
        };
        // The server holds reports this folder never made: it was deleted, or brought back from a copy. Nothing of
        // what is in it is done or said before the conversation is given anew.
        if hold.reported > numbered {
            tracing::warn!(
                "{}: the data of this conversation is behind the server's",
                self.id.0
            );
            self.stale = true;
            self.hold = None;
            // After a folder is lost there are as many as it had conversations: each waits for room on the line.
            self.out
                .put(FromRunner::Stale {
                    conversation: hold.conversation,
                    lease: hold.lease,
                })
                .await;
            return;
        }
        if hold.lease != self.book.lease {
            // Given anew: nothing of an earlier time is this computer's to say or to do.
            let stale = std::mem::take(&mut self.stale);
            if self.book.lease != 0 || stale {
                if let Err(error) = self.engine.let_go(self.person, self.id).await {
                    tracing::warn!(
                        "{}: the earlier work could not be ended: {error}",
                        self.id.0
                    );
                }
                self.forget();
            }
            self.book.lease = hold.lease;
        }
        self.book.agent = Some(hold.agent);
        self.book.number_after(hold.reported);
        self.sent = hold.reported;
        self.storing = false;
        self.text.sent = 0;
        self.progress_sent = None;
        self.told_busy = None;
        // Their orders are not done: the server gives them again, and may have held or removed them meanwhile.
        self.waiting.clear();
        self.changed = true;
        self.shared = hold.shared;
        self.folder = hold.folder.as_ref().map(PathBuf::from);
        // A stop asked while this computer was away, for work it has not ended: before anything is taken up again.
        let stop = hold.stop.is_some_and(|asked| self.book.turned <= asked);
        self.hold = Some(hold);
        if self.started {
            return;
        }
        self.started = true;
        self.forget_never_given();
        // Read only when something may be missing: a conversation at rest costs nothing at a start.
        self.left = self
            .engine
            .is_unfinished(self.person, self.id)
            .unwrap_or(true);
        let unfinished = self.left_open() || !self.book.words.is_empty() || self.left;
        if !self.known || unfinished {
            match self.engine.saved(self.person, self.id) {
                Ok(saved) if self.known => self.reconcile(&saved),
                // Nothing is known of what was passed on: what is there is taken as known, not said twice.
                Ok(saved) => {
                    self.book.learn(&saved.history);
                    self.known = true;
                }
                Err(error) => tracing::warn!("{}: {error}", self.id.0),
            }
        }
        if stop {
            self.book.moving = false;
            self.stop().await;
        }
        if !self.waits_for_account() {
            self.take_up_left().await;
            // A yes to a folder whose move the runner was stopped before making.
            if self.book.moving && !self.left {
                self.move_on().await;
            }
        }
        self.look = Some(Instant::now() + LOOK_EVERY);
    }

    /// The folder chosen for this job, when the computer does not share it: nothing is done then, there or elsewhere.
    fn unshared(&self) -> Option<String> {
        let folder = self.folder.as_deref()?;
        (self.may_work)(folder).is_none().then(|| named(folder))
    }

    async fn take_up_left(&mut self) {
        if let Some(folder) = self.unshared() {
            // What was at work there ends here, and says why.
            if self.left || self.left_open() {
                self.notice(Notice::NotShared { folder });
                self.stop().await;
            }
            self.left = false;
            return;
        }
        let job = self.job();
        if let Err(error) = self
            .engine
            .take_up_left(self.person, self.id, Some(&job))
            .await
        {
            tracing::warn!("{}: {error}", self.id.0);
        }
        // Until the engine is at rest again, which the next look asks.
        self.left = self
            .engine
            .is_unfinished(self.person, self.id)
            .unwrap_or(false);
        if self.left {
            self.look = Some(Instant::now() + LOOK_AGAIN);
        }
    }

    /// Whether there is something to do, which a model may be asked for: see `FromRunner::Busy`.
    fn busy(&self) -> bool {
        self.book.moving
            || !self.waiting.is_empty()
            || !self.book.words.is_empty()
            || !self.book.requests.is_empty()
            || self.progress.working
            || !self.progress.helpers.is_empty()
            || self.left
            || self.unlooked
            || self.book.underway
            || self.book.open.is_some()
            || self
                .book
                .helpers
                .values()
                .any(|state| *state == HelperState::Working)
            // A command left running that wakes nobody, such as a server, asks no model.
            || self.book.behind.iter().any(|running| running.wakes)
    }

    fn waits_for_account(&self) -> bool {
        self.accounts
            .as_ref()
            .is_some_and(|accounts| accounts.listing.is_none())
    }

    /// With an account again, what waited goes on: the work left over first, then the words.
    async fn accounts(&mut self, accounts: Accounts, later: &VecDeque<In>) {
        let waited = self.waits_for_account();
        self.accounts = Some(accounts);
        if !waited || self.waits_for_account() {
            return;
        }
        if self.started {
            self.take_up_left().await;
        }
        let Some(lease) = self.hold.as_ref().map(|hold| hold.lease) else {
            return;
        };
        for (order, what) in std::mem::take(&mut self.waiting) {
            self.order(lease, order, what, later).await;
        }
    }

    async fn lost(&mut self) {
        if let Err(error) = self.engine.let_go(self.person, self.id).await {
            tracing::warn!("{}: the work could not be ended: {error}", self.id.0);
        }
        self.forget();
        self.hold = None;
        self.changed = true;
    }

    /// Lets go of everything that was to be said or answered under the lease held until now. Given the conversation
    /// again, what omp saved until then is taken as passed on.
    fn forget(&mut self) {
        self.book.outbox.clear();
        self.book.open = None;
        self.book.words.clear();
        self.book.requests.clear();
        self.book.declined.clear();
        self.book.quiet = false;
        self.book.moving = false;
        self.book.wholes.clear();
        self.book.behind.clear();
        self.book.helpers.clear();
        self.book.underway = false;
        self.book.turned = 0;
        self.book.described = None;
        self.book.reviewed = Default::default();
        self.waiting.clear();
        self.known = false;
        self.started = false;
        self.left = false;
        self.unlooked = false;
        self.progress = Progress::default();
        self.look = None;
        self.clear_text();
    }

    /// How the next process of the conversation runs, and the folders it may propose.
    fn job(&self) -> Job {
        let names = self.offerable().filter(|_| !self.shared);
        let names = names.map(|all| all.into_iter().map(|(name, _)| name).collect());
        self.engine.offer(self.id, names);
        let mut job = self.job.clone();
        if let Some(folder) = &self.folder {
            job.folder.clone_from(folder);
            job.project = (self.may_work)(folder).and_then(|permit| permit.project);
        }
        if let Some(accounts) = &self.accounts {
            job.models.clone_from(&accounts.listing);
            job.model = accounts.chains.own.first().cloned();
            job.chains.clone_from(&accounts.chains);
        }
        // Others write in it: nothing is changed before its person says yes.
        if self.shared {
            job.approval = Approval::Always;
        }
        job.shared = self.shared;
        job
    }

    fn report(&mut self, mut report: Report) {
        consent::readable(&mut report);
        self.book.report(report);
        self.changed = true;
    }

    fn add(&mut self, what: What) {
        self.report(Report::Add { what });
    }

    fn save(&mut self) {
        if !std::mem::take(&mut self.changed) {
            return;
        }
        if let Err(error) = self.book.write(&self.books, self.id.0) {
            tracing::error!(
                "{}: what is to be remembered could not be written: {error}",
                self.id.0
            );
            self.changed = true;
        }
    }

    /// Puts on the line what may leave.
    fn pump(&mut self) {
        let Some(hold) = &self.hold else { return };
        let (conversation, lease) = (hold.conversation, hold.lease);
        // The next look at what gathers is a while from now, whatever keeps it from leaving now: a full line or a full
        // disk must not have this run round and round.
        let due = self.gathered.elapsed() >= PIECES_EVERY;
        if due && self.gathering() {
            self.gathered = Instant::now();
        }
        // Before any report that follows from it: the server keeps the token by this.
        let busy = self.busy();
        if self.told_busy != Some(busy) {
            if !self.out.send(FromRunner::Busy {
                conversation,
                lease,
                busy,
            }) {
                return;
            }
            self.told_busy = Some(busy);
        }
        // Not before it is on disk.
        if self.changed {
            return;
        }
        let confirmed = self
            .book
            .outbox
            .front()
            .map_or(self.sent, |(first, _)| first - 1);
        for (seq, report) in &self.book.outbox {
            if *seq <= self.sent {
                continue;
            }
            if *seq > confirmed + IN_FLIGHT {
                return;
            }
            let report = FromRunner::Report {
                conversation,
                lease,
                seq: *seq,
                report: report.clone(),
            };
            if !self.out.send(report) {
                return;
            }
            self.sent = *seq;
        }
        // Words first: what belongs to a report follows it, and a long output waits for both.
        if due
            && let Some(message) = self.book.open
            && self.text.sent < self.text.so_far.len()
        {
            let piece = Piece {
                message,
                from: self.text.sent as u64,
                text: self.text.so_far[self.text.sent..].to_owned(),
            };
            if !self.out.send(FromRunner::Piece {
                conversation,
                lease,
                piece,
            }) {
                return;
            }
            self.text.sent = self.text.so_far.len();
        }
        if due
            && self.progress_sent.as_ref() != Some(&self.progress)
            && self.out.send(FromRunner::Progress {
                conversation,
                lease,
                progress: {
                    let mut progress = self.progress.clone();
                    consent::readable_progress(&mut progress);
                    progress
                },
            })
        {
            self.progress_sent = Some(self.progress.clone());
        }
        if !self.storing
            && let Some(whole) = self.book.wholes.front()
        {
            let from = floor(&whole.text, whole.stored);
            let upto = floor(&whole.text, from + LONGEST_PART);
            let part = FromRunner::Whole {
                conversation,
                lease,
                step: whole.step.clone(),
                part: whole.part,
                from: from as u64,
                text: whole.text[from..upto].to_owned(),
            };
            self.storing = self.out.send(part);
        }
    }

    async fn order(&mut self, lease: i64, order: ActionId, what: Order, waiting: &VecDeque<In>) {
        if self.hold.as_ref().is_none_or(|hold| hold.lease != lease) {
            return;
        }
        if !self.book.done.contains(&order) {
            // Not done, so that the server asks again after a cut or a restart.
            if self.waits_for_account()
                && matches!(
                    what,
                    Order::Say { .. } | Order::Queue { .. } | Order::Resume
                )
            {
                if !self.waiting.iter().any(|(of, _)| *of == order) {
                    self.waiting.push((order, what));
                }
                return;
            }
            match what {
                Order::Say {
                    message,
                    text,
                    files,
                } => {
                    self.words(order, message, (text, files), false, waiting)
                        .await;
                }
                Order::Queue {
                    message,
                    text,
                    files,
                } => {
                    self.words(order, message, (text, files), true, waiting)
                        .await;
                }
                Order::SendNow { message } => {
                    self.say_instead(message);
                    if let Err(error) = self.engine.hurry(self.person, self.id, message.0).await {
                        self.failed(&error);
                    }
                }
                Order::TakeBack { message } => self.take_back(message).await,
                // Work whose turn ended after the server's last report was what it was meant for: it is over.
                Order::Stop { reported } => {
                    // The server holds all that was not read when it was asked, whatever turn is over since.
                    self.hold_waiting();
                    if self.book.turned <= reported {
                        self.stop().await;
                    }
                }
                Order::Decide { request, decision } => {
                    self.verdict(request, false, Verdict::Decide(decision))
                        .await;
                }
                Order::Answer { request, answers } => {
                    self.verdict(request, true, Verdict::Answer(answers)).await;
                }
                Order::Dismiss { request } => {
                    self.verdict(request, true, Verdict::Dismiss).await;
                }
                Order::Resume => {
                    let job = self.job();
                    if let Some(folder) = self.unshared() {
                        self.notice(Notice::NotShared { folder });
                    // By the order's own id: given again after a crash, it is not said twice.
                    } else if let Err(error) = self
                        .engine
                        .deliver(self.person, self.id, &job, order.0, GO_ON, false)
                        .await
                    {
                        self.failed(&error);
                    }
                    self.look = Some(Instant::now() + LOOK_AGAIN);
                }
                Order::StopRunning { running } => {
                    if let Err(error) = self.engine.cancel(self.person, self.id, &running).await {
                        self.failed(&error);
                    }
                    self.look = Some(Instant::now() + Duration::from_millis(200));
                }
                Order::Merge { commit, into } => {
                    let merged = self
                        .engine
                        .merge(self.person, self.id, &commit, &into)
                        .await;
                    // The list first: who reads the line then finds it as it says.
                    self.review_again().await;
                    match merged {
                        Ok(Ok((branch, into))) => self.notice(Notice::Merged { branch, into }),
                        Ok(Err(why)) => self.notice(Notice::NotMerged { why }),
                        Err(error) => self.failed(&error),
                    }
                }
            }
            self.book.done.insert(order);
        }
        self.report(Report::Done { order });
    }

    fn notice(&mut self, notice: Notice) {
        let notice = said_plainly(notice, || free(self.engine.data()));
        self.add(What::Notice {
            notice: clipped(notice),
        });
    }

    fn failed(&mut self, error: &crate::Error) {
        let notice = match error {
            crate::Error::Unchecked(places) => Notice::Unchecked {
                places: places.clone(),
            },
            error => Notice::Failed {
                why: error.to_string(),
            },
        };
        self.notice(notice);
    }

    async fn words(
        &mut self,
        order: ActionId,
        message: MessageId,
        (written, files): (String, Vec<FileRef>),
        queued: bool,
        waiting: &VecDeque<In>,
    ) {
        let files: Vec<Attached> = files.iter().map(Attached::of).collect();
        let text = noted(&written, &files);
        // Taken back before it was given to the agent.
        let taken_back = waiting.iter().any(|later| {
            matches!(later, In::Order { what: Order::TakeBack { message: of }, .. } if *of == message)
        });
        let given = self
            .engine
            .has_taken(self.person, self.id, message.0)
            .unwrap_or(false);
        if taken_back && !given {
            self.unwaited(message);
            self.add(What::Removed { message });
            return;
        }
        // New words of theirs: another folder may be what these are about.
        self.book.quiet = false;
        // Sent again: what was set aside of the delivery before is not waited for any more.
        self.set_aside.retain(|(aside, _)| *aside != message);
        if let Some(word) = self.book.words.get_mut(&message) {
            word.order = order;
        } else if !given {
            let held = self
                .engine
                .saved(self.person, self.id)
                .map(|saved| saved.words.iter().filter(|w| **w == text).count())
                .unwrap_or_default();
            let earlier = self.book.words.values().filter(|w| w.text == text);
            let before = told_by(held, earlier.map(|w| w.before));
            let word = Word {
                order,
                text: text.clone(),
                before,
                given: false,
                heard: false,
                lost: false,
                removing: false,
            };
            self.book.words.insert(message, word);
            self.changed = true;
            self.save();
        }
        if let Some(folder) = self.unshared() {
            self.notice(Notice::NotShared { folder });
            self.hold_words(message);
            return;
        }
        let job = self.job();
        let mut wait = DELIVER_AGAIN;
        for tries in 1..=DELIVERIES {
            let delivered = match self.fetch(&job, &files).await {
                Ok(()) => {
                    let words = (text.as_str(), written.as_str(), files.as_slice());
                    self.engine
                        .deliver_with(self.person, self.id, &job, message.0, words, queued)
                        .await
                }
                Err(error) => Err(error),
            };
            match delivered {
                Ok(()) => break,
                Err(error) if tries == DELIVERIES => {
                    if matches!(error, crate::Error::Unchecked(_)) {
                        self.failed(&error);
                    }
                    let why = error.to_string();
                    self.notice(Notice::NotDelivered { tries, why });
                    self.hold_words(message);
                }
                Err(error) => {
                    tracing::warn!("{}: words could not be given yet: {error}", self.id.0);
                    time::sleep(wait).await;
                    wait *= 3;
                }
            }
        }
        if let Some(word) = self.book.words.get_mut(&message) {
            word.given = true;
        }
    }

    /// Brings from the server the files this computer does not have yet.
    async fn fetch(&self, job: &Job, files: &[Attached]) -> Result<(), crate::Error> {
        for file in files {
            if self.engine.has_file(self.person, self.id, file) {
                continue;
            }
            let content = self
                .remote
                .fetch(self.id, file.id())
                .await
                .map_err(crate::Error::File)?;
            self.engine
                .stage(self.person, self.id, job, file, &content)?;
        }
        Ok(())
    }

    /// Sends the server a file the agent handed over, beside all else this conversation does.
    fn give_away(&mut self, handing: Handing) {
        let Some(itself) = self.itself.upgrade() else {
            return;
        };
        let lease = self.book.lease;
        let (remote, conversation) = (self.remote.clone(), self.id);
        let media = vera_domain::files::media(&handing.content);
        let name = vera_domain::files::name(&handing.name, media);
        tokio::spawn(async move {
            let given = remote
                .give(conversation, lease, &name, handing.content)
                .await;
            if let Err(why) = &given {
                tracing::warn!("{}: a file could not be handed over: {why}", conversation.0);
            }
            let _ = itself.send(In::Given {
                lease,
                call: handing.id,
                file: given.ok(),
            });
        });
    }

    async fn gave(&mut self, lease: i64, call: String, file: Option<FileRef>) {
        if lease != self.book.lease {
            return;
        }
        let handed = match file {
            Some(file) => {
                self.add(What::Gave { files: vec![file] });
                Handed::Given
            }
            None => Handed::NotSent,
        };
        if let Err(error) = self.engine.given(self.person, self.id, &call, handed).await {
            self.failed(&error);
        }
    }

    /// Says that the agent has not read a message and will not by itself: it is its author's to send again.
    fn hold_words(&mut self, message: MessageId) {
        // One the agent has is not held. Who holds one without the file to ask knows the agent has not got it.
        self.ask_saved();
        let Some(word) = self.unwaited(message) else {
            return;
        };
        // Also of words omp had taken in and never saved: its author may send them again.
        if let Err(error) = self.engine.forget_given(self.person, self.id, message.0) {
            self.failed(&error);
        }
        // The order is over with that: asked again before the server knows, it gives the agent nothing.
        self.book.done.insert(word.order);
        self.report(Report::Held { order: word.order });
        self.set_aside.push((message, word));
    }

    /// Says that a message its author took back was not read, and forgets it.
    fn remove_unread(&mut self, message: MessageId) {
        if self.unwaited(message).is_none() {
            return;
        }
        if let Err(error) = self.engine.forget_given(self.person, self.id, message.0) {
            self.failed(&error);
        }
        self.add(What::Removed { message });
    }

    /// Takes a message out of those that wait, not read: the same words after it are told by one copy fewer.
    fn unwaited(&mut self, message: MessageId) -> Option<Word> {
        let gone = self.book.words.remove(&message)?;
        for word in self.book.words.values_mut() {
            if word.text == gone.text && word.before > gone.before {
                word.before -= 1;
            }
        }
        Some(gone)
    }

    /// The runner was lost after it wrote these and before the engine had them: nothing said of the same words is of
    /// them. The server gives them again, unless it has held them since.
    fn forget_never_given(&mut self) {
        let never: Vec<MessageId> = self
            .book
            .words
            .iter()
            .filter(|(message, word)| {
                !word.given
                    && matches!(
                        self.engine.has_taken(self.person, self.id, message.0),
                        Ok(false)
                    )
            })
            .map(|(message, _)| *message)
            .collect();
        for message in never {
            self.unwaited(message);
        }
    }

    async fn take_back(&mut self, message: MessageId) {
        let of = |what: &Order| matches!(what, Order::Say { message: m, .. } | Order::Queue { message: m, .. } if *m == message);
        if let Some(at) = self.waiting.iter().position(|(_, what)| of(what)) {
            let (order, _) = self.waiting.remove(at);
            self.book.done.insert(order);
            self.add(What::Removed { message });
            self.report(Report::Done { order });
            return;
        }
        // Not one the agent may still come to read: held, or never arrived. Of one it read the server was told before.
        let waited = self.book.words.contains_key(&message);
        // Read already, whatever was seen of it: that has just been said.
        if !self.ask_saved() || (waited && !self.book.words.contains_key(&message)) {
            return;
        }
        let dropped = matches!(
            self.engine.holds_words(self.person, self.id, message.0),
            Ok(false)
        );
        match self.book.words.get_mut(&message) {
            None => {
                self.add(What::Removed { message });
                return;
            }
            // Dropped by the engine and not yet known: removed, not held, once omp can write it no more.
            Some(word) if dropped && word.given => {
                word.removing = true;
                return;
            }
            // omp took it in: the model may have been asked with it already, also by a process since lost.
            Some(word) if word.heard || word.lost => return,
            Some(_) => {}
        }
        match self.engine.withdraw(self.person, self.id, message.0).await {
            Ok(true) => {
                self.unwaited(message);
                self.add(What::Removed { message });
            }
            // The agent has it: it says so.
            Ok(false) => {}
            Err(error) => self.failed(&error),
        }
    }

    /// Words that wait for an account are not given after a stop: they are their author's to send again.
    fn hold_waiting(&mut self) {
        for (order, _) in std::mem::take(&mut self.waiting) {
            self.book.done.insert(order);
            self.report(Report::Held { order });
            self.report(Report::Done { order });
        }
    }

    fn say_instead(&mut self, hurried: MessageId) {
        for (_, what) in &mut self.waiting {
            if let Order::Queue {
                message,
                text,
                files,
            } = what
                && *message == hurried
            {
                let (text, files) = (std::mem::take(text), std::mem::take(files));
                *what = Order::Say {
                    message: hurried,
                    text,
                    files,
                };
            }
        }
    }

    async fn stop(&mut self) {
        self.hold_waiting();
        let mut returned = match self.engine.stop(self.person, self.id).await {
            Ok(returned) => returned,
            Err(error) => return self.failed(&error),
        };
        // Says so where what omp saved cannot be read.
        self.ask_saved();
        // What the agent's queue still had is held. The others are told by what it says until the turn is over. Of the
        // same words the queue holds the latest given.
        let mut latest: Vec<(&MessageId, &Word)> = self.book.words.iter().collect();
        latest.sort_by_key(|(_, word)| std::cmp::Reverse((word.order.0, word.before)));
        let waiting: Vec<MessageId> = latest
            .into_iter()
            .filter(|(_, word)| {
                let at = returned.iter().position(|text| *text == word.text);
                at.map(|at| returned.swap_remove(at)).is_some()
            })
            .map(|(message, _)| *message)
            .collect();
        for message in waiting {
            self.hold_words(message);
        }
        self.withdraw_requests();
        if self.progress.working {
            // The turn says it is over, and what it had written by then.
            self.stopping = true;
        } else {
            self.finish(Ending::Stopped);
            self.settle_words();
            // Also what ran helpers is gone.
            self.look = Some(Instant::now() + LOOK_AGAIN);
            // Cut before this run of the runner, and never to go on: its turn ends here.
            if self.book.underway {
                self.turn(Ending::Stopped);
            }
        }
    }

    /// Ends the turn that is underway, when nothing else is going to say how.
    fn turn(&mut self, ending: Ending) {
        self.end_turn(What::Turn {
            ending,
            error: None,
            model: None,
            usage: Usage::default(),
            paid: None,
        });
    }

    fn end_turn(&mut self, turn: What) {
        let mut report = Report::Add { what: turn };
        consent::readable(&mut report);
        self.book.turned = self.book.report(report);
        self.set_aside.clear();
        self.book.underway = false;
        self.changed = true;
    }

    /// Something was reported as begun and not as ended.
    fn left_open(&self) -> bool {
        self.book.underway
            || self.book.open.is_some()
            || !self.book.behind.is_empty()
            || self
                .book
                .helpers
                .values()
                .any(|state| *state == HelperState::Working)
    }

    /// The process that did the work is gone: what it had begun is over, and what waits for the person stays.
    fn broke(&mut self) {
        let open = self.left_open();
        self.book.open = None;
        self.clear_text();
        self.calls.clear();
        self.progress = Progress::default();
        self.book.helpers.clear();
        self.book.behind.clear();
        // What that process had taken in and not answered, the model has not: it is given again, or held.
        for word in self.book.words.values_mut() {
            word.lost |= word.heard;
            word.heard = false;
        }
        for asking in &mut self.book.requests {
            asking.live = None;
        }
        if open {
            self.report(Report::Broke);
        }
    }

    /// The person's answer to a request: given to whoever asks it now, or kept until it is asked again.
    async fn verdict(&mut self, request: RequestId, question: bool, verdict: Verdict) {
        let Some(at) = self
            .book
            .requests
            .iter()
            .position(|r| r.request == request && r.question == question)
        else {
            return;
        };
        self.changed = true;
        let Some(live) = self.book.requests[at].live.clone() else {
            self.book.requests[at].verdict = Some(verdict);
            return;
        };
        // Forgotten before it is given: after a crash the agent asks again, rather than acting twice.
        let asking = self.book.requests.remove(at);
        self.save();
        self.give(&live, verdict, asking.proposal.as_deref()).await;
    }

    async fn give(&mut self, live: &str, verdict: Verdict, proposal: Option<&str>) {
        if let Some(name) = proposal {
            return self.chosen(live, name, &verdict).await;
        }
        let (engine, person, id) = (&self.engine, self.person, self.id);
        let given = match verdict {
            Verdict::Decide(decision) => {
                let decision = match decision {
                    Decision::Allow => vera_omp::Decision::Allow,
                    Decision::Deny => vera_omp::Decision::Deny,
                };
                engine.decide(person, id, live, decision).await
            }
            Verdict::Answer(answers) => {
                let answers = answers
                    .into_iter()
                    .map(|Reply { id, chosen, other }| vera_omp::Answer { id, chosen, other })
                    .collect();
                engine.answer(person, id, live, answers).await
            }
            Verdict::Dismiss => engine.dismiss(person, id, live).await,
        };
        if let Err(error) = given {
            self.failed(&error);
        }
    }

    /// Something is asked: the same as a request left from before, or a new one.
    async fn asked(
        &mut self,
        live: String,
        tool: Option<String>,
        print: String,
        ask: Ask,
        proposal: Option<String>,
    ) {
        // The same call in another folder is another request: a yes given for one never covers it.
        let folder = self.folder.as_deref().unwrap_or(Path::new(""));
        let print = format!("{}\n{print}", folder.display());
        let question = matches!(ask, Ask::Question { .. });
        let left = self
            .book
            .requests
            .iter()
            .position(|r| r.live.is_none() && r.question == question && r.print == print);
        if let Some(at) = left {
            self.changed = true;
            match self.book.requests[at].verdict.take() {
                Some(verdict) => {
                    self.book.requests.remove(at);
                    self.save();
                    self.give(&live, verdict, proposal.as_deref()).await;
                }
                None => self.book.requests[at].live = Some(live),
            }
            return;
        }
        // The call changed: what was asked before about this tool is no longer what would happen.
        let changed: Vec<RequestId> = self
            .book
            .requests
            .iter()
            .filter(|r| r.live.is_none() && r.question == question && r.tool == tool)
            .map(|r| r.request)
            .collect();
        for request in changed {
            self.book.requests.retain(|r| r.request != request);
            self.report(Report::Withdrawn { request });
        }
        let request = RequestId::new();
        self.book.requests.push(Asking {
            request,
            question,
            print,
            tool,
            live: Some(live),
            verdict: None,
            proposal,
        });
        self.report(Report::Asked { request, ask });
    }

    fn withdraw_requests(&mut self) {
        for asking in std::mem::take(&mut self.book.requests) {
            // One answered already is closed on the server.
            if asking.verdict.is_none() {
                self.report(Report::Withdrawn {
                    request: asking.request,
                });
            }
        }
    }

    fn clear_text(&mut self) {
        self.text.so_far.clear();
        self.text.sent = 0;
        self.text.cut = 0;
    }

    /// The id of the answer being written, begun now when there is none.
    fn open(&mut self) -> MessageId {
        if let Some(message) = self.book.open {
            return message;
        }
        let message = MessageId::new();
        self.book.open = Some(message);
        self.book.underway = true;
        // Known from the first time the server held it, also while the line is down.
        if let Some(agent) = self.book.agent {
            let author = Author::Agent(agent);
            self.add(What::Began { message, author });
        }
        message
    }

    /// Ends the answer being written with what there is of it.
    fn finish(&mut self, how: Ending) {
        if let Some(message) = self.book.open.take() {
            if self.text.so_far.is_empty() {
                self.report(Report::Cut { message, how });
            } else {
                let text = std::mem::take(&mut self.text.so_far);
                self.add(What::Ended { message, text, how });
            }
        }
        self.clear_text();
    }

    /// Adds to the answer being written, which goes on in a new message once one is full.
    fn write(&mut self, mut more: &str) {
        while !more.is_empty() {
            let room = LONGEST_MESSAGE - self.text.so_far.len();
            let take = floor(more, room);
            if take == 0 {
                let cut = self.text.cut + self.text.so_far.len();
                self.finish(Ending::Done);
                self.text.cut = cut;
                continue;
            }
            self.open();
            self.text.so_far.push_str(&more[..take]);
            more = &more[take..];
        }
    }

    /// One message of the agent, whole.
    fn said(&mut self, text: &str) {
        *self.book.said.entry(hashed(text)).or_default() += 1;
        self.changed = true;
        let how = match self.stopping {
            true => Ending::Stopped,
            false => Ending::Done,
        };
        let text = clean(text);
        // What filled whole messages is there already.
        let mut rest = text.get(self.text.cut.min(text.len())..).unwrap_or(&text);
        loop {
            let message = self.open();
            let take = floor(rest, LONGEST_MESSAGE);
            let (part, after) = rest.split_at(take);
            self.add(What::Ended {
                message,
                text: part.to_owned(),
                how,
            });
            self.book.open = None;
            rest = after;
            if rest.is_empty() {
                break;
            }
        }
        self.clear_text();
    }

    fn step(&mut self, step: String, tool: String, intent: Option<String>, input: &str) {
        self.book.underway = true;
        let input = visible(input);
        let (short, more) = shortened(&input, LONGEST_SHORT);
        if more {
            self.whole(&step, Part::Input, &input);
        }
        self.add(What::Step {
            step,
            tool,
            intent: intent.map(|intent| shortened(&intent, LONGEST_SHORT).0),
            input: short,
            more,
        });
    }

    fn stepped(&mut self, step: String, ok: bool, output: &str) {
        let output = clean(output);
        let (short, more) = shortened(&output, LONGEST_SHORT);
        if more {
            self.whole(&step, Part::Output, &output);
        }
        self.add(What::Stepped {
            step,
            ok,
            output: short,
            more,
        });
    }

    fn whole(&mut self, step: &str, part: Part, text: &str) {
        self.book.wholes.push_back(Whole {
            step: step.to_owned(),
            part,
            text: text[..floor(text, LONGEST_WHOLE)].to_owned(),
            stored: 0,
        });
        self.changed = true;
    }

    async fn happened(&mut self, event: Event) {
        // Nothing of a conversation that is not this computer's any more. What was found in a folder while the runner
        // was away is the person's to see all the same.
        if !self.started
            && !matches!(
                event,
                Event::Returned(_)
                    | Event::Unchecked(_)
                    | Event::Connected(_)
                    | Event::Review(_)
                    | Event::Published { .. }
            )
        {
            return;
        }
        // The model answers: it has what omp had taken in before it was asked.
        if matches!(
            event,
            Event::Text(_)
                | Event::Said(_)
                | Event::Step(_)
                | Event::Permission(_)
                | Event::Question(_)
                | Event::Outside(_)
        ) {
            self.read_by_the_model();
        }
        match event {
            Event::Handing(handing) => self.give_away(handing),
            // The engine answers these itself: none reaches here.
            Event::Give(_) => {}
            Event::Working => {
                // The work goes on where it was taken.
                self.book.moving = false;
                self.progress.working = true;
                self.book.underway = true;
                self.changed = true;
            }
            // Not said to be read yet: the process can still be lost, or stopped, before the model is asked.
            Event::Heard(text) => {
                // Of the same words, the first given is taken in first.
                let waiting = self.book.words.values_mut();
                let first = waiting
                    .filter(|w| !w.heard && w.text == text)
                    .min_by_key(|w| w.before);
                if let Some(word) = first {
                    word.heard = true;
                    self.changed = true;
                } else if let Some(at) = self.set_aside.iter().position(|(_, w)| w.text == text) {
                    let (message, mut word) = self.set_aside.swap_remove(at);
                    word.heard = true;
                    // It is back among them: those after it are told by one copy more again.
                    for later in self.book.words.values_mut() {
                        if later.text == word.text && later.before >= word.before {
                            later.before += 1;
                        }
                    }
                    self.book.words.insert(message, word);
                    self.changed = true;
                }
            }
            Event::Text(more) => self.write(&clean(&more)),
            Event::Said(text) => self.said(&text),
            Event::Step(step) => {
                // What the person reads of the changes is what the agent gave the tool.
                if step.tool == "describe_changes" {
                    self.book.described = described(&step.input);
                }
                self.wrote |= matches!(step.tool.as_str(), "edit" | "write" | "ast_edit");
                let input = step.input.to_string();
                self.progress.doing = Some(Doing {
                    tool: step.tool.clone(),
                    intent: step.intent.clone(),
                });
                let name = self.book.next_call(&step.id);
                self.calls
                    .insert(step.id, (name.clone(), step.tool.clone(), input.clone()));
                self.step(name, step.tool, step.intent, &input);
                self.look = Some(Instant::now() + LOOK_EVERY / 2);
            }
            Event::Stepped { id, ok, output } => {
                self.progress.doing = None;
                if let Some((name, ..)) = self.calls.remove(&id) {
                    self.stepped(name, ok, &output);
                }
                self.look = Some(Instant::now() + Duration::from_millis(200));
            }
            Event::Helper(helper) => self.helper(helper),
            Event::Permission(permission) => {
                let call = permission
                    .step
                    .as_ref()
                    .and_then(|step| self.calls.get(step))
                    .cloned();
                let (tool, print) = match &call {
                    Some((_, tool, input)) => (Some(tool.clone()), format!("{tool}\n{input}")),
                    None => (None, permission.call.clone()),
                };
                let ask = consent::call(
                    call.as_ref().map(|(name, ..)| name.clone()),
                    &permission.call,
                    call.as_ref().map(|(.., input)| input.as_str()),
                    permission.why,
                    permission.same,
                );
                self.asked(permission.id, tool, print, ask, None).await;
            }
            Event::Judged(judged) => self.add(What::Judged {
                tool: judged.tool,
                input: judged.input,
                asked: judged.asked,
                grounds: judged.grounds,
                ms: judged.ms,
                model: judged.model,
                cost_micros: judged.cost_micros,
            }),
            // The engine's own to answer.
            Event::Gate(_) | Event::Publish { .. } => {}
            Event::Review(review) => {
                if let Some(changed) = self.reviewed(*review) {
                    self.add(changed);
                }
            }
            Event::Published { branch, url } => {
                self.review_again().await;
                self.notice(Notice::Published { url, branch });
            }
            Event::Outside(outside) => {
                let print = format!("{}\n{}", outside.tool, outside.reaches.join("\n"));
                let tool = Some(format!("outside {}", outside.tool));
                let ask = consent::outside(&outside.tool, &outside.reaches, self.shared);
                self.asked(outside.id, tool, print, ask, None).await;
            }
            Event::Returned(returned) => self.returned(returned),
            Event::Unchecked(places) => self.notice(Notice::Unchecked { places }),
            Event::Connected(mut to) => {
                to.sort_by_key(|c| std::cmp::Reverse(c.sent));
                // In groups that fit an event: none is left out, however many came before it.
                for to in to.chunks(FILES_A_NOTICE) {
                    self.notice(Notice::Connected { to: to.to_vec() });
                }
            }
            Event::Question(question) => {
                let questions: Vec<Query> = question.questions.into_iter().map(query).collect();
                let print = serde_json::to_string(&questions).unwrap_or_default();
                let ask = Ask::Question { questions };
                self.asked(question.id, None, print, ask, None).await;
            }
            Event::Propose(proposal) => self.propose(proposal.id, &proposal.name).await,
            Event::Withdrawn(live) => {
                let gone = self
                    .book
                    .requests
                    .iter()
                    .position(|r| r.live.as_ref() == Some(&live));
                if let Some(at) = gone {
                    let request = self.book.requests.remove(at).request;
                    self.report(Report::Withdrawn { request });
                }
            }
            // What was read is told by `Heard`, and the queue by the server.
            Event::Waiting { .. } => {}
            Event::Behind(running) => self.behind(running),
            Event::Notice(notice) => {
                // The engine leaves the work there: what the lost process had done is said, and the turn ends.
                let ends = matches!(notice, Notice::GaveUp { .. } | Notice::NotResumed { .. });
                if ends {
                    match self.engine.saved(self.person, self.id) {
                        Ok(saved) => self.reconcile(&saved),
                        Err(error) => self.failed(&error),
                    }
                }
                self.notice(notice);
                if ends {
                    self.finish(Ending::Failed);
                    self.withdraw_requests();
                    self.settle_words();
                    self.turn(Ending::Failed);
                    self.stopping = false;
                }
            }
            Event::Settled(turn) => {
                let how = match turn.ending {
                    Ending::Stopped => Ending::Stopped,
                    _ => Ending::Failed,
                };
                self.finish(how);
                self.withdraw_requests();
                self.settle_words();
                self.end_turn(What::Turn {
                    ending: turn.ending,
                    error: turn.error.map(|e| shortened(&clean(&e), LONGEST_SHORT).0),
                    model: turn.model,
                    usage: usage(&turn.usage),
                    paid: turn.paid.map(|paid| match paid {
                        vera_omp::Paid::Account => Paid::Account,
                        vera_omp::Paid::Key => Paid::Key,
                    }),
                });
                self.stopping = false;
                self.progress = Progress::default();
                self.left = false;
                self.unlooked = true;
                self.look = Some(Instant::now());
                // A turn the person stopped, or that failed, goes nowhere.
                if self.book.moving {
                    match turn.ending {
                        Ending::Done => self.move_on().await,
                        _ => self.book.moving = false,
                    }
                }
            }
            Event::Closed(why) => {
                self.left = false;
                // Lost, not closed: what omp saved may hold more than was passed on.
                if why.is_some() {
                    self.stopping = false;
                    match self.engine.saved(self.person, self.id) {
                        Ok(saved) => self.reconcile(&saved),
                        Err(error) => {
                            self.failed(&error);
                            self.broke();
                        }
                    }
                } else {
                    self.broke();
                }
                self.look = Some(Instant::now() + LOOK_EVERY);
            }
        }
    }

    /// Reports the list of changes when it is not the one last said, and gives the line that says in the conversation
    /// that files changed, when they did.
    fn reviewed(&mut self, mut review: Review) -> Option<What> {
        review.described.clone_from(&self.book.described);
        let print = |json: serde_json::Result<String>| sha256(&json.unwrap_or_default());
        let prints = (
            print(serde_json::to_string(&(&review.files, &review.unsaved))),
            print(serde_json::to_string(&review)),
        );
        let wrote = std::mem::take(&mut self.wrote);
        let files = wrote || prints.0 != self.book.reviewed.0;
        if !files && prints.1 == self.book.reviewed.1 {
            return None;
        }
        self.book.reviewed = prints;
        // What the job changed, committed or not: a file in both is counted once.
        let all = || review.files.iter().chain(&review.unsaved);
        let total = |lines: fn(&ChangedFile) -> Option<u32>| {
            all().filter_map(lines).fold(0u32, u32::saturating_add)
        };
        let paths: BTreeSet<&str> = all().map(|file| file.path.as_str()).collect();
        let listed = !paths.is_empty();
        let changed = What::Changed {
            files: u32::try_from(paths.len())
                .unwrap_or(u32::MAX)
                .saturating_add(review.more),
            added: total(|file| file.added),
            removed: total(|file| file.removed),
        };
        self.report(Report::Review {
            review: Box::new(review),
        });
        (files && listed).then_some(changed)
    }

    /// The list again, after something was done with the commits.
    async fn review_again(&mut self) {
        match self.engine.review(self.person, self.id).await {
            Ok(Some(review)) => {
                self.reviewed(review);
            }
            Ok(None) => {}
            Err(error) => self.failed(&error),
        }
    }

    /// What the job left for the person to look at.
    fn returned(&mut self, returned: vera_omp::Returned) {
        if returned.more > 0 {
            let more = returned.more;
            self.notice(Notice::MoreRunsLater { more });
        }
        if let (Some(branch), Some(commit)) = (returned.branch, returned.commit) {
            self.notice(Notice::Committed { branch, commit });
        }
        // In groups that fit an event.
        for files in returned.run_later.chunks(FILES_A_NOTICE) {
            let clip = |text: &str| shortened(&clean(text), LONGEST_PATH).0;
            let files = files
                .iter()
                .map(|file| Later {
                    path: clip(&file.path),
                    at: file.at,
                    aside: file.aside.as_deref().map(clip),
                })
                .collect();
            self.add(What::RunsLater { files });
        }
    }

    fn read_by_the_model(&mut self) {
        let read: Vec<MessageId> = self
            .book
            .words
            .iter()
            .filter(|(_, word)| word.heard)
            .map(|(message, _)| *message)
            .collect();
        for message in read {
            self.book.words.remove(&message);
            self.add(What::Heard { message });
        }
    }

    fn helper(&mut self, helper: vera_omp::Helper) {
        let state = match helper.state {
            vera_omp::HelperState::Working => HelperState::Working,
            vera_omp::HelperState::Done => HelperState::Done,
            vera_omp::HelperState::Failed => HelperState::Failed,
            vera_omp::HelperState::Stopped => HelperState::Stopped,
        };
        let now = HelperNow {
            helper: helper.id.clone(),
            steps: helper.steps,
            doing: helper.doing,
        };
        let working = self
            .progress
            .helpers
            .iter()
            .position(|h| h.helper == helper.id);
        match (working, state) {
            (Some(at), HelperState::Working) => self.progress.helpers[at] = now,
            (None, HelperState::Working) => self.progress.helpers.push(now),
            (Some(at), _) => {
                self.progress.helpers.remove(at);
            }
            (None, _) => {}
        }
        if self.book.helpers.insert(helper.id.clone(), state) != Some(state) {
            self.add(What::Helper {
                helper: helper.id,
                kind: helper.kind,
                about: helper.about.map(|a| shortened(&clean(&a), LONGEST_SHORT).0),
                state,
            });
        }
    }

    fn behind(&mut self, running: Vec<vera_omp::Running>) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |since| since.as_millis() as i64);
        let running: Vec<Running> = running
            .into_iter()
            .map(|one| {
                let before = self.book.behind.iter().find(|b| b.id == one.id);
                Running {
                    since: before.map_or(now - one.seconds as i64 * 1000, |b| b.since),
                    id: one.id,
                    kind: one.kind,
                    label: shortened(&clean(&one.label), 500).0,
                    wakes: one.wakes,
                }
            })
            .collect();
        let woke = self.book.behind.iter().any(|one| one.wakes);
        if running != self.book.behind {
            self.book.behind.clone_from(&running);
            self.add(What::Behind { running });
        }
        self.look = (!self.book.behind.is_empty()).then(|| Instant::now() + LOOK_EVERY);
        // What would wake the agent has ended: the turn it starts may not have said so yet.
        if woke && !self.book.behind.iter().any(|one| one.wakes) {
            self.unlooked = true;
            self.look = Some(Instant::now() + Duration::from_millis(200));
        }
    }

    async fn look_behind(&mut self) {
        self.look = None;
        match self.engine.running(self.person, self.id).await {
            Ok(running) => self.behind(running),
            // A process that is ending says so by itself.
            Err(error) => tracing::debug!("{}: {error}", self.id.0),
        }
        // Busy until the engine is at rest: what ran behind may have ended with its turn still to begin.
        let idle = self.engine.is_idle(self.person, self.id).await;
        self.unlooked = matches!(idle, Ok(false));
        if self.unlooked {
            self.look = Some(Instant::now() + LOOK_AGAIN);
        } else if matches!(idle, Ok(true)) {
            // Asked once whoever was taking the work up has let go of it.
            self.left = false;
            self.helpers_ended();
        }
        self.settle_words();
    }

    /// Nothing is at work: a helper that never said its end, as after a stop, has ended.
    fn helpers_ended(&mut self) {
        self.progress.helpers.clear();
        let open: Vec<String> = self
            .book
            .helpers
            .iter()
            .filter(|(_, state)| **state == HelperState::Working)
            .map(|(helper, _)| helper.clone())
            .collect();
        for helper in open {
            self.book
                .helpers
                .insert(helper.clone(), HelperState::Stopped);
            self.add(What::Helper {
                helper,
                kind: String::new(),
                about: None,
                state: HelperState::Stopped,
            });
        }
    }

    /// Says what became of the words the agent will not say anything about: the work they were in was stopped, the
    /// engine gave up on them, or their turn is over. Nothing is decided while omp may still write them: they are
    /// looked at again.
    fn settle_words(&mut self) {
        let over = !self.progress.working && !self.stopping;
        let unsure: Vec<(MessageId, bool)> = self
            .book
            .words
            .iter()
            // Only once they reached the engine: before a restart they may not have.
            .filter(|(_, word)| word.given)
            .filter_map(|(message, word)| {
                let dropped = matches!(
                    self.engine.holds_words(self.person, self.id, message.0),
                    Ok(false)
                );
                (dropped || word.heard && over).then_some((*message, dropped))
            })
            .collect();
        // Where it cannot be told which the agent has, they wait on.
        if unsure.is_empty() || !self.ask_saved() {
            return;
        }
        let mut again = false;
        for (message, dropped) in unsure {
            let Some(word) = self.book.words.get(&message) else {
                continue;
            };
            match self
                .engine
                .kept(self.person, self.id, &word.text, word.before)
            {
                Ok(Kept::No { .. }) if dropped && word.removing => self.remove_unread(message),
                Ok(Kept::No { .. }) if dropped => self.hold_words(message),
                // Its turn is over and it was taken in: the agent had it, whether or not omp ever writes it.
                Ok(Kept::No { waited: true }) => {
                    self.book.words.remove(&message);
                    self.add(What::Heard { message });
                    let why = "the agent took a message in and did not save it".into();
                    self.notice(Notice::Failed { why });
                }
                // Said by what is read of the file, or by what becomes of the lost process.
                Ok(Kept::Yes | Kept::No { waited: false }) => {}
                Ok(Kept::NotYet) => again = true,
                Err(error) => self.failed(&error),
            }
        }
        if again {
            let soon = Instant::now() + LOOK_AGAIN;
            self.look = Some(self.look.map_or(soon, |look| look.min(soon)));
        }
    }

    /// Asks what omp saved which of the words that wait the agent has, and says so. Nothing else says what it has not
    /// read without asking this first. False when it cannot be asked.
    fn ask_saved(&mut self) -> bool {
        match self.engine.saved(self.person, self.id) {
            Ok(saved) => {
                self.read_in(&saved);
                true
            }
            Err(error) => {
                self.failed(&error);
                false
            }
        }
    }

    fn read_in(&mut self, saved: &Saved) {
        let read: Vec<MessageId> = self
            .book
            .words
            .iter()
            .filter(|(_, w)| saved.words.iter().filter(|s| **s == w.text).count() > w.before)
            .map(|(message, _)| *message)
            .collect();
        for message in read {
            self.book.words.remove(&message);
            self.add(What::Heard { message });
        }
    }

    /// Reports what omp saved of the conversation and was not passed on: the process, or the whole runner, was lost
    /// before it could.
    fn reconcile(&mut self, saved: &Saved) {
        self.read_in(saved);
        let from = self.book.missed(&saved.history);
        let passed = self.book.said.clone();
        let mut seen: HashMap<u64, u32> = HashMap::new();
        // Each call is a step named by its place among all of them; its result is of the last call with its id.
        let mut calls = 0;
        let mut names: HashMap<&String, String> = HashMap::new();
        for (at, written) in saved.history.iter().enumerate() {
            if let Written::Call { id, .. } = written {
                calls += 1;
                names.insert(id, step_name(id, calls));
            }
            if at < from {
                continue;
            }
            match written {
                Written::Said(text) => {
                    let hash = hashed(text);
                    let times = seen.entry(hash).or_default();
                    *times += 1;
                    if *times > passed.get(&hash).copied().unwrap_or_default() {
                        // The one being written when it was lost, if it was saved whole.
                        self.clear_text();
                        self.said(text);
                    }
                }
                Written::Call { id, tool, input } => {
                    self.book.passed(calls);
                    let input = input.to_string();
                    self.step(names[id].clone(), tool.clone(), None, &input);
                }
                // One the server has as ended already it takes once.
                Written::Result { id, ok, output } => {
                    if let Some(name) = names.get(id) {
                        self.stepped(name.clone(), *ok, output);
                    }
                }
            }
        }
        self.book.learn(&saved.history);
        self.broke();
    }
}

/// The SHA-256 of a text, in hexadecimal, as the database writes it.
pub(super) fn sha256(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The last `steps` folders of a path.
fn last(folder: &Path, steps: usize) -> String {
    let all: Vec<_> = folder.components().collect();
    let from = all.len().saturating_sub(steps);
    all[from..]
        .iter()
        .collect::<PathBuf>()
        .display()
        .to_string()
}

fn named(folder: &Path) -> String {
    folder
        .file_name()
        .unwrap_or(folder.as_os_str())
        .to_string_lossy()
        .into_owned()
}

/// The notice with its texts short enough for an event, and without what the database cannot keep.
fn clipped(mut notice: Notice) -> Notice {
    let clip = |text: &mut String| *text = shortened(&clean(text), LONGEST_SHORT).0;
    match &mut notice {
        Notice::NotResumed { why }
        | Notice::NotDelivered { why, .. }
        | Notice::Failed { why }
        | Notice::Retrying { why } => clip(why),
        Notice::PaidNow { to } => clip(to),
        Notice::FellBack { from, to, .. } => {
            clip(from);
            clip(to);
        }
        Notice::Back { to } => clip(to),
        Notice::NotShared { folder } => *folder = shortened(&visible(folder), LONGEST_PATH).0,
        Notice::Said { text, .. } => clip(text),
        Notice::ToolsMissing { tools } => tools.iter_mut().for_each(clip),
        Notice::JobStopped { tool, wrote } => {
            clip(tool);
            clip(wrote);
        }
        Notice::Committed { branch, commit } => {
            clip(branch);
            clip(commit);
        }
        Notice::Merged { branch, into } => {
            clip(branch);
            clip(into);
        }
        Notice::NotMerged { why } => {
            if let NotMerged::Failed(error) = why {
                clip(error);
            }
        }
        Notice::Published { url, branch } => {
            url.iter_mut().for_each(clip);
            clip(branch);
        }
        // A name is what a job wrote: nothing in it hides or turns the order it is read in.
        Notice::Connected { to } => to
            .iter_mut()
            .for_each(|c| c.host = shortened(&visible(&c.host), LONGEST_SHORT).0),
        Notice::TooManyAsks { to, .. } | Notice::TooManyPlaces { to } => {
            *to = shortened(&visible(to), LONGEST_SHORT).0;
        }
        Notice::Unchecked { places } => {
            places.truncate(FILES_A_NOTICE);
            for place in places {
                place.path = shortened(&clean(&place.path), LONGEST_PATH).0;
                if let Why::Failed(error) = &mut place.why {
                    clip(error);
                }
            }
        }
        Notice::Account { provider, .. } => clip(provider),
        Notice::GaveUp { .. }
        | Notice::Skipped
        | Notice::TooLarge
        | Notice::NoAccount
        | Notice::AskPlan { .. }
        | Notice::DiskFull
        | Notice::MoreRunsLater { .. }
        | Notice::StillLimited { .. }
        | Notice::Unknown => {}
    }
    notice
}

/// The longest the words of a description are kept, and how many subjects and files of them.
const SUMMARY: usize = 4000;
const SUBJECTS: usize = 50;

/// What the agent gave the tool that describes its changes, as far as it can be shown.
fn described(input: &serde_json::Value) -> Option<Described> {
    let text = |value: &serde_json::Value, most: usize| {
        shortened(&visible(value.as_str().unwrap_or_default()), most).0
    };
    let list = |value: &serde_json::Value| value.as_array().cloned().unwrap_or_default();
    let summary = text(&input["summary"], SUMMARY);
    let parts: Vec<Subject> = list(&input["parts"])
        .iter()
        .take(SUBJECTS)
        .map(|part| Subject {
            title: text(&part["title"], LONGEST_PATH),
            why: text(&part["why"], SUMMARY),
            files: list(&part["files"])
                .iter()
                .take(FILES_A_NOTICE)
                .filter_map(|file| file.as_str().map(str::to_owned))
                .collect(),
        })
        .collect();
    (!summary.is_empty() || !parts.is_empty()).then_some(Described { summary, parts })
}

/// The database cannot keep a zero byte.
fn clean(text: &str) -> String {
    text.replace('\0', "")
}

/// What a person is asked to allow, as it is safe to read: a character that would hide text or show it in another
/// order is written `\uXXXX`, which in JSON means the same. The joiner of an emoji stays.
pub(crate) fn visible(text: &str) -> String {
    let mut safe = String::with_capacity(text.len());
    // The last character that shows by itself: a selector or a skin tone belongs to it.
    let mut base = None;
    let mut rest = text.chars();
    while let Some(c) = rest.next() {
        let joins = c == '\u{200d}'
            && base.is_some_and(pictured)
            && rest.clone().next().is_some_and(pictured);
        if hides(c) && !joins {
            for unit in c.encode_utf16(&mut [0; 2]) {
                safe.push_str(&format!("\\u{unit:04x}"));
            }
        } else {
            safe.push(c);
        }
        if !matches!(c, '\u{fe0f}' | '\u{1f3fb}'..='\u{1f3ff}') {
            base = Some(c);
        }
    }
    safe
}

/// Controls other than the new line and the tab, and the format characters of Unicode with its block of tags.
fn hides(c: char) -> bool {
    (c.is_control() && !matches!(c, '\n' | '\t'))
        || matches!(c,
            '\u{ad}' | '\u{600}'..='\u{605}' | '\u{61c}' | '\u{6dd}' | '\u{70f}' | '\u{890}'..='\u{891}'
            | '\u{8e2}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
            | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{110bd}' | '\u{110cd}'
            | '\u{13430}'..='\u{1343f}' | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0000}'..='\u{e007f}')
}

/// Whether an emoji may be joined at this character.
fn pictured(c: char) -> bool {
    matches!(c, '\u{2300}'..='\u{23ff}' | '\u{2600}'..='\u{27bf}' | '\u{2b00}'..='\u{2bff}' | '\u{1f000}'..='\u{1faff}')
}

/// The longest start of `text` of at most `bytes` that ends a character.
fn floor(text: &str, bytes: usize) -> usize {
    let mut at = bytes.min(text.len());
    while !text.is_char_boundary(at) {
        at -= 1;
    }
    at
}

/// The text within `longest` bytes, with its start and its end when it is longer, and whether it was.
pub(super) fn shortened(text: &str, longest: usize) -> (String, bool) {
    if text.len() <= longest {
        return (text.to_owned(), false);
    }
    const GAP: &str = "\n…\n";
    let half = (longest - GAP.len()) / 2;
    let head = floor(text, half);
    let mut tail = text.len() - half;
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    (format!("{}{GAP}{}", &text[..head], &text[tail..]), true)
}

fn usage(usage: &vera_omp::Usage) -> Usage {
    Usage {
        input: usage.input,
        output: usage.output,
        cache_read: usage.cache_read,
        cache_write: usage.cache_write,
        helpers: usage.helpers,
        cost_micros: (usage.cost_usd * 1_000_000.0).round() as u64,
        premium_hundredths: (usage.premium_requests * 100.0).round() as u64,
    }
}

pub(super) fn query(asked: vera_omp::Asked) -> Query {
    Query {
        id: asked.id,
        text: asked.text,
        header: asked.header,
        options: asked
            .options
            .into_iter()
            .map(|o| Choice {
                label: o.label,
                description: o.description,
            })
            .collect(),
        multi: asked.multi,
        recommended: asked.recommended.and_then(|r| u32::try_from(r).ok()),
    }
}

/// The name of a book's file is the conversation's id.
pub(super) fn known(books: &std::path::Path) -> std::io::Result<Vec<ConversationId>> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(books)? {
        let name = entry?.file_name();
        let id = name
            .to_str()
            .and_then(|name| name.strip_suffix(".json"))
            .and_then(|name| name.parse::<Uuid>().ok());
        found.extend(id.map(ConversationId));
    }
    Ok(found)
}

/// Less room than this where the runner keeps its things, and it is full: the engine writes more than this to start.
const FULL: u64 = 100_000_000;

/// The bytes left where `folder` is, when the system says.
fn free(folder: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        let room = rustix::fs::statvfs(folder).ok()?;
        Some(room.f_bavail.saturating_mul(room.f_frsize))
    }
    #[cfg(not(unix))]
    {
        let _ = folder;
        None
    }
}

/// A full disk breaks whatever writes, each part in words of its own: a person can act on "the disk is full" alone.
fn said_plainly(notice: Notice, free: impl Fn() -> Option<u64>) -> Notice {
    match notice {
        Notice::NotDelivered { .. }
        | Notice::NotResumed { .. }
        | Notice::Failed { .. }
        | Notice::GaveUp { .. }
            if free().is_some_and(|free| free < FULL) =>
        {
            Notice::DiskFull
        }
        notice => notice,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Happened;
    use std::collections::HashSet;
    use tokio::sync::mpsc;
    use vera_protocol::AgentId;

    /// A conversation of a computer of its own, with `given` among the words its engine was given, and the line.
    async fn one(given: &[MessageId]) -> Option<(Conversation, PathBuf, Out)> {
        let (one, folder, out, _) = one_heard(given).await?;
        Some((one, folder, out))
    }

    /// As [`one`], with what its engine tells.
    /// A server no test here asks anything.
    fn nowhere() -> Remote {
        Remote::new("http://127.0.0.1:1", "none")
    }

    fn anywhere() -> MayWork {
        std::sync::Arc::new(|_| Some(crate::link::Permit::default()))
    }

    async fn one_heard(
        given: &[MessageId],
    ) -> Option<(Conversation, PathBuf, Out, mpsc::Receiver<Happened>)> {
        let omp = std::env::var_os("VERA_OMP")?;
        // A job is given the folder itself, and the temporary folder of a Mac is reached through a link.
        let temporary = std::env::temp_dir().canonicalize().unwrap();
        let folder = temporary.join(format!("vera-link-{}", Uuid::new_v4()));
        let (person, id) = (AccountId::new(), ConversationId::new());
        // Apart from the data of Vera, which no job may work in.
        let worked = folder.with_extension("job");
        std::fs::create_dir_all(&worked).unwrap();
        let job = Job {
            folder: worked,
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
        if !given.is_empty() {
            let kept = folder
                .join("people")
                .join(person.0.to_string())
                .join("conversations")
                .join(id.0.to_string());
            std::fs::create_dir_all(&kept).unwrap();
            let mut journal = crate::journal::Journal::new(job.clone());
            for given in given {
                journal.said("ciao", "ciao", &Saved::default(), Some(given.0), &[]);
            }
            journal.write(&kept).unwrap();
        }
        let config = crate::Config {
            omp: omp.into(),
            data: folder.clone(),
            idle: Duration::from_secs(1),
            walls: crate::Walls::Off,
        };
        let (engine, heard) = Engine::start_held(config).await.unwrap();
        let out = Out::default();
        let one = Conversation::new(
            engine,
            person,
            id,
            job,
            anywhere(),
            folder.clone(),
            out.clone(),
            nowhere(),
            mpsc::unbounded_channel().0.downgrade(),
        );
        Some((one, folder, out, heard))
    }

    fn taken_in() -> Word {
        Word {
            order: ActionId::new(),
            text: "ciao".into(),
            before: 0,
            given: true,
            heard: true,
            lost: false,
            removing: false,
        }
    }

    impl Conversation {
        fn engine_config(&self, folder: &std::path::Path) -> crate::Config {
            crate::Config {
                omp: std::env::var_os("VERA_OMP").unwrap().into(),
                data: folder.to_owned(),
                idle: Duration::from_secs(1),
                walls: crate::Walls::Off,
            }
        }
    }

    fn session(one: &Conversation, folder: &std::path::Path) -> PathBuf {
        folder
            .join("people")
            .join(one.person.0.to_string())
            .join("conversations")
            .join(one.id.0.to_string())
            .join("session")
    }

    /// omp has written the words to its session, and the journal has not marked them taken in yet.
    fn omp_saved(one: &Conversation, folder: &std::path::Path, words: &str) {
        let session = session(one, folder);
        std::fs::create_dir_all(&session).unwrap();
        let line =
            serde_json::json!({"type": "message", "message": {"role": "user", "content": words}});
        std::fs::write(session.join("1.jsonl"), format!("{line}\n")).unwrap();
    }

    #[tokio::test]
    async fn words_omp_has_saved_are_never_held_by_a_stop_or_said_removed() {
        for stop in [true, false] {
            let message = MessageId::new();
            let Some((mut one, folder, _)) = one(&[message]).await else {
                return;
            };
            let word = Word {
                heard: false,
                ..taken_in()
            };
            one.book.words.insert(message, word);
            omp_saved(&one, &folder, "ciao");
            if stop {
                one.stop().await;
            } else {
                one.take_back(message).await;
            }
            let said: Vec<&Report> = one.book.outbox.iter().map(|(_, report)| report).collect();
            let heard = What::Heard { message };
            assert!(
                said.iter()
                    .any(|r| matches!(r, Report::Add { what } if *what == heard)),
                "{said:?}"
            );
            assert!(
                !said.iter().any(|r| matches!(r, Report::Held { .. })),
                "{said:?}"
            );
            // Given again they would reach the model twice.
            assert!(one.engine.has_taken(one.person, one.id, message.0).unwrap());
            end(one, folder).await;
        }
    }

    #[tokio::test]
    async fn the_same_words_twice_are_told_apart_when_one_is_taken_back() {
        let (first, second) = (MessageId::new(), MessageId::new());
        let Some((mut one, folder, _)) = one(&[first, second]).await else {
            return;
        };
        for (message, before) in [(first, 0), (second, 1)] {
            let word = Word {
                before,
                heard: false,
                ..taken_in()
            };
            one.book.words.insert(message, word);
        }
        one.take_back(first).await;
        omp_saved(&one, &folder, "ciao");
        one.stop().await;
        let said: Vec<&Report> = one.book.outbox.iter().map(|(_, report)| report).collect();
        let heard = What::Heard { message: second };
        assert!(
            said.iter()
                .any(|r| matches!(r, Report::Add { what } if *what == heard)),
            "{said:?}"
        );
        assert!(one.engine.has_taken(one.person, one.id, second.0).unwrap());
        end(one, folder).await;
    }

    #[tokio::test]
    async fn a_stop_stops_and_says_nothing_it_cannot_know_when_the_saved_file_cannot_be_read() {
        for broken in ["cut", "big", "folder"] {
            let message = MessageId::new();
            let Some((mut one, folder, _)) = one(&[message]).await else {
                return;
            };
            let word = Word {
                heard: false,
                ..taken_in()
            };
            one.book.words.insert(message, word);
            omp_saved(&one, &folder, "ciao");
            let file = session(&one, &folder).join("1.jsonl");
            match broken {
                // Cut in the middle of a letter: what is whole is still read.
                "cut" => {
                    let mut bytes = std::fs::read(&file).unwrap();
                    bytes.extend_from_slice(b"{\"type\":\"mess\xc3");
                    std::fs::write(&file, bytes).unwrap();
                }
                "big" => std::fs::File::options()
                    .write(true)
                    .open(&file)
                    .unwrap()
                    .set_len(257 * 1024 * 1024)
                    .unwrap(),
                _ => {
                    std::fs::remove_file(&file).unwrap();
                    std::fs::create_dir(&file).unwrap();
                }
            }
            one.take_back(message).await;
            one.stop().await;
            assert!(!one.engine.is_unfinished(one.person, one.id).unwrap());
            let said: Vec<&Report> = one.book.outbox.iter().map(|(_, report)| report).collect();
            let heard = What::Heard { message };
            let read = said
                .iter()
                .any(|r| matches!(r, Report::Add { what } if *what == heard));
            assert_eq!(read, broken == "cut", "{broken}: {said:?}");
            // Not known: neither held nor removed, and not given again by itself.
            assert!(
                !said.iter().any(|r| matches!(
                    r,
                    Report::Held { .. }
                        | Report::Add {
                            what: What::Removed { .. }
                        }
                )),
                "{broken}: {said:?}"
            );
            assert!(one.engine.has_taken(one.person, one.id, message.0).unwrap());
            if broken != "cut" {
                let notices = said.iter().any(|r| {
                    matches!(
                        r,
                        Report::Add {
                            what: What::Notice { .. }
                        }
                    )
                });
                assert!(notices, "{broken}: {said:?}");
            }
            end(one, folder).await;
        }
    }

    #[tokio::test]
    async fn words_the_engine_was_never_given_take_nothing_said_of_the_same_words() {
        // The runner was killed after it wrote the first in its book and before the engine had it.
        let (never, given) = (MessageId::new(), MessageId::new());
        let Some((mut one, folder, _)) = one(&[given]).await else {
            return;
        };
        for (message, before, had) in [(never, 0, false), (given, 0, true)] {
            let word = Word {
                before,
                given: had,
                heard: false,
                ..taken_in()
            };
            one.book.words.insert(message, word);
        }
        one.book.lease = 1;
        one.known = true;
        omp_saved(&one, &folder, "ciao");
        let hold = Hold {
            conversation: one.id,
            lease: 1,
            reported: 0,
            agent: AgentId::new(),
            folder: None,
            shared: false,
            permissions: Default::default(),
            stop: None,
            models: None,
        };
        one.held(hold).await;
        let said: Vec<&Report> = one.book.outbox.iter().map(|(_, report)| report).collect();
        for (message, read) in [(never, false), (given, true)] {
            let heard = What::Heard { message };
            let told = said
                .iter()
                .any(|r| matches!(r, Report::Add { what } if *what == heard));
            assert_eq!(told, read, "{said:?}");
        }
        end(one, folder).await;
    }

    fn accounts(there: bool) -> Accounts {
        Accounts {
            // A model that is not there: omp takes the words, and no answer comes.
            listing: there.then(|| {
                serde_json::json!({ "providers": { "scripted": {
                    "baseUrl": "http://127.0.0.1:9/v1",
                    "apiKey": "none",
                    "api": "openai-completions",
                    "models": [{ "id": "scripted", "name": "Scripted", "reasoning": false,
                        "cost": { "input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0 } }],
                } } })
                .to_string()
            }),
            chains: Chains {
                own: there
                    .then(|| "scripted/scripted".into())
                    .into_iter()
                    .collect(),
                ..Chains::default()
            },
        }
    }

    fn held_again(one: &Conversation) -> Hold {
        Hold {
            conversation: one.id,
            lease: 1,
            reported: 0,
            agent: AgentId::new(),
            folder: None,
            shared: false,
            permissions: Default::default(),
            stop: None,
            models: None,
        }
    }

    /// Without an account, held by the server under lease 1.
    async fn without_account() -> Option<(Conversation, PathBuf, Out)> {
        let (mut one, folder, out) = one(&[]).await?;
        one.book.lease = 1;
        one.known = true;
        let hold = held_again(&one);
        one.held(hold).await;
        one.accounts(accounts(false), &VecDeque::new()).await;
        Some((one, folder, out))
    }

    fn say(message: MessageId) -> Order {
        Order::Say {
            message,
            files: Vec::new(),
            text: "ciao".into(),
        }
    }

    /// The runner is lost and starts again: the same folder, a new engine, nothing that was only in memory.
    async fn restarted(
        one: Conversation,
        folder: &std::path::Path,
        there: bool,
    ) -> (Conversation, mpsc::Receiver<Happened>) {
        let mut one = one;
        one.changed = true;
        one.save();
        let (person, id, job) = (one.person, one.id, one.job.clone());
        let config = one.engine_config(folder);
        one.engine.shutdown().await;
        drop(one);
        // The old engine lets go of the folder once the last of it is gone.
        let (engine, heard) = loop {
            match Engine::start_held(config.clone()).await {
                Ok(started) => break started,
                Err(crate::Error::Taken(_)) => time::sleep(Duration::from_millis(20)).await,
                Err(error) => panic!("{error}"),
            }
        };
        let mut one = Conversation::new(
            engine,
            person,
            id,
            job,
            anywhere(),
            folder.to_owned(),
            Out::default(),
            nowhere(),
            mpsc::unbounded_channel().0.downgrade(),
        );
        one.accounts(accounts(there), &VecDeque::new()).await;
        (one, heard)
    }

    #[tokio::test]
    async fn a_queued_word_sent_now_while_it_waits_for_an_account_is_said() {
        let Some((mut one, folder, _)) = without_account().await else {
            return;
        };
        let message = MessageId::new();
        let none = VecDeque::new();
        let queue = Order::Queue {
            message,
            text: "ciao".into(),
            files: Vec::new(),
        };
        one.order(1, ActionId::new(), queue, &none).await;
        let hurry = Order::SendNow { message };
        one.order(1, ActionId::new(), hurry, &none).await;
        assert_eq!(one.waiting.len(), 1);
        assert_eq!(one.waiting[0].1, say(message));
        end(one, folder).await;
    }

    #[test]
    fn a_full_disk_is_said_in_place_of_what_it_broke() {
        let failed = || Notice::NotDelivered {
            tries: 3,
            why: "omp ended: SQLITE_FULL".into(),
        };
        assert_eq!(
            said_plainly(failed(), || Some(17_000_000)),
            Notice::DiskFull
        );
        assert_eq!(said_plainly(failed(), || Some(5_000_000_000)), failed());
        assert_eq!(said_plainly(failed(), || None), failed());
        // What is no failure stays as it is.
        let said = Notice::NoAccount;
        assert_eq!(said_plainly(said.clone(), || Some(0)), said);
    }

    #[tokio::test]
    async fn words_that_waited_for_an_account_are_not_given_after_a_stop() {
        // Also a stop that comes after its turn is over: the server held the words all the same.
        for over in [false, true] {
            let Some((mut one, folder, _)) = without_account().await else {
                return;
            };
            let (order, message) = (ActionId::new(), MessageId::new());
            let none = VecDeque::new();
            one.order(1, order, say(message), &none).await;
            one.book.turned = i64::from(over);
            let stop = Order::Stop { reported: 0 };
            one.order(1, ActionId::new(), stop, &none).await;
            one.accounts(accounts(true), &none).await;
            assert!(!one.engine.has_taken(one.person, one.id, message.0).unwrap());
            assert!(one.book.words.is_empty());
            let held = one
                .book
                .outbox
                .iter()
                .any(|(_, r)| *r == Report::Held { order });
            assert!(held, "{:?}", one.book.outbox);
            end(one, folder).await;
        }
    }

    #[tokio::test]
    async fn words_given_after_the_line_was_down_do_not_wait_still() {
        let Some((mut one, folder, _)) = without_account().await else {
            return;
        };
        let (order, message) = (ActionId::new(), MessageId::new());
        let none = VecDeque::new();
        one.order(1, order, say(message), &none).await;
        one.take(In::Cut, &none).await;
        // The account is connected meanwhile, and the server asks again.
        one.accounts(accounts(true), &none).await;
        let hold = held_again(&one);
        one.held(hold).await;
        one.order(1, order, say(message), &none).await;
        assert!(one.waiting.is_empty(), "{:?}", one.waiting);
        end(one, folder).await;
    }

    /// Accounts that come and go, among everything else that moves words, in an order drawn from a seed: also the line
    /// lost, the runner restarted, and the conversation taken to another computer or back. The server is kept as the real
    /// one keeps itself. A word the person was told is held or removed is never the agent's, none is in two places,
    /// and what waits is said or queued as the person was last told. And every word is somewhere: waiting, given and
    /// followed, told to the person, or still to be asked again and carried out.
    #[tokio::test]
    async fn wherever_words_are_what_is_said_of_them_is_true() {
        for seed in 1..=4u64 {
            let Some((mut one, folder, _, mut heard)) = one_heard(&[]).await else {
                return;
            };
            let mut lease = 1;
            one.book.lease = lease;
            one.known = true;
            let hold = held_again(&one);
            one.held(hold).await;
            let none = VecDeque::new();
            one.accounts(accounts(false), &none).await;
            let mut state = seed.wrapping_mul(0x9e37_79b9_7f4a_7c15);
            let mut some = move |below: u64| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state % below
            };
            // As the server keeps them: the orders it still asks for, whose words each order carries, and the messages
            // it told are not the agent's.
            let mut asked: Vec<(ActionId, MessageId, Order)> = Vec::new();
            let mut words: HashMap<ActionId, MessageId> = HashMap::new();
            let mut not_given: Vec<MessageId> = Vec::new();
            // Every word said under the lease with its text, and what the person was told became of some.
            let mut said: Vec<(MessageId, String)> = Vec::new();
            let mut heard_of: HashSet<MessageId> = HashSet::new();
            let mut removed: HashSet<MessageId> = HashSet::new();
            // Of the words removed, those the engine did not have then.
            let mut never_given: HashSet<MessageId> = HashSet::new();
            // The server is behind: what the runner last said has not reached it.
            let mut behind = false;
            let mut there = false;
            for step in 0..60 {
                let moved = match some(11) {
                    0..=2 => {
                        let message = MessageId::new();
                        let text = format!("parola {step}");
                        said.push((message, text.clone()));
                        let what = match some(2) {
                            0 => Order::Say {
                                message,
                                text,
                                files: Vec::new(),
                            },
                            _ => Order::Queue {
                                message,
                                text,
                                files: Vec::new(),
                            },
                        };
                        let order = ActionId(message.0);
                        words.insert(order, message);
                        asked.push((order, message, what.clone()));
                        one.order(lease, order, what, &none).await;
                        false
                    }
                    3 => {
                        there = !there;
                        one.accounts(accounts(there), &none).await;
                        false
                    }
                    // The line drops and comes back, or the whole runner: the server asks again for what is not done.
                    4 | 8 => {
                        if some(2) == 0 {
                            there = !there;
                        }
                        if some(2) == 0 {
                            one.take(In::Cut, &none).await;
                            one.accounts(accounts(there), &none).await;
                        } else {
                            (one, heard) = restarted(one, &folder, there).await;
                        }
                        let mut hold = held_again(&one);
                        hold.lease = lease;
                        one.held(hold).await;
                        for (order, _, what) in asked.clone() {
                            one.order(lease, order, what, &none).await;
                        }
                        false
                    }
                    5 => {
                        let stop = Order::Stop { reported: 0 };
                        not_given.extend(one.waiting.iter().filter_map(of));
                        one.order(lease, ActionId::new(), stop, &none).await;
                        asked.clear();
                        false
                    }
                    // Any word may be taken back, given or not, that the person is not told was read.
                    6 if !said.is_empty() => {
                        let (message, _) = said[some(said.len() as u64) as usize];
                        // Nobody takes back what they are told was read.
                        if heard_of.contains(&message) {
                            continue;
                        }
                        // One the agent took in may have been put to the model: it is not called removed.
                        let taken_in = one
                            .book
                            .words
                            .get(&message)
                            .is_some_and(|w| w.heard || w.lost);
                        let take_back = Order::TakeBack { message };
                        one.order(lease, ActionId::new(), take_back, &none).await;
                        let gone = What::Removed { message };
                        let said_gone = one
                            .book
                            .outbox
                            .iter()
                            .any(|(_, r)| matches!(r, Report::Add { what } if *what == gone));
                        assert!(
                            !(taken_in && said_gone),
                            "seed {seed}, step {step}: removed, and the agent had taken it in"
                        );
                        false
                    }
                    7 if !asked.is_empty() => {
                        let at = some(asked.len() as u64) as usize;
                        let (_, message, what) = &mut asked[at];
                        let message = *message;
                        if let Order::Queue { text, .. } = what {
                            let text = std::mem::take(text);
                            *what = Order::Say {
                                message,
                                text,
                                files: Vec::new(),
                            };
                        }
                        let hurry = Order::SendNow { message };
                        one.order(lease, ActionId::new(), hurry, &none).await;
                        false
                    }
                    // Moved to another computer, or this one removed, and then given the conversation anew.
                    9 if some(3) == 0 => {
                        one.take(In::Lost, &none).await;
                        lease += 1;
                        asked.clear();
                        words.clear();
                        not_given.clear();
                        said.clear();
                        let mut hold = held_again(&one);
                        hold.lease = lease;
                        one.held(hold).await;
                        true
                    }
                    // What the engine tells is heard.
                    _ => {
                        time::sleep(Duration::from_millis(100)).await;
                        false
                    }
                };
                while let Ok(happened) = heard.try_recv() {
                    if happened.conversation == one.id {
                        one.happened(happened.event).await;
                    }
                }
                if moved {
                    continue;
                }
                // A line about to drop takes with it, now and then, what the runner last said.
                behind = !behind && some(2) == 0;
                for (_, report) in &one.book.outbox {
                    let told = match report {
                        Report::Held { order } => words.get(order).copied(),
                        Report::Add {
                            what: What::Removed { message },
                        } => {
                            removed.insert(*message);
                            Some(*message)
                        }
                        Report::Add {
                            what: What::Heard { message },
                        } => {
                            heard_of.insert(*message);
                            None
                        }
                        _ => None,
                    };
                    not_given.extend(told.filter(|message| !not_given.contains(message)));
                    if let Report::Done { order } = report
                        && !behind
                    {
                        asked.retain(|(asked, ..)| asked != order);
                    }
                }
                // What was taken back stays known as taken, so that it is never given again: judged below.
                for message in not_given.iter().filter(|m| !removed.contains(m)) {
                    let has = one.engine.has_taken(one.person, one.id, message.0).unwrap();
                    assert!(
                        !has,
                        "seed {seed}, step {step}: told not the agent's, and it is"
                    );
                }
                let saved = one.engine.saved(one.person, one.id).unwrap();
                for (message, text) in &said {
                    let taken = one.engine.has_taken(one.person, one.id, message.0).unwrap();
                    if removed.contains(message) {
                        let holds = one
                            .engine
                            .holds_words(one.person, one.id, message.0)
                            .unwrap();
                        assert!(
                            !holds && !heard_of.contains(message) && !saved.words.contains(text),
                            "seed {seed}, step {step}: removed, and the agent had it"
                        );
                    }
                    if removed.contains(message) && !taken {
                        never_given.insert(*message);
                    }
                    assert!(
                        !(taken && never_given.contains(message)),
                        "seed {seed}, step {step}: removed before it was given, and given after"
                    );
                    let order = ActionId(message.0);
                    let somewhere = one.waiting.iter().filter_map(of).any(|m| m == *message)
                        || one.book.words.contains_key(message)
                        || not_given.contains(message)
                        || heard_of.contains(message)
                        || asked.iter().any(|(asked, ..)| *asked == order)
                            && !taken
                            && !one.book.done.contains(&order);
                    assert!(somewhere, "seed {seed}, step {step}: {text} is nowhere");
                }
                for (order, waits) in &one.waiting {
                    let Some(message) = of(&(*order, waits.clone())) else {
                        continue;
                    };
                    assert!(
                        !one.book.words.contains_key(&message),
                        "seed {seed}, step {step}: in two places"
                    );
                    assert!(
                        !one.engine.has_taken(one.person, one.id, message.0).unwrap(),
                        "seed {seed}, step {step}: waits and was given"
                    );
                    if let Some((.., told)) = asked.iter().find(|(asked, ..)| asked == order) {
                        assert_eq!(waits, told, "seed {seed}, step {step}: said or queued");
                    }
                }
            }
            end(one, folder).await;
        }
    }

    fn of((_, what): &(ActionId, Order)) -> Option<MessageId> {
        match what {
            Order::Say { message, .. } | Order::Queue { message, .. } => Some(*message),
            _ => None,
        }
    }

    /// A turn ended with nothing from the model, and omp has not written the words yet.
    #[tokio::test]
    async fn words_omp_may_still_write_are_neither_read_nor_held_and_keep_the_job_at_work() {
        let message = MessageId::new();
        let Some((mut one, folder, _)) = one(&[message]).await else {
            return;
        };
        one.book.words.insert(message, taken_in());
        one.engine
            .turn_over_since(one.person, one.id, Duration::ZERO);
        one.look_behind().await;
        assert!(one.book.outbox.is_empty(), "{:?}", one.book.outbox);
        assert!(one.busy() && one.look.is_some());
        omp_saved(&one, &folder, "ciao");
        one.look_behind().await;
        let heard = Report::Add {
            what: What::Heard { message },
        };
        assert_eq!(one.book.outbox.front().map(|(_, r)| r), Some(&heard));
        assert!(!one.busy());
        end(one, folder).await;
    }

    /// A stop before the model's first output: omp writes the words a moment after.
    #[tokio::test]
    async fn words_a_stop_dropped_are_held_only_once_omp_can_write_them_no_more() {
        for written in [true, false] {
            let message = MessageId::new();
            let Some((mut one, folder, _)) = one(&[message]).await else {
                return;
            };
            let word = Word {
                heard: false,
                ..taken_in()
            };
            one.book.words.insert(message, word);
            // The engine has let go of them, as after its stop, and its process is still there.
            one.engine.drop_words_of(one.person, one.id);
            one.engine
                .turn_over_since(one.person, one.id, Duration::ZERO);
            one.settle_words();
            assert!(one.book.outbox.is_empty(), "{:?}", one.book.outbox);
            assert!(one.busy());
            assert!(one.engine.has_taken(one.person, one.id, message.0).unwrap());
            if written {
                omp_saved(&one, &folder, "ciao");
            } else {
                let long = crate::engine::WRITES_WITHIN;
                one.engine.turn_over_since(one.person, one.id, long);
            }
            one.look_behind().await;
            let held = one
                .book
                .outbox
                .iter()
                .any(|(_, r)| matches!(r, Report::Held { .. }));
            assert_eq!(held, !written, "{:?}", one.book.outbox);
            let taken = one.engine.has_taken(one.person, one.id, message.0).unwrap();
            assert_eq!(taken, written);
            end(one, folder).await;
        }
    }

    #[tokio::test]
    async fn words_taken_back_while_not_yet_known_are_removed_and_not_held() {
        let message = MessageId::new();
        let Some((mut one, folder, _)) = one(&[message]).await else {
            return;
        };
        let word = Word {
            heard: false,
            ..taken_in()
        };
        one.book.words.insert(message, word);
        one.engine.drop_words_of(one.person, one.id);
        one.engine
            .turn_over_since(one.person, one.id, Duration::ZERO);
        one.take_back(message).await;
        assert!(one.book.outbox.is_empty(), "{:?}", one.book.outbox);
        let long = crate::engine::WRITES_WITHIN;
        one.engine.turn_over_since(one.person, one.id, long);
        one.settle_words();
        let said: Vec<&Report> = one.book.outbox.iter().map(|(_, report)| report).collect();
        let removed = Report::Add {
            what: What::Removed { message },
        };
        assert_eq!(said, [&removed]);
        end(one, folder).await;
    }

    /// After a stop omp may never say that a helper ended.
    #[tokio::test]
    async fn a_helper_that_never_said_its_end_ends_when_the_engine_is_at_rest() {
        let Some((mut one, folder, _)) = one(&[]).await else {
            return;
        };
        one.book.helpers.insert("a".into(), HelperState::Working);
        assert!(one.busy());
        one.look_behind().await;
        assert!(!one.busy(), "{:?}", one.book.outbox);
        let stopped = one.book.outbox.iter().any(|(_, r)| {
            matches!(
                r,
                Report::Add {
                    what: What::Helper {
                        state: HelperState::Stopped,
                        ..
                    }
                }
            )
        });
        assert!(stopped, "{:?}", one.book.outbox);
        end(one, folder).await;
    }

    async fn end(one: Conversation, folder: PathBuf) {
        one.engine.shutdown().await;
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[tokio::test]
    async fn words_held_can_be_given_to_the_engine_again() {
        let message = MessageId::new();
        let Some((mut one, folder, _)) = one(&[message]).await else {
            return;
        };
        let word = taken_in();
        let order = word.order;
        one.book.words.insert(message, word);
        one.hold_words(message);
        // The order that gave them may come again before the server has heard: it is not carried out twice.
        assert!(one.book.done.contains(&order));
        assert!(!one.engine.has_taken(one.person, one.id, message.0).unwrap());
        end(one, folder).await;
    }

    #[tokio::test]
    async fn what_a_lost_process_took_in_is_not_taken_as_read_by_the_next() {
        let message = MessageId::new();
        let Some((mut one, folder, _)) = one(&[message]).await else {
            return;
        };
        one.book.words.insert(message, taken_in());
        one.broke();
        one.read_by_the_model();
        assert!(one.book.words.contains_key(&message));
        // The lost process may have asked the model with it: taking it back does not call it removed.
        one.take_back(message).await;
        assert!(one.book.words.contains_key(&message));
        end(one, folder).await;
    }

    #[tokio::test]
    async fn a_conversation_whose_data_is_lost_waits_for_room_on_the_line_to_say_so() {
        let Some((mut one, folder, out)) = one(&[]).await else {
            return;
        };
        let (line, mut leaving) = mpsc::channel(1);
        out.set(Some(line));
        let hold = Hold {
            conversation: one.id,
            lease: 1,
            reported: 7,
            agent: AgentId::new(),
            folder: None,
            shared: false,
            permissions: Default::default(),
            stop: None,
            models: None,
        };
        // Something else fills the line.
        assert!(out.send(FromRunner::Stale {
            conversation: ConversationId::new(),
            lease: 1,
        }));
        let heard = async {
            time::sleep(Duration::from_millis(100)).await;
            let first = leaving.recv().await;
            let second = time::timeout(Duration::from_secs(2), leaving.recv()).await;
            (first, second)
        };
        let ((), (_, second)) = tokio::join!(one.held(hold), heard);
        assert!(
            matches!(second, Ok(Some(FromRunner::Stale { conversation, .. })) if conversation == one.id),
            "{second:?}"
        );
        end(one, folder).await;
    }

    /// Pieces and reports that cannot leave, for a full line or a full disk, are tried again a while later: a time
    /// already past would have the conversation's task run round and round on a core.
    #[tokio::test]
    async fn what_cannot_leave_is_looked_at_again_later_not_at_once() {
        // The engine needs omp, as the tests of the whole path do.
        let Some(omp) = std::env::var_os("VERA_OMP") else {
            return;
        };
        let folder = std::env::temp_dir().join(format!("vera-link-{}", Uuid::new_v4()));
        let config = crate::Config {
            omp: omp.into(),
            data: folder.clone(),
            idle: Duration::from_secs(1),
            walls: crate::Walls::Off,
        };
        let (engine, _heard) = Engine::start_held(config).await.unwrap();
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
        // A line that takes nothing.
        let mut one = Conversation::new(
            engine.clone(),
            AccountId::new(),
            ConversationId::new(),
            job,
            anywhere(),
            folder.clone(),
            Out::default(),
            nowhere(),
            mpsc::unbounded_channel().0.downgrade(),
        );
        one.hold = Some(Hold {
            conversation: ConversationId::new(),
            lease: 1,
            reported: 0,
            agent: AgentId::new(),
            folder: None,
            shared: false,
            permissions: Default::default(),
            stop: None,
            models: None,
        });
        one.book.report(Report::Broke);
        one.book.open = Some(MessageId::new());
        one.text.so_far = "ciao".into();
        one.gathered = Instant::now() - PIECES_EVERY * 2;
        one.pump();
        assert!(one.gathering() && one.gathered + PIECES_EVERY > Instant::now());
        engine.shutdown().await;
        std::fs::remove_dir_all(folder).unwrap();
    }

    fn running(wakes: bool) -> vera_protocol::Running {
        vera_protocol::Running {
            id: "a".into(),
            kind: "bash".into(),
            label: "pnpm dev".into(),
            since: 0,
            wakes,
        }
    }

    #[tokio::test]
    async fn a_server_left_running_lets_the_token_go() {
        let Some((mut one, folder, _)) = one(&[]).await else {
            return;
        };
        one.book.behind.push(running(false));
        assert!(!one.busy());
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[tokio::test]
    async fn a_job_that_ends_behind_is_something_to_do_until_the_engine_is_at_rest() {
        // The engine still has words to answer, as when the job's end has reached it and its turn has not begun.
        for at_work in [true, false] {
            let given: Vec<MessageId> = at_work.then(MessageId::new).into_iter().collect();
            let Some((mut one, folder, _)) = one(&given).await else {
                return;
            };
            one.book.behind.push(running(true));
            // The look finds it gone.
            one.behind(Vec::new());
            assert!(one.busy(), "before the engine was asked");
            one.look_behind().await;
            assert_eq!(one.busy(), at_work);
            assert_eq!(one.look.is_some(), at_work);
            std::fs::remove_dir_all(folder).unwrap();
        }
    }

    /// The server keeps a job's token while this holds, so everything that can have a model asked makes it so, from
    /// before the model is asked.
    #[tokio::test]
    async fn whatever_can_start_a_turn_is_something_to_do() {
        // The engine needs omp, as the tests of the whole path do.
        let Some(omp) = std::env::var_os("VERA_OMP") else {
            return;
        };
        let folder = std::env::temp_dir().join(format!("vera-link-{}", Uuid::new_v4()));
        let config = crate::Config {
            omp: omp.into(),
            data: folder.clone(),
            idle: Duration::from_secs(1),
            walls: crate::Walls::Off,
        };
        let (engine, _heard) = Engine::start_held(config).await.unwrap();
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
        let new = || {
            Conversation::new(
                engine.clone(),
                AccountId::new(),
                ConversationId::new(),
                job.clone(),
                anywhere(),
                folder.clone(),
                Out::default(),
                nowhere(),
                mpsc::unbounded_channel().0.downgrade(),
            )
        };
        assert!(!new().busy());
        type Start = fn(&mut Conversation);
        let starts: [(&str, Start); 8] = [
            ("words given and not read, with the model silent", |c| {
                let word = Word {
                    order: ActionId::new(),
                    lost: false,
                    removing: false,
                    text: "ciao".into(),
                    before: 0,
                    given: true,
                    heard: false,
                };
                c.book.words.insert(MessageId::new(), word);
            }),
            ("words waiting for an account", |c| {
                let words = Order::Say {
                    message: MessageId::new(),
                    text: "ciao".into(),
                    files: Vec::new(),
                };
                c.waiting.push((ActionId::new(), words));
            }),
            ("a turn under way", |c| c.progress.working = true),
            ("a turn cut short", |c| c.left = true),
            ("a helper", |c| {
                c.book.helpers.insert("a".into(), HelperState::Working);
            }),
            ("something behind that wakes it", |c| {
                c.book.behind.push(vera_protocol::Running {
                    id: "a".into(),
                    kind: "bash".into(),
                    label: "cargo test".into(),
                    since: 0,
                    wakes: true,
                });
            }),
            ("a turn over and not looked behind", |c| c.unlooked = true),
            ("a request waiting for its person", |c| {
                c.book.requests.push(Asking {
                    request: RequestId::new(),
                    question: false,
                    print: String::new(),
                    tool: None,
                    live: None,
                    verdict: None,
                    proposal: None,
                });
            }),
        ];
        for (name, start) in starts {
            let mut one = new();
            start(&mut one);
            assert!(one.busy(), "{name}");
        }
        engine.shutdown().await;
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn what_would_hide_or_reorder_text_is_written_out() {
        for (class, c, written) in [
            ("bidirectional override", '\u{202e}', r"\u202e"),
            ("bidirectional isolate", '\u{2067}', r"\u2067"),
            ("bidirectional mark", '\u{200f}', r"\u200f"),
            ("zero width space", '\u{200b}', r"\u200b"),
            ("zero width, no break", '\u{feff}', r"\ufeff"),
            ("joiner between letters", '\u{200d}', r"\u200d"),
            ("delete", '\u{7f}', r"\u007f"),
            ("C1", '\u{9b}', r"\u009b"),
            ("carriage return", '\r', r"\u000d"),
            ("other format", '\u{ad}', r"\u00ad"),
            ("tag block", '\u{e0041}', r"\udb40\udc41"),
        ] {
            assert_eq!(
                visible(&format!("rm {c}x")),
                format!("rm {written}x"),
                "{class}"
            );
        }
        // In JSON it still says the same.
        let json = serde_json::to_string("a\u{202e}\u{e0041}b").unwrap();
        let read: String = serde_json::from_str(&visible(&json)).unwrap();
        assert_eq!(read, "a\u{202e}\u{e0041}b");
    }

    #[test]
    fn arabic_and_an_emoji_of_several_still_read_well() {
        let text =
            "مرحبا بكم في المكتب\n\t👨\u{200d}👩\u{200d}👧 🏳\u{fe0f}\u{200d}🌈 👩🏽\u{200d}💻 perché";
        assert_eq!(visible(text), text);
    }

    #[test]
    fn a_long_text_keeps_its_start_and_its_end_within_the_limit() {
        let text = format!("start {} end", "è".repeat(5000));
        let (short, more) = shortened(&text, LONGEST_SHORT);
        assert!(more && short.len() <= LONGEST_SHORT);
        assert!(short.starts_with("start ") && short.ends_with(" end"));
        assert_eq!(shortened("breve", LONGEST_SHORT), ("breve".into(), false));
    }
}
