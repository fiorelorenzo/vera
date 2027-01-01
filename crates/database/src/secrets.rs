//! Secrets as a person keeps them: sealed before they reach the database, listed by name, opened only to be used, and
//! each use written down.

use crate::{Database, Error, Result, may, rotation::sealing_key, words::Word};
use sqlx::{PgConnection, types::Uuid};
use vera_domain::access::{Action, Who};
use vera_protocol::{AccountId, Reach, Refusal, Role, SpaceId};
use vera_vault::{Keyring, Kind, MasterId, Owner, Place, Plain, Wrapped};

/// The largest value that is kept, in bytes.
const LARGEST: usize = 1 << 20;
/// How many lines of the record one page holds.
pub const RECORD_PAGE: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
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
    /// Its number, which grows with time: the next page starts before the last one of this.
    pub n: i64,
    pub secret: SecretId,
    /// As the secret was called then.
    pub name: String,
    pub who: AccountId,
    pub what: Deed,
    /// Milliseconds since 1970, by the database's clock.
    pub at: i64,
}

/// A person's own thing is a private record of theirs; a space's is a record of the space, whose author added it.
fn may_hold(
    actor: AccountId,
    owner: Owner,
    role: Option<Role>,
    author: bool,
    action: Action,
) -> bool {
    match owner {
        Owner::Person(person) => {
            let role = (person == actor).then_some(Role::Owner);
            may(who(role, true), Reach::Private, action)
        }
        Owner::Space(_) => may(who(role, author), Reach::Space, action),
    }
}

