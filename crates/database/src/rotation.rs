//! The keys of the owners, and how they change while the product runs.
//!
//! Each step is one transaction and everything it needs to know is in the tables, so a server that stops halfway loses
//! nothing and any other one goes on. Two servers may run the same rotation at once. A row that does not open stops
//! nothing: it is left as it is, with the key it needs, and named to the caller.
//!
//! To replace the master key: give every server the new one as a second line, then as the first, then call
//! [`Database::rewrap`] until it is over with nothing skipped, then take the old one away. A server that seals with the
//! old one may still be making keys under it, so the first two are done everywhere before the next.

use crate::{
    Database, Error, Result, SecretId,
    secrets::{columns, owner as owner_of, wrapped},
    words::Word,
};
use sqlx::{PgConnection, types::Uuid};
use vera_vault::{DataKey, Keyring, Kind, Owner, Place, Wrapped};

/// What one step of [`Database::reseal`] left to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resealed {
    /// Secrets still under an older key, the skipped ones among them.
    pub left: u64,
    /// The ones this step could not open. They keep their old key, which stays for them. One whose master key is not
    /// open comes back by opening that key; change or remove only what is damaged.
    pub skipped: Vec<SecretId>,
}

impl Resealed {
    /// Nothing more can be moved: call again until then.
    pub fn is_over(&self) -> bool {
        self.left == self.skipped.len() as u64
    }
}

/// What one step of [`Database::rewrap`] left to do.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rewrapped {
    /// Data keys still wrapped by another master key, the skipped ones among them.
    pub left: u64,
    /// The ones this step could not open, by their owner and number. They are damaged, or their master key is not open:
    /// it must not be thrown away.
    pub skipped: Vec<(Owner, i32)>,
}

impl Rewrapped {
    /// Nothing more can be wrapped again: call again until then.
    pub fn is_over(&self) -> bool {
        self.left == self.skipped.len() as u64
    }
}

/// A data key as `rewrap` reads it: whose two columns, the two as one, version, master and wrapped key.
type OldKey = (Option<Uuid>, Option<Uuid>, Uuid, i32, Vec<u8>, Vec<u8>);

/// A secret as `reseal` reads it: id, whose two columns, kind, the version of its key and the sealed value.
type OldValue = (Uuid, Option<Uuid>, Option<Uuid>, String, i32, Vec<u8>);

