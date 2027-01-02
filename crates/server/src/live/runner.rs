//! One computer's connection, `GET /runner`, with the token of the computer. One thing at a time: what it reports is
//! applied in the order it says it, and what it is asked leaves as soon as the database says there is something.
//!
//! A removed computer is cut at once, and so is one whose line another connection has taken.

use super::{Shared, shared::Seat};
use crate::accounts::Client;
use crate::{
    App,
    computers::bounded,
    models::{Models, Plan, Wanted},
};
use axum::{
    extract::{
        State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket, close_code},
    },
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use futures_util::StreamExt;
use std::{
    collections::{HashMap, HashSet},
    net::IpAddr,
    sync::Arc,
    time::Duration,
};
use tokio::{
    sync::broadcast,
    time::{self, Instant, MissedTickBehavior},
};
use uuid::Uuid;
use vera_database::{
    Database, Error, Looked, Note, Opens, ProviderAccount, Runner, Taken, TokenId,
};
use vera_protocol::{
    ActionId, AgentId, ConversationId, Ending, ModelChoice, ModelPick, Notice, Refusal, Update,
    VERSION, What,
    runner::{self, FromRunner, Hold, Report, ToRunner},
};

/// The longest thing a runner may send.
const LARGEST: usize = 4 * 1024 * 1024;
const HELLO_WITHIN: Duration = Duration::from_secs(10);
/// How long a runner may take to receive one message.
const PATIENCE: Duration = Duration::from_secs(30);
/// The longest between two looks at what the jobs of a computer run on.
const LOOK_AT_JOBS: Duration = Duration::from_secs(10);
/// How often the computer is noted to be there.
const SEEN_EVERY: Duration = Duration::from_secs(5);
/// A runner that sent nothing for this long is gone: it pings more often than this.
const SILENCE: Duration = Duration::from_secs(20);
/// A computer not noted for this long is off: whoever served it is gone.
const LOST_AFTER: Duration = Duration::from_secs(20);
/// What a line of a computer is closed with when another takes its place.
const TAKEN: &str = "this computer was removed, or connected again";
/// The wait before the database is asked again when it had no room.
const BUSY_AGAIN: Duration = Duration::from_millis(200);

/// Turns off, now and then, the computers whose line nobody serves any more, and forgets where a device got in from
/// once its wait is over.
pub async fn watch_computers(db: Database) {
    let mut every = time::interval(SEEN_EVERY);
    every.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        every.tick().await;
        if let Err(error) = db.lose_computers(LOST_AFTER).await {
            tracing::warn!("computers that are gone could not be turned off: {error}");
        }
        if let Err(error) = db.forget_looks().await {
            tracing::warn!("what was shown of files could not be forgotten: {error}");
        }
        if let Err(error) = db.forget_origins().await {
            tracing::warn!("where devices got in from could not be forgotten: {error}");
        }
    }
}

pub async fn connect(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    // Listen first and look after: the removal of this computer cannot fall between the two.
    let notes = app.hub.subscribe().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok()?.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let runner = app.db.runner(token).await.map_err(|error| {
        tracing::error!("a computer could not be checked: {error}");
        StatusCode::SERVICE_UNAVAILABLE
    })?;
    let runner = runner.ok_or(StatusCode::UNAUTHORIZED)?;
    Ok(upgrade
        .max_message_size(LARGEST)
        .max_frame_size(LARGEST)
        .on_upgrade(move |socket| {
            serve(
                socket,
                app.db,
                app.models,
                (runner, client.address),
                notes,
                app.shared,
                app.update,
            )
        }))
}

