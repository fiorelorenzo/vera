//! Sign-ins: what a device shows to prove who its person is. Each is a device in the list its person sees.

use crate::{Database, Result, secret, words::Word};
use sqlx::types::Uuid;
use std::time::Duration;
use vera_protocol::{
    AccountId, ComputerId, DeviceKind, DeviceSession, LetIn, ProgramDevice, SessionId, System,
};

#[derive(Debug, Clone, Copy)]
pub struct Session {
    pub id: SessionId,
    pub account: AccountId,
    pub kind: DeviceKind,
    /// How long until it ends by itself, by the database's clock.
    pub lasts: Duration,
    /// A new device: until when what is delicate is closed to it, in milliseconds since 1970.
    pub held_until: Option<i64>,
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
        let found: Option<(Uuid, Uuid, String, f64, Option<i64>)> = sqlx::query_as(
            "update session set used_at = now() where token = $1 and expires_at > now()
             returning id, account_id, kind, extract(epoch from expires_at - now())::float8,
                 case when held_until > now() then (extract(epoch from held_until) * 1000)::bigint end",
        )
        .bind(secret::hash(token).as_slice())
        .fetch_optional(&self.gate)
        .await?;
        found
            .map(|(id, account, kind, seconds, held_until)| {
                Ok(Session {
                    id: SessionId(id),
                    account: AccountId(account),
                    kind: DeviceKind::read(&kind)?,
                    lasts: Duration::from_secs_f64(seconds.max(0.0)),
                    held_until,
                })
            })
            .transpose()
    }

    /// Whether the delicate things are closed to this device now.
    pub async fn is_held(&self, session: SessionId) -> Result<bool> {
        let held: Option<bool> = sqlx::query_scalar(
            "select coalesce(held_until > now(), false) from session where id = $1",
        )
        .bind(session.0)
        .fetch_optional(&self.gate)
        .await?;
        // One that is gone gets nothing.
        Ok(held.unwrap_or(true))
    }

    /// A connection of it is still open.
    pub async fn used(&self, session: SessionId) -> Result<()> {
        sqlx::query("update session set used_at = now() where id = $1")
            .bind(session.0)
            .execute(&self.gate)
            .await?;
        Ok(())
    }

    /// Where `account` is signed in, the one used last first. `current` is the one that asks, from `network`.
    pub async fn sessions(
        &self,
        account: AccountId,
        current: SessionId,
        network: Option<&str>,
    ) -> Result<Vec<DeviceSession>> {
        type Row = (
            Uuid,
            String,
            String,
            i64,
            i64,
            Option<i64>,
            Option<String>,
            Option<String>,
        );
        let rows: Vec<Row> = sqlx::query_as(
            "select id, name, kind, (extract(epoch from used_at) * 1000)::bigint,
                    (extract(epoch from made_at) * 1000)::bigint,
                    case when held_until > now() then (extract(epoch from held_until) * 1000)::bigint end,
                    case when held_until > now() then system end,
                    case when held_until > now() then entered_from end
             from session where account_id = $1 and expires_at > now() order by used_at desc, id",
        )
        .bind(account.0)
        .fetch_all(&self.gate)
        .await?;
        rows.into_iter()
            .map(
                |(id, name, kind, used_at, made_at, held_until, system, from)| {
                    // An address of one family says nothing of one of the other.
                    let same_network = from.zip(network).and_then(|(from, now)| {
                        (from.contains(':') == now.contains(':')).then(|| from == now)
                    });
                    Ok(DeviceSession {
                        id: SessionId(id),
                        name,
                        kind: DeviceKind::read(&kind)?,
                        used_at,
                        made_at,
                        current: id == current.0,
                        held_until,
                        system: system.as_deref().map(System::read).transpose()?,
                        same_network,
                    })
                },
            )
            .collect()
    }

    /// The devices of `account` that are programs, the newest first.
    pub async fn programs(&self, account: AccountId) -> Result<Vec<ProgramDevice>> {
        let rows: Vec<(Uuid, String)> = sqlx::query_as(
            "select id, name from session where account_id = $1 and kind = $2 and expires_at > now()
             order by made_at desc, id",
        )
        .bind(account.0)
        .bind(DeviceKind::Program.word())
        .fetch_all(&self.gate)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, name)| ProgramDevice {
                id: SessionId(id),
                name,
            })
            .collect())
    }

    /// Signs out one device of `account`. Its connections are closed by whoever serves them, and the database takes back
    /// the tokens of the account's runners in the same transaction. `None` when it was not one of theirs; otherwise the
    /// computers it had let in, which stay signed in.
    pub async fn sign_out(
        &self,
        account: AccountId,
        session: SessionId,
    ) -> Result<Option<Vec<LetIn>>> {
        let done = sqlx::query("delete from session where id = $1 and account_id = $2")
            .bind(session.0)
            .bind(account.0)
            .execute(&self.gate)
            .await?;
        let computers = self.let_in_by(account, &[session.0]).await?;
        // One already signed out still answers while a computer it let in is there: whoever asked and lost the reply
        // has not been asked about it yet.
        if done.rows_affected() == 0 && computers.is_empty() {
            return Ok(None);
        }
        Ok(Some(computers))
    }

    /// Signs out every device of `account` but `keep`, the same way. Gives the computers they had let in that are
    /// still signed in.
    pub async fn sign_out_others(&self, account: AccountId, keep: SessionId) -> Result<Vec<LetIn>> {
        let gone: Vec<Uuid> = sqlx::query_scalar(
            "delete from session where account_id = $1 and id <> $2 returning id",
        )
        .bind(account.0)
        .bind(keep.0)
        .fetch_all(&self.gate)
        .await?;
        // A device that signed itself out before comes back as a new one: "the others" are all but this.
        sqlx::query("delete from known_device where account_id = $1")
            .bind(account.0)
            .execute(&self.gate)
            .await?;
        self.let_in_by(account, &gone).await
    }

    async fn let_in_by(&self, account: AccountId, sessions: &[Uuid]) -> Result<Vec<LetIn>> {
        let rows: Vec<(Uuid, String)> = sqlx::query_as(
            "select id, name from computer where account_id = $1 and let_in_by = any($2) order by made_at, id",
        )
        .bind(account.0)
        .bind(sessions)
        .fetch_all(&self.gate)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, name)| LetIn {
                id: ComputerId(id),
                name,
            })
            .collect())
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
