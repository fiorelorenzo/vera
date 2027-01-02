//! Invitations. A team's are made, seen and taken back by whoever runs it, through the rules of the database too; one
//! for an account of one's own only by the server's administrator. The token goes to the invited mailbox alone.

use crate::{Database, Error, Result, may, may_invite, secret, words::Word};
use sqlx::{PgConnection, types::Uuid};
use vera_domain::access::{Action, Who};
use vera_protocol::{AccountId, InviteId, PendingInvite, Reach, Refusal, Role, SpaceId, SpaceKind};

/// What the holder of a link is shown before they take it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invitation {
    pub email: String,
    /// Nothing for an account of one's own.
    pub team: Option<InvitedTo>,
    /// The address has an account already: the holder signs in to it.
    pub known: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvitedTo {
    pub name: String,
    pub role: Role,
    /// Who invited, by name.
    pub by: String,
    pub people: i64,
}

/// An invitation taken: its row is gone, in the transaction that opens what it opens.
pub(crate) struct Claimed {
    pub email: String,
    pub space: Option<(SpaceId, Role)>,
}

impl Database {
    /// Invites an address to a team. Gives the token once, to be sent to that address and to nobody else. An
    /// invitation of the same address that was waiting stops working.
    pub async fn invite(
        &self,
        actor: AccountId,
        space: SpaceId,
        email: &str,
        role: Role,
    ) -> Result<(InviteId, String)> {
        let mut tx = self.seen_by(actor).await?;
        let found: Option<(String, String)> = sqlx::query_as(
            "select s.kind, m.role from space s
             join membership m on m.space_id = s.id and m.account_id = me() where s.id = $1",
        )
        .bind(space.0)
        .fetch_optional(&mut *tx)
        .await?;
        let (kind, own) = found.ok_or(Error::No(Refusal::Unknown))?;
        let kind = SpaceKind::read(&kind)?;
        if !may_invite(Some(Role::read(&own)?), kind, role) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        sqlx::query("delete from invite where space_id = $1 and lower(email) = lower($2)")
            .bind(space.0)
            .bind(email)
            .execute(&mut *tx)
            .await?;
        let id = InviteId::new();
        let token = secret::new();
        sqlx::query(
            "insert into invite (id, space_id, space_kind, email, role, token, made_by)
             values ($1, $2, $3, $4, $5, $6, me())",
        )
        .bind(id.0)
        .bind(space.0)
        .bind(kind.word())
        .bind(email)
        .bind(role.word())
        .bind(secret::hash(&token).as_slice())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok((id, token))
    }

    /// Invites an address to an account of its own. Only the server's administrator calls it.
    pub async fn invite_account(&self, email: &str) -> Result<(InviteId, String)> {
        let id = InviteId::new();
        let token = secret::new();
        let mut tx = self.gate.begin().await?;
        sqlx::query("delete from invite where space_id is null and lower(email) = lower($1)")
            .bind(email)
            .execute(&mut *tx)
            .await?;
        sqlx::query("insert into invite (id, email, token) values ($1, $2, $3)")
            .bind(id.0)
            .bind(email)
            .bind(secret::hash(&token).as_slice())
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok((id, token))
    }

    /// The invitations of a team that are waiting.
    pub async fn invites(&self, actor: AccountId, space: SpaceId) -> Result<Vec<PendingInvite>> {
        let mut tx = self.seen_by(actor).await?;
        runs(&mut tx, space).await?;
        let rows: Vec<(Uuid, String, String, i64)> = sqlx::query_as(
            "select id, email, role, (extract(epoch from expires_at) * 1000)::bigint
             from invite where space_id = $1 and expires_at > now() order by made_at, id",
        )
        .bind(space.0)
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .map(|(id, email, role, ends)| {
                Ok(PendingInvite {
                    id: InviteId(id),
                    email,
                    role: Role::read(&role)?,
                    ends,
                })
            })
            .collect()
    }

