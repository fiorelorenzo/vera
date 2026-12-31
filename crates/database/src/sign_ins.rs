//! How a person proves who they are: passkeys and outside accounts, what a sign-in remembers between two requests,
//! and the code that lets in a computer with no browser. All of it is the business of the role that knows who people
//! are.

use crate::{Database, Error, Result, invites, people, secret};
use sqlx::{PgConnection, types::Uuid};
use vera_protocol::{AccountId, Refusal, Role, SessionId, SpaceKind};

/// One way of signing in.
#[derive(Debug, Clone, Copy)]
pub enum Way<'a> {
    /// The id of the credential, and its public key as the library that reads it writes it.
    Passkey { id: &'a [u8], key: &'a str },
    /// As the provider names the person.
    Outside { issuer: &'a str, subject: &'a str },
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
}

impl Database {
    /// Takes an invitation by opening the account it is for, with its first way of signing in, and joins the space of
    /// the invitation. `verified`, when given, is an address that has to be the invited one: a provider said it is the
    /// person's. All of it happens or nothing does.
    pub async fn accept_new(
        &self,
        token: &str,
        account: AccountId,
        name: &str,
        verified: Option<&str>,
        way: Way<'_>,
    ) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        let claimed = invites::claim(&mut tx, token).await?;
        if let Some(address) = verified
            && !same_address(&mut tx, address, &claimed.email).await?
        {
            return Err(Error::No(Refusal::NotAllowed));
        }
        people::new_account(&mut tx, account, name, &claimed.email).await?;
        add(&mut tx, account, way).await?;
        if let Some((space, role)) = claimed.space {
            join(&mut tx, space.0, account, role).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Takes an invitation with an account that is there. It must be the account of the invited address.
    pub async fn accept(&self, token: &str, account: AccountId) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        let claimed = invites::claim(&mut tx, token).await?;
        let own: Option<String> = sqlx::query_scalar("select email from account where id = $1")
            .bind(account.0)
            .fetch_optional(&mut *tx)
            .await?;
        let own = own.ok_or(Error::No(Refusal::Unknown))?;
        if !same_address(&mut tx, &own, &claimed.email).await? {
            return Err(Error::No(Refusal::NotAllowed));
        }
        if let Some((space, role)) = claimed.space {
            join(&mut tx, space.0, account, role).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Adds a way of signing in to an account, on a page that one of its devices asked for. The page works once.
    pub async fn add_way(&self, account: AccountId, way: Way<'_>, page: &str) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        let used = sqlx::query(
            "delete from flow where token = $1 and kind = 'page' and expires_at > now()",
        )
        .bind(secret::hash(page).as_slice())
        .execute(&mut *tx)
        .await?;
        if used.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        add(&mut tx, account, way).await?;
        tx.commit().await?;
        Ok(())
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

    /// Keeps what a passkey says of itself after it was used, its counter above all.
    pub async fn update_passkey(&self, id: &[u8], key: &str) -> Result<()> {
        sqlx::query("update passkey set key = $2 where id = $1")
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
        let found: Option<(String, String, i64, Vec<String>)> = sqlx::query_as(
            "select name, email, (select count(*) from passkey where account_id = a.id),
                    array(select issuer from identity where account_id = a.id order by issuer)
             from account a where id = $1",
        )
        .bind(account.0)
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(|(name, email, passkeys, issuers)| AccountInfo {
            name,
            email,
            passkeys: passkeys.try_into().unwrap_or(u32::MAX),
            issuers,
        }))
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
    pub async fn ask_to_join(&self, name: &str) -> Result<(String, String)> {
        let code = code();
        let secret = secret::new();
        sqlx::query("delete from joining where expires_at < now()")
            .execute(&self.gate)
            .await?;
        sqlx::query("insert into joining (secret, code, name) values ($1, $2, $3)")
            .bind(secret::hash(&secret).as_slice())
            .bind(&code)
            .bind(name)
            .execute(&self.gate)
            .await?;
        Ok((code, secret))
    }

    /// Lets in the computer that shows `code`, from a device of the person it will belong to. Gives its name.
    /// Whoever calls it has already decided that this device may.
    pub async fn approve(&self, by: SessionId, code: &str) -> Result<Option<String>> {
        let code: String = code
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .map(|c| c.to_ascii_uppercase())
            .collect();
        Ok(sqlx::query_scalar(
            "update joining set approved_by = $1
             where code = $2 and approved_by is null and expires_at > now() returning name",
        )
        .bind(by.0)
        .bind(code)
        .fetch_optional(&self.gate)
        .await?)
    }

    /// The computer that holds `secret` comes back. Once its code was typed it gets its token, once.
    pub async fn joined(&self, secret: &str) -> Result<Join> {
        let secret = secret::hash(secret);
        let mut tx = self.gate.begin().await?;
        let found: Option<(String, Option<Uuid>)> = sqlx::query_as(
            "select j.name, s.account_id from joining j
             left join session s on s.id = j.approved_by and s.expires_at > now()
             where j.secret = $1 and j.expires_at > now() for update of j",
        )
        .bind(secret.as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        let (name, account) = match found {
            None => return Ok(Join::Gone),
            Some((_, None)) => return Ok(Join::Waiting),
            Some((name, Some(account))) => (name, AccountId(account)),
        };
        sqlx::query("delete from joining where secret = $1")
            .bind(secret.as_slice())
            .execute(&mut *tx)
            .await?;
        // A computer is not a sign-in of its person: its token runs what it is given and reads nothing else.
        let (_, token) = crate::agents::computer(&mut *tx, account, &name).await?;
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

/// Capitals do not make another address, as the database compares them.
async fn same_address(tx: &mut PgConnection, one: &str, other: &str) -> Result<bool> {
    Ok(sqlx::query_scalar("select lower($1) = lower($2)")
        .bind(one)
        .bind(other)
        .fetch_one(tx)
        .await?)
}

async fn add(tx: &mut PgConnection, account: AccountId, way: Way<'_>) -> Result<()> {
    let query = match way {
        Way::Passkey { id, key } => {
            sqlx::query("insert into passkey (id, account_id, key) values ($1, $2, $3)")
                .bind(id)
                .bind(account.0)
                .bind(key)
        }
        Way::Outside { issuer, subject } => {
            sqlx::query("insert into identity (issuer, subject, account_id) values ($1, $2, $3)")
                .bind(issuer)
                .bind(subject)
                .bind(account.0)
        }
    };
    query.execute(tx).await?;
    Ok(())
}

/// Somebody already inside keeps the role they have.
async fn join(tx: &mut PgConnection, space: Uuid, account: AccountId, role: Role) -> Result<()> {
    use crate::words::Word;
    sqlx::query(
        "insert into membership (space_id, space_kind, account_id, role) values ($1, $2, $3, $4)
         on conflict (space_id, account_id) do nothing",
    )
    .bind(space)
    .bind(SpaceKind::Team.word())
    .bind(account.0)
    .bind(role.word())
    .execute(tx)
    .await?;
    Ok(())
}
