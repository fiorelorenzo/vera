//! An answer of an agent while it is written: it begins, grows in pieces and ends.
//!
//! The reports of a runner go through the same steps, see [`crate::runner`], with the account of the person its agent
//! works for and the limits of the agent: it has that person's rights and no more.

use crate::{
    Database, Error, Result,
    conversations::{append, draft, first_of, fits, hold, standing},
};
use sqlx::{PgConnection, Postgres, Transaction};
use vera_domain::{
    access::Action,
    conversation::{Outcome, fresh},
};
use vera_protocol::{
    AccountId, AgentId, Author, ConversationId, Ending, LONGEST_MESSAGE, MessageId, Piece, Refusal,
    What,
};

impl Database {
    /// The conversation held, by somebody who may write in it, with the answer being written.
    async fn writer(
        &self,
        me: AccountId,
        conversation: ConversationId,
    ) -> Result<(Transaction<'static, Postgres>, Option<MessageId>)> {
        let mut tx = self.seen_by(me).await?;
        if !standing(&mut tx, conversation).await?.may(Action::Write) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let writing = hold(&mut tx, conversation).await?;
        Ok((tx, writing))
    }

    /// Starts an answer and gives its number. A conversation has one session of one agent, so an answer that was still
    /// open will never be finished: it is ended as failed, with the text it had.
    pub async fn begin(
        &self,
        me: AccountId,
        conversation: ConversationId,
        message: MessageId,
        agent: AgentId,
    ) -> Result<i64> {
        let (mut tx, writing) = self.writer(me, conversation).await?;
        let n = begin(&mut tx, conversation, writing, message, agent).await?;
        tx.commit().await?;
        Ok(n)
    }

