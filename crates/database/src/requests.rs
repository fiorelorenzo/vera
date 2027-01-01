//! What a person does in a conversation with an agent besides saying words, and what they see of it that is not in
//! its events. Every action carries an id of the device that asked, and asked again it does nothing again.

use crate::{
    Database, Error, Result,
    conversations::{Standing, append, hold, json, parsed, remember, standing},
};
use sqlx::{PgConnection, Postgres, Transaction, types::Uuid};
use vera_domain::access::Action;
use vera_protocol::{
    AccountId, ActionId, Computer, ComputerId, ConversationId, Decision, How, MessageId, Now,
    Progress, Refusal, Reply, RequestId, SessionId, What, Where, runner::Order,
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
    fate: Option<String>,
    what: Option<String>,
}

impl Database {
    /// The conversation held, for something its person asks of the agent. Nothing when they asked it before.
    async fn acting(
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

    /// Stops the agent's work. Words that had not left for its computer will not be read.
    pub async fn stop(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        append(&mut tx, conversation, &What::Stop { by: me }).await?;
        let mut unsent: Vec<(i64, Uuid)> = sqlx::query_as(
            "update command set fate = 'unread', done = true, what = null
             where conversation_id = $1 and words and fate is null and not sent returning seq, id",
        )
        .bind(conversation.0)
        .fetch_all(&mut *tx)
        .await?;
        unsent.sort_unstable();
        for (_, message) in unsent {
            let message = MessageId(message);
            append(&mut tx, conversation, &What::Unread { message }).await?;
        }
        // Without a computer there is nothing at work.
        let placed: bool =
            sqlx::query_scalar("select computer_id is not null from conversation where id = $1")
                .bind(conversation.0)
                .fetch_one(&mut *tx)
                .await?;
        remember(
            &mut tx,
            conversation,
            action,
            placed.then_some(&Order::Stop),
        )
        .await?;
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
                    "update command set fate = 'removed', done = true, what = null
                     where conversation_id = $1 and id = $2",
                )
                .bind(conversation.0)
                .bind(message.0)
                .execute(&mut *tx)
                .await?;
                append(&mut tx, conversation, &What::Removed { message }).await?;
                None
            }
            (None, true) => Some(Order::TakeBack { message }),
            (Some(_), _) => None,
        };
        remember(&mut tx, conversation, action, order.as_ref()).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Lets a queued message of the person enter the work now.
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
        let queued = match (&words.fate, &words.what) {
            (None, Some(what)) => match parsed(what)? {
                Order::Queue { message, text } => Some(Order::Say { message, text }),
                _ => None,
            },
            _ => None,
        };
        let mut order = None;
        if let Some(say) = queued {
            if words.sent {
                order = Some(Order::SendNow { message });
            } else {
                // It has not left: it leaves as said.
                sqlx::query("update command set what = $3 where conversation_id = $1 and id = $2")
                    .bind(conversation.0)
                    .bind(message.0)
                    .bind(json(&say)?)
                    .execute(&mut *tx)
                    .await?;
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
        let Some((mut tx, talk)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        // What omp keeps for a session it keeps for the whole tool: in a shared conversation each call is asked.
        let for_session = Decision::AllowForSession;
        if talk.shared && matches!(how, How::Decided { decision } if decision == for_session) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let found: Option<(bool, bool, bool)> = sqlx::query_as(
            "select question, closed, hash is not null and not opened from request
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
            Some((_, true, _)) => return Err(Error::No(Refusal::Answered)),
            // Nobody says yes to what they could not read.
            Some((.., true)) if matches!(how, How::Decided { decision } if decision != Decision::Deny) =>
            {
                return Err(Error::No(Refusal::NotAllowed));
            }
            Some(_) => {}
        }
        sqlx::query("update request set closed = true where id = $1")
            .bind(request.0)
            .execute(&mut *tx)
            .await?;
        let closed = What::Closed {
            request,
            how,
            by: Some(from.clone()),
        };
        append(&mut tx, conversation, &closed).await?;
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
        type Row = (
            Option<String>,
            Option<Uuid>,
            Option<String>,
            Option<bool>,
            Option<i64>,
            Option<String>,
        );
        let mut tx = self.seen_by(me).await?;
        let found: Option<Row> = sqlx::query_as(
            "select c.progress, x.id, x.name, x.there, (extract(epoch from x.since) * 1000)::bigint, x.missing
             from conversation c left join lateral computer_of(c.id) x on true
             where c.id = $1 and c.agent_id is not null",
        )
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((progress, id, name, on, since, missing)) = found else {
            return Ok(None);
        };
        let computer = id.zip(name).zip(on.zip(since));
        let computer = computer.map(|((id, name), (on, since))| Computer {
            id: ComputerId(id),
            name,
            on,
            since,
            missing: missing.and_then(|m| serde_json::from_str(&m).ok()),
        });
        // Nothing is going on in a computer that is off, whatever it last said.
        let progress: Progress = match (&computer, progress) {
            (Some(computer), Some(progress)) if computer.on => parsed(&progress)?,
            _ => Progress::default(),
        };
        Ok(Some(Now { computer, progress }))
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

/// A message of the person that was sent to an agent: somebody else's is not theirs to move.
async fn own_words(
    tx: &mut PgConnection,
    me: AccountId,
    conversation: ConversationId,
    message: MessageId,
) -> Result<Words> {
    let words: Option<Words> = sqlx::query_as(
        "select by, sent, fate, what from command where conversation_id = $1 and id = $2 and words for update",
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
