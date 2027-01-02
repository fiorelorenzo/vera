//! The account of the person whose own machine the server is on, who is let in there with no account to make: see the
//! server's `accounts::owner`.

use crate::{Database, Result, people};
use sqlx::types::Uuid;
use vera_protocol::AccountId;

/// The machine's person is the one the server was set up for: the first account there is.
const FIRST: &str = "select id, name from account order by made_at, id limit 1";

impl Database {
    /// The account of the machine's own person, and their name: nothing before they are let in the first time.
    pub async fn owner(&self) -> Result<Option<(AccountId, String)>> {
        let found: Option<(Uuid, String)> =
            sqlx::query_as(FIRST).fetch_optional(&self.gate).await?;
        Ok(found.map(|(id, name)| (AccountId(id), name)))
    }

    /// The account of the machine's own person, made if there is none, with `email` or no address when it is empty.
    /// An invitation to an account that waits for that address is spent, run out or not: what lets the person in is that
    /// they are at the machine, not its link. One for anybody else stays theirs.
    pub async fn open_owner(&self, name: &str, language: &str, email: &str) -> Result<AccountId> {
        let mut tx = self.gate.begin().await?;
        // Two at once make one account.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended('vera.owner', 0))")
            .execute(&mut *tx)
            .await?;
        // Before looking for an account: one being made from this invitation at this moment is waited for, and then
        // found. Left there when the account is there already, since nothing is committed.
        if !email.is_empty() {
            sqlx::query("delete from invite where space_id is null and lower(email) = lower($1)")
                .bind(email)
                .execute(&mut *tx)
                .await?;
        }
        let there: Option<(Uuid, String)> = sqlx::query_as(FIRST).fetch_optional(&mut *tx).await?;
        if let Some((id, _)) = there {
            return Ok(AccountId(id));
        }
        let account = AccountId::new();
        people::new_account(&mut tx, account, name, email, language).await?;
        tx.commit().await?;
        Ok(account)
    }
}