    /// Adds to the text so far. A part that is there already changes nothing, and one that would leave a hole is
    /// refused. A piece that arrives after the end is too late to matter.
    pub async fn piece(
        &self,
        me: AccountId,
        conversation: ConversationId,
        piece: &Piece,
    ) -> Result<()> {
        let (mut tx, writing) = self.writer(me, conversation).await?;
        add_piece(&mut tx, conversation, writing, piece).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Ends the answer with its whole text, and gives the number of the end. The text so far is dropped.
    pub async fn end(
        &self,
        me: AccountId,
        conversation: ConversationId,
        message: MessageId,
        text: &str,
        how: Ending,
    ) -> Result<i64> {
        let (mut tx, writing) = self.writer(me, conversation).await?;
        let n = end(&mut tx, conversation, writing, message, text, how).await?;
        tx.commit().await?;
        Ok(n)
    }

    /// The text of an answer from byte `from` up to the end of the part that starts at byte `upto`, while the answer
    /// is being written. Parts never change, so whoever may see the conversation reads the same.
    pub async fn pieces(
        &self,
        me: AccountId,
        conversation: ConversationId,
        message: MessageId,
        from: u64,
        upto: u64,
    ) -> Result<Option<Piece>> {
        let mut tx = self.seen_by(me).await?;
        standing(&mut tx, conversation).await?;
        let found: (Option<i64>, Option<String>) = sqlx::query_as(
            "select min(from_byte), string_agg(text, '' order by from_byte) from draft
             where conversation_id = $1 and message_id = $2 and from_byte between $3 and $4",
        )
        .bind(conversation.0)
        .bind(message.0)
        .bind(from.cast_signed())
        .bind(upto.cast_signed())
        .fetch_one(&mut *tx)
        .await?;
        Ok(match found {
            (Some(first), Some(text)) if first == from.cast_signed() => Some(Piece {
                message,
                from,
                text,
            }),
            _ => None,
        })
    }
}

/// [`Database::begin`] in a transaction that holds the conversation.
pub(crate) async fn begin(
    tx: &mut PgConnection,
    conversation: ConversationId,
    writing: Option<MessageId>,
    message: MessageId,
    agent: AgentId,
) -> Result<i64> {
    let author = Author::Agent(agent);
    if let Some(first) = first_of(tx, conversation, message).await? {
        return if first.author == author {
            Ok(first.n)
        } else {
            Err(Error::No(Refusal::Unknown))
        };
    }
    if let Some(left) = writing {
        let text = draft(tx, conversation).await?;
        finish(tx, conversation, left, text, Ending::Failed).await?;
    }
    let n = append(tx, conversation, &What::Began { message, author }).await?;
    sqlx::query("update conversation set writing = $2 where id = $1")
        .bind(conversation.0)
        .bind(message.0)
        .execute(tx)
        .await?;
    Ok(n)
}

/// [`Database::piece`] in a transaction that holds the conversation.
pub(crate) async fn add_piece(
    tx: &mut PgConnection,
    conversation: ConversationId,
    writing: Option<MessageId>,
    piece: &Piece,
) -> Result<()> {
    fits(&piece.text)?;
    if writing != Some(piece.message) {
        return match ended(tx, conversation, piece.message).await? {
            Some(_) => Ok(()),
            None => Err(Error::No(Refusal::Unknown)),
        };
    }
    let have: Option<i64> = sqlx::query_scalar(
        "select from_byte + octet_length(text) from draft where conversation_id = $1
         order by from_byte desc limit 1",
    )
    .bind(conversation.0)
    .fetch_optional(&mut *tx)
    .await?;
    let have = have.unwrap_or(0).unsigned_abs();
    let more = match fresh(have, piece) {
        Ok(more) => more,
        Err(Outcome::Known) => return Ok(()),
        // A hole, also one in the middle of a character: the sender holds something else than what is here.
        Err(_) => return Err(Error::No(Refusal::NotAllowed)),
    };
    if have + more.len() as u64 > LONGEST_MESSAGE as u64 {
        return Err(Error::No(Refusal::TooLong));
    }
    sqlx::query(
        "insert into draft (conversation_id, message_id, from_byte, text) values ($1, $2, $3, $4)",
    )
    .bind(conversation.0)
    .bind(piece.message.0)
    .bind(have.cast_signed())
    .bind(more)
    .execute(tx)
    .await?;
    Ok(())
}

/// [`Database::end`] in a transaction that holds the conversation.
pub(crate) async fn end(
    tx: &mut PgConnection,
    conversation: ConversationId,
    writing: Option<MessageId>,
    message: MessageId,
    text: &str,
    how: Ending,
) -> Result<i64> {
    fits(text)?;
    if let Some(n) = ended(tx, conversation, message).await? {
        return Ok(n);
    }
    if writing != Some(message) {
        return Err(Error::No(Refusal::Unknown));
    }
    finish(tx, conversation, message, text.into(), how).await
}

/// Ends an answer that will not be finished with the text it had. Nothing when it is over already or never began.
pub(crate) async fn cut(
    tx: &mut PgConnection,
    conversation: ConversationId,
    writing: Option<MessageId>,
    message: MessageId,
    how: Ending,
) -> Result<()> {
    if writing == Some(message) {
        let text = draft(tx, conversation).await?;
        finish(tx, conversation, message, text, how).await?;
    }
    Ok(())
}

async fn ended(
    tx: &mut PgConnection,
    conversation: ConversationId,
    message: MessageId,
) -> Result<Option<i64>> {
    let n = sqlx::query_scalar(
        "select n from event where conversation_id = $1 and message_id = $2 and what = 'ended'",
    )
    .bind(conversation.0)
    .bind(message.0)
    .fetch_optional(tx)
    .await?;
    Ok(n)
}

/// Ends the answer of a conversation that is held.
async fn finish(
    tx: &mut PgConnection,
    conversation: ConversationId,
    message: MessageId,
    text: String,
    how: Ending,
) -> Result<i64> {
    let over = What::Ended { message, text, how };
    let n = append(tx, conversation, &over).await?;
    sqlx::query("delete from draft where conversation_id = $1")
        .bind(conversation.0)
        .execute(&mut *tx)
        .await?;
    sqlx::query("update conversation set writing = null where id = $1")
        .bind(conversation.0)
        .execute(tx)
        .await?;
    Ok(n)
}
