//! What a person does in a conversation with an agent besides saying words, and what they see of it that is not in
//! its events. Every action carries an id of the device that asked, and asked again it does nothing again.

use crate::{
    Database, Error, Result,
    conversations::{Standing, append, hold, json, parsed, place, remember, standing},
    permissions::choose_folder,
};
use sqlx::{PgConnection, Postgres, Transaction, types::Uuid};
use vera_domain::access::Action;
use vera_protocol::{
    AccountId, ActionId, Computer, ComputerId, ConversationId, Decision, How, JobFolder, MessageId,
    Now, Progress, Refusal, Reply, RequestId, SessionId, What, Where, Without, runner::Order,
};

/// The longest name of a step, or of something that runs behind.
pub(crate) const LONGEST_ID: usize = 200;
/// The longest answers of a question, written out.
const LONGEST_ANSWERS: usize = 64 * 1024;

/// A message of a person that waits for the agent, as the server keeps it.
#[derive(sqlx::FromRow)]
struct Words {
    by: Uuid,
    sent: bool,
    held: bool,
    fate: Option<String>,
    what: Option<String>,
}

impl Database {
    /// The conversation held, for something its person asks of the agent. Nothing when they asked it before.
    pub(crate) async fn acting(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
    ) -> Result<Option<(Transaction<'static, Postgres>, Standing)>> {
        let mut tx = self.seen_by(me).await?;
        let talk = standing(&mut tx, conversation).await?;
        // The work is on the author's computer: a colleague who writes in the conversation does not steer it.
        if !talk.may(Action::Write) || talk.agent.is_none() || !talk.author() {
            return Err(Error::No(Refusal::NotAllowed));
        }
        hold(&mut tx, conversation).await?;
        let before: bool = sqlx::query_scalar(
            "select exists (select from command where conversation_id = $1 and id = $2)",
        )
        .bind(conversation.0)
        .bind(action.0)
        .fetch_one(&mut *tx)
        .await?;
        Ok((!before).then_some((tx, talk)))
    }

