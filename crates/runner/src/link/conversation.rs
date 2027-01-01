//! One conversation of the computer, on its own: it does what the server asks, in order, and turns what the engine
//! says into reports. Everything goes through its [`Book`] first.

use super::{
    Out,
    book::{Asking, Book, Names, Verdict, Whole, Word},
};
use crate::{Approval, Engine, Event, Job};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, VecDeque},
    hash::{DefaultHasher, Hash, Hasher},
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::mpsc,
    time::{self, Instant},
};
use uuid::Uuid;
use vera_omp::{Saved, Written};
use vera_protocol::{
    AccountId, ActionId, Ask, Author, Choice, ConversationId, Decision, Doing, Ending, HelperNow,
    HelperState, LONGEST_MESSAGE, MessageId, Paid, Piece, Progress, Query, Reply, RequestId,
    Running, Usage, What,
    runner::{FromRunner, Hold, LONGEST_PART, LONGEST_SHORT, LONGEST_WHOLE, Order, Part, Report},
};

/// Pieces of an answer are gathered for this long, so that a fast model does not flood the phones.
const PIECES_EVERY: Duration = Duration::from_millis(150);
/// Reports on their way and not confirmed.
const IN_FLIGHT: i64 = 64;
/// How often what runs behind is looked at, while something does.
const LOOK_EVERY: Duration = Duration::from_secs(1);
/// The longest call shown, and the longest of the other texts a report carries, in bytes.
const LONGEST_CALL: usize = 16 * 1024;

/// What reaches a conversation.
pub(super) enum In {
    /// The server says that it is this computer's, on a new connection or just now.
    Held(Hold),
    /// It is not any more.
    Lost,
    Order {
        lease: i64,
        order: ActionId,
        what: Order,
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
    books: PathBuf,
    out: Out,
    book: Book,
    /// The book was here already: what omp saved and it does not have is to be reported.
    known: bool,
    /// What the server said of it, on the connection that is there.
    hold: Option<Hold>,
    /// Others write in it, as last said: also while the line is down.
    shared: bool,
    /// What was left to do has been taken up.
    started: bool,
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
}

impl Conversation {
    pub(super) fn new(
        engine: Engine,
        person: AccountId,
        id: ConversationId,
        job: Job,
        books: PathBuf,
        out: Out,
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
            books,
            out,
            book: read.unwrap_or_default(),
            known,
            hold: None,
            shared: false,
            started: false,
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
            In::Held(hold) => self.held(hold).await,
            In::Lost => self.lost().await,
            In::Order { lease, order, what } => self.order(lease, order, what, waiting).await,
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
        }
    }

