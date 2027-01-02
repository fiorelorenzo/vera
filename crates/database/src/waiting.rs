//! A job that stopped at the limit of a plan with no model to pass to: it goes on by itself when the plan restarts,
//! or once another model can answer. Until then the words said in it wait on the server, which holds all of it: a
//! computer asleep or a server restarted meanwhile only makes it later.

use crate::{Database, Error, Result, conversations::remember};
use vera_domain::conversation::is_chat_id;
use vera_protocol::{AccountId, ActionId, ConversationId, Refusal, runner::Order};

impl Database {
    /// A limit that ends at `back_at`, in milliseconds since 1970, stops the turn under way if nothing else serves it:
    /// the job waits for that time once the turn has failed, and not while omp still waits for it inside.
    pub async fn wait_for_plan(
        &self,
        me: AccountId,
        conversation: ConversationId,
        back_at: i64,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        sqlx::query(
            "update conversation set limit_back = to_timestamp($2::float8 / 1000)
             where id = $1 and author_id = me()",
        )
        .bind(conversation.0)
        .bind(back_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// A waiting job goes on, once: its computer is given the order, before the words that waited.
    pub async fn resume(&self, me: AccountId, conversation: ConversationId) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        let waited = sqlx::query(
            "update conversation set resumes_at = null
             where id = $1 and author_id = me() and resumes_at is not null",
        )
        .bind(conversation.0)
        .execute(&mut *tx)
        .await?;
        if waited.rows_affected() == 1 {
            let id = ActionId::new();
            remember(&mut tx, conversation, id, Some(&Order::Resume)).await?;
            tx.commit().await?;
        }
        Ok(())
    }

    /// The person says what is paid by use may go on with this one: for the life of a job, and for a chat, which has
    /// no end, until the plan it waits for restarts.
    pub async fn go_on_paid(&self, me: AccountId, conversation: ConversationId) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        let said = sqlx::query(
            "update conversation
             set paid_until = coalesce(case when $2 then resumes_at end, 'infinity')
             where id = $1 and author_id = me() and agent_id is not null",
        )
        .bind(conversation.0)
        .bind(is_chat_id(conversation))
        .execute(&mut *tx)
        .await?;
        if said.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }
}
