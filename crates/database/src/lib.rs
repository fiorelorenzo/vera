//! Postgres: the tables, the roles and the one way in.
//!
//! What people write is read and written through [`Database::seen_by`], where the database itself hides everything the
//! account may not see. A forgotten condition in a query then returns less, never somebody else's rows.

mod people;

pub use people::{Kind, Space};
pub use sqlx::postgres::PgConnectOptions;
use sqlx::{AssertSqlSafe, ConnectOptions, PgPool, Postgres, Transaction, postgres::PgPoolOptions};
use vera_protocol::AccountId;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// The rules of the database do not allow it to this account.
    #[error("not allowed here")]
    Refused,
    /// It exists already, or breaks another rule of the table.
    #[error("not possible: {0}")]
    Conflict(String),
    #[error(transparent)]
    Database(sqlx::Error),
    #[error(transparent)]
    Migration(#[from] sqlx::migrate::MigrateError),
}

impl From<sqlx::Error> for Error {
    fn from(error: sqlx::Error) -> Self {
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

/// The passwords of the two roles that log in.
#[derive(Clone)]
pub struct Passwords {
    pub gate: String,
    pub app: String,
}

const GATE: &str = "vera_gate";
const APP: &str = "vera_app";

/// Makes the roles and brings the tables up to date. `admin` may create roles; the server never uses it.
pub async fn migrate(admin: &PgConnectOptions, passwords: &Passwords) -> Result<()> {
    let mut db = admin.connect().await?;
    for role in ["vera_keeper", GATE, APP] {
        let there: bool =
            sqlx::query_scalar("select exists (select from pg_roles where rolname = $1)")
                .bind(role)
                .fetch_one(&mut db)
                .await?;
        if !there {
            sqlx::query(AssertSqlSafe(format!("create role {role}")))
                .execute(&mut db)
                .await?;
        }
    }
    sqlx::query("grant vera_keeper to current_user")
        .execute(&mut db)
        .await?;
    for (role, password) in [(GATE, &passwords.gate), (APP, &passwords.app)] {
        // Postgres takes no parameter here, so it writes the quoted command itself.
        let command: String =
            sqlx::query_scalar("select format('alter role %I login password %L', $1, $2)")
                .bind(role)
                .bind(password)
                .fetch_one(&mut db)
                .await?;
        sqlx::query(AssertSqlSafe(command)).execute(&mut db).await?;
    }
    sqlx::migrate!().run(&mut db).await?;
    Ok(())
}

#[derive(Clone)]
pub struct Database {
    /// Knows who people are. Cannot read what they write.
    gate: PgPool,
    /// Reads and writes what people make, always for one account.
    app: PgPool,
}

impl Database {
    /// `place` says where the database is. Its user and password are not used.
    pub async fn connect(place: &PgConnectOptions, passwords: &Passwords) -> Result<Self> {
        let pool = |role, password: &str, most| {
            PgPoolOptions::new()
                .max_connections(most)
                .connect_with(place.clone().username(role).password(password))
        };
        Ok(Self {
            gate: pool(GATE, &passwords.gate, 5).await?,
            app: pool(APP, &passwords.app, 20).await?,
        })
    }

    /// Everything read and written in it is what `account` may see and do.
    pub async fn seen_by(&self, account: AccountId) -> Result<Transaction<'static, Postgres>> {
        let mut tx = self.app.begin().await?;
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
        Ok(())
    }
}
