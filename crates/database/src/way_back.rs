//! Coming back with no mailbox left: a code kept on paper, made while the person was in.
//!
//! With the mail or an outside account one gets in like on any new device, and what is delicate waits (`entry`). A code
//! is the person's own, made to be a way in, and is taken as one:
//!
//! * the code used is spent when the passkey it is for is made;
//! * with the box beside it every other way in, device and computer goes, as `account_kinds` in the migration lists;
//!   new codes then wait a week and the others of the sheet stay good, so that whoever was removed and has a copy can
//!   answer with the same box;
//! * for a week after a code is used, a device that came in since removes no passkey made before: the sheet stays good
//!   for whoever else has it.

use crate::{Database, Error, Result, entry::HELD_DAYS, secret};
use sha2::{Digest, Sha256};
use sqlx::types::Uuid;
use vera_protocol::{AccountId, ConversationId, Refusal, SessionId};

/// How many codes are given at once.
pub const CODES: usize = 8;

/// What a code removed from an account with its box.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Removed {
    pub devices: Vec<String>,
    pub computers: Vec<String>,
    pub passkeys: u64,
    pub outside: u64,
}

impl Removed {
    /// From what the database says went.
    fn read(rows: Vec<(String, String)>) -> Self {
        let mut removed = Self::default();
        for (kind, name) in rows {
            match kind.as_str() {
                "session" => removed.devices.push(name),
                "computer" => removed.computers.push(name),
                "passkey" => removed.passkeys += 1,
                "identity" => removed.outside += 1,
                _ => {}
            }
        }
        removed
    }
}

