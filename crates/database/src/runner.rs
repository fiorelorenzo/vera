//! What the server does for a runner: whose computer it is, what it holds, what it is asked, and what it reports.
//!
//! A runner acts as the person of its computer and, in a conversation, as its agent: it has that person's rights
//! there and no more, and less where the agent is limited. It is heard about a conversation only while that
//! conversation is its own, with the lease it was given.

use crate::{
    Database, Error, Result, answers,
    conversations::{append, json, parsed, place, standing},
    requests::LONGEST_ID,
    secret,
};
use sqlx::{Connection, PgConnection, Postgres, Transaction, types::Uuid};
use std::time::Duration;
use vera_domain::access::Action;
use vera_protocol::{
    AccountId, ActionId, AgentId, Author, ComputerId, ConversationId, Ending, How, LONGEST_MESSAGE,
    MessageId, Missing, Piece, Progress, Refusal, RequestId, What,
    runner::{Hold, LONGEST_SHORT, LONGEST_WHOLE, Order, Part, Report},
};

/// Orders given to a runner at once.
const ORDERS: i64 = 200;
/// The longest thing a report may carry besides the words of an answer, written out.
const LONGEST_EVENT: usize = 512 * 1024;
/// What the computers of a conversation may make the server keep in all, in bytes. Months of work are far from it.
pub const MOST_KEPT: i64 = 512 * 1024 * 1024;
/// The same for all the conversations of an account.
pub const MOST_KEPT_BY_ACCOUNT: i64 = 4 * 1024 * 1024 * 1024;
/// What each thing kept counts besides its own bytes, so that many tiny ones are not free.
const EACH: usize = 256;

/// A computer that showed its token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Runner {
    pub computer: ComputerId,
    pub account: AccountId,
}

/// What became of something a runner said about a conversation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Taken {
    Yes,
    /// It could not be applied and is passed over, for the reason given.
    Skipped(String),
    /// Not its conversation, or not any more.
    NotYours,
    /// Something before it never arrived.
    Gap,
}

impl Database {
    /// The computer of this token, unless it was removed.
    pub async fn runner(&self, token: &str) -> Result<Option<Runner>> {
        let found: Option<(Uuid, Uuid)> =
            sqlx::query_as("select id, account_id from computer where token = $1")
                .bind(secret::hash(token).as_slice())
                .fetch_optional(&self.gate)
                .await?;
        Ok(found.map(|(computer, account)| Runner {
            computer: ComputerId(computer),
            account: AccountId(account),
        }))
    }

    /// The computer is on, held by the connection `line`, and lacks `missing` to wall commands in. A connection it
    /// had before is let go.
    pub async fn connected(
        &self,
        runner: Runner,
        line: Uuid,
        missing: Option<&Missing>,
    ) -> Result<bool> {
        let missing = missing
            .map(serde_json::to_string)
            .transpose()
            .ok()
            .flatten();
        let done = sqlx::query(
            "update computer set line = $2, seen_at = now(),
                 since = case when line is null then now() else since end, missing = $3
             where id = $1",
        )
        .bind(runner.computer.0)
        .bind(line)
        .bind(missing)
        .execute(&self.gate)
        .await?;
        Ok(done.rows_affected() == 1)
    }

    /// The connection still lives. False when it does not hold the computer any more: removed, or another one does.
    pub async fn seen(&self, runner: Runner, line: Uuid) -> Result<bool> {
        let done = sqlx::query("update computer set seen_at = now() where id = $1 and line = $2")
            .bind(runner.computer.0)
            .bind(line)
            .execute(&self.gate)
            .await?;
        Ok(done.rows_affected() == 1)
    }

    pub async fn disconnected(&self, runner: Runner, line: Uuid) -> Result<()> {
        sqlx::query("update computer set line = null, since = now() where id = $1 and line = $2")
            .bind(runner.computer.0)
            .bind(line)
            .execute(&self.gate)
            .await?;
        Ok(())
    }

    /// Turns off the computers not heard of for `silent`: whoever served their line was stopped before saying so.
    pub async fn lose_computers(&self, silent: Duration) -> Result<()> {
        sqlx::query(
            "update computer set line = null, since = seen_at
             where line is not null and seen_at < now() - make_interval(secs => $1)",
        )
        .bind(silent.as_secs_f64())
        .execute(&self.gate)
        .await?;
        Ok(())
    }