/// Why the connection ends.
enum End {
    Left,
    Close(u16, &'static str),
    Failed(Error),
}

impl From<Error> for End {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

const AGAIN: End = End::Close(close_code::RESTART, "connect again");

struct Link {
    socket: WebSocket,
    db: Database,
    runner: Runner,
    seat: Seat,
    /// Tells this connection from another of the same computer.
    line: Uuid,
    /// Orders given on this connection, which are not given again on it.
    sent: HashSet<(ConversationId, ActionId)>,
    /// The model accounts people connect here, when the server has any.
    models: Option<Arc<Models>>,
    /// What each conversation the computer holds was given to run on.
    jobs: HashMap<ConversationId, Job>,
    /// Whether the computer has something to do for a conversation, as it last said under a lease.
    said: HashMap<ConversationId, (i64, bool)>,
    /// The runner this server wants its computers to have.
    update: Option<Arc<Update>>,
    /// The address the connection comes from.
    seen_at: IpAddr,
}

/// What one look at the jobs reads once, however many they are.
struct Look {
    accounts: Vec<ProviderAccount>,
    /// The person's own choice of models, under no agent, and those of the agents that have one.
    choices: Vec<(Option<AgentId>, ModelChoice)>,
    /// Their chains may go on with what is paid by use when their plans cannot.
    paid_goes_on: bool,
    looked: HashMap<ConversationId, Looked>,
    /// The tokens of jobs that are still good.
    tokens: HashSet<TokenId>,
}

/// What a conversation was given to run on, on this connection.
#[derive(Clone)]
struct Job {
    lease: i64,
    given: runner::Models,
    /// The token's id, and when it ends if it is not kept going.
    token: Option<(TokenId, Instant)>,
    opens: Opens,
    /// What the conversation's own turns had first.
    first: Option<ModelPick>,
    /// What the conversation was last told, and after which turn.
    told: Option<(i64, Notice)>,
}

async fn serve(
    socket: WebSocket,
    db: Database,
    models: Option<Arc<Models>>,
    // The computer, and the address it connects from.
    (runner, seen_at): (Runner, IpAddr),
    notes: broadcast::Receiver<Note>,
    shared: Arc<Shared>,
    update: Option<Arc<Update>>,
) {
    let Some(seat) = shared.line(runner.account, runner.computer, (close_code::POLICY, TAKEN))
    else {
        // No room in this process: the runner tries again.
        return;
    };
    // Without accounts nothing listens, and the channel stays closed.
    let mut lists = models
        .as_ref()
        .map_or_else(|| broadcast::channel(1).1, |m| m.lists.listen());
    let mut link = Link {
        socket,
        db,
        runner,
        seat,
        line: Uuid::new_v4(),
        sent: HashSet::new(),
        models,
        jobs: HashMap::new(),
        said: HashMap::new(),
        update,
        seen_at,
    };
    let Err(end) = link.run(notes, &mut lists).await;
    let (code, reason) = match end {
        End::Left => (None, ""),
        End::Close(code, reason) => (Some(code), reason),
        End::Failed(error) => {
            tracing::error!("the connection of a computer failed: {error}");
            (Some(close_code::ERROR), "connect again")
        }
    };
    if let Err(error) = link.db.disconnected(link.runner, link.line).await {
        // It is found silent and turned off later.
        tracing::warn!("a computer could not be turned off: {error}");
    }
    if let Some(code) = code {
        let last = Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        }));
        let _ = time::timeout(Duration::from_secs(5), link.socket.send(last)).await;
    }
}

/// Does work on the database as one of the turns of the account, again while there is no room for it.
macro_rules! turn {
    ($link:expr, $work:expr) => {{
        loop {
            let done = {
                let _turn = $link
                    .seat
                    .account
                    .turns
                    .acquire()
                    .await
                    .expect("it is never closed");
                $work.await
            };
            match done {
                Err(Error::Busy) => time::sleep(BUSY_AGAIN).await,
                done => break done,
            }
        }
    }};
}

