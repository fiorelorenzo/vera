//! The tokens of runners: given to one, naming what it may ask for, until an end or until taken back.

use crate::{Database, Error, Result, may};
use sqlx::types::Uuid;
use std::time::Duration;
use vera_domain::access::Action;
use vera_protocol::{AccountId, Reach, Refusal, Role};
use vera_vault::Token;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TokenId(pub Uuid);

/// What a good token stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Grant {
    pub id: TokenId,
    /// Whoever gave it: the runner acts as them, within what the token names and what they may still do.
    pub account: AccountId,
    /// How long until it ends by itself, by the database's clock.
    pub lasts: Duration,
}

impl Database {
    /// A token of `actor` for these things, for this long. It is given here once and only its hash is kept.
    pub async fn give_token(
        &self,
        actor: AccountId,
        things: &[&str],
        lasts: Duration,
    ) -> Result<(TokenId, Token)> {
        if things.is_empty() {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let token = Token::new()?;
        let id = Uuid::now_v7();
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "insert into runner_token (id, token, account_id, things, expires_at)
             values ($1, $2, me(), $3, now() + make_interval(secs => $4))",
        )
        .bind(id)
        .bind(Token::hash(token.expose()).as_slice())
        .bind(things)
        .bind(lasts.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok((TokenId(id), token))
    }

    /// What this token grants of `thing`: nothing when it does not name it, is over or was taken back. Asked every
    /// time, so that taking a token back stops it at once.
    pub async fn token_grant(&self, token: &str, thing: &str) -> Result<Option<Grant>> {
        let found: Option<(Uuid, Uuid, f64)> = sqlx::query_as(
            "select id, account_id, extract(epoch from expires_at - now())::float8
             from runner_token where token = $1 and expires_at > now() and $2 = any(things)",
        )
        .bind(Token::hash(token).as_slice())
        .bind(thing)
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(|(id, account, seconds)| Grant {
            id: TokenId(id),
            account: AccountId(account),
            lasts: Duration::from_secs_f64(seconds.max(0.0)),
        }))
    }

    /// Takes a token back. Only whoever gave it can.
    pub async fn revoke_token(&self, actor: AccountId, id: TokenId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        let gave: Option<Uuid> =
            sqlx::query_scalar("select account_id from runner_token where id = $1")
                .bind(id.0)
                .fetch_optional(&mut *tx)
                .await?;
        let role = gave.filter(|gave| *gave == actor.0).map(|_| Role::Owner);
        if !may(role, true, Reach::Private, Action::Write) {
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
}
