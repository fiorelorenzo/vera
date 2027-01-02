//! A job that stopped at the limit of a plan with no model to pass to: it goes on by itself when the plan restarts,
//! or once another model can answer. Until then the words said in it wait on the server, which holds all of it: a
//! computer asleep or a server restarted meanwhile only makes it later.

use crate::{Database, Error, Result, SecretId, conversations::remember};
use vera_domain::conversation::is_chat_id;
use vera_protocol::{AccountId, ActionId, ConversationId, Refusal, runner::Order};

impl Database {
    /// A limit of `account` that ends at `back_at`, in milliseconds since 1970, stops the turn under way if nothing
    /// else serves it: the job waits for that time once the turn has failed, and not while omp still waits for it inside.
    pub async fn wait_for_plan(
        &self,
        me: AccountId,
        conversation: ConversationId,
        account: SecretId,
        back_at: i64,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        sqlx::query(
            "update conversation set limit_back = to_timestamp($2::float8 / 1000), limit_of = $3
             where id = $1 and author_id = me()",
        )
        .bind(conversation.0)
        .bind(back_at)
        .bind(account.0)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// A waiting job goes on, once: its computer is given the order, before the words that waited. Every time is
    /// counted, whatever made it go on, so that a limit that only ran out never reads as its person's doing.
    pub async fn resume(&self, me: AccountId, conversation: ConversationId) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        let waited = sqlx::query(
            "update conversation set resumes_at = null, resumed = resumed + 1
             where id = $1 and author_id = me() and resumes_at is not null",
        )
        .bind(conversation.0)
        .execute(&mut *tx)
        .await?;
        if waited.rows_affected() == 1 {
            let id = ActionId::new();
            // Which words go with it is told when it is sent.
            let order = Order::Resume { words: Vec::new() };
            remember(&mut tx, conversation, id, Some(&order)).await?;
            tx.commit().await?;
        }
        Ok(())
    }

    /// The person says what is paid by use may go on with this one: for the life of a job. A chat has no end, so there
    /// it holds until the plan it waits for restarts, or for a plan's usual window when no hour is known.
    pub async fn go_on_paid(&self, me: AccountId, conversation: ConversationId) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        let said = sqlx::query(
            "update conversation set resumed = 0, paid_until =
                 case when $2 then coalesce(resumes_at, now() + interval '5 hours') else 'infinity' end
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

    /// The person takes that yes back.
    pub async fn stop_paying(&self, me: AccountId, conversation: ConversationId) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        sqlx::query("update conversation set paid_until = null where id = $1 and author_id = me()")
            .bind(conversation.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
}
