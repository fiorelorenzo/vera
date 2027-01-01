//! Conversations shown to a guest of their space, one by one. There is nothing else a guest sees.

use crate::{
    Database, Error, Result,
    conversations::{append, hold, standing},
    words::Word,
};
use vera_domain::access::Action;
use vera_protocol::{AccountId, ConversationId, Mode, Refusal, Role, What};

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
        // Yolo does not hold where others read and write unless its author turns it on again, and the conversation
        // says that it went.
        hold(&mut tx, conversation).await?;
        let was =
            sqlx::query("update conversation set mode = 'auto' where id = $1 and mode = 'yolo'")
                .bind(conversation.0)
                .execute(&mut *tx)
                .await?;
        if was.rows_affected() == 1 {
            let said = What::Mode {
                mode: Mode::Auto,
                by: me,
            };
            let n = append(&mut tx, conversation, &said).await?;
            sqlx::query("update conversation set mode_changed = $2 where id = $1")
                .bind(conversation.0)
                .bind(n)
                .execute(&mut *tx)
                .await?;
        }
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