impl Link {
    async fn run(
        &mut self,
        mut notes: broadcast::Receiver<Note>,
        lists: &mut broadcast::Receiver<()>,
    ) -> Result<std::convert::Infallible, End> {
        let first = time::timeout(HELLO_WITHIN, self.next()).await;
        let missing = match first.map_err(|_| End::Left)??.map(|(said, _)| said) {
            Some(FromRunner::Hello { protocol, missing }) if protocol >= VERSION => missing,
            Some(FromRunner::Hello { .. }) => {
                let why = Refusal::Outdated;
                let update = self.update.as_deref().cloned();
                self.send(&ToRunner::Refused { why, update }).await?;
                return Err(End::Close(close_code::POLICY, "update the runner"));
            }
            _ => return Err(End::Close(close_code::POLICY, "hello comes first")),
        };
        if !self
            .db
            .connected(self.runner, self.line, missing.as_ref())
            .await?
        {
            return Err(End::Close(close_code::POLICY, "this computer was removed"));
        }
        let mut holds = turn!(self, self.db.holds(self.runner))?;
        self.equip(&mut holds).await?;
        let welcome = ToRunner::Welcome {
            computer: self.runner.computer,
            account: self.runner.account,
            holds,
            update: self.update.as_deref().cloned(),
            seen_at: Some(self.seen_at),
        };
        self.send(&welcome).await?;
        self.unshare().await?;
        // Before any order: nothing is decided without them. The computer keeps none while it is away, so with none
        // given there is nothing to say.
        let rules = turn!(self, self.db.rules_of(self.runner))?;
        if !rules.is_empty() {
            self.send(&ToRunner::Rules { rules }).await?;
        }
        self.give_orders().await?;
        let mut seen = time::interval(SEEN_EVERY);
        seen.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut heard = Instant::now();
        // Often enough to keep every token going, and to notice an account connected or lost.
        let often = self.models.as_ref().map_or(SEEN_EVERY, |m| {
            (m.job_lasts / 4).clamp(Duration::from_millis(500), LOOK_AT_JOBS)
        });
        let mut jobs = time::interval(often);
        jobs.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut closing = self.seat.closing.subscribe();
        loop {
            tokio::select! {
                frame = self.socket.next() => {
                    heard = Instant::now();
                    if let Some((said, bytes)) = read(frame)? {
                        time::sleep(self.seat.account.heard(Instant::now(), bytes)).await;
                        self.take(said).await?;
                    }
                }
                why = async { closing.wait_for(Option::is_some).await.ok().and_then(|why| *why) } => {
                    let (code, reason) = why.ok_or(End::Left)?;
                    return Err(End::Close(code, reason));
                }
                note = notes.recv() => self.hear(note.map_err(|_| AGAIN)?).await?,
                _ = seen.tick() => {
                    if heard.elapsed() > SILENCE {
                        return Err(End::Left);
                    }
                    self.still_mine().await?;
                }
                _ = jobs.tick(), if self.models.is_some() => {
                    if let Some(models) = &self.models {
                        models.lists.again();
                    }
                    self.keep_jobs().await?;
                }
                // One behind has missed that lists came, which one look takes all in.
                came = lists.recv(), if self.models.is_some() => {
                    if !matches!(came, Err(broadcast::error::RecvError::Closed)) {
                        self.keep_jobs().await?;
                    }
                }
            }
        }
    }

    async fn still_mine(&mut self) -> Result<(), End> {
        if !self.db.seen(self.runner, self.line).await? {
            return Err(End::Close(close_code::POLICY, TAKEN));
        }
        Ok(())
    }

