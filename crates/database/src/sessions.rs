//! Sign-ins: what a device shows to prove who its person is.

use crate::{Database, Result};
use sha2::{Digest, Sha256};
use sqlx::types::Uuid;
use std::time::Duration;
use vera_protocol::AccountId;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SessionId(pub Uuid);

#[derive(Debug, Clone, Copy)]
pub struct Session {
    pub id: SessionId,
    pub account: AccountId,
    /// How long until it ends by itself, by the database's clock.
    pub lasts: Duration,
}

/// 32 random bytes would not gain from a slow hash: nobody can guess them.
fn hash(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

impl Database {
    /// The token is given here once and kept nowhere. Whoever calls it has already decided who the person is.
    pub async fn open_session(&self, account: AccountId) -> Result<(SessionId, String)> {
        let mut random = [0; 32];
        getrandom::fill(&mut random).expect("the system gives no random numbers");
        let token: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let id = Uuid::now_v7();
        sqlx::query("insert into session (id, token, account_id) values ($1, $2, $3)")
            .bind(id)
            .bind(hash(&token).as_slice())
            .bind(account.0)
            .execute(&self.gate)
            .await?;
        Ok((SessionId(id), token))
    }

    /// The session of this token, unless it is closed or over.
    pub async fn session(&self, token: &str) -> Result<Option<Session>> {
        let found: Option<(Uuid, Uuid, f64)> = sqlx::query_as(
            "select id, account_id, extract(epoch from expires_at - now())::float8
             from session where token = $1 and expires_at > now()",
        )
        .bind(hash(token).as_slice())
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(|(id, account, seconds)| Session {
            id: SessionId(id),
            account: AccountId(account),
            lasts: Duration::from_secs_f64(seconds.max(0.0)),
        }))
    }

    /// Open connections of it are closed by whoever serves them.
    pub async fn close_session(&self, session: SessionId) -> Result<()> {
        sqlx::query("delete from session where id = $1")
            .bind(session.0)
            .execute(&self.gate)
            .await?;
        Ok(())
    }
}