    /// Every conversation the computer has, after giving it those that waited for one.
    pub async fn holds(&self, runner: Runner) -> Result<Vec<Hold>> {
        let mut tx = self.seen_by(runner.account).await?;
        let waiting: Vec<Uuid> = sqlx::query_scalar(
            "select c.id from conversation c
             where c.author_id = me() and c.agent_id is not null and c.computer_id is null
                 and exists (select from command k where k.conversation_id = c.id and not k.done)
             order by c.id",
        )
        .fetch_all(&mut *tx)
        .await?;
        for conversation in waiting {
            place(&mut tx, ConversationId(conversation)).await?;
        }
        tx.commit().await?;
        self.held(runner, None).await
    }

    /// The hold of one conversation, or of all.
    pub async fn held(
        &self,
        runner: Runner,
        conversation: Option<ConversationId>,
    ) -> Result<Vec<Hold>> {
        let mut tx = self.seen_by(runner.account).await?;
        let rows: Vec<(Uuid, i64, i64, Uuid, bool)> = sqlx::query_as(
            "select c.id, c.lease, c.reported, c.agent_id,
                    c.reach = 'space' and s.kind = 'team'
             from conversation c join space s on s.id = c.space_id
             where c.computer_id = $1 and c.author_id = me() and c.agent_id is not null
                 and not limited(c.agent_id, c.space_id) and ($2::uuid is null or c.id = $2)
             order by c.id",
        )
        .bind(runner.computer.0)
        .bind(conversation.map(|c| c.0))
        .fetch_all(&mut *tx)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, lease, reported, agent, shared)| Hold {
                conversation: ConversationId(id),
                lease,
                reported,
                agent: AgentId(agent),
                shared,
            })
            .collect())
    }

    /// What the computer is asked and has not done, in the order it was asked. Each is marked as sent, so that from
    /// now on it is the computer's to take back.
    pub async fn orders(
        &self,
        runner: Runner,
        skip: &(dyn Fn(ConversationId, ActionId) -> bool + Sync),
    ) -> Result<Vec<(ConversationId, i64, ActionId, Order)>> {
        let mut tx = self.seen_by(runner.account).await?;
        let rows: Vec<(Uuid, Uuid, i64)> = sqlx::query_as(
            "select k.conversation_id, k.id, c.lease
             from command k join conversation c on c.id = k.conversation_id
             where not k.done and c.computer_id = $1 and c.author_id = me()
                 and not limited(c.agent_id, c.space_id)
             order by k.seq",
        )
        .bind(runner.computer.0)
        .fetch_all(&mut *tx)
        .await?;
        let mut orders = Vec::new();
        for (conversation, id, lease) in rows {
            let (conversation, id) = (ConversationId(conversation), ActionId(id));
            if skip(conversation, id) {
                continue;
            }
            // Nothing when it was taken back in the meanwhile.
            let what: Option<Option<String>> = sqlx::query_scalar(
                "update command set sent = true where conversation_id = $1 and id = $2 and not done
                 returning what",
            )
            .bind(conversation.0)
            .bind(id.0)
            .fetch_optional(&mut *tx)
            .await?;
            if let Some(Some(what)) = what {
                orders.push((conversation, lease, id, parsed(&what)?));
                if orders.len() as i64 == ORDERS {
                    break;
                }
            }
        }
        tx.commit().await?;
        Ok(orders)
    }

    /// The conversation held for what its computer says of it, as its agent. Nothing when it is not its own.
    async fn of_runner(
        &self,
        runner: Runner,
        conversation: ConversationId,
        lease: i64,
    ) -> Result<Option<(Transaction<'static, Postgres>, Mine)>> {
        let mut tx = self.seen_by(runner.account).await?;
        let found: Option<(Option<Uuid>, i64, Option<Uuid>)> = sqlx::query_as(
            "select agent_id, reported, writing from conversation
             where id = $1 and computer_id = $2 and lease = $3 and author_id = me() for update",
        )
        .bind(conversation.0)
        .bind(runner.computer.0)
        .bind(lease)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((Some(agent), reported, writing)) = found else {
            return Ok(None);
        };
        sqlx::query("select set_config('app.agent', $1, true)")
            .bind(agent.to_string())
            .execute(&mut *tx)
            .await?;
        // The person lost their right to write here, or the agent is kept out.
        match standing(&mut tx, conversation).await {
            Ok(talk) if talk.may(Action::Write) => {}
            Ok(_) | Err(Error::No(_)) => return Ok(None),
            Err(error) => return Err(error),
        }
        let mine = Mine {
            agent: AgentId(agent),
            reported,
            writing: writing.map(MessageId),
        };
        Ok(Some((tx, mine)))
    }

    /// Applies the report numbered `seq`, once.
    pub async fn report(
        &self,
        runner: Runner,
        conversation: ConversationId,
        lease: i64,
        seq: i64,
        report: &Report,
    ) -> Result<Taken> {
        let Some((mut tx, mine)) = self.of_runner(runner, conversation, lease).await? else {
            return Ok(Taken::NotYours);
        };
        if seq <= mine.reported {
            return Ok(Taken::Yes);
        }
        if seq > mine.reported + 1 {
            return Ok(Taken::Gap);
        }
        // What cannot be applied is passed over, so that it does not hold back all that comes after it.
        let mut part = tx.begin().await?;
        let taken = match apply(&mut part, conversation, &mine, report).await {
            Ok(()) => {
                part.commit().await?;
                Taken::Yes
            }
            Err(error @ (Error::Busy | Error::Database(sqlx::Error::Io(_)))) => return Err(error),
            Err(error) => {
                part.rollback().await?;
                Taken::Skipped(error.to_string())
            }
        };
        sqlx::query("update conversation set reported = $2 where id = $1")
            .bind(conversation.0)
            .bind(seq)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(taken)
    }

    /// A part of the answer being written. One that does not fit is dropped: the end of the answer brings all of it.
    pub async fn runner_piece(
        &self,
        runner: Runner,
        conversation: ConversationId,
        lease: i64,
        piece: &Piece,
    ) -> Result<Taken> {
        let Some((mut tx, mine)) = self.of_runner(runner, conversation, lease).await? else {
            return Ok(Taken::NotYours);
        };
        match answers::add_piece(&mut tx, conversation, mine.writing, piece).await {
            Ok(()) => tx.commit().await?,
            Err(Error::No(_)) => {}
            Err(error) => return Err(error),
        }
        Ok(Taken::Yes)
    }

    pub async fn progress(
        &self,
        runner: Runner,
        conversation: ConversationId,
        lease: i64,
        progress: &Progress,
    ) -> Result<Taken> {
        let Some((mut tx, _)) = self.of_runner(runner, conversation, lease).await? else {
            return Ok(Taken::NotYours);
        };
        let written = json(progress)?;
        if written.len() <= 65536 {
            sqlx::query("update conversation set progress = $2 where id = $1")
                .bind(conversation.0)
                .bind(written)
                .execute(&mut *tx)
                .await?;
            tx.commit().await?;
        }
        Ok(Taken::Yes)
    }

    /// Keeps a part of the whole input or output of a step, and says how many bytes from the start are held.
    pub async fn whole(
        &self,
        runner: Runner,
        conversation: ConversationId,
        lease: i64,
        (step, part): (&str, Part),
        from: u64,
        text: &str,
    ) -> Result<Option<u64>> {
        let Some((mut tx, _)) = self.of_runner(runner, conversation, lease).await? else {
            return Ok(None);
        };
        // Past what is kept, it is said to be here, so that the runner lets it go.
        let end = from + text.len() as u64;
        if step.len() > LONGEST_ID || end > LONGEST_WHOLE as u64 || text.len() > 65536 {
            return Ok(Some(end));
        }
        let word = match part {
            Part::Input => "input",
            Part::Output => "output",
        };
        let have: i64 = sqlx::query_scalar(
            "select coalesce(max(from_byte + octet_length(text)), 0) from detail
             where conversation_id = $1 and step = $2 and part = $3",
        )
        .bind(conversation.0)
        .bind(step)
        .bind(word)
        .fetch_one(&mut *tx)
        .await?;
        let have = have.unsigned_abs();
        let known: bool = sqlx::query_scalar(
            "select exists (select from step where conversation_id = $1 and step = $2)",
        )
        .bind(conversation.0)
        .bind(step)
        .fetch_one(&mut *tx)
        .await?;
        if !known {
            return Ok(Some(end));
        }
        if from > have {
            return Ok(Some(have));
        }
        let new = usize::try_from(have - from)
            .ok()
            .and_then(|seen| text.get(seen..))
            .filter(|new| !new.is_empty() && !new.contains('\0'));
        let Some(new) = new else {
            return Ok(Some(end.max(have)));
        };
        match charge(&mut tx, conversation, new.len()).await {
            Ok(()) => {}
            Err(Error::No(Refusal::TooLong)) => return Ok(Some(end)),
            Err(error) => return Err(error),
        }
        sqlx::query(
            "insert into detail (conversation_id, step, part, from_byte, text) values ($1, $2, $3, $4, $5)",
        )
        .bind(conversation.0)
        .bind(step)
        .bind(word)
        .bind(have.cast_signed())
        .bind(new)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some(end))
    }
}

