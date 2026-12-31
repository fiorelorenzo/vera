//! Secrets as a person keeps them: sealed before they reach the database, listed by name, opened only to be used, and
//! each use written down.

use crate::{Database, Error, Result, may, rotation::sealing_key, words::Word};
use sqlx::{PgConnection, types::Uuid};
use vera_domain::access::Action;
use vera_protocol::{AccountId, Reach, Refusal, Role, SpaceId};
use vera_vault::{Keyring, Kind, MasterId, Owner, Place, Plain, Wrapped};

/// The largest value that is kept, in bytes.
const LARGEST: usize = 1 << 20;
/// How many lines of the record are given, the newest ones.
const RECORD: i64 = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SecretId(pub Uuid);

/// A secret as a list shows it. There is no value in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Secret {
    pub id: SecretId,
    pub owner: Owner,
    pub kind: Kind,
    pub name: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deed {
    Added,
    Changed,
    Removed,
    Used,
}

/// One line of the record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
    pub secret: SecretId,
    /// As the secret was called then.
    pub name: String,
    pub who: AccountId,
    pub what: Deed,
    /// Milliseconds since 1970, by the database's clock.
    pub at: i64,
}

/// A person's own thing is a private record of theirs; a space's is a record of the space.
fn may_hold(actor: AccountId, owner: Owner, role: Option<Role>, action: Action) -> bool {
    match owner {
        Owner::Person(person) => {
            let role = (person == actor).then_some(Role::Owner);
            may(role, true, Reach::Private, action)
        }
        // Nobody's in particular: whoever added it, it is the team's.
        Owner::Space(_) => may(role, false, Reach::Space, action),
    }
}

/// The two columns that say whose a row is.
pub(crate) fn columns(owner: Owner) -> (Option<Uuid>, Option<Uuid>) {
    match owner {
        Owner::Person(account) => (Some(account.0), None),
        Owner::Space(space) => (None, Some(space.0)),
    }
}

/// The owner that the two columns name. The tables allow exactly one of them.
pub(crate) fn owner(account: Option<Uuid>, space: Option<Uuid>) -> Result<Owner> {
    match (account, space) {
        (Some(account), None) => Ok(Owner::Person(AccountId(account))),
        (None, Some(space)) => Ok(Owner::Space(SpaceId(space))),
        _ => Err(Error::Database(sqlx::Error::Decode("no one owner".into()))),
    }
}

async fn role_in(tx: &mut PgConnection, owner: Owner) -> Result<Option<Role>> {
    let Owner::Space(space) = owner else {
        return Ok(None);
    };
    let role: Option<String> = sqlx::query_scalar("select my_role($1)")
        .bind(space.0)
        .fetch_one(tx)
        .await?;
    role.as_deref().map(Role::read).transpose()
}

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    account_id: Option<Uuid>,
    space_id: Option<Uuid>,
    kind: String,
    name: String,
    role: Option<String>,
}

impl Row {
    /// The secret, if `actor` may do this with it.
    fn open_to(self, actor: AccountId, action: Action) -> Result<Option<Secret>> {
        let owner = owner(self.account_id, self.space_id)?;
        let role = self.role.as_deref().map(Role::read).transpose()?;
        if !may_hold(actor, owner, role, action) {
            return Ok(None);
        }
        Ok(Some(Secret {
            id: SecretId(self.id),
            owner,
            kind: Kind::read(&self.kind)?,
            name: self.name,
        }))
    }
}

/// A secret with what opens it, read in one statement: whatever rotation is doing, the two are of the same moment.
#[derive(sqlx::FromRow)]
struct Sealed {
    #[sqlx(flatten)]
    row: Row,
    sealed: Vec<u8>,
    version: i32,
    wrapped: Vec<u8>,
    master: Vec<u8>,
}

/// Fails with `Unknown` for what is not there and for what the person may not touch, which are not told apart.
async fn find(
    tx: &mut PgConnection,
    actor: AccountId,
    id: SecretId,
    action: Action,
) -> Result<(Secret, Vec<u8>, i32, Wrapped)> {
    let found: Option<Sealed> = sqlx::query_as(
        "select s.id, s.account_id, s.space_id, s.kind, s.name,
                my_role(s.space_id) as role, s.sealed, k.version, k.wrapped, k.master
         from secret s join data_key k on k.owner = s.owner and k.version = s.key_version
         where s.id = $1",
    )
    .bind(id.0)
    .fetch_optional(tx)
    .await?;
    let found = found.ok_or(Error::No(Refusal::Unknown))?;
    let secret = found.row.open_to(actor, action)?;
    Ok((
        secret.ok_or(Error::No(Refusal::Unknown))?,
        found.sealed,
        found.version,
        wrapped(found.master, found.wrapped)?,
    ))
}

pub(crate) fn wrapped(master: Vec<u8>, key: Vec<u8>) -> Result<Wrapped> {
    let master = master
        .try_into()
        .map_err(|_| Error::Database(sqlx::Error::Decode("not a master key's id".into())))?;
    Ok(Wrapped {
        master: MasterId(master),
        key,
    })
}

