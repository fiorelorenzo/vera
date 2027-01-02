//! Postgres: the tables, the roles and the one way in.
//!
//! What people write is read and written through [`Database::seen_by`], where the database itself hides everything the
//! account may not see. A forgotten condition in a query then returns less, never somebody else's rows.

mod agents;
mod answers;
mod conversations;
#[cfg(test)]
#[path = "../tests/it/fresh.rs"]
mod fresh;
mod invites;
mod job_tokens;
pub use job_tokens::{Looked, Opens, Reach as ModelReach};
mod model_choices;
mod notes;
mod openings;
mod owner;
mod people;
mod permissions;
mod provider_accounts;
mod requests;
mod roles;
mod rotation;
mod runner;
mod secret;
mod secrets;
mod sessions;
mod sign_ins;
mod tokens;
#[cfg(test)]
mod vault_walls;
mod waiting;
#[cfg(test)]
mod walls;
mod way_back;
mod words;

pub use conversations::{Page, StartWith};
pub use invites::{Invitation, InvitedTo};
pub use notes::{Listener, Note};
pub use provider_accounts::{Connect, Connected, Cut, Cuts, ProviderAccount, SignIn, Times};
use roles::{APP, GATE, KEYS};
pub use rotation::{Resealed, Rewrapped};
pub use runner::{MOST_KEPT, MOST_KEPT_BY_ACCOUNT, Runner, Taken};
pub use secrets::{Deed, RECORD_PAGE, Record, Secret, SecretId};
pub use sessions::Session;
pub use sign_ins::{AccountInfo, Asking, Join, PasskeyInfo, Way, Ways, Which};
pub use sqlx::postgres::PgConnectOptions;
use sqlx::{ConnectOptions, PgPool, Postgres, Transaction, postgres::PgPoolOptions};
use std::time::Duration;
pub use tokens::{Grant, LONGEST_TOKEN, Thing, TokenId, TokenInfo};
use vera_domain::access::{self, Action, Who};
use vera_protocol::{AccountId, Reach, Refusal, Role, SpaceKind};
pub use way_back::{CODES, Due, DueMail, End, HELD_DAYS, Removed, Standing, Waiting};

/// The tests of this crate use their own address like any other program.
#[cfg(test)]
extern crate self as vera_database;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The answer to a request that cannot be done, as whoever asked is told.
    #[error("refused: {0:?}")]
    No(Refusal),
    /// The account was come back to by mail a few days ago, and what was there before is not touched yet.
    #[error("held since the account was come back to by mail")]
    Held,
    /// A code removed every other way in a few days ago: no new codes yet.
    #[error("new codes wait since a code removed every other way in")]
    CodesWait,
    /// A code was used a few days ago: this is done with a way in from before it.
    #[error("only a way in from before a code was used does this for now")]
    CodeGuard,
    /// The rules of the database do not allow it to this account.
    #[error("not allowed here")]
    Refused,
    /// A role of the server exists with more power than it may have.
    #[error("the role {0} of the database has more power than it may have")]
    Role(&'static str),
    /// No connection came free in time. The same request can be made again.
    #[error("the database is busy")]
    Busy,
    /// It exists already, or breaks another rule of the table.
    #[error("not possible: {0}")]
    Conflict(String),
    #[error(transparent)]
    Database(sqlx::Error),
    #[error(transparent)]
    Migration(#[from] sqlx::migrate::MigrateError),
    /// A key or a sealed value. It says nothing of what is in them.
    #[error(transparent)]
    Vault(#[from] vera_vault::Error),
}

impl From<sqlx::Error> for Error {
    fn from(error: sqlx::Error) -> Self {
        if matches!(error, sqlx::Error::PoolTimedOut) {
            return Self::Busy;
        }
        let known = error.as_database_error().and_then(|e| {
            let code = e.code()?;
            match &*code {
                "42501" => Some(Self::Refused),
                // Unique, foreign key and check.
                "23505" | "23503" | "23514" => {
                    Some(Self::Conflict(e.constraint().unwrap_or("a rule").into()))
                }
                _ => None,
            }
        });
        known.unwrap_or(Self::Database(error))
    }
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// The first wall: [`access::allows`]. The tests of the second one take it down, to see that it holds alone.
fn may(who: Who, reach: Reach, action: Action) -> bool {
    #[cfg(test)]
    if walls::FIRST_IS_DOWN.get() {
        return true;
    }
    access::allows(who, reach, action)
}

/// The first wall of an invitation: [`access::may_invite`].
fn may_invite(role: Option<Role>, kind: SpaceKind, as_role: Role) -> bool {
    #[cfg(test)]
    if walls::FIRST_IS_DOWN.get() {
        return true;
    }
    access::may_invite(role, kind, as_role)
}

/// The passwords of the three roles that log in.
#[derive(Clone)]
pub struct Passwords {
    pub gate: String,
    pub app: String,
    pub keys: String,
}

/// Makes the roles and brings the tables up to date. `admin` may create roles; the server never uses it.
pub async fn migrate(admin: &PgConnectOptions, passwords: &Passwords) -> Result<()> {
    // Our own client would log the statements that set the passwords.
    let mut db = admin.clone().disable_statement_logging().connect().await?;
    roles::set_up(&mut db, passwords).await?;
    sqlx::migrate!().run(&mut db).await?;
    Ok(())
}

#[derive(Clone)]
pub struct Database {
    /// Knows who people are. Cannot read what they write.
    gate: PgPool,
    /// Reads and writes what people make, always for one account.
    app: PgPool,
    /// Moves sealed values from one key to the next. Reads no name and nothing outside the vault.
    rotation: PgPool,
}

impl Database {
    /// `place` says where the database is. Its user and password are not used.
    pub async fn connect(place: &PgConnectOptions, passwords: &Passwords) -> Result<Self> {
        let pool = |role, password: &str, most| {
            PgPoolOptions::new()
                .max_connections(most)
                // Past this a request is told to come back later.
                .acquire_timeout(Duration::from_secs(10))
                .connect_with(place.clone().username(role).password(password))
        };
        Ok(Self {
            gate: pool(GATE, &passwords.gate, 5).await?,
            app: pool(APP, &passwords.app, 20).await?,
            rotation: pool(KEYS, &passwords.keys, 2).await?,
        })
    }

    /// Everything read and written in it is what `account` may see and do.
    pub async fn seen_by(&self, account: AccountId) -> Result<Transaction<'static, Postgres>> {
        self.seen_in("begin", account).await
    }

    async fn seen_in(
        &self,
        begin: &'static str,
        account: AccountId,
    ) -> Result<Transaction<'static, Postgres>> {
        let mut tx = self.app.begin_with(begin).await?;
        sqlx::query("select set_config('app.account', $1, true)")
            .bind(account.0.to_string())
            .execute(&mut *tx)
            .await?;
        Ok(tx)
    }

    /// Fails when the database does not answer.
    pub async fn ping(&self) -> Result<()> {
        sqlx::query("select 1").execute(&self.gate).await?;
        sqlx::query("select 1").execute(&self.app).await?;
        sqlx::query("select 1").execute(&self.rotation).await?;
        Ok(())
    }
}
