//! Accounts, spaces and who is in them.

use crate::{Database, Error, Result, words::Word};
use vera_protocol::{AccountId, Refusal, Role, Space, SpaceId, SpaceKind};

impl Database {
    /// A new account has a space of its own from the start.
    pub async fn open_account(&self, name: &str, email: &str) -> Result<(AccountId, SpaceId)> {
        let account = AccountId::new();
        let mut tx = self.gate.begin().await?;
        let space = new_account(&mut tx, account, name, email, "en").await?;
        tx.commit().await?;
        Ok((account, space))
    }

    pub async fn make_team(&self, owner: AccountId, name: &str) -> Result<SpaceId> {
        let mut tx = self.gate.begin().await?;
        let space = make(&mut tx, SpaceKind::Team, name, owner).await?;
        tx.commit().await?;
        Ok(space)
    }

    /// Whoever calls it has already decided that this person may enter. Somebody already inside keeps their role.
    pub async fn join(&self, space: SpaceId, account: AccountId, role: Role) -> Result<()> {
        let there: bool = sqlx::query_scalar(
            "with place as (select id, kind from space where id = $1),
             added as (
                 insert into membership (space_id, space_kind, account_id, role)
                 select id, kind, $2, $3 from place
                 on conflict (space_id, account_id) do nothing
             )
             select exists (select from place)",
        )
        .bind(space.0)
        .bind(account.0)
        .bind(role.word())
        .fetch_one(&self.gate)
        .await?;
        if !there {
            return Err(Error::No(Refusal::Unknown));
        }
        Ok(())
    }

    /// Takes somebody out of a team, at once. Whoever calls it has already decided that they leave. A personal space
    /// keeps its person. An invitation waiting for their address is taken back, or it would bring them in again, and so
    /// are the ones they made. Their agents' work in the team stops: their computer has no part in it any more.
    pub async fn remove(&self, space: SpaceId, account: AccountId) -> Result<()> {
        // Done as them, while they still may, and committed once they are out: the conversations stay held meanwhile,
        // so that no word of theirs is placed in between.
        let mut theirs = self.seen_by(account).await?;
        crate::agents::leave(&mut theirs, space, None).await?;
        sqlx::query(
            "with out as (
                 delete from membership where space_id = $1 and account_id = $2 and space_kind = 'team'
             )
             delete from invite where space_id = $1
                 and (made_by = $2 or lower(email) = (select lower(email) from account where id = $2))",
        )
        .bind(space.0)
        .bind(account.0)
        .execute(&self.gate)
        .await?;
        theirs.commit().await?;
        Ok(())
    }

    /// The spaces an account is in: its own first, then the teams by name.
    pub async fn spaces(&self, account: AccountId) -> Result<Vec<Space>> {
        let mut tx = self.seen_by(account).await?;
        let rows: Vec<(sqlx::types::Uuid, String, String, String)> = sqlx::query_as(
            "select s.id, s.kind, s.name, m.role
             from space s join membership m on m.space_id = s.id and m.account_id = me()
             order by s.kind, s.name",
        )
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .map(|(id, kind, name, role)| {
                Ok(Space {
                    id: SpaceId(id),
                    kind: SpaceKind::read(&kind)?,
                    name,
                    role: Role::read(&role)?,
                })
            })
            .collect()
    }
}

/// An account and its own space.
pub(crate) async fn new_account(
    tx: &mut sqlx::PgConnection,
    account: AccountId,
    name: &str,
    email: &str,
    language: &str,
) -> Result<SpaceId> {
    sqlx::query("insert into account (id, name, email, language) values ($1, $2, $3, $4)")
        .bind(account.0)
        .bind(name)
        .bind(email)
        .bind(language)
        .execute(&mut *tx)
        .await?;
    make(tx, SpaceKind::Personal, name, account).await
}

async fn make(
    tx: &mut sqlx::PgConnection,
    kind: SpaceKind,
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