async fn record(tx: &mut PgConnection, id: SecretId, what: Deed) -> Result<()> {
    sqlx::query(
        "insert into secret_use (secret_id, account_id, space_id, name, who, what)
         select id, account_id, space_id, name, me(), $2 from secret where id = $1",
    )
    .bind(id.0)
    .bind(what.word())
    .execute(tx)
    .await?;
    Ok(())
}

fn fits(value: &[u8]) -> Result<()> {
    if value.len() > LARGEST {
        return Err(Error::No(Refusal::TooLong));
    }
    Ok(())
}

impl Database {
    /// Keeps a new secret. The id is chosen by the caller, so that adding it twice does not make two.
    pub async fn add_secret(
        &self,
        keys: &Keyring,
        actor: AccountId,
        secret: &Secret,
        value: &[u8],
    ) -> Result<()> {
        fits(value)?;
        // A sign-in to a model is one person's, never shared or pooled.
        if secret.kind == Kind::ProviderAccount && matches!(secret.owner, Owner::Space(_)) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let mut tx = self.seen_by(actor).await?;
        let role = role_in(&mut tx, secret.owner).await?;
        if !may_hold(actor, secret.owner, role, Action::Write) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let (version, key) = sealing_key(&mut tx, keys, secret.owner).await?;
        let place = Place {
            owner: secret.owner,
            kind: secret.kind,
            id: secret.id.0,
        };
        let (account, space) = columns(secret.owner);
        sqlx::query(
            "insert into secret (id, account_id, space_id, kind, name, key_version, sealed)
             values ($1, $2, $3, $4, $5, $6, $7)",
        )
        .bind(secret.id.0)
        .bind(account)
        .bind(space)
        .bind(secret.kind.word())
        .bind(&secret.name)
        .bind(version)
        .bind(key.seal(place, value)?)
        .execute(&mut *tx)
        .await?;
        record(&mut tx, secret.id, Deed::Added).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Puts another value in the place of the one that is there.
    pub async fn change_secret(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: SecretId,
        value: &[u8],
    ) -> Result<()> {
        fits(value)?;
        let mut tx = self.seen_by(actor).await?;
        let (secret, ..) = find(&mut tx, actor, id, Action::Write).await?;
        let (version, key) = sealing_key(&mut tx, keys, secret.owner).await?;
        let place = Place {
            owner: secret.owner,
            kind: secret.kind,
            id: id.0,
        };
        let changed = sqlx::query("update secret set key_version = $2, sealed = $3 where id = $1")
            .bind(id.0)
            .bind(version)
            .bind(key.seal(place, value)?)
            .execute(&mut *tx)
            .await?;
        if changed.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        record(&mut tx, id, Deed::Changed).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn remove_secret(&self, actor: AccountId, id: SecretId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        find(&mut tx, actor, id, Action::Write).await?;
        record(&mut tx, id, Deed::Removed).await?;
        let removed = sqlx::query("delete from secret where id = $1")
            .bind(id.0)
            .execute(&mut *tx)
            .await?;
        // Somebody else removed it in between: their line of the record is the one that counts.
        if removed.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }

    /// What `actor` may use: their own and their teams', by name.
    pub async fn secrets(&self, actor: AccountId) -> Result<Vec<Secret>> {
        let mut tx = self.seen_by(actor).await?;
        let rows: Vec<Row> = sqlx::query_as(
            "select id, account_id, space_id, kind, name, my_role(space_id) as role
             from secret order by name, id",
        )
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .filter_map(|row| row.open_to(actor, Action::Read).transpose())
            .collect()
    }

    /// Opens a value to use it, and writes down that `actor` did. Nothing of it goes to a model or a list.
    pub async fn use_secret(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: SecretId,
    ) -> Result<Plain> {
        let mut tx = self.seen_by(actor).await?;
        let (secret, sealed, version, wrapped) = find(&mut tx, actor, id, Action::Read).await?;
        let place = Place {
            owner: secret.owner,
            kind: secret.kind,
            id: id.0,
        };
        let value = keys
            .unwrap(secret.owner, version, &wrapped)?
            .open(place, &sealed)?;
        // Written before the value leaves: a use that cannot be written down does not happen.
        record(&mut tx, id, Deed::Used).await?;
        tx.commit().await?;
        Ok(value)
    }

    /// Who did what with the secrets of `owner`, newest first: the person's own, or a space's for who manages it.
    pub async fn secret_record(&self, actor: AccountId, owner: Owner) -> Result<Vec<Record>> {
        let mut tx = self.seen_by(actor).await?;
        let role = role_in(&mut tx, owner).await?;
        if !may_hold(actor, owner, role, Action::Manage) {
            return Err(Error::No(Refusal::Unknown));
        }
        let (account, space) = columns(owner);
        let rows: Vec<(Uuid, String, Uuid, String, i64)> = sqlx::query_as(
            "select secret_id, name, who, what, (extract(epoch from at) * 1000)::bigint
             from secret_use where owner = coalesce($1, $2) order by n desc limit $3",
        )
        .bind(account)
        .bind(space)
        .bind(RECORD)
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .map(|(secret, name, who, what, at)| {
                Ok(Record {
                    secret: SecretId(secret),
                    name,
                    who: AccountId(who),
                    what: Deed::read(&what)?,
                    at,
                })
            })
            .collect()
    }
}