/// Where an account stands with its codes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Standing {
    /// Codes never used, once any were made.
    pub codes_left: Option<u32>,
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
    /// New codes, which cancel the ones before. Whoever calls it has proved again that the person is there.
    pub async fn new_codes(&self, account: AccountId) -> Result<Vec<String>> {
        let mut tx = self.gate.begin().await?;
        lock(&mut tx, account).await?;
        let waits: bool = sqlx::query_scalar(
            "select coalesce(codes_wait_until > now(), false) from account where id = $1",
        )
        .bind(account.0)
        .fetch_one(&mut *tx)
        .await?;
        if waits {
            return Err(Error::CodesWait);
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

    /// The account of `email` that this code can open, without spending it: it is spent when the passkey it is for is
    /// made. The same statements run whether or not there is such an account.
    pub async fn check_code(&self, email: &str, code: &str) -> Result<Option<(AccountId, String)>> {
        let found: Option<Uuid> =
            sqlx::query_scalar("select id from account where lower(email) = lower($1)")
                .bind(email)
                .fetch_optional(&self.gate)
                .await?;
        let account = AccountId(found.unwrap_or_else(Uuid::nil));
        let hash = code_hash(account, code);
        let good: bool = sqlx::query_scalar(
            "select exists (select from recovery_code where account_id = $1 and code = $2 and used_at is null)",
        )
        .bind(account.0)
        .bind(hash.as_slice())
        .fetch_one(&self.gate)
        .await?;
        let hex = hash
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        Ok(good.then(|| (account, format!("{}:{hex}", account.0))))
    }

    /// The account the leave of a code is for.
    #[must_use]
    pub fn leave_account(leave: &str) -> Option<AccountId> {
        leave
            .split_once(':')
            .map_or(leave, |(account, _)| account)
            .parse()
            .ok()
            .map(AccountId)
    }

    /// The passkey of somebody who typed a code, on the leave that it gave them in this browser. The code is spent
    /// now. With `only`, every other way in goes and every device and computer with it, and this says what went.
    pub async fn passkey_after_code(
        &self,
        leave: &str,
        id: &[u8],
        key: &str,
        only: bool,
    ) -> Result<(AccountId, Option<Removed>)> {
        let kept = self
            .look("newway", leave)
            .await?
            .ok_or(Error::No(Refusal::Unknown))?;
        let (account, hash) = kept.split_once(':').ok_or(Error::No(Refusal::Unknown))?;
        let account = AccountId(account.parse().map_err(|_| Error::No(Refusal::Unknown))?);
        let hash: Vec<u8> = (0..hash.len() / 2)
            .filter_map(|i| u8::from_str_radix(&hash[2 * i..2 * i + 2], 16).ok())
            .collect();
        let computers = self.conversations_on_computers(account).await?;

        let mut tx = self.gate.begin().await?;
        lock(&mut tx, account).await?;
        let taken = sqlx::query(
            "delete from flow where token = $1 and kind = 'newway' and expires_at > now()",
        )
        .bind(secret::hash(leave).as_slice())
        .execute(&mut *tx)
        .await?;
        let spent = sqlx::query(
            "update recovery_code set used_at = now() where account_id = $1 and code = $2 and used_at is null",
        )
        .bind(account.0)
        .bind(&hash)
        .execute(&mut *tx)
        .await?;
        if taken.rows_affected() != 1 || spent.rows_affected() != 1 {
            return Err(Error::No(Refusal::Unknown));
        }
        let removed = if only {
            let rows: Vec<(String, String)> = sqlx::query_as("select * from remove_every_way($1)")
                .bind(account.0)
                .fetch_all(&mut *tx)
                .await?;
            sqlx::query(
                "update account set codes_wait_until = now() + make_interval(days => $2) where id = $1",
            )
            .bind(account.0)
            .bind(HELD_DAYS)
            .execute(&mut *tx)
            .await?;
            Some(Removed::read(rows))
        } else {
            None
        };
        // From the first use of these days: a later one does not make the ways of the first into ways of before.
        sqlx::query(
            "update account set code_used_at = now(),
                 code_guard_since = case when code_guard_until > now() then code_guard_since else clock_timestamp() end,
                 code_guard_until = now() + make_interval(days => $2)
             where id = $1",
        )
        .bind(account.0)
        .bind(HELD_DAYS)
        .execute(&mut *tx)
        .await?;
        sqlx::query("insert into passkey (id, account_id, key, made_at) values ($1, $2, $3, clock_timestamp())")
            .bind(id)
            .bind(account.0)
            .bind(key)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        if removed.is_some() {
            self.let_go_of(account, &computers).await;
        }
        Ok((account, removed))
    }

    /// The conversations that run on a computer of the person.
    async fn conversations_on_computers(&self, account: AccountId) -> Result<Vec<Uuid>> {
        let mut tx = self.seen_by(account).await?;
        Ok(sqlx::query_scalar(
            "select id from conversation where computer_id in (select id from computer where account_id = me())
             order by id",
        )
        .fetch_all(&mut *tx)
        .await?)
    }

    /// Ends what was under way on computers that are gone. Tidying only, after what matters is done: a conversation
    /// it does not reach has no computer any more all the same.
    async fn let_go_of(&self, account: AccountId, conversations: &[Uuid]) {
        let tidy = async {
            let mut tx = self.seen_by(account).await?;
            for conversation in conversations {
                crate::agents::let_go(&mut tx, ConversationId(*conversation)).await?;
            }
            tx.commit().await?;
            Ok::<_, Error>(())
        };
        let _ = tidy.await;
    }

    pub async fn standing(&self, account: AccountId) -> Result<Standing> {
        let (made, left, code_used_at): (bool, i64, Option<i64>) = sqlx::query_as(
            "select a.codes_made_at is not null,
                 (select count(*) from recovery_code where account_id = a.id and used_at is null),
                 case when a.code_used_at > now() - interval '7 days'
                     then (extract(epoch from a.code_used_at) * 1000)::bigint end
             from account a where a.id = $1",
        )
        .bind(account.0)
        .fetch_optional(&self.gate)
        .await?
        .ok_or(Error::No(Refusal::Unknown))?;
        Ok(Standing {
            codes_left: made.then(|| u32::try_from(left).unwrap_or_default()),
            code_used_at,
        })
    }

    /// Takes a passkey away, from the device of `session`. For a week after a code was used, not one made before it by
    /// a device that came in since: `Error::CodeGuard`.
    pub async fn remove_passkey(
        &self,
        account: AccountId,
        session: SessionId,
        id: &[u8],
    ) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        lock(&mut tx, account).await?;
        let guarded: bool = sqlx::query_scalar(
            "select exists(select from account a, session s, passkey p
                 where a.id = $1 and s.id = $2 and s.account_id = a.id and p.account_id = a.id and p.id = $3
                     and a.code_guard_until > now() and s.made_at >= a.code_guard_since
                     and p.made_at < a.code_guard_since)",
        )
        .bind(account.0)
        .bind(session.0)
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        if guarded {
            return Err(Error::CodeGuard);
        }
        let removed = sqlx::query("delete from passkey where account_id = $1 and id = $2")
            .bind(account.0)
            .bind(id)
            .execute(&mut *tx)
            .await?;
        if removed.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }
}

async fn lock(tx: &mut sqlx::PgConnection, account: AccountId) -> Result<()> {
    sqlx::query("select from account where id = $1 for update")
        .bind(account.0)
        .execute(tx)
        .await?;
    Ok(())
}
