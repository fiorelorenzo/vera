//! Coming back after losing every way in: a code kept on paper, or a request by mail that waits a day.
//!
//! The threat the rules answer: somebody who reads the person's mail for a day must not get their vault or their
//! computers in silence. A code is the person's own, made to be a way in, and is taken as one; a mail proves far less.
//!
//! What each way does to what was there, once the new passkey is made:
//!
//! | What was there | With a code | By mail, after the wait |
//! |---|---|---|
//! | Passkeys and outside sign-ins | Stay, or all go if the person asks it then | Stay: they are how the person comes back if it was not them |
//! | Devices signed in | Stay, or all are signed out if asked | All signed out, which nobody misses in silence; a signed-out copy keeps words never sent |
//! | Computers | Stay, or all are removed if asked | Removed: nothing runs on them for whoever came in; each is let in again with its code |
//! | Vault and model accounts | Stay | What was there before is not opened, changed, replaced or removed for seven days; what is added after works |
//! | Ways in made before | Stay removable | Not removable while held |
//! | New codes and removing ways | For 7 days only with a way from before the code was used | As above, while held |
//! | Codes | The one used is spent | The old ones stay, and only they can end the hold; new ones wait for the hold to end |
//!
//! While held, whoever signs in with a passkey, an outside account or a code that was there before wins: that is the
//! person, and whoever read their mail has none of them. The hold ends and, in the same transaction, what was born
//! since goes: `account_kinds` in the migration lists every kind of thing an account has and what becomes of it, and
//! the person is told what was removed. Somebody who came back by mail and then finds their old key loses the new
//! passkey, and is offered another at once. Coming back by mail again while held closes what was added since, and does
//! not make the passkey of the first time into one of before. While held nobody invites, makes or limits in a team, or
//! accepts into one.
//!
//! Whoever has a found sheet and leaves the box unticked gets in, and for seven days can neither make new codes,
//! which would end the sheet, nor take the person's ways away one by one: only the box removes them, and it leaves the
//! other codes good. So does it for the person themself, who lost every way and came back with a code: they wait too.
//!
//! What this does not cover: a phone stolen with its passkey. By mail alone nobody wins against whoever holds an old
//! key, which is the price of that rule; and they can make new codes, which ends the person's. The move that works is a
//! code, which can remove every other way in at once. A found sheet of codes: after one of them removed every other
//! way, no new codes are made for seven days and the others stay good, so that whoever was removed and has a copy can
//! answer with one and the same box; who has no copy cannot answer. Conversations are read by whoever comes in: the
//! vault and the computers are what is closed to them.

use crate::{Database, Error, Result, Which, secret};
use sha2::{Digest, Sha256};
use sqlx::types::Uuid;
use vera_protocol::{AccountId, ConversationId, Refusal, SessionId};

/// How long the vault of before stays closed after coming back by mail.
pub const HELD_DAYS: i32 = 7;
/// How many codes are given at once.
pub const CODES: usize = 8;
/// After somebody says a request was not theirs, how long before another is taken.
const QUIET_HOURS: i32 = 24;

/// A mail of a request that is to be sent now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Due {
    pub account: AccountId,
    pub email: String,
    pub language: String,
    pub mail: DueMail,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DueMail {
    /// That somebody asked, with the secret of "it was not me". The day starts when this has left.
    Warning { stop: String },
    /// The link that lets back in, and still "it was not me".
    Link { link: String, stop: String },
    /// Nothing to send: the mails of a request would not leave, and it is forgotten. For the server's record.
    GivenUp,
}

/// How often a mail is tried before the request is given up, which can then be asked again: after 1, 2, 4 and so on
/// minutes, about four hours in all.
const TRIES: i32 = 8;

/// A request by mail that waits. Times are milliseconds since 1970.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Waiting {
    pub asked_at: i64,
    /// When its link leaves: a day after the warning left, or after now while it has not.
    pub ready_at: i64,
    pub address: String,
    pub browser: Option<String>,
}

/// What was removed from an account, by a way of before that won or by a code with every other way.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Removed {
    pub devices: Vec<String>,
    pub computers: Vec<String>,
    pub passkeys: u64,
    pub outside: u64,
    pub models: Vec<String>,
    pub vault: Vec<String>,
    pub agents: Vec<String>,
    pub invites: u64,
    pub teams: u64,
}

impl Removed {
    fn add(&mut self, other: Removed) {
        self.devices.extend(other.devices);
        self.computers.extend(other.computers);
        self.passkeys += other.passkeys;
        self.outside += other.outside;
        self.models.extend(other.models);
        self.vault.extend(other.vault);
        self.agents.extend(other.agents);
        self.invites += other.invites;
        self.teams += other.teams;
    }