/// A row that does not open is passed over. Anything else that goes wrong stops the step.
fn opened<T>(result: vera_vault::Result<T>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(vera_vault::Error::Damaged | vera_vault::Error::MasterNotOpen(_)) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// One lock for each owner, held until the transaction ends. Whoever seals holds it shared, and the start of a
/// rotation takes it alone: once a newer key is there, nothing is being sealed under an older one.
async fn lock(tx: &mut PgConnection, owner: Owner, alone: bool) -> Result<()> {
    let (account, space) = columns(owner);
    let query = if alone {
        "select pg_advisory_xact_lock(hashtextextended('vera key ' || coalesce($1, $2), 0))"
    } else {
        "select pg_advisory_xact_lock_shared(hashtextextended('vera key ' || coalesce($1, $2), 0))"
    };
    sqlx::query(query)
        .bind(account)
        .bind(space)
        .execute(tx)
        .await?;
    Ok(())
}

/// Up to `most` keys of an owner as they are kept, the one that seals first.
async fn keys_of(tx: &mut PgConnection, owner: Owner, most: i64) -> Result<Vec<(i32, Wrapped)>> {
    let (account, space) = columns(owner);
    let rows: Vec<(i32, Vec<u8>, Vec<u8>)> = sqlx::query_as(
        "select version, master, wrapped from data_key where owner = coalesce($1, $2)
         order by version desc limit $3",
    )
    .bind(account)
    .bind(space)
    .bind(most)
    .fetch_all(tx)
    .await?;
    rows.into_iter()
        .map(|(version, master, key)| Ok((version, wrapped(master, key)?)))
        .collect()
}

async fn keep_key(tx: &mut PgConnection, keys: &Keyring, owner: Owner, version: i32) -> Result<()> {
    let (_, new) = keys.new_key(owner, version)?;
    let (account, space) = columns(owner);
    sqlx::query(
        "insert into data_key (account_id, space_id, version, wrapped, master) values ($1, $2, $3, $4, $5)
         on conflict (owner, version) do nothing",
    )
    .bind(account)
    .bind(space)
    .bind(version)
    .bind(new.key)
    .bind(new.master.0.as_slice())
    .execute(tx)
    .await?;
    Ok(())
}

/// The key that seals for `owner` now, made with the first thing they seal. No rotation retires it before the
/// transaction ends.
pub(crate) async fn sealing_key(
    tx: &mut PgConnection,
    keys: &Keyring,
    owner: Owner,
) -> Result<(i32, DataKey)> {
    lock(tx, owner, false).await?;
    let mut newest = keys_of(tx, owner, 1).await?.pop();
    if newest.is_none() {
        // Somebody else may be making it too: whichever came first is read back.
        keep_key(tx, keys, owner, 1).await?;
        newest = keys_of(tx, owner, 1).await?.pop();
    }
    let (version, wrapped) = newest.ok_or(Error::Refused)?;
    Ok((version, keys.unwrap(owner, version, &wrapped)?))
}

impl Database {
    /// Gives `owner` a new key, which seals from now on. What is under an older one is read as before, until
    /// [`Database::reseal`] has moved it. A rotation that is under way and has moved nothing yet is this one: two
    /// servers that start at once make one key.
    pub async fn rotate_key(&self, keys: &Keyring, owner: Owner) -> Result<()> {
        let mut tx = self.rotation.begin().await?;
        lock(&mut tx, owner, true).await?;
        let (account, space) = columns(owner);
        let versions: Vec<i32> = sqlx::query_scalar(
            "select version from data_key where owner = coalesce($1, $2) order by version desc",
        )
        .bind(account)
        .bind(space)
        .fetch_all(&mut *tx)
        .await?;
        // An owner with no key has sealed nothing.
        let Some(&newest) = versions.first() else {
            return Ok(());
        };
        let used: bool = sqlx::query_scalar(
            "select exists (select from secret where owner = coalesce($1, $2) and key_version = $3)",
        )
        .bind(account)
        .bind(space)
        .bind(newest)
        .fetch_one(&mut *tx)
        .await?;
        if versions.len() == 1 || used {
            keep_key(&mut tx, keys, owner, newest + 1).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Moves up to `most` secrets of `owner` under the newest key, and retires the keys that seal nothing any more.
    pub async fn reseal(&self, keys: &Keyring, owner: Owner, most: u32) -> Result<Resealed> {
        let mut tx = self.rotation.begin().await?;
        let mut held = keys_of(&mut tx, owner, i64::MAX).await?.into_iter();
        let mut done = Resealed {
            left: 0,
            skipped: Vec::new(),
        };
        let Some((newest, sealing)) = held.next() else {
            return Ok(done);
        };
        // With one key there is nothing to move.
        if held.len() == 0 {
            return Ok(done);
        }
        let seals = keys.unwrap(owner, newest, &sealing)?;
        let older = held
            .map(|(version, key)| Ok((version, opened(keys.unwrap(owner, version, &key))?)))
            .collect::<Result<Vec<_>>>()?;
        let (account, space) = columns(owner);
        let (mut moved, mut after) = (0, Uuid::nil());
        while moved < most {
            // What another server is moving, or somebody is changing, is left for the next step.
            let page: Vec<OldValue> = sqlx::query_as(
                "select id, account_id, space_id, kind, key_version, sealed from secret
                 where owner = coalesce($1, $2) and key_version < $3 and id > $4
                 order by id limit $5 for no key update skip locked",
            )
            .bind(account)
            .bind(space)
            .bind(newest)
            .bind(after)
            .bind(i64::from(most - moved))
            .fetch_all(&mut *tx)
            .await?;
            if page.is_empty() {
                break;
            }
            for (id, account, space, kind, version, sealed) in page {
                after = id;
                let place = Place {
                    owner: owner_of(account, space)?,
                    kind: Kind::read(&kind)?,
                    id,
                };
                let key = older.iter().find(|(held, _)| *held == version);
                let value = match key.and_then(|(_, key)| key.as_ref()) {
                    Some(key) => opened(key.open(place, &sealed))?,
                    None => None,
                };
                let Some(value) = value else {
                    done.skipped.push(SecretId(id));
                    continue;
                };
                sqlx::query("update secret set key_version = $2, sealed = $3 where id = $1")
                    .bind(id)
                    .bind(newest)
                    .bind(seals.seal(place, value.expose())?)
                    .execute(&mut *tx)
                    .await?;
                moved += 1;
            }
        }
        sqlx::query(
            "delete from data_key k where owner = coalesce($1, $2) and version < $3
             and not exists (select from secret where owner = k.owner and key_version = k.version)",
        )
        .bind(account)
        .bind(space)
        .bind(newest)
        .execute(&mut *tx)
        .await?;
        let left: i64 = sqlx::query_scalar(
            "select count(*) from secret where owner = coalesce($1, $2) and key_version < $3",
        )
        .bind(account)
        .bind(space)
        .bind(newest)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        done.left = left.unsigned_abs();
        Ok(done)
    }

    /// Wraps up to `most` data keys again with the master key that seals, from another one that is open.
    pub async fn rewrap(&self, keys: &Keyring, most: u32) -> Result<Rewrapped> {
        let current = keys.current();
        let mut tx = self.rotation.begin().await?;
        let mut skipped = Vec::new();
        let (mut moved, mut after) = (0, (Uuid::nil(), 0));
        while moved < most {
            let page: Vec<OldKey> = sqlx::query_as(
                "select account_id, space_id, owner, version, master, wrapped from data_key
                 where master <> $1 and (owner, version) > ($2, $3)
                 order by owner, version limit $4 for no key update skip locked",
            )
            .bind(current.0.as_slice())
            .bind(after.0)
            .bind(after.1)
            .bind(i64::from(most - moved))
            .fetch_all(&mut *tx)
            .await?;
            if page.is_empty() {
                break;
            }
            for (account, space, id, version, master, key) in page {
                after = (id, version);
                let owner = owner_of(account, space)?;
                let Some(new) = opened(keys.rewrap(owner, version, &wrapped(master, key)?))? else {
                    skipped.push((owner, version));
                    continue;
                };
                sqlx::query(
                    "update data_key set wrapped = $3, master = $4
                     where owner = coalesce($1, $2) and version = $5",
                )
                .bind(account)
                .bind(space)
                .bind(new.key)
                .bind(new.master.0.as_slice())
                .bind(version)
                .execute(&mut *tx)
                .await?;
                moved += 1;
            }
        }
        let left: i64 = sqlx::query_scalar("select count(*) from data_key where master <> $1")
            .bind(current.0.as_slice())
            .fetch_one(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Rewrapped {
            left: left.unsigned_abs(),
            skipped,
        })
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::{Secret, SecretId, fresh::Fresh};
    use sqlx::ConnectOptions;
    use std::time::Duration;

    const MASTER: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

    /// A rotation that runs between the moment a key is read and the moment something sealed under it is written must
    /// not take that key away.
    #[tokio::test]
    async fn a_key_is_not_retired_while_something_is_being_sealed_under_it() {
        let t = Fresh::new().await;
        let keys = Keyring::parse(MASTER).unwrap();
        let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
        let owner = Owner::Person(luca);
        let secret = |id| Secret {
            id,
            owner,
            kind: Kind::Key,
            name: "Posta".into(),
        };
        let first = SecretId(Uuid::now_v7());
        t.db.add_secret(&keys, luca, &secret(first), b"prima")
            .await
            .unwrap();

        let mut writing = t.db.seen_by(luca).await.unwrap();
        let (version, key) = sealing_key(&mut writing, &keys, owner).await.unwrap();
        let db = t.db.clone();
        let rotation = tokio::spawn(async move {
            let keys = Keyring::parse(MASTER).unwrap();
            db.rotate_key(&keys, owner).await.unwrap();
            while !db.reseal(&keys, owner, 10).await.unwrap().is_over() {}
        });
        // Until it is seen waiting: however long the way to the database is.
        let mut admin = t.place.connect().await.unwrap();
        let waiting = "select exists (select from pg_locks l join pg_database d on d.oid = l.database
                       where d.datname = current_database() and l.locktype = 'advisory' and not l.granted)";
        while !sqlx::query_scalar::<_, bool>(waiting)
            .fetch_one(&mut admin)
            .await
            .unwrap()
        {
            assert!(!rotation.is_finished(), "the rotation did not wait");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }

        let second = SecretId(Uuid::now_v7());
        let place = Place {
            owner,
            kind: Kind::Key,
            id: second.0,
        };
        sqlx::query(
            "insert into secret (id, account_id, kind, name, key_version, sealed, added_by)
             values ($1, me(), 'key', 'Posta', $2, $3, me())",
        )
        .bind(second.0)
        .bind(version)
        .bind(key.seal(place, b"seconda").unwrap())
        .execute(&mut *writing)
        .await
        .unwrap();
        writing.commit().await.unwrap();

        tokio::time::timeout(Duration::from_secs(30), rotation)
            .await
            .unwrap()
            .unwrap();
        for (id, value) in [(first, "prima"), (second, "seconda")] {
            let opened = t.db.use_secret(&keys, luca, id).await.unwrap();
            assert_eq!(opened.expose(), value.as_bytes());
        }
        t.end().await;
    }
}