    async fn hear(&mut self, note: Note) -> Result<(), End> {
        let mine = self.runner.computer;
        match note {
            Note::Command { computer, .. } if computer == mine => {
                // Words go with their token and accounts, not a while after.
                self.keep_jobs().await?;
                self.give_orders().await
            }
            Note::Look {
                computer,
                conversation,
            } if computer == mine => {
                for (lease, path, whole, unsaved) in
                    turn!(self, self.db.diffs_wanted(self.runner, conversation))?
                {
                    let look = ToRunner::Look {
                        conversation,
                        lease,
                        path,
                        whole,
                        unsaved,
                    };
                    self.send(&look).await?;
                }
                Ok(())
            }
            Note::Given {
                to, conversation, ..
            } if to == mine => {
                self.sent.retain(|(of, _)| *of != conversation);
                let holds = turn!(self, self.db.held(self.runner, Some(conversation)))?;
                let mut holds = holds;
                // Taken back from it meanwhile, or moved: what it had goes with its lease.
                self.jobs.remove(&conversation);
                self.equip(&mut holds).await?;
                for hold in holds {
                    self.send(&ToRunner::Give { hold }).await?;
                }
                self.give_orders().await
            }
            Note::Given {
                from, conversation, ..
            } if from == mine => self.send(&ToRunner::Lost { conversation }).await,
            Note::Computer { computer, .. } if computer == mine => {
                self.still_mine().await?;
                self.unshare().await
            }
            Note::Mode {
                computer,
                conversation,
            } if computer == mine => self.permit(Some(conversation)).await,
            Note::Models { account } if account == self.runner.account => self.keep_jobs().await,
            Note::Rules { computer } if computer == mine => self.rules().await,
            Note::Folder {
                computer,
                conversation,
            } if computer == mine => {
                for hold in turn!(self, self.db.held(self.runner, Some(conversation)))? {
                    let news = ToRunner::Folder {
                        conversation,
                        lease: hold.lease,
                        folder: hold.folder,
                    };
                    self.send(&news).await?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    /// Tells the computer every rule that holds on it now.
    async fn rules(&mut self) -> Result<(), End> {
        let rules = turn!(self, self.db.rules_of(self.runner))?;
        self.send(&ToRunner::Rules { rules }).await
    }

    /// Says the mode of one conversation, or of all, as it is now: it holds from the next call.
    async fn permit(&mut self, conversation: Option<ConversationId>) -> Result<(), End> {
        let holds = turn!(self, self.db.held(self.runner, conversation))?;
        for hold in holds {
            let news = ToRunner::Permissions {
                conversation: hold.conversation,
                lease: hold.lease,
                permissions: hold.permissions,
            };
            self.send(&news).await?;
        }
        Ok(())
    }

    /// Puts on each hold the accounts its job runs on, with a token of its own when something is to be said.
    async fn equip(&mut self, holds: &mut [Hold]) -> Result<(), End> {
        let Some(models) = self.models.clone() else {
            return Ok(());
        };
        let given = self.look(&models, holds).await?;
        for (hold, given) in holds.iter_mut().zip(given) {
            hold.models = Some(given);
        }
        Ok(())
    }

    /// Keeps the token of every conversation that has something to say, takes back the others, and says what changed.
    async fn keep_jobs(&mut self) -> Result<(), End> {
        let Some(models) = self.models.clone() else {
            return Ok(());
        };
        let holds = turn!(self, self.db.held(self.runner, None))?;
        let held: HashSet<ConversationId> = holds.iter().map(|hold| hold.conversation).collect();
        self.jobs
            .retain(|conversation, _| held.contains(conversation));
        self.said
            .retain(|conversation, _| held.contains(conversation));
        let before: Vec<Option<runner::Models>> = holds
            .iter()
            .map(|hold| {
                self.jobs
                    .get(&hold.conversation)
                    .map(|job| job.given.clone())
            })
            .collect();
        let now = self.look(&models, &holds).await?;
        for ((hold, before), now) in holds.into_iter().zip(before).zip(now) {
            if before.as_ref() != Some(&now) {
                let news = ToRunner::Models {
                    conversation: hold.conversation,
                    lease: hold.lease,
                    models: now,
                };
                self.send(&news).await?;
            }
        }
        Ok(())
    }

    /// What the job of each of these conversations runs on now, its token given or kept going, and what its person is
    /// to know. What it reads and writes at once does not grow with them; only a token newly given or something newly
    /// told costs of its own. It never waits for a provider.
    async fn look(
        &mut self,
        models: &Arc<Models>,
        holds: &[Hold],
    ) -> Result<Vec<runner::Models>, End> {
        let (person, computer) = (self.runner.account, self.runner.computer);
        let look = Look {
            accounts: turn!(self, self.db.provider_accounts(person))?,
            choices: turn!(self, self.db.model_choices(person))?,
            paid_goes_on: turn!(self, self.db.paid_goes_on(person))?,
            looked: turn!(self, self.db.looked(self.runner))?,
            tokens: turn!(self, self.db.job_tokens(person, computer))?,
        };
        let mut keep = Vec::new();
        // Only what is known to have nothing to do, or no account to do it with, loses its tokens: until the computer
        // says, those of an earlier connection run out by themselves.
        let mut back = Vec::new();
        let mut given = Vec::with_capacity(holds.len());
        for hold in holds {
            given.push(self.job(models, &look, hold, &mut keep, &mut back).await?);
        }
        if !keep.is_empty() {
            turn!(
                self,
                self.db.keep_job_tokens(person, &keep, models.job_lasts)
            )?;
        }
        let all: Vec<ConversationId> = self.jobs.keys().copied().collect();
        turn!(self, self.db.drop_job_tokens(person, computer, &all, &back))?;
        Ok(given)
    }

    /// Whether there is something to do for a conversation: asked and not done, or as the computer says. Nothing when
    /// it has not said.
    fn activity(&self, look: &Look, conversation: &ConversationId, lease: i64) -> Option<bool> {
        let asked = look.looked.get(conversation);
        // One that waits for its plan is looked at until it goes on.
        if asked.is_some_and(|l| l.ordered || l.waits.is_some()) {
            return Some(true);
        }
        self.said
            .get(conversation)
            .filter(|(said, _)| *said == lease)
            .map(|(_, busy)| *busy)
    }

    async fn job(
        &mut self,
        models: &Arc<Models>,
        look: &Look,
        hold: &Hold,
        keep: &mut Vec<(TokenId, Opens)>,
        back: &mut Vec<ConversationId>,
    ) -> Result<runner::Models, End> {
        let (person, computer, conversation) =
            (self.runner.account, self.runner.computer, hold.conversation);
        let before = self
            .jobs
            .get(&conversation)
            .filter(|job| job.lease == hold.lease)
            .cloned();
        let mut job = Job {
            lease: hold.lease,
            given: runner::Models {
                token: None,
                providers: Vec::new(),
                chains: runner::Chains::default(),
            },
            token: None,
            opens: Opens::default(),
            first: None,
            told: before.as_ref().and_then(|job| job.told.clone()),
        };
        // Nothing to do, no token; and what it had, unrenewed, while the computer has not said.
        let activity = self.activity(look, &conversation, hold.lease);
        let (Some(true), Some(looked)) = (activity, look.looked.get(&conversation)) else {
            match (activity, before) {
                (Some(false), _) => back.push(conversation),
                (None, Some(before)) => job = before,
                _ => {}
            }
            let given = job.given.clone();
            self.jobs.insert(conversation, job);
            return Ok(given);
        };
        let of = |agent| {
            look.choices
                .iter()
                .find(|(whose, _)| *whose == agent)
                .map(|(_, choice)| choice)
        };
        let default = ModelChoice::default();
        let choice = of(Some(looked.agent))
            .or_else(|| of(None))
            .unwrap_or(&default);
        let wanted = Wanted {
            choice,
            paid_goes_on: look.paid_goes_on || looked.paid,
            chat: looked.chat,
            before: before.as_ref().and_then(|job| job.first.as_ref()),
        };
        let mut plan = models.plan(&self.db, person, &look.accounts, &wanted);
        // A team's words spend nobody's own plan until they have said yes.
        if let Some(space) = looked.asks
            && !plan.providers.is_empty()
        {
            plan = Plan {
                notice: Some(Notice::AskPlan { space }),
                ..Plan::default()
            };
        }
        // Still good, or gone for whatever reason.
        let alive = before.as_ref().and_then(|job| {
            let (id, until) = job.token.filter(|(id, _)| look.tokens.contains(id))?;
            Some((job.given.token.clone()?, id, until))
        });
        // The plan restarts, or another model can answer: by a choice of the person, or a new account.
        // The account it waits on is free again at its stated hour alone: only at the job's own, which is no sooner.
        if let Some(due) = looked.waits
            && !plan.pending
            && (due || plan.free.iter().any(|id| Some(*id) != looked.limit_of))
        {
            turn!(self, self.db.resume(person, conversation))?;
        }
        if plan.pending || plan.unlisted {
            // What it had holds until the list comes: no new token, and none taken away.
            if let (Some((token, id, until)), Some(mut before)) = (alive, before) {
                // Except what money is no longer to be spent on.
                let spared = &plan.spared;
                before.opens.accounts.retain(|a| !spared.contains(a));
                keep.push((id, before.opens.clone()));
                job = Job {
                    told: job.told,
                    ..before
                };
                job.given.token = Some(token);
                job.token = Some((id, until));
            }
        } else {
            let opens = Opens {
                accounts: plan.accounts.clone(),
                own: plan.own.clone(),
            };
            let now = Instant::now();
            let lasts = models.job_lasts;
            if !plan.providers.is_empty() {
                let given = match alive {
                    Some((token, id, until)) => {
                        // Half its time gone, or other accounts to name.
                        let stale = until < now + lasts / 2
                            || before.as_ref().is_some_and(|job| job.opens != opens);
                        if stale {
                            keep.push((id, opens.clone()));
                        }
                        Some((token, (id, if stale { now + lasts } else { until })))
                    }
                    None => turn!(
                        self,
                        self.db.give_job_token(
                            person,
                            computer,
                            conversation,
                            hold.lease,
                            &opens,
                            lasts
                        )
                    )?
                    .map(|(id, token)| (token.expose().to_owned(), (id, now + lasts))),
                };
                match given {
                    Some((token, held)) => {
                        job.given.token = Some(token);
                        job.token = Some(held);
                    }
                    // The right went since this look read it: words wait, and the next look says why.
                    None => {
                        plan.providers.clear();
                        plan.chains = runner::Chains::default();
                    }
                }
            }
            if job.token.is_none() {
                back.push(conversation);
            }
            job.given.providers = plan.providers;
            job.given.chains = plan.chains;
            job.opens = opens;
            job.first = plan.first;
        }
        if let Some(notice) = plan.notice {
            let telling = Some((looked.turned, notice));
            if job.told != telling {
                if let Some((_, notice)) = &telling {
                    turn!(
                        self,
                        self.db.notice_once(person, conversation, notice.clone())
                    )?;
                }
                job.told = telling;
            }
        }
        let given = job.given.clone();
        self.jobs.insert(conversation, job);
        Ok(given)
    }

    /// A report as the conversation keeps it: a computer says which model passed to which as omp names them.
    async fn worded(&mut self, report: Report) -> Result<Report, End> {
        let (
            Report::Add {
                what:
                    What::Notice {
                        notice: Notice::FellBack { from, to, why, .. },
                    },
            },
            Some(models),
        ) = (&report, &self.models)
        else {
            return Ok(report);
        };
        let accounts = turn!(self, self.db.provider_accounts(self.runner.account))?;
        let notice = models.fell_back(&accounts, from, to, *why);
        Ok(Report::Add {
            what: What::Notice { notice },
        })
    }

    /// Tells the computer the folders its person took back that it still shares.
    async fn unshare(&mut self) -> Result<(), End> {
        let folders = turn!(self, self.db.unshared(self.runner))?;
        if !folders.is_empty() {
            self.send(&ToRunner::Unshare { folders }).await?;
        }
        Ok(())
    }

    async fn give_orders(&mut self) -> Result<(), End> {
        loop {
            let sent = &self.sent;
            let skip = |conversation, order| sent.contains(&(conversation, order));
            let orders = turn!(self, self.db.orders(self.runner, &skip))?;
            if orders.is_empty() {
                return Ok(());
            }
            for (conversation, lease, order, folder, what) in orders {
                self.sent.insert((conversation, order));
                let order = ToRunner::Order {
                    conversation,
                    lease,
                    order,
                    what,
                    folder,
                };
                self.send(&order).await?;
            }
        }
    }

    async fn take(&mut self, said: FromRunner) -> Result<(), End> {
        match said {
            FromRunner::Hello { .. } => Err(End::Close(close_code::POLICY, "hello comes once")),
            FromRunner::Busy {
                conversation,
                lease,
                busy,
            } => {
                // Only of what it holds, so that it cannot fill the memory of this connection.
                let held = self
                    .jobs
                    .get(&conversation)
                    .is_some_and(|j| j.lease == lease);
                if held && self.said.insert(conversation, (lease, busy)) != Some((lease, busy)) {
                    self.keep_jobs().await?;
                }
                Ok(())
            }
            FromRunner::Machine { machine } => {
                let machine = bounded(machine);
                turn!(self, self.db.described(self.runner, &machine))?;
                Ok(())
            }
            FromRunner::Looked {
                conversation,
                lease,
                path,
                whole,
                unsaved,
                file,
            } => {
                turn!(
                    self,
                    self.db.show_diff(
                        self.runner,
                        conversation,
                        lease,
                        (&path, whole, unsaved),
                        file.as_deref()
                    )
                )?;
                Ok(())
            }
            FromRunner::Stale {
                conversation,
                lease,
            } => {
                // It is given to the computer again, and the note of that brings the hold.
                turn!(self, self.db.stale(self.runner, conversation, lease))?;
                Ok(())
            }
            FromRunner::Report {
                conversation,
                lease,
                seq,
                report,
            } => {
                let report = self.worded(report).await?;
                let taken = turn!(
                    self,
                    self.db
                        .report(self.runner, conversation, lease, seq, &report)
                )?;
                if let (
                    Taken::Yes,
                    Report::Add {
                        what:
                            What::Turn {
                                ending: Ending::Done,
                                model: Some(model),
                                ..
                            },
                    },
                    Some(models),
                ) = (&taken, &report, &self.models)
                {
                    // The first choice answering again is said once.
                    let accounts = turn!(self, self.db.provider_accounts(self.runner.account))?;
                    if let Some(said) = models.said(&accounts, model) {
                        turn!(
                            self,
                            self.db.back_once(self.runner.account, conversation, &said)
                        )?;
                    }
                }
                if let Taken::Skipped(why) = &taken {
                    tracing::warn!(
                        "a report of a computer about {} was passed over: {why}",
                        conversation.0
                    );
                }
                match taken {
                    Taken::Yes | Taken::Skipped(_) => {
                        let ack = ToRunner::Ack {
                            conversation,
                            lease,
                            seq,
                        };
                        self.send(&ack).await
                    }
                    Taken::NotYours => self.send(&ToRunner::Lost { conversation }).await,
                    // It says again from the one that is missing, on a new connection.
                    Taken::Gap => Err(AGAIN),
                }
            }
            FromRunner::Piece {
                conversation,
                lease,
                piece,
            } => {
                let taken = turn!(
                    self,
                    self.db
                        .runner_piece(self.runner, conversation, lease, &piece)
                )?;
                self.lost_unless(taken, conversation).await
            }
            FromRunner::Progress {
                conversation,
                lease,
                progress,
            } => {
                let taken = turn!(
                    self,
                    self.db
                        .progress(self.runner, conversation, lease, &progress)
                )?;
                self.lost_unless(taken, conversation).await
            }
            FromRunner::Whole {
                conversation,
                lease,
                step,
                part,
                from,
                text,
            } => {
                let upto = turn!(
                    self,
                    self.db
                        .whole(self.runner, conversation, lease, (&step, part), from, &text)
                )?;
                let answer = match upto {
                    Some(upto) => ToRunner::Stored {
                        conversation,
                        step,
                        part,
                        upto,
                    },
                    None => ToRunner::Lost { conversation },
                };
                self.send(&answer).await
            }
        }
    }

    async fn lost_unless(&mut self, taken: Taken, conversation: ConversationId) -> Result<(), End> {
        match taken {
            Taken::NotYours => self.send(&ToRunner::Lost { conversation }).await,
            Taken::Yes | Taken::Skipped(_) | Taken::Gap => Ok(()),
        }
    }

    /// The next message, or nothing for a frame that carries none.
    async fn next(&mut self) -> Result<Option<(FromRunner, usize)>, End> {
        read(self.socket.next().await)
    }

    async fn send(&mut self, message: &ToRunner) -> Result<(), End> {
        let text = serde_json::to_string(message).expect("every message can be written as JSON");
        match time::timeout(PATIENCE, self.socket.send(Message::text(text))).await {
            Ok(Ok(())) => Ok(()),
            _ => Err(End::Left),
        }
    }
}

/// The message of a frame and its length in bytes.
fn read(frame: Option<Result<Message, axum::Error>>) -> Result<Option<(FromRunner, usize)>, End> {
    match frame {
        Some(Ok(Message::Text(text))) => serde_json::from_str(&text)
            .map(|said| Some((said, text.len())))
            .map_err(|_| End::Close(close_code::POLICY, "not a message of the protocol")),
        Some(Ok(Message::Ping(_) | Message::Pong(_))) => Ok(None),
        Some(Ok(Message::Binary(_))) => Err(End::Close(close_code::UNSUPPORTED, "text only")),
        Some(Ok(Message::Close(_)) | Err(_)) | None => Err(End::Left),
    }
}
