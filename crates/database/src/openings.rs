//! Conversations shown to a guest of their space, one by one. There is nothing else a guest sees.

use crate::{Database, Error, Result, conversations::standing, words::Word};
use vera_domain::access::Action;
use vera_protocol::{AccountId, ConversationId, Refusal, Role};

impl Database {
    /// Shows a conversation to one guest. Whoever may write in it decides.
    pub async fn open_to(
        &self,
        me: AccountId,
        conversation: ConversationId,
        guest: AccountId,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        if !standing(&mut tx, conversation).await?.may(Action::Open) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let found: Option<(String, bool)> = sqlx::query_as(
            "select m.role, c.chat from conversation c join membership m on m.space_id = c.space_id
             where c.id = $1 and m.account_id = $2",
        )
        .bind(conversation.0)
        .bind(guest.0)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((role, chat)) = found else {
            return Err(Error::No(Refusal::Unknown));
        };
        // A member sees what its reach says, opened or not. A chat is shown to nobody.
        if Role::read(&role)? != Role::Guest || chat {
            return Err(Error::No(Refusal::NotAllowed));
        }
        sqlx::query(
            "insert into opening (conversation_id, space_id, account_id)
             select id, space_id, $2 from conversation where id = $1
             on conflict do nothing",
        )
        .bind(conversation.0)
        .bind(guest.0)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Takes it back, at once. Closing what was not open changes nothing.
    pub async fn close_to(
        &self,
        me: AccountId,
        conversation: ConversationId,
        guest: AccountId,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        if !standing(&mut tx, conversation).await?.may(Action::Open) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        sqlx::query("delete from opening where conversation_id = $1 and account_id = $2")
            .bind(conversation.0)
            .bind(guest.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
}
