//! Sign-ins: what a device shows to prove who its person is. Each is a device in the list its person sees.

use crate::{Database, Result, secret, words::Word};
use sqlx::types::Uuid;
use std::time::Duration;
use vera_protocol::{AccountId, DeviceKind, DeviceSession, SessionId};

#[derive(Debug, Clone, Copy)]
pub struct Session {
    pub id: SessionId,
    pub account: AccountId,
    pub kind: DeviceKind,
    /// How long until it ends by itself, by the database's clock.
    pub lasts: Duration,
}

impl Database {
    /// The token is given here once and kept nowhere. Whoever calls it has already decided who the person is.
    pub async fn open_session(
        &self,
        account: AccountId,
        name: &str,
        kind: DeviceKind,
    ) -> Result<(SessionId, String)> {
        open(&self.gate, account, name, kind).await
    }

    /// The session of this token, unless it is closed or over. It was used now.
    pub async fn session(&self, token: &str) -> Result<Option<Session>> {
        let found: Option<(Uuid, Uuid, String, f64)> = sqlx::query_as(
            "update session set used_at = now() where token = $1 and expires_at > now()
             returning id, account_id, kind, extract(epoch from expires_at - now())::float8",
        )
        .bind(secret::hash(token).as_slice())
        .fetch_optional(&self.gate)
        .await?;
        found
            .map(|(id, account, kind, seconds)| {
                Ok(Session {
                    id: SessionId(id),
                    account: AccountId(account),
                    kind: DeviceKind::read(&kind)?,
                    lasts: Duration::from_secs_f64(seconds.max(0.0)),
                })
            })
            .transpose()
    }

    /// A connection of it is still open.
    pub async fn used(&self, session: SessionId) -> Result<()> {
        sqlx::query("update session set used_at = now() where id = $1")
            .bind(session.0)
            .execute(&self.gate)
            .await?;
        Ok(())
    }

    /// Where `account` is signed in, the one used last first. `current` is the one that asks.
    pub async fn sessions(
        &self,
        account: AccountId,
        current: SessionId,
    ) -> Result<Vec<DeviceSession>> {
        let rows: Vec<(Uuid, String, String, i64, i64)> = sqlx::query_as(
            "select id, name, kind, (extract(epoch from used_at) * 1000)::bigint,
                    (extract(epoch from made_at) * 1000)::bigint
             from session where account_id = $1 and expires_at > now() order by used_at desc, id",
        )
        .bind(account.0)
        .fetch_all(&self.gate)
        .await?;
        rows.into_iter()
            .map(|(id, name, kind, used_at, made_at)| {
                Ok(DeviceSession {
                    id: SessionId(id),
                    name,
                    kind: DeviceKind::read(&kind)?,
                    used_at,
                    made_at,
                    current: id == current.0,
                })
            })
            .collect()
    }

    /// Signs out one device of `account`. Its connections are closed by whoever serves them, and the tokens of the
    /// account's runners are taken back: one may be on that device. Says whether it was one of theirs.
    pub async fn sign_out(&self, account: AccountId, session: SessionId) -> Result<bool> {
        let done = sqlx::query("delete from session where id = $1 and account_id = $2")
            .bind(session.0)
            .bind(account.0)
            .execute(&self.gate)
            .await?;
        let theirs = done.rows_affected() == 1;
        if theirs {
            self.revoke_tokens(account).await?;
        }
        Ok(theirs)
    }

    /// Signs out every device of `account` but `keep`, the same way.
    pub async fn sign_out_others(&self, account: AccountId, keep: SessionId) -> Result<()> {
        sqlx::query("delete from session where account_id = $1 and id <> $2")
            .bind(account.0)
            .bind(keep.0)
            .execute(&self.gate)
            .await?;
        self.revoke_tokens(account).await?;
        Ok(())
    }
}

pub(crate) async fn open(
    db: impl sqlx::PgExecutor<'_>,
    account: AccountId,
    name: &str,
    kind: DeviceKind,
) -> Result<(SessionId, String)> {
    let token = secret::new();
    let id = Uuid::now_v7();
    sqlx::query(
        "insert into session (id, token, account_id, name, kind) values ($1, $2, $3, $4, $5)",
    )
    .bind(id)
    .bind(secret::hash(&token).as_slice())
    .bind(account.0)
    .bind(name)
    .bind(kind.word())
    .execute(db)
    .await?;
    Ok((SessionId(id), token))
}