    /// Stops the agent's work that was there when the device held event `after`: nothing when a turn has ended since,
    /// because that work is over. Words the agent has not read stay, held until their author sends them.
    pub async fn stop(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        after: i64,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let (placed, turned, reported): (bool, i64, i64) = sqlx::query_as(
            "select computer_id is not null, turned, reported from conversation where id = $1",
        )
        .bind(conversation.0)
        .fetch_one(&mut *tx)
        .await?;
        if turned > after {
            remember(&mut tx, conversation, action, None).await?;
            tx.commit().await?;
            return Ok(());
        }
        // A stopped job goes on only when its person says so, not when its plan restarts.
        sqlx::query("update conversation set resumes_at = null, limit_back = null where id = $1")
            .bind(conversation.0)
            .execute(&mut *tx)
            .await?;
        append(&mut tx, conversation, &What::Stop { by: me }).await?;
        // Not given to the computer from now on. One it has may have been read already: it says so, and stays marked as
        // sent so that taking it back asks the computer.
        let held: Vec<(i64, Uuid)> = sqlx::query_as(
            "update command set held = true, done = true
             where conversation_id = $1 and words and fate is null and not held returning seq, id",
        )
        .bind(conversation.0)
        .fetch_all(&mut *tx)
        .await?;
        for message in in_order(held) {
            say_held(&mut tx, conversation, message).await?;
        }
        // Without a computer there is nothing at work.
        let order = placed.then_some(Order::Stop { reported });
        remember(&mut tx, conversation, action, order.as_ref()).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Takes back a message of the person that the agent has not read. One already read stays.
    pub async fn take_back_words(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        message: MessageId,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let words = own_words(&mut tx, me, conversation, message).await?;
        let order = match (words.fate, words.sent) {
            (None, false) => {
                sqlx::query(
                    "update command set fate = 'removed', done = true, held = false, what = null
                     where conversation_id = $1 and id = $2",
                )
                .bind(conversation.0)
                .bind(message.0)
                .execute(&mut *tx)
                .await?;
                append(&mut tx, conversation, &What::Removed { message }).await?;
                None
            }
            // Its computer is asked, and may be off: the screens say meanwhile that it is being removed.
            // Once is enough while it is not carried out: asking again adds nothing.
            (None, true) if removal_waits(&mut tx, conversation, message).await? => None,
            (None, true) => {
                append(&mut tx, conversation, &What::Removing { message }).await?;
                Some(Order::TakeBack { message })
            }
            (Some(_), _) => None,
        };
        remember(&mut tx, conversation, action, order.as_ref()).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Lets a queued message of the person enter the work now, or sends one that is held.
    pub async fn send_now(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        message: MessageId,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let words = own_words(&mut tx, me, conversation, message).await?;
        if let (None, true, Some(what)) = (&words.fate, words.held, &words.what) {
            let say = match parsed(what)? {
                Order::Say {
                    message,
                    text,
                    files,
                }
                | Order::Queue {
                    message,
                    text,
                    files,
                } => Order::Say {
                    message,
                    text,
                    files,
                },
                _ => return Err(Error::No(Refusal::NotAllowed)),
            };
            // A removal asked before this and not carried out: one the computer has already wins, as the computer
            // would remove the message and then read what was sent after; one it never got is dropped.
            let removal = json(&Order::TakeBack { message })?;
            let asked: Option<bool> = sqlx::query_scalar(
                "select bool_or(sent) from command where conversation_id = $1 and not done and what = $2",
            )
            .bind(conversation.0)
            .bind(&removal)
            .fetch_one(&mut *tx)
            .await?;
            if asked == Some(true) {
                remember(&mut tx, conversation, action, None).await?;
                tx.commit().await?;
                return Ok(());
            }
            sqlx::query(
                "update command set done = true, what = null where conversation_id = $1 and not done and what = $2",
            )
            .bind(conversation.0)
            .bind(&removal)
            .execute(&mut *tx)
            .await?;
            // Last in line again, under an id no computer has seen.
            sqlx::query(
                "update command set held = false, done = false, what = $3, resent = $4, seq = default
                 where conversation_id = $1 and id = $2",
            )
            .bind(conversation.0)
            .bind(message.0)
            .bind(json(&say)?)
            .bind(action.0)
            .execute(&mut *tx)
            .await?;
            let pending = What::Pending {
                message,
                later: false,
            };
            append(&mut tx, conversation, &pending).await?;
            place(&mut tx, conversation).await?;
            remember(&mut tx, conversation, action, None).await?;
            tx.commit().await?;
            return Ok(());
        }
        let queued = match (&words.fate, &words.what) {
            (None, Some(what)) => match parsed(what)? {
                Order::Queue {
                    message,
                    text,
                    files,
                } => Some(Order::Say {
                    message,
                    text,
                    files,
                }),
                _ => None,
            },
            _ => None,
        };
        let mut order = None;
        if let Some(say) = queued {
            // Also when it has left: asked for again, as after a lost line, it is said and not queued.
            sqlx::query("update command set what = $3 where conversation_id = $1 and id = $2")
                .bind(conversation.0)
                .bind(message.0)
                .bind(json(&say)?)
                .execute(&mut *tx)
                .await?;
            if words.sent {
                order = Some(Order::SendNow { message });
            }
            let pending = What::Pending {
                message,
                later: false,
            };
            append(&mut tx, conversation, &pending).await?;
        }
        remember(&mut tx, conversation, action, order.as_ref()).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Yes or no to a permission: the person the agent works for, once.
    pub async fn decide(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        decision: Decision,
        from: &Where,
    ) -> Result<()> {
        let how = How::Decided { decision };
        let order = Order::Decide { request, decision };
        self.close(me, conversation, action, (request, false), how, from, order)
            .await
    }

    /// A yes to the folder the agent proposed: the conversation has it from now on, and the agent goes on there.
    pub async fn work_in(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        folder: JobFolder,
        from: &Where,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let found: Option<(bool, bool)> = sqlx::query_as(
            "select proposal, closed from request where id = $1 and conversation_id = $2",
        )
        .bind(request.0)
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        match found {
            None => return Err(Error::No(Refusal::Unknown)),
            Some((false, _)) => return Err(Error::No(Refusal::NotAllowed)),
            Some((true, true)) => return Err(Error::No(Refusal::Answered)),
            Some((true, false)) => {}
        }
        choose_folder(&mut tx, me, conversation, Some(folder)).await?;
        let decision = Decision::Allow;
        sqlx::query("update request set closed = true where id = $1")
            .bind(request.0)
            .execute(&mut *tx)
            .await?;
        let closed = What::Closed {
            request,
            how: How::Decided { decision },
            by: Some(from.clone()),
        };
        append(&mut tx, conversation, &closed).await?;
        let order = Order::Decide { request, decision };
        remember(&mut tx, conversation, action, Some(&order)).await?;
        tx.commit().await?;
        Ok(())
    }

    /// The answers to a question.
    pub async fn answer(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        answers: Vec<Reply>,
        from: &Where,
    ) -> Result<()> {
        if json(&answers)?.len() > LONGEST_ANSWERS {
            return Err(Error::No(Refusal::TooLong));
        }
        let order = Order::Answer {
            request,
            answers: answers.clone(),
        };
        let how = How::Answered { answers };
        self.close(me, conversation, action, (request, true), how, from, order)
            .await
    }

    /// Leaves a question without an answer.
    pub async fn dismiss(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        from: &Where,
    ) -> Result<()> {
        let order = Order::Dismiss { request };
        self.close(
            me,
            conversation,
            action,
            (request, true),
            How::Dismissed,
            from,
            order,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn close(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        (request, question): (RequestId, bool),
        how: How,
        from: &Where,
        order: Order,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let found: Option<(bool, bool, bool, bool)> = sqlx::query_as(
            "select question, closed, hash is not null and not opened, proposal from request
             where id = $1 and conversation_id = $2",
        )
        .bind(request.0)
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        match found {
            None => return Err(Error::No(Refusal::Unknown)),
            Some((is_question, ..)) if is_question != question => {
                return Err(Error::No(Refusal::NotAllowed));
            }
            Some((_, true, ..)) => return Err(Error::No(Refusal::Answered)),
            // Nobody says yes to what they could not read, nor to a folder without saying which.
            Some((_, _, unread, proposal))
                if (unread || proposal)
                    && matches!(how, How::Decided { decision } if decision != Decision::Deny) =>
            {
                return Err(Error::No(Refusal::NotAllowed));
            }
            Some(_) => {}
        }
        sqlx::query("update request set closed = true where id = $1")
            .bind(request.0)
            .execute(&mut *tx)
            .await?;
        let decided = match how {
            How::Decided { decision } => Some(decision),
            _ => None,
        };
        let closed = What::Closed {
            request,
            how,
            by: Some(from.clone()),
        };
        append(&mut tx, conversation, &closed).await?;
        if let Some(decision) = decided {
            crate::rules::answered(&mut tx, conversation, request, decision).await?;
        }
        remember(&mut tx, conversation, action, Some(&order)).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Stops one thing that runs behind the work.
    pub async fn stop_running(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        running: &str,
    ) -> Result<()> {
        if running.len() > LONGEST_ID {
            return Err(Error::No(Refusal::TooLong));
        }
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let order = Order::StopRunning {
            running: running.into(),
        };
        remember(&mut tx, conversation, action, Some(&order)).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Asks for the commits of the job to be brought into the branch checked out in the person's project.
    pub async fn merge(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        (commit, into): (String, String),
    ) -> Result<()> {
        // A commit and a branch of git are short.
        if commit.len() > 64 || into.len() > 255 {
            return Err(Error::No(Refusal::TooLong));
        }
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let order = Order::Merge { commit, into };
        remember(&mut tx, conversation, action, Some(&order)).await?;
        tx.commit().await?;
        Ok(())
    }

    /// The whole input and output of a step, when they were too long for its events.
    pub async fn detail(
        &self,
        me: AccountId,
        conversation: ConversationId,
        step: &str,
    ) -> Result<(Option<String>, Option<String>)> {
        let mut tx = self.seen_by(me).await?;
        standing(&mut tx, conversation).await?;
        let found: (Option<String>, Option<String>) = sqlx::query_as(
            "select string_agg(text, '' order by from_byte) filter (where part = 'input'),
                    string_agg(text, '' order by from_byte) filter (where part = 'output')
             from detail where conversation_id = $1 and step = $2",
        )
        .bind(conversation.0)
        .bind(step)
        .fetch_one(&mut *tx)
        .await?;
        if let Some(input) = &found.0 {
            // The rules of the database let only the author's opening count.
            sqlx::query(
                "update request set opened = true
                 where conversation_id = $1 and step = $2 and hash = encode(sha256(convert_to($3, 'UTF8')), 'hex')
                     and not closed and not opened",
            )
            .bind(conversation.0)
            .bind(step)
            .bind(input)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
        }
        Ok(found)
    }

    /// What is happening now in a conversation with an agent. Nothing when it has none or may not be seen.
    pub async fn now(&self, me: AccountId, conversation: ConversationId) -> Result<Option<Now>> {
        let found = self.happening(me, Some(conversation)).await?;
        Ok(found.into_iter().next().map(|(_, now)| now))
    }

    /// The same of every conversation with an agent the person sees, read at once: a device asks when it connects.
    pub async fn nows(&self, me: AccountId) -> Result<Vec<(ConversationId, Now)>> {
        self.happening(me, None).await
    }

    async fn happening(
        &self,
        me: AccountId,
        only: Option<ConversationId>,
    ) -> Result<Vec<(ConversationId, Now)>> {
        type Row = (
            Uuid,
            Option<String>,
            Option<Uuid>,
            Option<String>,
            Option<bool>,
            Option<i64>,
            Option<String>,
            Option<String>,
        );
        let mut tx = self.seen_by(me).await?;
        let found: Vec<Row> = sqlx::query_as(
            "select c.id, c.progress, x.id, x.name, x.there, (extract(epoch from x.since) * 1000)::bigint, x.missing,
                 case when x.id is not null or c.author_id <> me() then null
                     when limited(c.agent_id, c.space_id) then 'limited'
                     when c.lease > 0 and c.computer_id is null then 'removed'
                     when not exists (select from computer where account_id = me()) then 'none_yet'
                 end
             from conversation c left join lateral computer_of(c.id) x on true
             where c.agent_id is not null and ($1::uuid is null or c.id = $1)",
        )
        .bind(only.map(|c| c.0))
        .fetch_all(&mut *tx)
        .await?;
        found
            .into_iter()
            .map(
                |(conversation, progress, id, name, on, since, missing, without)| {
                    let computer = id.zip(name).zip(on.zip(since));
                    let computer = computer.map(|((id, name), (on, since))| Computer {
                        id: ComputerId(id),
                        name,
                        on,
                        waiting: false,
                        since,
                        missing: missing.and_then(|m| serde_json::from_str(&m).ok()),
                        // Its folders are the person's, and this is seen by whoever reads the conversation.
                        machine: None,
                    });
                    // Nothing is going on in a computer that is off, whatever it last said.
                    let progress: Progress = match (&computer, progress) {
                        (Some(computer), Some(progress)) if computer.on => parsed(&progress)?,
                        _ => Progress::default(),
                    };
                    let without = without.as_deref().map(|why| match why {
                        "limited" => Without::Limited,
                        "removed" => Without::Removed,
                        _ => Without::NoneYet,
                    });
                    let now = Now {
                        computer,
                        without,
                        progress,
                    };
                    Ok((ConversationId(conversation), now))
                },
            )
            .collect()
    }

    /// The name of a signed-in device, as its person's list shows it.
    pub async fn device_name(&self, session: SessionId) -> Result<String> {
        let name: Option<String> = sqlx::query_scalar("select name from session where id = $1")
            .bind(session.0)
            .fetch_optional(&self.gate)
            .await?;
        Ok(name.unwrap_or_default())
    }
}

/// The messages of rows taken with their place in line, in that order.
pub(crate) fn in_order(mut rows: Vec<(i64, Uuid)>) -> impl Iterator<Item = MessageId> {
    rows.sort_unstable();
    rows.into_iter().map(|(_, message)| MessageId(message))
}

/// A message of the person that was sent to an agent: somebody else's is not theirs to move.
async fn own_words(
    tx: &mut PgConnection,
    me: AccountId,
    conversation: ConversationId,
    message: MessageId,
) -> Result<Words> {
    let words: Option<Words> = sqlx::query_as(
        "select by, sent, held, fate, what from command where conversation_id = $1 and id = $2 and words for update",
    )
    .bind(conversation.0)
    .bind(message.0)
    .fetch_optional(tx)
    .await?;
    let words = words.ok_or(Error::No(Refusal::Unknown))?;
    if words.by != me.0 {
        return Err(Error::No(Refusal::NotAllowed));
    }
    Ok(words)
}

/// Says a message is held. One still being removed says so again: a removal its computer could not carry out is not
/// waiting any more, and is not said.
pub(crate) async fn say_held(
    tx: &mut PgConnection,
    conversation: ConversationId,
    message: MessageId,
) -> Result<()> {
    append(tx, conversation, &What::Held { message }).await?;
    if removal_waits(tx, conversation, message).await? {
        append(tx, conversation, &What::Removing { message }).await?;
    }
    Ok(())
}

async fn removal_waits(
    tx: &mut PgConnection,
    conversation: ConversationId,
    message: MessageId,
) -> Result<bool> {
    Ok(sqlx::query_scalar(
        "select exists (select from command where conversation_id = $1 and not done and what = $2)",
    )
    .bind(conversation.0)
    .bind(json(&Order::TakeBack { message })?)
    .fetch_one(tx)
    .await?)
}