    /// Takes a team's invitation back: its link stops working.
    pub async fn take_back(&self, actor: AccountId, id: InviteId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        let space: Option<Uuid> = sqlx::query_scalar("select space_id from invite where id = $1")
            .bind(id.0)
            .fetch_optional(&mut *tx)
            .await?;
        runs(&mut tx, SpaceId(space.ok_or(Error::No(Refusal::Unknown))?)).await?;
        sqlx::query("delete from invite where id = $1")
            .bind(id.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Whether an invitation waits for this address.
    pub async fn invited(&self, email: &str) -> Result<bool> {
        Ok(sqlx::query_scalar(
            r#"select exists(select from invite
                   where lower(email collate "C") = lower($1 collate "C") and expires_at > now())"#,
        )
        .bind(email)
        .fetch_one(&self.gate)
        .await?)
    }

    /// Takes back the invitation of an address to an account of its own. Says whether one was waiting.
    pub async fn take_back_account_invite(&self, email: &str) -> Result<bool> {
        let done =
            sqlx::query("delete from invite where space_id is null and lower(email) = lower($1)")
                .bind(email)
                .execute(&self.gate)
                .await?;
        Ok(done.rows_affected() > 0)
    }

    /// The invitation of this token, unless it was taken, taken back or is over, or whoever made it may not any more.
    pub async fn invitation(&self, token: &str) -> Result<Option<Invitation>> {
        type Row = (
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            bool,
        );
        let found: Option<Row> = sqlx::query_as(
            "select i.email, s.name, i.role, a.name, m.role,
                    (select count(*) from membership where space_id = i.space_id),
                    exists (select from account k where lower(k.email) = lower(i.email))
             from invite i
             left join space s on s.id = i.space_id
             left join account a on a.id = i.made_by
             left join membership m on m.space_id = i.space_id and m.account_id = i.made_by
             where i.token = $1 and i.expires_at > now()",
        )
        .bind(secret::hash(token).as_slice())
        .fetch_optional(&self.gate)
        .await?;
        let Some((email, space, role, by, by_role, people, known)) = found else {
            return Ok(None);
        };
        let team = match (space, role) {
            (Some(name), Some(role)) => {
                let role = Role::read(&role)?;
                let by_role = by_role.as_deref().map(Role::read).transpose()?;
                if !may_invite(by_role, SpaceKind::Team, role) {
                    return Ok(None);
                }
                Some(InvitedTo {
                    name,
                    role,
                    by: by.unwrap_or_default(),
                    people: people.unwrap_or_default(),
                })
            }
            _ => None,
        };
        Ok(Some(Invitation { email, team, known }))
    }
}

/// Takes the invitation of this token: of two at once one gets it, and the other waits for that one and finds nothing.
pub(crate) async fn claim(tx: &mut PgConnection, token: &str) -> Result<Claimed> {
    let found: Option<Row> = sqlx::query_as(
        "delete from invite where token = $1 and expires_at > now()
         returning email, space_id, role, made_by",
    )
    .bind(secret::hash(token).as_slice())
    .fetch_optional(&mut *tx)
    .await?;
    let claimed = match found {
        Some(row) => claimed(tx, row).await?,
        None => None,
    };
    claimed.ok_or(Error::No(Refusal::Unknown))
}

/// Takes every invitation waiting for this address that still holds.
pub(crate) async fn claim_all(tx: &mut PgConnection, email: &str) -> Result<Vec<Claimed>> {
    let found: Vec<Row> = sqlx::query_as(
        r#"delete from invite where lower(email collate "C") = lower($1 collate "C") and expires_at > now()
         returning email, space_id, role, made_by"#,
    )
    .bind(email)
    .fetch_all(&mut *tx)
    .await?;
    let mut all = Vec::with_capacity(found.len());
    for row in found {
        all.extend(claimed(tx, row).await?);
    }
    Ok(all)
}

/// The invited address, the team and the role in it, and who invited.
type Row = (String, Option<Uuid>, Option<String>, Option<Uuid>);

/// What a taken invitation opens, unless whoever made it may not any more.
async fn claimed(tx: &mut PgConnection, (email, space, role, by): Row) -> Result<Option<Claimed>> {
    let space = match (space, role) {
        (Some(space), Some(role)) => {
            let role = Role::read(&role)?;
            // Whoever invited may have been removed since.
            let by_role: Option<String> = sqlx::query_scalar(
                "select role from membership where space_id = $1 and account_id = $2",
            )
            .bind(space)
            .bind(by)
            .fetch_optional(&mut *tx)
            .await?;
            let by_role = by_role.as_deref().map(Role::read).transpose()?;
            if !may_invite(by_role, SpaceKind::Team, role) {
                return Ok(None);
            }
            Some((SpaceId(space), role))
        }
        _ => None,
    };
    Ok(Some(Claimed { email, space }))
}

/// Fails unless whoever the transaction is of runs this space.
async fn runs(tx: &mut PgConnection, space: SpaceId) -> Result<()> {
    let role: Option<String> =
        sqlx::query_scalar("select role from membership where space_id = $1 and account_id = me()")
            .bind(space.0)
            .fetch_optional(tx)
            .await?;
    let who = Who {
        role: role.as_deref().map(Role::read).transpose()?,
        author: false,
        opened: false,
        agent: None,
    };
    if !may(who, Reach::Space, Action::Manage) {
        return Err(Error::No(Refusal::NotAllowed));
    }
    Ok(())
}
