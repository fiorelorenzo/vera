//! Coming back after losing every way in: a code kept on paper, or a request by mail that waits a day.
//!
//! The threat the rules answer: somebody who reads the person's mail for a day must not get their vault or their
//! computers in silence. A code is the person's own, made to be a way in, and is taken as one; a mail proves far less.
//!
//! What each way does to what was there, once the new passkey is made:
//!
//! | What was there | With a code | By mail, after the wait |
//! |---|---|---|
//! | Passkeys and outside sign-ins | Stay | Stay: they are how the person comes back if it was not them |
//! | Devices signed in | Stay | All signed out, which nobody misses in silence; a signed-out copy keeps words never sent |
//! | Computers | Stay | Removed: nothing runs on them for whoever came in; each is let in again with its code |
//! | Vault and model accounts | Stay | What was there before is not opened for seven days; what is added after works |
//! | Ways in made before | Stay removable | Not removable while the vault is held |
//! | Codes | The one used is spent | The old ones stay, and only they can end the hold; new ones wait for the hold to end |
//!
//! The hold ends at once when somebody signs in with a passkey, an outside account or a code that was there before it:
//! that is the person, and whoever read their mail has none of them. Coming back by mail again while held closes what
//! was added since, and does not make the passkey of the first time into one of before.

use crate::{Database, Error, Result, secret};
use sha2::{Digest, Sha256};
use sqlx::types::Uuid;
use vera_protocol::{AccountId, ComputerId, Refusal, SessionId};

/// How long the vault of before stays closed after coming back by mail.
pub const HELD_DAYS: i32 = 7;
/// How many codes are given at once.
pub const CODES: usize = 8;
/// After somebody says a request was not theirs, how long before another is taken.
const QUIET_HOURS: i32 = 24;

/// What the request by mail needs, for the mail that tells of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asked {
    pub account: AccountId,
    pub email: String,
    pub language: String,
    /// The secret of "it was not me".
    pub stop: String,
    /// Milliseconds since 1970.
    pub ready_at: i64,
}

/// A link that the wait is over for, to be mailed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    pub account: AccountId,
    pub email: String,
    pub language: String,
    pub link: String,
    pub stop: String,
}

/// Where an account stands about coming back.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Standing {
    /// Codes never used, once any were made.
    pub codes_left: Option<u32>,
    /// A request by mail that waits: when it was asked and when its link leaves, in milliseconds since 1970.
    pub asked: Option<(i64, i64)>,
    /// Until when the vault of before is closed, in milliseconds since 1970.
    pub held_until: Option<i64>,
    /// When a code was used, if it was in the last week, in milliseconds since 1970.
    pub code_used_at: Option<i64>,
}

/// The hash a code is kept as: of the account with it, so that the same code of two people is not the same line.
fn code_hash(account: AccountId, code: &str) -> [u8; 32] {
    Sha256::new()
        .chain_update(account.0.as_bytes())
        .chain_update(normal(code))
        .finalize()
        .into()
}

