//! Accounts and their passkeys, what a sign-in remembers between two requests,
//! and the code that lets in a computer with no browser. All of it is the business of the role that knows who people
//! are.

use crate::{Database, Error, Result, conversations::json, invites, people, secret};
use sqlx::{PgConnection, types::Uuid};
use vera_protocol::{AccountId, Missing, Refusal, Role, SessionId, SpaceKind};

/// An account at an outside provider, as the provider names the person.
#[derive(Debug, Clone, Copy)]
pub struct Outside<'a> {
    pub issuer: &'a str,
    pub subject: &'a str,
}

/// A passkey of an account, for its person to see. Times are milliseconds since 1970.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PasskeyInfo {
    pub id: Vec<u8>,
    pub made_at: i64,
    pub used_at: Option<i64>,
}

/// A computer that asked to be let in, as whoever typed its code is shown it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asking {
    pub request: Uuid,
    pub name: String,
    pub system: Option<String>,
    pub missing: Option<Missing>,
    pub address: String,
    pub asked_at: i64,
}

/// What a computer that waits to be let in finds.
#[derive(Debug, PartialEq, Eq)]
pub enum Join {
    /// Nobody typed its code yet.
    Waiting,
    /// Too late, used already, or never there.
    Gone,
    In {
        account: AccountId,
        token: String,
    },
}

/// What a person sees of their account.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountInfo {
    pub name: String,
    pub email: String,
    pub passkeys: u32,
    /// The providers whose accounts are joined to it.
    pub issuers: Vec<String>,
    /// Of its mails, `it` or `en`.
    pub language: String,
}

impl Database {
    /// Opens the account of an address that was just proved, with every invitation waiting for it: an account is made
    /// by invitation. `outside` is the account at a provider that proved it, if one did. Gives the names of the teams
    /// it joined, or `Refusal::Unknown` with no invitation.
    pub async fn accept_new(
        &self,
        account: AccountId,
        name: &str,
        email: &str,
        language: &str,
        outside: Option<Outside<'_>>,
    ) -> Result<Vec<String>> {
        let mut tx = self.gate.begin().await?;
        let claimed = invites::claim_all(&mut tx, email).await?;
        let Some(invited) = claimed.first() else {
            return Err(Error::No(Refusal::Unknown));
        };
        people::new_account(&mut tx, account, name, &invited.email, language).await?;
        if let Some(outside) = outside {
            sqlx::query("insert into identity (issuer, subject, account_id) values ($1, $2, $3)")
                .bind(outside.issuer)
                .bind(outside.subject)
                .bind(account.0)
                .execute(&mut *tx)
                .await?;
        }
        let mut teams = Vec::new();
        for claimed in claimed {
            if let Some((space, role)) = claimed.space {
                teams.push(join(&mut tx, space.0, account, role).await?);
            }
        }
        tx.commit().await?;
        Ok(teams)
    }

