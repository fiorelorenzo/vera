//! Accounts, spaces and who is in them.

use crate::{Database, Error, Result};
use vera_domain::access::Role;
use vera_protocol::{AccountId, SpaceId};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Of one person, for good.
    Personal,
    Team,
}

/// How a value is written in its column.
trait Word: Copy + 'static {
    const ALL: &'static [(Self, &'static str)];

    fn word(self) -> &'static str
    where
        Self: PartialEq,
    {
        Self::ALL
            .iter()
            .find(|(value, _)| *value == self)
            .map_or("", |(_, word)| word)
    }

    /// The tables allow only these words, so another one means that this program is older than the database.
    fn read(word: &str) -> Result<Self> {
        let known = Self::ALL.iter().find(|(_, known)| *known == word);
        known.map(|(value, _)| *value).ok_or_else(|| {
            Error::Database(sqlx::Error::Decode(format!("unknown word {word:?}").into()))
        })
    }
}
impl Word for Kind {
    const ALL: &'static [(Self, &'static str)] =
        &[(Self::Personal, "personal"), (Self::Team, "team")];
}
impl Word for Role {
    const ALL: &'static [(Self, &'static str)] = &[
        (Self::Owner, "owner"),
        (Self::Admin, "admin"),
        (Self::Member, "member"),
        (Self::Guest, "guest"),
    ];
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Space {
    pub id: SpaceId,
    pub kind: Kind,
    pub name: String,
    /// What the account that asked is in it.
    pub role: Role,
}

impl Database {
    /// A new account has a space of its own from the start.
    pub async fn open_account(&self, name: &str, email: &str) -> Result<(AccountId, SpaceId)> {
        let account = AccountId::new();
        let mut tx = self.gate.begin().await?;
        sqlx::query("insert into account (id, name, email) values ($1, $2, $3)")
            .bind(account.0)
            .bind(name)
            .bind(email)
            .execute(&mut *tx)
            .await?;
        let space = make(&mut tx, Kind::Personal, name, account).await?;
        tx.commit().await?;
        Ok((account, space))
    }

    pub async fn make_team(&self, owner: AccountId, name: &str) -> Result<SpaceId> {
        let mut tx = self.gate.begin().await?;
        let space = make(&mut tx, Kind::Team, name, owner).await?;
        tx.commit().await?;
        Ok(space)
    }

    /// Whoever calls it has already decided that this person may enter. Somebody already inside keeps their role.
    pub async fn join(&self, space: SpaceId, account: AccountId, role: Role) -> Result<()> {
        sqlx::query(
            "insert into membership (space_id, space_kind, account_id, role)
             select id, kind, $2, $3 from space where id = $1
             on conflict (space_id, account_id) do nothing",
        )
        .bind(space.0)
        .bind(account.0)
        .bind(role.word())
        .execute(&self.gate)
        .await?;
        Ok(())
    }

    /// The spaces an account is in: its own first, then the teams by name.
    pub async fn spaces(&self, account: AccountId) -> Result<Vec<Space>> {
        let mut tx = self.seen_by(account).await?;
        let rows: Vec<(sqlx::types::Uuid, String, String, String)> =
            sqlx::query_as("select id, kind, name, my_role(id) from space order by kind, name")
                .fetch_all(&mut *tx)
                .await?;
        rows.into_iter()
            .map(|(id, kind, name, role)| {
                Ok(Space {
                    id: SpaceId(id),
                    kind: Kind::read(&kind)?,
                    name,
                    role: Role::read(&role)?,
                })
            })
            .collect()
    }
}

async fn make(
    tx: &mut sqlx::PgConnection,
    kind: Kind,
    name: &str,
    owner: AccountId,
) -> Result<SpaceId> {
    let space = SpaceId::new();
    sqlx::query("insert into space (id, kind, name) values ($1, $2, $3)")
        .bind(space.0)
        .bind(kind.word())
        .bind(name)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "insert into membership (space_id, space_kind, account_id, role) values ($1, $2, $3, 'owner')",
    )
    .bind(space.0)
    .bind(kind.word())
    .bind(owner.0)
    .execute(tx)
    .await?;
    Ok(space)
}