/// A conversation as its runner stands to it.
struct Mine {
    agent: AgentId,
    reported: i64,
    writing: Option<MessageId>,
}

/// The event carried by a report of the runner, when it may add it.
fn allowed(what: &What, agent: AgentId) -> Result<()> {
    let refused = Err(Error::No(Refusal::NotAllowed));
    if !what.from_runner() {
        return refused;
    }
    match what {
        What::Began { author, .. } if *author != Author::Agent(agent) => refused,
        What::Step { step, input, .. }
            if step.len() > LONGEST_ID || input.len() > LONGEST_SHORT =>
        {
            Err(Error::No(Refusal::TooLong))
        }
        What::Stepped { step, output, .. }
            if step.len() > LONGEST_ID || output.len() > LONGEST_SHORT =>
        {
            Err(Error::No(Refusal::TooLong))
        }
        _ => Ok(()),
    }
}

async fn apply(
    tx: &mut PgConnection,
    conversation: ConversationId,
    mine: &Mine,
    report: &Report,
) -> Result<()> {
    match report {
        Report::Add { what } => {
            allowed(what, mine.agent)?;
            add(tx, conversation, mine, what).await
        }
        Report::Cut { message, how } => {
            answers::cut(tx, conversation, mine.writing, *message, *how).await
        }
        Report::Asked { request, ask } => {
            let bytes = json(ask)?.len();
            if bytes > LONGEST_EVENT {
                return Err(Error::No(Refusal::TooLong));
            }
            let question = matches!(ask, vera_protocol::Ask::Question { .. });
            let (step, hash) = match ask {
                vera_protocol::Ask::Permission { step, cut, .. } => {
                    (step.as_deref(), cut.as_deref())
                }
                _ => (None, None),
            };
            let added = sqlx::query(
                "insert into request (id, conversation_id, question, step, hash) values ($1, $2, $3, $4, $5)
                 on conflict (id) do nothing",
            )
            .bind(request.0)
            .bind(conversation.0)
            .bind(question)
            .bind(step)
            .bind(hash)
            .execute(&mut *tx)
            .await?;
            if added.rows_affected() == 1 {
                charge(tx, conversation, bytes).await?;
                let asked = What::Asked {
                    request: *request,
                    ask: ask.clone(),
                };
                append(tx, conversation, &asked).await?;
            }
            Ok(())
        }
        Report::Withdrawn { request } => withdraw(tx, conversation, *request).await,
        Report::Done { order } => {
            sqlx::query(
                "update command set done = true, what = null where conversation_id = $1 and id = $2",
            )
            .bind(conversation.0)
            .bind(order.0)
            .execute(tx)
            .await?;
            Ok(())
        }
    }
}