/// A code as it is compared: capitals, and nothing of how it was spaced.
fn normal(code: &str) -> String {
    code.chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// Twelve signs that do not look like one another, about 58 bits: too many to guess, through the limits or from a copy
/// of the table.
fn code() -> String {
    const SIGNS: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";
    let mut code = String::new();
    let mut signs = 0;
    while signs < 12 {
        let byte = getrandom::u32().expect("the system gives no random numbers") as usize;
        // Numbers past the last whole round of the signs would make the first ones more likely.
        if byte < u32::MAX as usize / SIGNS.len() * SIGNS.len() {
            if signs > 0 && signs % 4 == 0 {
                code.push('-');
            }
            code.push(SIGNS[byte % SIGNS.len()] as char);
            signs += 1;
        }
    }
    code
}

impl Database {
    /// New codes, which cancel the ones before, on the proof that the person is there. While the vault is held they
    /// are refused: new codes would end the way back of whoever the request was not from.
    pub async fn new_codes(&self, account: AccountId, proof: &str) -> Result<Vec<String>> {
        let mut tx = self.gate.begin().await?;
        crate::sign_ins::spend(&mut tx, account, proof).await?;
        let held: bool = sqlx::query_scalar(
            "select coalesce(held_until > now(), false) from account where id = $1",
        )
        .bind(account.0)
        .fetch_one(&mut *tx)
        .await?;
        if held {
            return Err(Error::Held);
        }
        sqlx::query("delete from recovery_code where account_id = $1")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        let codes: Vec<String> = (0..CODES).map(|_| code()).collect();
        for code in &codes {
            sqlx::query("insert into recovery_code (account_id, code) values ($1, $2)")
                .bind(account.0)
                .bind(code_hash(account, code).as_slice())
                .execute(&mut *tx)
                .await?;
        }
        sqlx::query("update account set codes_made_at = now() where id = $1")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(codes)
    }

    /// Takes a code of the account of `email`, once. A code that was there before a hold ends it.
    pub async fn use_code(&self, email: &str, code: &str) -> Result<Option<AccountId>> {
        let mut tx = self.gate.begin().await?;
        let found: Option<Uuid> =
            sqlx::query_scalar("select id from account where lower(email) = lower($1) for update")
                .bind(email)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(account) = found.map(AccountId) else {
            return Ok(None);
        };
        let made: Option<i64> = sqlx::query_scalar(
            "update recovery_code set used_at = now() where account_id = $1 and code = $2 and used_at is null
             returning (extract(epoch from made_at) * 1000000)::bigint",
        )
        .bind(account.0)
        .bind(code_hash(account, code).as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        let Some(made) = made else { return Ok(None) };
        release(&mut tx, account, made).await?;
        sqlx::query("update account set code_used_at = now() where id = $1")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        // Whoever has a code has a way in: a request by mail waiting for this account is not needed.
        sqlx::query("delete from way_back where account_id = $1 and refused_at is null")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Some(account))
    }

    /// The passkey of somebody who used a code, on the leave that the code gave them in this browser, once.
    pub async fn passkey_after_code(&self, leave: &str, id: &[u8], key: &str) -> Result<AccountId> {
        let mut tx = self.gate.begin().await?;
        let account: Option<String> = sqlx::query_scalar(
            "delete from flow where token = $1 and kind = 'newway' and expires_at > now() returning state",
        )
        .bind(secret::hash(leave).as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        let account: Uuid = account
            .and_then(|account| account.parse().ok())
            .ok_or(Error::No(Refusal::Unknown))?;
        sqlx::query("insert into passkey (id, account_id, key) values ($1, $2, $3)")
            .bind(id)
            .bind(account)
            .bind(key)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(AccountId(account))
    }

    /// Asks to come back by mail to the account of `email`. Nothing when there is none, when a request already waits
    /// (which keeps its time) or when one was refused a moment ago: whoever asked is told the same in every case.
    pub async fn ask_back(&self, email: &str) -> Result<Option<Asked>> {
        let mut tx = self.gate.begin().await?;
        let found: Option<(Uuid, String, String)> = sqlx::query_as(
            "select id, email, language from account where lower(email) = lower($1) for update",
        )
        .bind(email)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((account, email, language)) = found else {
            return Ok(None);
        };
        // Over: refused long enough ago, or its link ran out unused.
        sqlx::query(
            "delete from way_back where account_id = $1
               and (refused_at < now() - make_interval(hours => $2) or link_expires_at < now())",
        )
        .bind(account)
        .bind(QUIET_HOURS)
        .execute(&mut *tx)
        .await?;
        let stop = secret::new();
        let ready: Option<i64> = sqlx::query_scalar(
            "insert into way_back (account_id, stop) values ($1, $2) on conflict (account_id) do nothing
             returning (extract(epoch from ready_at) * 1000)::bigint",
        )
        .bind(account)
        .bind(secret::hash(&stop).as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(ready.map(|ready_at| Asked {
            account: AccountId(account),
            email,
            language,
            stop,
            ready_at,
        }))
    }

    /// The requests whose wait is over and whose link has not left, each with a link made now that works for an hour
    /// and a new "it was not me". A request whose link ran out is forgotten.
    pub async fn links_due(&self) -> Result<Vec<Due>> {
        sqlx::query("delete from way_back where link_expires_at < now()")
            .execute(&self.gate)
            .await?;
        let waiting: Vec<(Uuid, String, String)> = sqlx::query_as(
            "select w.account_id, a.email, a.language from way_back w join account a on a.id = w.account_id
             where w.ready_at <= now() and w.link is null and w.refused_at is null",
        )
        .fetch_all(&self.gate)
        .await?;
        let mut due = Vec::new();
        for (account, email, language) in waiting {
            let (link, stop) = (secret::new(), secret::new());
            // One server sends it, and not one refused meanwhile.
            let taken = sqlx::query(
                "update way_back set link = $2, stop_again = $3, link_expires_at = now() + interval '1 hour'
                 where account_id = $1 and link is null and refused_at is null and ready_at <= now()",
            )
            .bind(account)
            .bind(secret::hash(&link).as_slice())
            .bind(secret::hash(&stop).as_slice())
            .execute(&self.gate)
            .await?;
            if taken.rows_affected() == 1 {
                due.push(Due {
                    account: AccountId(account),
                    email,
                    language,
                    link,
                    stop,
                });
            }
        }
        Ok(due)
    }

    /// A link whose mail did not leave is made again at the next round.
    pub async fn link_not_sent(&self, account: AccountId) -> Result<()> {
        sqlx::query(
            "update way_back set link = null, link_expires_at = null where account_id = $1",
        )
        .bind(account.0)
        .execute(&self.gate)
        .await?;
        Ok(())
    }

    /// The account that this link lets back in, while it works.
    pub async fn link_account(&self, link: &str) -> Result<Option<AccountId>> {
        let found: Option<Uuid> = sqlx::query_scalar(
            "select account_id from way_back where link = $1 and link_expires_at > now() and refused_at is null",
        )
        .bind(secret::hash(link).as_slice())
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(AccountId))
    }

    /// "It was not me", from the mail: ends the request and quiets the next ones. The account it was about.
    pub async fn stop_by_mail(&self, stop: &str) -> Result<Option<AccountId>> {
        let found: Option<Uuid> = sqlx::query_scalar(
            "update way_back set refused_at = now(), link = null, link_expires_at = null
             where (stop = $1 or stop_again = $1) and refused_at is null returning account_id",
        )
        .bind(secret::hash(stop).as_slice())
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(AccountId))
    }

    /// "It was not me", from a device of the person. False when nothing waited.
    pub async fn stop_from_device(&self, account: AccountId) -> Result<bool> {
        let done = sqlx::query(
            "update way_back set refused_at = now(), link = null, link_expires_at = null
             where account_id = $1 and refused_at is null",
        )
        .bind(account.0)
        .execute(&self.gate)
        .await?;
        Ok(done.rows_affected() == 1)
    }

    /// Lets back in whoever holds the link, with the new passkey they made, and does to what was there what the table
    /// at the top of this file says. Their computers are removed first, so that none is left if the rest fails.
    pub async fn come_back(&self, link: &str, id: &[u8], key: &str) -> Result<AccountId> {
        let account = self
            .link_account(link)
            .await?
            .ok_or(Error::No(Refusal::Unknown))?;
        let computers: Vec<Uuid> =
            sqlx::query_scalar("select id from computer where account_id = $1")
                .bind(account.0)
                .fetch_all(&self.gate)
                .await?;
        for computer in computers {
            self.remove_computer(account, ComputerId(computer)).await?;
        }
        let mut tx = self.gate.begin().await?;
        sqlx::query("select from account where id = $1 for update")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        let taken = sqlx::query(
            "delete from way_back where link = $1 and link_expires_at > now() and refused_at is null",
        )
        .bind(secret::hash(link).as_slice())
        .execute(&mut *tx)
        .await?;
        if taken.rows_affected() != 1 {
            return Err(Error::No(Refusal::Unknown));
        }
        // Held before the passkey is made: it is of after, and does not end the hold.
        sqlx::query(
            "update account set held_since = clock_timestamp(),
                 held_ways_since = case when held_until > now() then held_ways_since else clock_timestamp() end,
                 held_until = clock_timestamp() + make_interval(days => $2) where id = $1",
        )
        .bind(account.0)
        .bind(HELD_DAYS)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "insert into passkey (id, account_id, key, made_at) values ($1, $2, $3, clock_timestamp())",
        )
        .bind(id)
        .bind(account.0)
        .bind(key)
        .execute(&mut *tx)
        .await?;
        // Their connections are closed by whoever serves them, and computers asking to be let in go with them.
        sqlx::query("delete from session where account_id = $1")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(account)
    }

    /// A sign-in with a way that was there before the hold ends it: that is the person. `made_at` is of the way used.
    pub async fn signed_in_with_passkey(&self, account: AccountId, id: &[u8]) -> Result<()> {
        self.signed_in_with(account, "select (extract(epoch from made_at) * 1000000)::bigint from passkey where account_id = $1 and id = $2", id).await
    }

    pub async fn signed_in_with_outside(&self, account: AccountId, issuer: &str) -> Result<()> {
        self.signed_in_with(account, "select (extract(epoch from made_at) * 1000000)::bigint from identity where account_id = $1 and issuer = convert_from($2, 'UTF8')", issuer.as_bytes()).await
    }

    async fn signed_in_with(
        &self,
        account: AccountId,
        made: &'static str,
        of: &[u8],
    ) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        let made: Option<i64> = sqlx::query_scalar(made)
            .bind(account.0)
            .bind(of)
            .fetch_optional(&mut *tx)
            .await?;
        if let Some(made) = made {
            release(&mut tx, account, made).await?;
            // They have a way in: a request by mail that waits is not theirs, or not needed.
            sqlx::query("delete from way_back where account_id = $1 and refused_at is null")
                .bind(account.0)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn standing(&self, account: AccountId) -> Result<Standing> {
        type Row = (
            bool,
            i64,
            Option<i64>,
            Option<i64>,
            Option<i64>,
            Option<i64>,
        );
        let (made, left, asked_at, ready_at, held_until, code_used_at): Row = sqlx::query_as(
            "select a.codes_made_at is not null,
                 (select count(*) from recovery_code where account_id = a.id and used_at is null),
                 (extract(epoch from w.asked_at) * 1000)::bigint, (extract(epoch from w.ready_at) * 1000)::bigint,
                 case when a.held_until > now() then (extract(epoch from a.held_until) * 1000)::bigint end,
                 case when a.code_used_at > now() - interval '7 days'
                     then (extract(epoch from a.code_used_at) * 1000)::bigint end
             from account a left join way_back w on w.account_id = a.id and w.refused_at is null
                 and coalesce(w.link_expires_at > now(), true)
             where a.id = $1",
        )
        .bind(account.0)
        .fetch_optional(&self.gate)
        .await?
        .ok_or(Error::No(Refusal::Unknown))?;
        Ok(Standing {
            codes_left: made.then(|| u32::try_from(left).unwrap_or_default()),
            asked: asked_at.zip(ready_at),
            held_until,
            code_used_at,
        })
    }

    /// While the vault of before is closed to `actor`: since when, in microseconds since 1970. What was put there
    /// earlier is not opened.
    pub(crate) async fn held_since(&self, actor: AccountId) -> Result<Option<i64>> {
        Ok(sqlx::query_scalar(
            "select case when held_until > now() then (extract(epoch from held_since) * 1000000)::bigint end
             from account where id = $1",
        )
        .bind(actor.0)
        .fetch_optional(&self.gate)
        .await?
        .flatten())
    }

    /// The devices of the account, to be told at once of what waits for them.
    pub async fn sessions_of(&self, account: AccountId) -> Result<Vec<SessionId>> {
        let ids: Vec<Uuid> = sqlx::query_scalar("select id from session where account_id = $1")
            .bind(account.0)
            .fetch_all(&self.gate)
            .await?;
        Ok(ids.into_iter().map(SessionId).collect())
    }
}

/// Ends the hold when what was used was there before it. `made` is in microseconds since 1970.
async fn release(tx: &mut sqlx::PgConnection, account: AccountId, made: i64) -> Result<()> {
    sqlx::query(
        "update account set held_since = null, held_ways_since = null, held_until = null
         where id = $1 and held_ways_since > to_timestamp($2::bigint / 1000000.0)",
    )
    .bind(account.0)
    .bind(made)
    .execute(tx)
    .await?;
    Ok(())
}
