//! How a person proves who they are: passkeys and outside accounts, what a sign-in remembers between two requests,
//! and the code that lets in a computer with no browser. All of it is the business of the role that knows who people
//! are.

use crate::{Database, Error, Result, conversations::json, invites, people, secret};
use sqlx::{PgConnection, types::Uuid};
use vera_protocol::{AccountId, Missing, Refusal, Role, SessionId, SpaceKind};

/// One way of signing in.
#[derive(Debug, Clone, Copy)]
pub enum Way<'a> {
    /// The id of the credential, and its public key as the library that reads it writes it.
    Passkey { id: &'a [u8], key: &'a str },
    /// As the provider names the person.
    Outside { issuer: &'a str, subject: &'a str },
}

/// A way of signing in that is taken away.
/// One way in of an account, by its name.
#[derive(Debug, Clone, Copy)]
pub enum Which<'a> {
    Passkey(&'a [u8]),
    Outside(&'a str),
}

/// The ways an account signs in, for its person to see. Times are milliseconds since 1970.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ways {
    pub passkeys: Vec<PasskeyInfo>,
    /// The providers whose accounts are joined to it.
    pub outside: Vec<(String, i64)>,
}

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
    /// Takes an invitation by opening the account it is for, with its first way of signing in, and joins the space of
    /// the invitation. `verified`, when given, is an address that has to be the invited one: a provider said it is the
    /// person's. All of it happens or nothing does.
    pub async fn accept_new(
        &self,
        token: &str,
        account: AccountId,
        name: &str,
        language: &str,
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
        people::new_account(&mut tx, account, name, &claimed.email, language).await?;
        add(&mut tx, account, way).await?;
        if let Some((space, role)) = claimed.space {
            join(&mut tx, space.0, account, role).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Takes an invitation with an account that is there. It must be the account of the invited address.
    pub async fn accept(&self, token: &str, account: AccountId) -> Result<()> {
        if self.held_since(account).await?.is_some() {
            return Err(Error::Held);
        }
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

    /// Whoever just signed in to the account of this page with a way of its own may change its ways once, for a few
    /// minutes. It goes with the device that asked for the page. `None` when the page is over.
    pub async fn prove(&self, page: &str, state: &str) -> Result<Option<String>> {
        let token = secret::new();
        let done = sqlx::query(
            "insert into flow (token, kind, state, session_id)
             select $1, 'proof', $2, session_id from flow where token = $3 and kind = 'page' and expires_at > now()",
        )
        .bind(secret::hash(&token).as_slice())
        .bind(state)
        .bind(secret::hash(page).as_slice())
        .execute(&self.gate)
        .await?;
        Ok((done.rows_affected() == 1).then_some(token))
    }

    /// Adds a way of signing in to an account, spending the proof that its person is there.
    pub async fn add_way(&self, account: AccountId, way: Way<'_>, proof: &str) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        spend(&mut tx, account, proof).await?;
        add(&mut tx, account, way).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Takes a way of signing in away, spending the proof. Never the last one: `Error::No(Refusal::NotAllowed)`.
    /// `issuer` is the outside provider of this server, if it has one: an account joined to any other opens nothing
    /// here and is not a way that is left.
    pub async fn remove_way(
        &self,
        account: AccountId,
        way: Which<'_>,
        issuer: Option<&str>,
        proof: &str,
        by: Which<'_>,
    ) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        spend(&mut tx, account, proof).await?;
        // While the vault is held, the ways of before are how the person comes back: whoever came in by mail cannot
        // take them away.
        let before = match way {
            Which::Passkey(id) => sqlx::query_scalar(
                "select exists(select from passkey p join account a on a.id = p.account_id
                     where a.id = $1 and p.id = $2 and a.held_until > now() and p.made_at < a.held_ways_since)",
            )
            .bind(account.0)
            .bind(id),
            Which::Outside(issuer) => sqlx::query_scalar(
                "select exists(select from identity i join account a on a.id = i.account_id
                     where a.id = $1 and i.issuer = $2 and a.held_until > now() and i.made_at < a.held_ways_since)",
            )
            .bind(account.0)
            .bind(issuer),
        };
        if before.fetch_one(&mut *tx).await? {
            return Err(Error::Held);
        }
        crate::way_back::guard(&mut tx, account, by, Some(way)).await?;
        let query = match way {
            Which::Passkey(id) => {
                sqlx::query("delete from passkey where account_id = $1 and id = $2")
                    .bind(account.0)
                    .bind(id)
            }
            Which::Outside(issuer) => {
                sqlx::query("delete from identity where account_id = $1 and issuer = $2")
                    .bind(account.0)
                    .bind(issuer)
            }
        };
        if query.execute(&mut *tx).await?.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        let left: i64 = sqlx::query_scalar(
            "select (select count(*) from passkey where account_id = $1)
                  + (select count(*) from identity where account_id = $1 and issuer = $2)",
        )
        .bind(account.0)
        .bind(issuer)
        .fetch_one(&mut *tx)
        .await?;
        if left == 0 {
            return Err(Error::No(Refusal::NotAllowed));
        }
        tx.commit().await?;
        Ok(())
    }

    pub async fn ways(&self, account: AccountId) -> Result<Ways> {
        let passkeys: Vec<(Vec<u8>, i64, Option<i64>)> = sqlx::query_as(
            "select id, (extract(epoch from made_at) * 1000)::bigint, (extract(epoch from used_at) * 1000)::bigint
             from passkey where account_id = $1 order by made_at, id",
        )
        .bind(account.0)
        .fetch_all(&self.gate)
        .await?;
        let outside = sqlx::query_as(
            "select issuer, (extract(epoch from made_at) * 1000)::bigint
             from identity where account_id = $1 order by issuer",
        )
        .bind(account.0)
        .fetch_all(&self.gate)
        .await?;
        let passkeys = passkeys
            .into_iter()
            .map(|(id, made_at, used_at)| PasskeyInfo {
                id,
                made_at,
                used_at,
            })
            .collect();
        Ok(Ways { passkeys, outside })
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
             where request = $2 and approved_by is null and expires_at > now() returning name",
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

/// Capitals do not make another address, as the database compares them.
async fn same_address(tx: &mut PgConnection, one: &str, other: &str) -> Result<bool> {
    Ok(sqlx::query_scalar("select lower($1) = lower($2)")
        .bind(one)
        .bind(other)
        .fetch_one(tx)
        .await?)
}

/// Takes the proof, once. The account is held until the end of the transaction, so that two changes of its ways are
/// made one after the other and never leave none.
pub(crate) async fn spend(tx: &mut PgConnection, account: AccountId, proof: &str) -> Result<()> {
    sqlx::query("select from account where id = $1 for update")
        .bind(account.0)
        .execute(&mut *tx)
        .await?;
    let used =
        sqlx::query("delete from flow where token = $1 and kind = 'proof' and expires_at > now()")
            .bind(secret::hash(proof).as_slice())
            .execute(tx)
            .await?;
    if used.rows_affected() == 0 {
        return Err(Error::No(Refusal::Unknown));
    }
    Ok(())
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