async fn add(
    tx: &mut PgConnection,
    conversation: ConversationId,
    mine: &Mine,
    what: &What,
) -> Result<()> {
    match what {
        // An answer that began can always end: its text is counted, and what would follow is refused.
        What::Ended { text, .. } => count(tx, conversation, text.len()).await?,
        // Each of these is bounded by words of the person, which were counted as theirs.
        What::Heard { .. } | What::Removed { .. } | What::Unread { .. } => {}
        _ => charge(tx, conversation, json(what)?.len()).await?,
    }
    if let What::Step { step, .. } = what {
        sqlx::query(
            "insert into step (conversation_id, step) values ($1, $2) on conflict do nothing",
        )
        .bind(conversation.0)
        .bind(step)
        .execute(&mut *tx)
        .await?;
    }
    match what {
        What::Began { message, .. } => {
            answers::begin(tx, conversation, mine.writing, *message, mine.agent).await?;
        }
        What::Ended { message, text, how } => {
            if text.len() > LONGEST_MESSAGE {
                return Err(Error::No(Refusal::TooLong));
            }
            answers::end(tx, conversation, mine.writing, *message, text, *how).await?;
        }
        What::Heard { message } => fate(tx, conversation, *message, "heard", what).await?,
        What::Removed { message } => fate(tx, conversation, *message, "removed", what).await?,
        What::Unread { message } => fate(tx, conversation, *message, "unread", what).await?,
        What::Turn { ending, .. } => {
            // A turn leaves no answer open behind it.
            if let Some(writing) = mine.writing {
                let how = match ending {
                    Ending::Done => Ending::Failed,
                    other => *other,
                };
                answers::cut(tx, conversation, Some(writing), writing, how).await?;
            }
            event(tx, conversation, what).await?;
        }
        _ => event(tx, conversation, what).await?,
    }
    Ok(())
}