    /// Takes an invitation with an account that is there. It must be the account of the invited address. Gives the
    /// name of the team, if it was to one.
    pub async fn accept(&self, token: &str, account: AccountId) -> Result<Option<String>> {
        let mut tx = self.gate.begin().await?;
        let claimed = invites::claim(&mut tx, token).await?;
        let own: Option<String> = sqlx::query_scalar("select email from account where id = $1")
            .bind(account.0)
            .fetch_optional(&mut *tx)
            .await?;
        let own = own.ok_or(Error::No(Refusal::Unknown))?;
        let same: bool =
            sqlx::query_scalar(r#"select lower($1 collate "C") = lower($2 collate "C")"#)
                .bind(own)
                .bind(claimed.email)
                .fetch_one(&mut *tx)
                .await?;
        if !same {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let team = match claimed.space {
            Some((space, role)) => Some(join(&mut tx, space.0, account, role).await?),
            None => None,
        };
        tx.commit().await?;
        Ok(team)
    }

    /// An invitation opened on a device that is held lives until a week after the wait, so that the person finds it
    /// also when nobody says yes; never past three weeks from when it was made. Of their own address alone.
    pub async fn keep_invite(&self, token: &str, session: SessionId) -> Result<()> {
        sqlx::query(
            "update invite set expires_at = greatest(invite.expires_at,
                 least(s.held_until + interval '7 days', invite.made_at + interval '21 days'))
             from session s join account a on a.id = s.account_id
             where s.id = $2 and s.held_until > now() and invite.token = $1 and invite.expires_at > now()
                 and lower(invite.email collate \"C\") = lower(a.email collate \"C\")",
        )
        .bind(secret::hash(token).as_slice())
        .bind(session.0)
        .execute(&self.gate)
        .await?;
        Ok(())
    }

    /// Keeps a passkey made on the device of `session`, while that device is there and not held. False otherwise.
    pub async fn add_passkey(
        &self,
        account: AccountId,
        session: SessionId,
        id: &[u8],
        key: &str,
    ) -> Result<bool> {
        let added = sqlx::query(
            "insert into passkey (id, account_id, key, added_on)
             select $1, account_id, $2, id from session
             where id = $3 and account_id = $4 and expires_at > now() and coalesce(held_until <= now(), true)
             for share",
        )
        .bind(id)
        .bind(key)
        .bind(session.0)
        .bind(account.0)
        .execute(&self.gate)
        .await?;
        Ok(added.rows_affected() == 1)
    }

    /// When a fingerprint was last added to the account from somewhere else than the device of `session`, if it was in
    /// the last week, in milliseconds since 1970.
    pub async fn finger_added_elsewhere(
        &self,
        account: AccountId,
        session: SessionId,
    ) -> Result<Option<i64>> {
        Ok(sqlx::query_scalar(
            "select (extract(epoch from max(made_at)) * 1000)::bigint from passkey
             where account_id = $1 and added_on is distinct from $2 and made_at > now() - interval '7 days'",
        )
        .bind(account.0)
        .bind(session.0)
        .fetch_one(&self.gate)
        .await?)
    }

    /// The passkeys of an account, the first made first.
    pub async fn passkey_list(&self, account: AccountId) -> Result<Vec<PasskeyInfo>> {
        let passkeys: Vec<(Vec<u8>, i64, Option<i64>)> = sqlx::query_as(
            "select id, (extract(epoch from made_at) * 1000)::bigint, (extract(epoch from used_at) * 1000)::bigint
             from passkey where account_id = $1 order by made_at, id",
        )
        .bind(account.0)
        .fetch_all(&self.gate)
        .await?;
        Ok(passkeys
            .into_iter()
            .map(|(id, made_at, used_at)| PasskeyInfo {
                id,
                made_at,
                used_at,
            })
            .collect())
    }

    /// The ids and keys of the passkeys of an account.
    pub async fn passkeys(&self, account: AccountId) -> Result<Vec<(Vec<u8>, String)>> {
        Ok(
            sqlx::query_as("select id, key from passkey where account_id = $1 order by made_at")
                .bind(account.0)
                .fetch_all(&self.gate)
                .await?,
        )
    }

    pub async fn passkey(&self, account: AccountId, id: &[u8]) -> Result<Option<String>> {
        Ok(
            sqlx::query_scalar("select key from passkey where id = $1 and account_id = $2")
                .bind(id)
                .bind(account.0)
                .fetch_optional(&self.gate)
                .await?,
        )
    }

    /// Keeps what a passkey says of itself after it was used, its counter above all, and that it was used.
    pub async fn update_passkey(&self, id: &[u8], key: &str) -> Result<()> {
        sqlx::query("update passkey set key = $2, used_at = now() where id = $1")
            .bind(id)
            .bind(key)
            .execute(&self.gate)
            .await?;
        Ok(())
    }

    /// The account that an outside account is joined to.
    pub async fn outside_account(&self, issuer: &str, subject: &str) -> Result<Option<AccountId>> {
        let found: Option<Uuid> = sqlx::query_scalar(
            "select account_id from identity where issuer = $1 and subject = $2",
        )
        .bind(issuer)
        .bind(subject)
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(AccountId))
    }

    pub async fn account(&self, account: AccountId) -> Result<Option<AccountInfo>> {
        let found: Option<(String, String, i64, Vec<String>, String)> = sqlx::query_as(
            "select name, email, (select count(*) from passkey where account_id = a.id),
                    array(select issuer from identity where account_id = a.id order by issuer), language
             from account a where id = $1",
        )
        .bind(account.0)
        .fetch_optional(&self.gate)
        .await?;
        Ok(
            found.map(|(name, email, passkeys, issuers, language)| AccountInfo {
                name,
                email,
                passkeys: passkeys.try_into().unwrap_or(u32::MAX),
                issuers,
                language,
            }),
        )
    }

    /// Keeps something for a few minutes under a new name that only whoever is told it knows. `session` is the device
    /// it goes with, if signing that out has to end it.
    pub async fn keep(
        &self,
        kind: &str,
        state: &str,
        session: Option<SessionId>,
    ) -> Result<String> {
        let token = secret::new();
        sqlx::query("delete from flow where expires_at < now()")
            .execute(&self.gate)
            .await?;
        sqlx::query("insert into flow (token, kind, state, session_id) values ($1, $2, $3, $4)")
            .bind(secret::hash(&token).as_slice())
            .bind(kind)
            .bind(state)
            .bind(session.map(|session| session.0))
            .execute(&self.gate)
            .await?;
        Ok(token)
    }

    /// What is kept under this name, left there.
    pub async fn look(&self, kind: &str, token: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(
            "select state from flow where token = $1 and kind = $2 and expires_at > now()",
        )
        .bind(secret::hash(token).as_slice())
        .bind(kind)
        .fetch_optional(&self.gate)
        .await?)
    }