    async fn held(&mut self, hold: Hold) {
        if hold.lease != self.book.lease {
            // Given anew: nothing of an earlier time is this computer's to say or to do.
            if self.book.lease != 0 {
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
        self.changed = true;
        self.shared = hold.shared;
        self.hold = Some(hold);
        if self.started {
            return;
        }
        self.started = true;
        match self.engine.saved(self.person, self.id) {
            Ok(saved) if self.known => self.reconcile(&saved),
            // Nothing is known of what was passed on: what is there is taken as known, not said twice.
            Ok(saved) => self.learn(&saved),
            Err(error) => tracing::warn!("{}: {error}", self.id.0),
        }
        if let Err(error) = self.engine.take_up_left(self.person, self.id).await {
            tracing::warn!("{}: {error}", self.id.0);
        }
        self.look = Some(Instant::now() + LOOK_EVERY);
    }

    async fn lost(&mut self) {
        if let Err(error) = self.engine.let_go(self.person, self.id).await {
            tracing::warn!("{}: the work could not be ended: {error}", self.id.0);
        }
        self.forget();
        self.hold = None;
        self.changed = true;
    }

    /// Lets go of everything that was to be said or answered under the lease held until now.
    fn forget(&mut self) {
        self.book.outbox.clear();
        self.book.open = None;
        self.book.words.clear();
        self.book.requests.clear();
        self.book.wholes.clear();
        self.book.behind.clear();
        self.book.helpers.clear();
        self.book.inputs.clear();
        self.progress = Progress::default();
        self.look = None;
        self.clear_text();
    }

    fn job(&self) -> Job {
        let mut job = self.job.clone();
        // Others write in it: nothing is changed before its person says yes.
        if self.shared {
            job.approval = Approval::Always;
        }
        job
    }

    fn report(&mut self, report: Report) {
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
        // Not before it is on disk.
        if self.changed {
            return;
        }
        let (conversation, lease) = (hold.conversation, hold.lease);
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
        let due = self.gathered.elapsed() >= PIECES_EVERY;
        if due && self.gathering() {
            self.gathered = Instant::now();
        }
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
                progress: self.progress.clone(),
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
            match what {
                Order::Say { message, text } => {
                    self.words(message, text, false, waiting).await;
                }
                Order::Queue { message, text } => {
                    self.words(message, text, true, waiting).await;
                }
                Order::SendNow { message } => {
                    if let Err(error) = self.engine.hurry(self.person, self.id, message.0).await {
                        self.failed(&error);
                    }
                }
                Order::TakeBack { message } => self.take_back(message).await,
                Order::Stop => self.stop().await,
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
                Order::StopRunning { running } => {
                    if let Err(error) = self.engine.cancel(self.person, self.id, &running).await {
                        self.failed(&error);
                    }
                    self.look = Some(Instant::now() + Duration::from_millis(200));
                }
            }
            self.book.done.insert(order);
        }
        self.report(Report::Done { order });
    }

    fn failed(&mut self, error: &crate::Error) {
        self.add(What::Notice {
            error: true,
            text: shortened(&error.to_string(), LONGEST_SHORT).0,
        });
    }

    async fn words(
        &mut self,
        message: MessageId,
        text: String,
        queued: bool,
        waiting: &VecDeque<In>,
    ) {
        // Taken back before it was given to the agent.
        let taken_back = waiting.iter().any(|later| {
            matches!(later, In::Order { what: Order::TakeBack { message: of }, .. } if *of == message)
        });
        let given = self
            .engine
            .has_taken(self.person, self.id, message.0)
            .unwrap_or(false);
        if taken_back && !given {
            self.book.words.remove(&message);
            self.add(What::Removed { message });
            return;
        }
        if !given && !self.book.words.contains_key(&message) {
            let held = self
                .engine
                .saved(self.person, self.id)
                .map(|saved| saved.words.iter().filter(|w| **w == text).count())
                .unwrap_or_default();
            let ahead = self.book.words.values().filter(|w| w.text == text).count();
            let word = Word {
                text: text.clone(),
                before: held + ahead,
            };
            self.book.words.insert(message, word);
            self.changed = true;
            self.save();
        }
        let job = self.job();
        let delivered = self
            .engine
            .deliver(self.person, self.id, &job, message.0, &text, queued)
            .await;
        if let Err(error) = delivered {
            self.failed(&error);
            self.book.words.remove(&message);
            self.add(What::Unread { message });
        }
    }

    async fn take_back(&mut self, message: MessageId) {
        if !self.book.words.contains_key(&message) {
            return;
        }
        match self.engine.withdraw(self.person, self.id, message.0).await {
            Ok(true) => {
                self.book.words.remove(&message);
                self.add(What::Removed { message });
            }
            // The agent has it: it says so.
            Ok(false) => {}
            Err(error) => self.failed(&error),
        }
    }

    async fn stop(&mut self) {
        let mut returned = match self.engine.stop(self.person, self.id).await {
            Ok(returned) => returned,
            Err(error) => return self.failed(&error),
        };
        let unread: Vec<MessageId> = self
            .book
            .words
            .iter()
            .filter(|(_, word)| {
                let at = returned.iter().position(|text| *text == word.text);
                at.map(|at| returned.swap_remove(at)).is_some()
            })
            .map(|(message, _)| *message)
            .collect();
        for message in unread {
            self.book.words.remove(&message);
            self.add(What::Unread { message });
        }
        self.withdraw_requests();
        if self.progress.working {
            // The turn says it is over, and what it had written by then.
            self.stopping = true;
        } else {
            self.finish(Ending::Stopped);
            self.settle_words();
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
        self.book.requests.remove(at);
        self.save();
        self.give(&live, verdict).await;
    }

    async fn give(&mut self, live: &str, verdict: Verdict) {
        let (engine, person, id, shared) = (&self.engine, self.person, self.id, self.shared);
        let given = match verdict {
            Verdict::Decide(decision) => {
                let decision = match decision {
                    Decision::Allow => vera_omp::Decision::Allow,
                    // omp keeps it for the whole tool: where others write, each call is asked.
                    Decision::AllowForSession if shared => vera_omp::Decision::Allow,
                    Decision::AllowForSession => vera_omp::Decision::AllowForSession,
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
    async fn asked(&mut self, live: String, tool: Option<String>, print: String, ask: Ask) {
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
                    self.give(&live, verdict).await;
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
        if !self.book.begun.insert(step.clone()) {
            return;
        }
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
        if !self.book.ended.insert(step.clone()) {
            return;
        }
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
        // Nothing of a conversation that is not this computer's any more.
        if !self.started {
            return;
        }
        match event {
            Event::Working => self.progress.working = true,
            Event::Heard(text) => {
                let heard = self.book.words.iter().find(|(_, w)| w.text == text);
                if let Some(message) = heard.map(|(message, _)| *message) {
                    self.book.words.remove(&message);
                    self.add(What::Heard { message });
                }
            }
            Event::Text(more) => self.write(&clean(&more)),
            Event::Said(text) => self.said(&text),
            Event::Step(step) => {
                let input = step.input.to_string();
                self.progress.doing = Some(Doing {
                    tool: step.tool.clone(),
                    intent: step.intent.clone(),
                });
                let name = self.book.name(&step.id, hashed(&input));
                self.calls
                    .insert(step.id, (name.clone(), step.tool.clone(), input.clone()));
                self.step(name, step.tool, step.intent, &input);
                self.look = Some(Instant::now() + LOOK_EVERY / 2);
            }
            Event::Stepped { id, ok, output } => {
                self.progress.doing = None;
                let name = match self.calls.remove(&id) {
                    Some((name, ..)) => name,
                    None => self.book.latest(&id),
                };
                self.book.inputs.remove(&name);
                self.stepped(name, ok, &output);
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
                // The title omp gives leaves things out, some without saying: what is allowed is the input.
                let (input, cut) = match &call {
                    Some((_, _, input)) => {
                        let input = visible(input);
                        let (shown, more) = shortened(&input, LONGEST_CALL);
                        (shown, more.then(|| sha256(&input)))
                    }
                    // A call that was never seen: it can only be refused.
                    None => (String::new(), Some(String::new())),
                };
                let ask = Ask::Permission {
                    step: call.map(|(name, ..)| name),
                    call: shortened(&visible(&permission.call), LONGEST_CALL).0,
                    input,
                    for_session: permission.for_session && !self.shared,
                    cut,
                };
                self.asked(permission.id, tool, print, ask).await;
            }
            Event::Question(question) => {
                let questions: Vec<Query> = question.questions.into_iter().map(query).collect();
                let print = serde_json::to_string(&questions).unwrap_or_default();
                let ask = Ask::Question { questions };
                self.asked(question.id, None, print, ask).await;
            }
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
            Event::Notice { error, text } => {
                self.add(What::Notice {
                    error,
                    text: shortened(&clean(&text), LONGEST_SHORT).0,
                });
                // The engine says so when it gives up on words.
                self.settle_words();
            }
            Event::Settled(turn) => {
                let how = match turn.ending {
                    Ending::Stopped => Ending::Stopped,
                    _ => Ending::Failed,
                };
                self.finish(how);
                self.withdraw_requests();
                self.settle_words();
                self.add(What::Turn {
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
                self.look = Some(Instant::now());
            }
            Event::Closed(why) => {
                for asking in &mut self.book.requests {
                    asking.live = None;
                }
                self.calls.clear();
                self.progress = Progress::default();
                // Lost, not closed: what was half written is over, and what omp saved may hold more.
                if why.is_some() {
                    self.stopping = false;
                    match self.engine.saved(self.person, self.id) {
                        Ok(saved) => self.reconcile(&saved),
                        Err(error) => self.failed(&error),
                    }
                }
                self.look = Some(Instant::now() + LOOK_EVERY);
            }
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
        if running != self.book.behind {
            self.book.behind.clone_from(&running);
            self.add(What::Behind { running });
        }
        self.look = (!self.book.behind.is_empty()).then(|| Instant::now() + LOOK_EVERY);
    }

    async fn look_behind(&mut self) {
        self.look = None;
        match self.engine.running(self.person, self.id).await {
            Ok(running) => self.behind(running),
            // A process that is ending says so by itself.
            Err(error) => tracing::debug!("{}: {error}", self.id.0),
        }
    }

    /// Says what became of the words the agent will not say anything about: the work they were in was stopped, or the
    /// engine gave up on them.
    fn settle_words(&mut self) {
        let lost: Vec<MessageId> = self
            .book
            .words
            .keys()
            .filter(|message| {
                // Only once their order is done: until then they may not have reached the engine yet.
                self.book.done.contains(&ActionId(message.0))
                    && matches!(
                        self.engine.holds_words(self.person, self.id, message.0),
                        Ok(false)
                    )
            })
            .copied()
            .collect();
        if lost.is_empty() {
            return;
        }
        let saved = match self.engine.saved(self.person, self.id) {
            Ok(saved) => saved,
            Err(error) => return tracing::warn!("{}: {error}", self.id.0),
        };
        for message in lost {
            let Some(word) = self.book.words.remove(&message) else {
                continue;
            };
            let read = saved.words.iter().filter(|s| **s == word.text).count() > word.before;
            self.add(match read {
                true => What::Heard { message },
                false => What::Unread { message },
            });
        }
    }

    /// Reports what omp saved of the conversation and was not passed on: the process, or the whole runner, was lost
    /// before it could.
    fn reconcile(&mut self, saved: &Saved) {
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
        let mut seen: HashMap<u64, u32> = HashMap::new();
        let mut names = Names::default();
        for written in &saved.history {
            match written {
                Written::Said(text) => {
                    let hash = hashed(text);
                    let times = seen.entry(hash).or_default();
                    *times += 1;
                    if *times > self.book.said.get(&hash).copied().unwrap_or_default() {
                        // The one being written when it was lost, if it was saved whole.
                        self.clear_text();
                        self.said(text);
                    }
                }
                Written::Call { id, tool, input } => {
                    let input = input.to_string();
                    self.step(names.called(id), tool.clone(), None, &input);
                }
                Written::Result { id, ok, output } => {
                    let name = names.of(id);
                    if self.book.begun.contains(&name) {
                        self.stepped(name, *ok, output);
                    }
                }
            }
        }
        if let Some(message) = self.book.open.take() {
            self.report(Report::Cut {
                message,
                how: Ending::Failed,
            });
        }
        self.clear_text();
    }

    /// Takes everything omp saved as passed on.
    fn learn(&mut self, saved: &Saved) {
        let mut names = Names::default();
        for written in &saved.history {
            match written {
                Written::Said(text) => *self.book.said.entry(hashed(text)).or_default() += 1,
                Written::Call { id, .. } => {
                    self.book.begun.insert(names.called(id));
                }
                Written::Result { id, .. } => {
                    self.book.ended.insert(names.of(id));
                }
            }
        }
        self.changed = true;
    }
}

/// The SHA-256 of a text, in hexadecimal, as the database writes it.
fn sha256(text: &str) -> String {
    Sha256::digest(text.as_bytes())
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The same for the same text, in this and in every later run of the program.
fn hashed(text: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    text.hash(&mut hasher);
    hasher.finish()
}

/// The database cannot keep a zero byte.
fn clean(text: &str) -> String {
    text.replace('\0', "")
}

/// What a person is asked to allow, as it is safe to read: a character that would hide text or show it in another
/// order is written `\uXXXX`, which in JSON means the same. The joiner of an emoji stays.
fn visible(text: &str) -> String {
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
fn shortened(text: &str, longest: usize) -> (String, bool) {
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

fn query(asked: vera_omp::Asked) -> Query {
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

#[cfg(test)]
mod tests {
    use super::*;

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