/// Counts `bytes` more towards what the conversation and its account may keep, and refuses what would pass either.
async fn charge(tx: &mut PgConnection, conversation: ConversationId, bytes: usize) -> Result<()> {
    let room: bool = sqlx::query_scalar(
        "select kept <= $3 - $2 and kept_by_me() <= $4 - $2 from conversation where id = $1",
    )
    .bind(conversation.0)
    .bind(counted(bytes))
    .bind(MOST_KEPT)
    .bind(MOST_KEPT_BY_ACCOUNT)
    .fetch_one(&mut *tx)
    .await?;
    if !room {
        return Err(Error::No(Refusal::TooLong));
    }
    count(tx, conversation, bytes).await
}

async fn count(tx: &mut PgConnection, conversation: ConversationId, bytes: usize) -> Result<()> {
    sqlx::query("update conversation set kept = kept + $2 where id = $1")
        .bind(conversation.0)
        .bind(counted(bytes))
        .execute(tx)
        .await?;
    Ok(())
}

fn counted(bytes: usize) -> i64 {
    i64::try_from(bytes + EACH).unwrap_or(i64::MAX)
}

async fn event(tx: &mut PgConnection, conversation: ConversationId, what: &What) -> Result<()> {
    if json(what)?.len() > LONGEST_EVENT {
        return Err(Error::No(Refusal::TooLong));
    }
    append(tx, conversation, what).await?;
    Ok(())
}

/// Says once what became of a message.
async fn fate(
    tx: &mut PgConnection,
    conversation: ConversationId,
    message: MessageId,
    fate: &str,
    what: &What,
) -> Result<()> {
    let first = sqlx::query(
        "update command set fate = $3 where conversation_id = $1 and id = $2 and words and fate is null",
    )
    .bind(conversation.0)
    .bind(message.0)
    .bind(fate)
    .execute(&mut *tx)
    .await?;
    if first.rows_affected() == 1 {
        append(tx, conversation, what).await?;
    }
    Ok(())
}

async fn withdraw(
    tx: &mut PgConnection,
    conversation: ConversationId,
    request: RequestId,
) -> Result<()> {
    let open = sqlx::query(
        "update request set closed = true where id = $1 and conversation_id = $2 and not closed",
    )
    .bind(request.0)
    .bind(conversation.0)
    .execute(&mut *tx)
    .await?;
    if open.rows_affected() == 1 {
        let closed = What::Closed {
            request,
            how: How::Withdrawn,
            by: None,
        };
        append(tx, conversation, &closed).await?;
    }
    Ok(())
}
