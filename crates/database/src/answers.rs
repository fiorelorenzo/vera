//! An answer of an agent while it is written: it begins, grows in pieces and ends.
//!
//! These are for the runner, which will call them with the account of the person its agent works for: an agent has
//! that person's rights and no more.

use crate::{
    Database, Error, Result,
    conversations::{append, draft, first_of, fits, hold, standing},
};
use sqlx::{PgConnection, Postgres, Transaction};
use vera_domain::access::Action;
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
        let author = Author::Agent(agent);
        if let Some(first) = first_of(&mut tx, conversation, message).await? {
            return if first.author == author {
                Ok(first.n)
            } else {
                Err(Error::No(Refusal::Unknown))
            };
        }
        if let Some(left) = writing {
            let text = draft(&mut tx, conversation).await?;
            finish(&mut tx, conversation, left, text, Ending::Failed).await?;
        }
        let began = What::Began { message, author };
        let n = append(&mut tx, conversation, &began).await?;
        sqlx::query("update conversation set writing = $2 where id = $1")
            .bind(conversation.0)
            .bind(message.0)
            .execute(&mut *tx)
            .await?;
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
        fits(&piece.text)?;
        let (mut tx, writing) = self.writer(me, conversation).await?;
        if writing != Some(piece.message) {
            return match ended(&mut tx, conversation, piece.message).await? {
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
        if piece.from > have {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let fresh = usize::try_from(have - piece.from)
            .ok()
            .and_then(|known| piece.text.get(known..))
            .filter(|fresh| !fresh.is_empty());
        let Some(fresh) = fresh else { return Ok(()) };
        if have + fresh.len() as u64 > LONGEST_MESSAGE as u64 {
            return Err(Error::No(Refusal::TooLong));
        }
        sqlx::query("insert into draft (conversation_id, from_byte, text) values ($1, $2, $3)")
            .bind(conversation.0)
            .bind(have.cast_signed())
            .bind(fresh)
            .execute(&mut *tx)
            .await?;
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
        fits(text)?;
        let (mut tx, writing) = self.writer(me, conversation).await?;
        if let Some(n) = ended(&mut tx, conversation, message).await? {
            return Ok(n);
        }
        if writing != Some(message) {
            return Err(Error::No(Refusal::Unknown));
        }
        let n = finish(&mut tx, conversation, message, text.into(), how).await?;
        tx.commit().await?;
        Ok(n)
    }

    /// The part of the answer being written that starts at byte `from`, while it is there.
    pub async fn piece_at(
        &self,
        me: AccountId,
        conversation: ConversationId,
        from: u64,
    ) -> Result<Option<Piece>> {
        let mut tx = self.seen_by(me).await?;
        standing(&mut tx, conversation).await?;
        let found: Option<(sqlx::types::Uuid, String)> = sqlx::query_as(
            "select c.writing, d.text from draft d join conversation c on c.id = d.conversation_id
             where d.conversation_id = $1 and d.from_byte = $2 and c.writing is not null",
        )
        .bind(conversation.0)
        .bind(from.cast_signed())
        .fetch_optional(&mut *tx)
        .await?;
        Ok(found.map(|(message, text)| Piece {
            message: MessageId(message),
            from,
            text,
        }))
    }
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