    /// From what the database says went.
    fn read(rows: Vec<(String, String)>) -> Self {
        let mut removed = Self::default();
        for (kind, name) in rows {
            match kind.as_str() {
                "session" => removed.devices.push(name),
                "computer" => removed.computers.push(name),
                "passkey" => removed.passkeys += 1,
                "identity" => removed.outside += 1,
                "model" => removed.models.push(name),
                "secret" => removed.vault.push(name),
                "agent" => removed.agents.push(name),
                "invite" => removed.invites += 1,
                "plan_yes" => removed.teams += 1,
                _ => {}
            }
        }
        // A model account is a secret too, and is said once.
        for model in &removed.models {
            if let Some(at) = removed.vault.iter().position(|name| name == model) {
                removed.vault.remove(at);
            }
        }
        removed
    }
}

/// What a code did besides making a passkey.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum End {
    /// The way of before won over whoever had come back by mail.
    Released(Removed),
    /// Every other way in, device and computer was removed.
    Stripped(Removed),
}

/// Where an account stands about coming back.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Standing {
    /// Codes never used, once any were made.
    pub codes_left: Option<u32>,
    /// A request by mail that waits.
    pub asked: Option<Waiting>,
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
    pub async fn new_codes(
        &self,
        account: AccountId,
        proof: &str,
        by: Which<'_>,
    ) -> Result<Vec<String>> {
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
        let waits: bool = sqlx::query_scalar(
            "select coalesce(codes_wait_until > now(), false) from account where id = $1",
        )
        .bind(account.0)
        .fetch_one(&mut *tx)
        .await?;
        if waits {
            return Err(Error::CodesWait);
        }
        guard(&mut tx, account, by, None).await?;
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
    /// now; one of before ends a hold. With `only`, every other way in goes and every device and computer with it.
    pub async fn passkey_after_code(
        &self,
        leave: &str,
        id: &[u8],
        key: &str,
        only: bool,
    ) -> Result<(AccountId, Option<End>)> {
        let kept = self
            .look("newway", leave)
            .await?
            .ok_or(Error::No(Refusal::Unknown))?;
        // With no code: the leave given after a way of before removed what was born while held.
        let (account, hash) = kept.split_once(':').unwrap_or((&kept, ""));
        let account = AccountId(account.parse().map_err(|_| Error::No(Refusal::Unknown))?);
        let hash: Vec<u8> = (0..hash.len() / 2)
            .filter_map(|i| u8::from_str_radix(&hash[2 * i..2 * i + 2], 16).ok())
            .collect();
        let made: Option<i64> = sqlx::query_scalar(
            "select (extract(epoch from made_at) * 1000000)::bigint from recovery_code
             where account_id = $1 and code = $2 and used_at is null",
        )
        .bind(account.0)
        .bind(&hash)
        .fetch_optional(&self.gate)
        .await?;
        if made.is_none() && !hash.is_empty() {
            return Err(Error::No(Refusal::Unknown));
        }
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
        if taken.rows_affected() != 1 || spent.rows_affected() != u64::from(made.is_some()) {
            return Err(Error::No(Refusal::Unknown));
        }
        let released = match made {
            Some(made) => release(&mut tx, account, made).await?,
            None => None,
        };
        let end = if only {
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
            // One telling, of both: what the release removed, and what the box then took.
            let mut removed = Removed::read(rows);
            if let Some(released) = released {
                removed.add(released);
            }
            Some(End::Stripped(removed))
        } else {
            released.map(End::Released)
        };
        if made.is_some() {
            // From the first use of these days: a later one does not make the ways of the first into ways of before.
            sqlx::query(
                "update account set
                     code_guard_since = case when code_guard_until > now() then code_guard_since else clock_timestamp() end,
                     code_guard_until = now() + make_interval(days => $2)
                 where id = $1",
            )
            .bind(account.0)
            .bind(HELD_DAYS)
            .execute(&mut *tx)
            .await?;
            sqlx::query("update account set code_used_at = now() where id = $1")
                .bind(account.0)
                .execute(&mut *tx)
                .await?;
        }
        // Whoever has a code has a way in: a request by mail waiting for this account is not needed.
        sqlx::query("delete from way_back where account_id = $1 and refused_at is null")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        sqlx::query("insert into passkey (id, account_id, key, made_at) values ($1, $2, $3, clock_timestamp())")
            .bind(id)
            .bind(account.0)
            .bind(key)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        if end.is_some() {
            self.let_go_of(account, &computers).await;
        }
        Ok((account, end))
    }

    /// Asks to come back by mail to the account of `email`, from this address and browser. The mails are sent by
    /// `mails_due`. False when there is no account, when a request already waits (which keeps its time) or when one
    /// was refused a moment ago: whoever asked is told the same in every case.
    pub async fn ask_back(
        &self,
        email: &str,
        address: &str,
        browser: Option<&str>,
    ) -> Result<bool> {
        let mut tx = self.gate.begin().await?;
        let found: Option<Uuid> =
            sqlx::query_scalar("select id from account where lower(email) = lower($1) for update")
                .bind(email)
                .fetch_optional(&mut *tx)
                .await?;
        let Some(account) = found else {
            return Ok(false);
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
        let asked = sqlx::query(
            "insert into way_back (account_id, address, browser) values ($1, $2, $3)
             on conflict (account_id) do nothing",
        )
        .bind(account)
        .bind(address)
        .bind(browser)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(asked.rows_affected() == 1)
    }

    /// The mails of the requests that are due: the warning of a new one, and the link of one whose day is over. Each
    /// is claimed, so that one server sends it, and is due again later if it is not reported sent.
    pub async fn mails_due(&self) -> Result<Vec<Due>> {
        // Run out unused: forgotten, and it can be asked again.
        sqlx::query("delete from way_back where link_expires_at < now()")
            .execute(&self.gate)
            .await?;
        // Never to be delivered: forgotten too, and said.
        let lost: Vec<Uuid> = sqlx::query_scalar(
            "delete from way_back where refused_at is null and link is null and tries >= $1
               and next_try_at <= now() returning account_id",
        )
        .bind(TRIES)
        .fetch_all(&self.gate)
        .await?;
        let waiting: Vec<(Uuid, String, String, bool)> = sqlx::query_as(
            "select w.account_id, a.email, a.language, w.ready_at is null
             from way_back w join account a on a.id = w.account_id
             where w.refused_at is null and w.link is null and w.next_try_at <= now()
               and (w.ready_at is null or w.ready_at <= now())",
        )
        .fetch_all(&self.gate)
        .await?;
        let mut due: Vec<Due> = lost
            .into_iter()
            .map(|account| Due {
                account: AccountId(account),
                email: String::new(),
                language: String::new(),
                mail: DueMail::GivenUp,
            })
            .collect();
        for (account, email, language, warning) in waiting {
            let stop = secret::new();
            // A link lives an hour from now; a warning has none.
            let link = (!warning).then(secret::new);
            let claimed = sqlx::query(
                "update way_back set tries = tries + 1,
                     next_try_at = now() + make_interval(mins => power(2, tries)::int),
                     stops = stops || $2,
                     link = $4, link_expires_at = case when $3 then null else now() + interval '1 hour' end
                 where account_id = $1 and refused_at is null and link is null and next_try_at <= now()",
            )
            .bind(account)
            .bind(secret::hash(&stop).as_slice())
            .bind(warning)
            .bind(link.as_deref().map(|link| secret::hash(link).to_vec()))
            .execute(&self.gate)
            .await?;
            if claimed.rows_affected() == 1 {
                due.push(Due {
                    account: AccountId(account),
                    email,
                    language,
                    mail: match link {
                        Some(link) => DueMail::Link { link, stop },
                        None => DueMail::Warning { stop },
                    },
                });
            }
        }
        Ok(due)
    }

    /// The warning left: the day starts.
    pub async fn warned(&self, account: AccountId) -> Result<()> {
        sqlx::query(
            "update way_back set ready_at = now() + interval '24 hours', tries = 0, next_try_at = now()
             where account_id = $1 and ready_at is null",
        )
        .bind(account.0)
        .execute(&self.gate)
        .await?;
        Ok(())
    }

    /// A link whose mail did not leave is made again when it is due again.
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
             where $1 = any(stops) and refused_at is null returning account_id",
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
    /// at the top of this file says, all at once.
    pub async fn come_back(&self, link: &str, id: &[u8], key: &str) -> Result<AccountId> {
        let account = self
            .link_account(link)
            .await?
            .ok_or(Error::No(Refusal::Unknown))?;
        let computers = self.conversations_on_computers(account).await?;
        let mut tx = self.gate.begin().await?;
        lock(&mut tx, account).await?;
        // Taken first: "it was not me" a moment before leaves everything as it was.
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
        sqlx::query("delete from computer where account_id = $1")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        self.let_go_of(account, &computers).await;
        Ok(account)
    }

    /// A sign-in with a way that was there before a hold ends it, and removes what was born since: that is the person.
    pub async fn signed_in_with_passkey(
        &self,
        account: AccountId,
        id: &[u8],
    ) -> Result<Option<Removed>> {
        self.signed_in_with(account, "select (extract(epoch from made_at) * 1000000)::bigint from passkey where account_id = $1 and id = $2", id).await
    }

    pub async fn signed_in_with_outside(
        &self,
        account: AccountId,
        issuer: &str,
    ) -> Result<Option<Removed>> {
        self.signed_in_with(account, "select (extract(epoch from made_at) * 1000000)::bigint from identity where account_id = $1 and issuer = convert_from($2, 'UTF8')", issuer.as_bytes()).await
    }

    async fn signed_in_with(
        &self,
        account: AccountId,
        made: &'static str,
        of: &[u8],
    ) -> Result<Option<Removed>> {
        let made: Option<i64> = sqlx::query_scalar(made)
            .bind(account.0)
            .bind(of)
            .fetch_optional(&self.gate)
            .await?;
        let Some(made) = made else { return Ok(None) };
        let computers = self.conversations_on_computers(account).await?;
        let mut tx = self.gate.begin().await?;
        lock(&mut tx, account).await?;
        let removed = release(&mut tx, account, made).await?;
        // They have a way in: a request by mail that waits is not theirs, or not needed.
        sqlx::query("delete from way_back where account_id = $1 and refused_at is null")
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        if removed.is_some() {
            self.let_go_of(account, &computers).await;
        }
        Ok(removed)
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
        type Row = (bool, i64, Option<i64>, Option<i64>);
        let (made, left, held_until, code_used_at): Row = sqlx::query_as(
            "select a.codes_made_at is not null,
                 (select count(*) from recovery_code where account_id = a.id and used_at is null),
                 case when a.held_until > now() then (extract(epoch from a.held_until) * 1000)::bigint end,
                 case when a.code_used_at > now() - interval '7 days'
                     then (extract(epoch from a.code_used_at) * 1000)::bigint end
             from account a where a.id = $1",
        )
        .bind(account.0)
        .fetch_optional(&self.gate)
        .await?
        .ok_or(Error::No(Refusal::Unknown))?;
        let asked: Option<(i64, i64, String, Option<String>)> = sqlx::query_as(
            "select (extract(epoch from asked_at) * 1000)::bigint,
                 (extract(epoch from coalesce(ready_at, now() + interval '24 hours')) * 1000)::bigint,
                 address, browser
             from way_back where account_id = $1 and refused_at is null and coalesce(link_expires_at > now(), true)",
        )
        .bind(account.0)
        .fetch_optional(&self.gate)
        .await?;
        Ok(Standing {
            codes_left: made.then(|| u32::try_from(left).unwrap_or_default()),
            asked: asked.map(|(asked_at, ready_at, address, browser)| Waiting {
                asked_at,
                ready_at,
                address,
                browser,
            }),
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

async fn lock(tx: &mut sqlx::PgConnection, account: AccountId) -> Result<()> {
    sqlx::query("select from account where id = $1 for update")
        .bind(account.0)
        .execute(tx)
        .await?;
    Ok(())
}

/// For a few days after a code is used, whoever signs in with a way born with it or since makes no new codes and
/// removes none of the ways from before one by one. `by` is the way that proved the person is there, `removing` the
/// one to be removed.
pub(crate) async fn guard(
    tx: &mut sqlx::PgConnection,
    account: AccountId,
    by: Which<'_>,
    removing: Option<Which<'_>>,
) -> Result<()> {
    let since: Option<i64> = sqlx::query_scalar(
        "select case when code_guard_until > now() then (extract(epoch from code_guard_since) * 1000000)::bigint end
         from account where id = $1",
    )
    .bind(account.0)
    .fetch_one(&mut *tx)
    .await?;
    let Some(since) = since else { return Ok(()) };
    // A way that is not there is not one of before.
    if born(tx, account, by)
        .await?
        .is_some_and(|born| born < since)
    {
        return Ok(());
    }
    if let Some(removing) = removing
        && born(tx, account, removing)
            .await?
            .is_some_and(|born| born >= since)
    {
        return Ok(());
    }
    Err(Error::CodeGuard)
}

/// When a way in was made, in microseconds since 1970.
async fn born(
    tx: &mut sqlx::PgConnection,
    account: AccountId,
    way: Which<'_>,
) -> Result<Option<i64>> {
    let query = match way {
        Which::Passkey(id) => sqlx::query_scalar(
            "select (extract(epoch from made_at) * 1000000)::bigint from passkey where account_id = $1 and id = $2",
        )
        .bind(account.0)
        .bind(id),
        Which::Outside(issuer) => sqlx::query_scalar(
            "select (extract(epoch from made_at) * 1000000)::bigint from identity
             where account_id = $1 and issuer = $2",
        )
        .bind(account.0)
        .bind(issuer),
    };
    Ok(query.fetch_optional(tx).await?)
}

/// Ends the hold when what was used was there before it, and removes what was born since. `made` is in microseconds
/// since 1970.
async fn release(
    tx: &mut sqlx::PgConnection,
    account: AccountId,
    made: i64,
) -> Result<Option<Removed>> {
    let rows: Vec<(String, String)> =
        sqlx::query_as("select * from release_hold($1, to_timestamp($2::bigint / 1000000.0))")
            .bind(account.0)
            .bind(made)
            .fetch_all(tx)
            .await?;
    Ok((!rows.is_empty()).then(|| Removed::read(rows)))
}