    /// What is kept under this name, once: of two that ask at the same moment one gets it.
    pub async fn take(&self, kind: &str, token: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(
            "delete from flow where token = $1 and kind = $2 and expires_at > now() returning state",
        )
        .bind(secret::hash(token).as_slice())
        .bind(kind)
        .fetch_optional(&self.gate)
        .await?)
    }

    /// A computer asks to be let in: the code for its person, and the secret it comes back with.
    pub async fn ask_to_join(
        &self,
        name: &str,
        system: Option<&str>,
        missing: Option<&Missing>,
        address: &str,
    ) -> Result<(String, String)> {
        let code = code();
        let secret = secret::new();
        let missing = missing.map(json).transpose()?;
        sqlx::query("delete from joining where expires_at < now()")
            .execute(&self.gate)
            .await?;
        sqlx::query(
            "insert into joining (secret, code, name, system, missing, address)
             values ($1, $2, $3, $4, $5, $6)",
        )
        .bind(secret::hash(&secret).as_slice())
        .bind(&code)
        .bind(name)
        .bind(system)
        .bind(missing)
        .bind(address)
        .execute(&self.gate)
        .await?;
        Ok((code, secret))
    }

    /// Says no to the computer that was looked at: it will not be let in with that code.
    pub async fn refuse_join(&self, request: Uuid) -> Result<bool> {
        let done = sqlx::query("delete from joining where request = $1 and approved_by is null")
            .bind(request)
            .execute(&self.gate)
            .await?;
        Ok(done.rows_affected() == 1)
    }

    /// The computer that shows `code`, for whoever typed it to see before letting it in.
    pub async fn look_join(&self, code: &str) -> Result<Option<Asking>> {
        let code: String = code
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|c| c.to_ascii_uppercase())
            .collect();
        type Row = (Uuid, String, Option<String>, Option<String>, String, i64);
        let found: Option<Row> = sqlx::query_as(
            "select request, name, system, missing, address, (extract(epoch from asked_at) * 1000)::bigint
             from joining where code = $1 and approved_by is null and expires_at > now()",
        )
        .bind(code)
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(
            |(request, name, system, missing, address, asked_at)| Asking {
                request,
                name,
                system,
                missing: missing.and_then(|m| serde_json::from_str(&m).ok()),
                address,
                asked_at,
            },
        ))
    }

    /// Lets in the computer that was looked at, from a device of the person it will belong to. Gives its name. Whoever
    /// calls it has already decided that this device may.
    pub async fn approve(&self, by: SessionId, request: Uuid) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(
            "update joining set approved_by = $1
             where request = $2 and approved_by is null and expires_at > now()
                 and exists (select from session where id = $1 and coalesce(held_until <= now(), true))
             returning name",
        )
        .bind(by.0)
        .bind(request)
        .fetch_optional(&self.gate)
        .await?)
    }

    /// The computer that holds `secret` comes back. Once its code was typed it gets its token, once.
    pub async fn joined(&self, secret: &str) -> Result<Join> {
        let secret = secret::hash(secret);
        let mut tx = self.gate.begin().await?;
        let found: Option<(String, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
            "select j.name, s.account_id, j.approved_by from joining j
             left join session s on s.id = j.approved_by and s.expires_at > now()
             where j.secret = $1 and j.expires_at > now() for update of j",
        )
        .bind(secret.as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        let (name, account, by) = match found {
            None => return Ok(Join::Gone),
            Some((name, Some(account), Some(by))) => (name, AccountId(account), by),
            Some(_) => return Ok(Join::Waiting),
        };
        sqlx::query("delete from joining where secret = $1")
            .bind(secret.as_slice())
            .execute(&mut *tx)
            .await?;
        // A computer is not a sign-in of its person: its token runs what it is given and reads nothing else.
        let (_, token) = crate::agents::computer(&mut *tx, account, &name, Some(by)).await?;
        tx.commit().await?;
        Ok(Join::In { account, token })
    }
}

/// Eight signs that do not look like one another, about 39 bits: enough for ten minutes and a limit on the guesses.
fn code() -> String {
    const SIGNS: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";
    let mut code = String::new();
    while code.len() < 8 {
        let byte = getrandom::u32().expect("the system gives no random numbers") as usize;
        // Numbers past the last whole round of the signs would make the first ones more likely.
        if byte < u32::MAX as usize / SIGNS.len() * SIGNS.len() {
            code.push(SIGNS[byte % SIGNS.len()] as char);
        }
    }
    code
}

/// Somebody already inside keeps the role they have. Gives the name of the team.
async fn join(
    tx: &mut PgConnection,
    space: Uuid,
    account: AccountId,
    role: Role,
) -> Result<String> {
    use crate::words::Word;
    sqlx::query(
        "insert into membership (space_id, space_kind, account_id, role) values ($1, $2, $3, $4)
         on conflict (space_id, account_id) do nothing",
    )
    .bind(space)
    .bind(SpaceKind::Team.word())
    .bind(account.0)
    .bind(role.word())
    .execute(&mut *tx)
    .await?;
    Ok(sqlx::query_scalar("select name from space where id = $1")
        .bind(space)
        .fetch_one(tx)
        .await?)
}
