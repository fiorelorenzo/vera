//! The tokens of runners: given to one, naming what it may ask for, until an end or until taken back.

use crate::{Database, Error, Result, SecretId, may, secrets::who};
use sqlx::types::Uuid;
use std::time::Duration;
use vera_domain::access::Action;
use vera_protocol::{AccountId, ConversationId, Reach, Refusal, Role, SessionId};
use vera_vault::Token;

/// The longest a token lives. A runner that goes on asks for a new one.
pub const LONGEST_TOKEN: Duration = Duration::from_secs(12 * 60 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TokenId(pub Uuid);

/// One thing a token opens. Named by what cannot be mistaken: two secrets may have the same name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Thing {
    Secret(SecretId),
    /// A model provider, by the id omp gives it.
    Provider(String),
}

/// What a good token stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Grant {
    pub id: TokenId,
    /// Whoever gave it: the runner acts as them, within what the token names and what they may still do.
    pub account: AccountId,
    /// How long until it ends by itself, by the database's clock.
    pub lasts: Duration,
    /// The conversation whose job it was given for, when it was given to a computer.
    pub conversation: Option<ConversationId>,
}

/// A token as its person's list shows it. The token itself is not there to show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenInfo {
    pub id: TokenId,
    pub things: Vec<Thing>,
    /// When it ends by itself, in milliseconds since 1970 by the database's clock.
    pub ends: i64,
}

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    account_id: Uuid,
    secrets: Vec<Uuid>,
    providers: Vec<String>,
    ends: i64,
}

/// A token is a private record of whoever gave it.
fn may_hold(actor: AccountId, gave: Option<Uuid>, action: Action) -> bool {
    let role = gave.filter(|gave| *gave == actor.0).map(|_| Role::Owner);
    may(who(role, true), Reach::Private, action)
}

impl Database {
    /// A token of `actor` for these things, for this long, [`LONGEST_TOKEN`] at most, asked with `session`. It is
    /// given here once and only its hash is kept. Nothing when that session is over: it is held until the token is
    /// made, so that signing it out takes the token too.
    pub async fn give_token(
        &self,
        actor: AccountId,
        session: SessionId,
        things: &[Thing],
        lasts: Duration,
    ) -> Result<Option<(TokenId, Token)>> {
        if things.is_empty() {
            return Err(Error::No(Refusal::NotAllowed));
        }
        if lasts > LONGEST_TOKEN {
            return Err(Error::No(Refusal::TooLong));
        }
        let (mut secrets, mut providers) = (Vec::new(), Vec::new());
        for thing in things {
            match thing {
                Thing::Secret(id) => secrets.push(id.0),
                Thing::Provider(provider) => providers.push(provider.as_str()),
            }
        }
        let token = Token::new()?;
        let id = Uuid::now_v7();
        let mut tx = self.seen_by(actor).await?;
        let there: bool = sqlx::query_scalar("select hold_session($1)")
            .bind(session.0)
            .fetch_one(&mut *tx)
            .await?;
        if !there {
            return Ok(None);
        }
        sqlx::query(
            "insert into runner_token (id, token, account_id, secrets, providers, expires_at)
             values ($1, $2, me(), $3, $4, now() + make_interval(secs => $5))",
        )
        .bind(id)
        .bind(Token::hash(token.expose()).as_slice())
        .bind(secrets)
        .bind(providers)
        .bind(lasts.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some((TokenId(id), token)))
    }

    /// What this token grants of `thing`: nothing when it does not name it, is over or was taken back. Asked every
    /// time, so that taking a token back stops it at once.
    pub async fn token_grant(&self, token: &str, thing: &Thing) -> Result<Option<Grant>> {
        let (secret, provider) = match thing {
            Thing::Secret(id) => (Some(id.0), None),
            Thing::Provider(provider) => (None, Some(provider.as_str())),
        };
        let found: Option<(Uuid, Uuid, f64, Option<Uuid>)> = sqlx::query_as(
            "select id, account_id, extract(epoch from expires_at - now())::float8, conversation_id
             from runner_token
             where token = $1 and expires_at > now() and ($2 = any(secrets) or $3 = any(providers))",
        )
        .bind(Token::hash(token).as_slice())
        .bind(secret)
        .bind(provider)
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(|(id, account, seconds, conversation)| Grant {
            id: TokenId(id),
            account: AccountId(account),
            lasts: Duration::from_secs_f64(seconds.max(0.0)),
            conversation: conversation.map(ConversationId),
        }))
    }

    /// The tokens of `actor` that still work, the oldest first.
    pub async fn tokens(&self, actor: AccountId) -> Result<Vec<TokenInfo>> {
        let mut tx = self.seen_by(actor).await?;
        let rows: Vec<Row> = sqlx::query_as(
            "select id, account_id, secrets, providers,
                    (extract(epoch from expires_at) * 1000)::bigint as ends
             from runner_token where expires_at > now() order by made_at, id",
        )
        .fetch_all(&mut *tx)
        .await?;
        Ok(rows
            .into_iter()
            .filter(|row| may_hold(actor, Some(row.account_id), Action::Read))
            .map(|row| TokenInfo {
                id: TokenId(row.id),
                things: row
                    .secrets
                    .into_iter()
                    .map(|id| Thing::Secret(SecretId(id)))
                    .chain(row.providers.into_iter().map(Thing::Provider))
                    .collect(),
                ends: row.ends,
            })
            .collect())
    }

    /// Takes a token back. Only whoever gave it can.
    pub async fn revoke_token(&self, actor: AccountId, id: TokenId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        let gave: Option<Uuid> =
            sqlx::query_scalar("select account_id from runner_token where id = $1")
                .bind(id.0)
                .fetch_optional(&mut *tx)
                .await?;
        if !may_hold(actor, gave, Action::Write) {
            return Err(Error::No(Refusal::Unknown));
        }
        let removed = sqlx::query("delete from runner_token where id = $1")
            .bind(id.0)
            .execute(&mut *tx)
            .await?;
        if removed.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }

    /// Takes back every token of `actor`, as after a lost computer. Gives how many there were.
    pub async fn revoke_tokens(&self, actor: AccountId) -> Result<u64> {
        let mut tx = self.seen_by(actor).await?;
        let removed = sqlx::query("delete from runner_token where account_id = $1")
            .bind(actor.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(removed.rows_affected())
    }
}