/// Nothing of the vault is opened to a guest.
pub(crate) fn who(role: Option<Role>, author: bool) -> Who {
    Who {
        role,
        author,
        opened: false,
        agent: None,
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
    author: bool,
}

impl Row {
    /// The secret and whether `actor` may do this with it, or nothing when they may not even use it.
    fn open_to(self, actor: AccountId, action: Action) -> Result<Option<(Secret, bool)>> {
        let owner = owner(self.account_id, self.space_id)?;
        let role = self.role.as_deref().map(Role::read).transpose()?;
        if !may_hold(actor, owner, role, self.author, Action::Read) {
            return Ok(None);
        }
        let may = may_hold(actor, owner, role, self.author, action);
        let secret = Secret {
            id: SecretId(self.id),
            owner,
            kind: Kind::read(&self.kind)?,
            name: self.name,
        };
        Ok(Some((secret, may)))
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

/// Fails with `Unknown` for what is not there and for what the person may not use, which are not told apart, and with
/// `NotAllowed` for what they may use and not do this with.
async fn find(
    tx: &mut PgConnection,
    actor: AccountId,
    id: SecretId,
    action: Action,
) -> Result<(Secret, Vec<u8>, i32, Wrapped)> {
    let found: Option<Sealed> = sqlx::query_as(
        "select s.id, s.account_id, s.space_id, s.kind, s.name,
                my_role(s.space_id) as role, s.added_by = me() as author,
                s.sealed, k.version, k.wrapped, k.master
         from secret s join data_key k on k.owner = s.owner and k.version = s.key_version
         where s.id = $1",
    )
    .bind(id.0)
    .fetch_optional(tx)
    .await?;
    let found = found.ok_or(Error::No(Refusal::Unknown))?;
    let (secret, may) = found
        .row
        .open_to(actor, action)?
        .ok_or(Error::No(Refusal::Unknown))?;
    if !may {
        return Err(Error::No(Refusal::NotAllowed));
    }
    Ok((
        secret,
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

/// Fails when the secret was removed, or the person's place in its space ended, since it was read. A model account is
/// used too often for a line each time: one an hour says as much.
async fn record(tx: &mut PgConnection, id: SecretId, what: Deed) -> Result<()> {
    let there: bool = sqlx::query_scalar(
        "with it as (
             select id, account_id, space_id, added_by, name, kind = 'provider_account' as brief
             from secret where id = $1
         ), written as (
             insert into secret_use (secret_id, account_id, space_id, added_by, name, who, what, brief)
             select id, account_id, space_id, added_by, name, me(), $2, brief from it
             on conflict do nothing
         )
         select exists (select from it)",
    )
    .bind(id.0)
    .bind(what.word())
    .fetch_one(tx)
    .await?;
    if !there {
        return Err(Error::No(Refusal::Unknown));
    }
    Ok(())
}

fn fits(value: &[u8]) -> Result<()> {
    if value.len() > LARGEST {
        return Err(Error::No(Refusal::TooLong));
    }
    Ok(())
}

/// [`Database::add_secret`] as a part of a larger change.
pub(crate) async fn add(
    tx: &mut PgConnection,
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
    let role = role_in(tx, secret.owner).await?;
    if !may_hold(actor, secret.owner, role, true, Action::Write) {
        return Err(Error::No(Refusal::NotAllowed));
    }
    let (version, key) = sealing_key(tx, keys, secret.owner).await?;
    let place = Place {
        owner: secret.owner,
        kind: secret.kind,
        id: secret.id.0,
    };
    let (account, space) = columns(secret.owner);
    sqlx::query(
        "insert into secret (id, account_id, space_id, kind, name, key_version, sealed, added_by)
         values ($1, $2, $3, $4, $5, $6, $7, me())",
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
    record(tx, secret.id, Deed::Added).await
}

/// [`Database::change_secret`] as a part of a larger change.
pub(crate) async fn change(
    tx: &mut PgConnection,
    keys: &Keyring,
    actor: AccountId,
    id: SecretId,
    value: &[u8],
) -> Result<()> {
    fits(value)?;
    let (secret, ..) = find(tx, actor, id, Action::Change).await?;
    let (version, key) = sealing_key(tx, keys, secret.owner).await?;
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
    record(tx, id, Deed::Changed).await
}

/// [`Database::use_secret`] as a part of a larger change, which has to be committed before the value is used.
pub(crate) async fn open_and_record(
    tx: &mut PgConnection,
    keys: &Keyring,
    actor: AccountId,
    id: SecretId,
) -> Result<Plain> {
    let (secret, sealed, version, wrapped) = find(tx, actor, id, Action::Read).await?;
    let place = Place {
        owner: secret.owner,
        kind: secret.kind,
        id: id.0,
    };
    let value = keys
        .unwrap(secret.owner, version, &wrapped)?
        .open(place, &sealed)?;
    // Written before the value leaves: a use that cannot be written down does not happen.
    record(tx, id, Deed::Used).await?;
    Ok(value)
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
        let mut tx = self.seen_by(actor).await?;
        add(&mut tx, keys, actor, secret, value).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Puts another value in the place of the one that is there: the person's own, or in a space whoever added it or
    /// runs the space.
    /// Refuses what was in the vault before the account was come back to by mail, while it is held: it is not
    /// opened, changed or removed.
    async fn not_held(&self, tx: &mut PgConnection, actor: AccountId, id: SecretId) -> Result<()> {
        let Some(since) = self.held_since(actor).await? else {
            return Ok(());
        };
        let after: Option<bool> = sqlx::query_scalar(
            "select made_at >= to_timestamp($2::bigint / 1000000.0) from secret where id = $1",
        )
        .bind(id.0)
        .bind(since)
        .fetch_optional(tx)
        .await?;
        if after == Some(false) {
            return Err(Error::Held);
        }
        Ok(())
    }

    pub async fn change_secret(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: SecretId,
        value: &[u8],
    ) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        self.not_held(&mut tx, actor, id).await?;
        change(&mut tx, keys, actor, id, value).await?;
        tx.commit().await?;
        Ok(())
    }

    pub async fn remove_secret(&self, actor: AccountId, id: SecretId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        self.not_held(&mut tx, actor, id).await?;
        find(&mut tx, actor, id, Action::Change).await?;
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
            "select id, account_id, space_id, kind, name, my_role(space_id) as role,
                    added_by = me() as author
             from secret order by name, id",
        )
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .filter_map(|row| row.open_to(actor, Action::Read).transpose())
            .map(|opened| opened.map(|(secret, _)| secret))
            .collect()
    }

    /// Opens a value for the server to use it, and writes down that `actor` did. It is never shown back to a person,
    /// and nothing of it goes to a model or a list.
    pub async fn use_secret(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: SecretId,
    ) -> Result<Plain> {
        let mut tx = self.seen_by(actor).await?;
        self.not_held(&mut tx, actor, id).await?;
        let value = open_and_record(&mut tx, keys, actor, id).await?;
        tx.commit().await?;
        Ok(value)
    }

    /// Who did what with the secrets of `owner`, newest first, a page at a time: `before` is the `n` of the last line
    /// of the page before. A person reads the record of their own things; of a space, whoever runs it reads all of it
    /// and everybody else the record of what they added.
    pub async fn secret_record(
        &self,
        actor: AccountId,
        owner: Owner,
        before: Option<i64>,
    ) -> Result<Vec<Record>> {
        let mut tx = self.seen_by(actor).await?;
        let role = role_in(&mut tx, owner).await?;
        if !may_hold(actor, owner, role, true, Action::Change) {
            return Err(Error::No(Refusal::Unknown));
        }
        let all = may_hold(actor, owner, role, false, Action::Change);
        let (account, space) = columns(owner);
        let rows: Vec<(i64, Uuid, String, Uuid, String, i64)> = sqlx::query_as(
            "select n, secret_id, name, who, what, (extract(epoch from at) * 1000)::bigint
             from secret_use
             where owner = coalesce($1, $2) and ($3 or added_by = me()) and n < $4
             order by n desc limit $5",
        )
        .bind(account)
        .bind(space)
        .bind(all)
        .bind(before.unwrap_or(i64::MAX))
        .bind(RECORD_PAGE as i64)
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .map(|(n, secret, name, who, what, at)| {
                Ok(Record {
                    n,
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
