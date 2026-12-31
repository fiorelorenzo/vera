//! The keys of the owners, and how they change while the product runs.
//!
//! Each step is one transaction and everything it needs to know is in the tables, so a server that stops halfway loses
//! nothing and any other one goes on. Two servers may run the same rotation at once.
//!
//! To replace the master key: give every server the new one as a second line, then as the first, then call
//! [`Database::rewrap`] until nothing is left, then take the old one away. A server that seals with the old one may
//! still be making keys under it, so the first two are done everywhere before the next.

use crate::{
    Database, Error, Result,
    secrets::{columns, owner as owner_of, wrapped},
    words::Word,
};
use sqlx::{PgConnection, types::Uuid};
use vera_vault::{DataKey, Keyring, Kind, Owner, Place};

/// A data key as `rewrap` reads it: whose two columns, version, master and wrapped key.
type OldKey = (Option<Uuid>, Option<Uuid>, i32, Vec<u8>, Vec<u8>);

/// A secret as `reseal` reads it: id, whose two columns, kind, the version of its key and the sealed value.
type OldValue = (Uuid, Option<Uuid>, Option<Uuid>, String, i32, Vec<u8>);

/// One lock for each owner, held until the transaction ends. Whoever seals holds it shared; the start and the end of a
/// rotation take it alone, so no key is retired while something is being sealed under it.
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

/// Up to `most` keys of an owner, open, the one that seals first.
async fn keys_of(
    tx: &mut PgConnection,
    keys: &Keyring,
    owner: Owner,
    most: i64,
) -> Result<Vec<(i32, DataKey)>> {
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
        .map(|(version, master, key)| {
            let key = keys.unwrap(owner, version, &wrapped(master, key)?)?;
            Ok((version, key))
        })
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
    if let Some(newest) = keys_of(tx, keys, owner, 1).await?.pop() {
        return Ok(newest);
    }
    // Somebody else may be making it too: whichever came first is read back.
    keep_key(tx, keys, owner, 1).await?;
    let made = keys_of(tx, keys, owner, 1).await?.pop();
    made.ok_or(Error::Refused)
}

impl Database {
    /// Gives `owner` a new key, which seals from now on. What is under the old one is read as before, until
    /// [`Database::reseal`] has moved it. While one rotation is not over, another does not start.
    pub async fn rotate_key(&self, keys: &Keyring, owner: Owner) -> Result<()> {
        let mut tx = self.gate.begin().await?;
        lock(&mut tx, owner, true).await?;
        let (account, space) = columns(owner);
        let versions: Vec<i32> =
            sqlx::query_scalar("select version from data_key where owner = coalesce($1, $2)")
                .bind(account)
                .bind(space)
                .fetch_all(&mut *tx)
                .await?;
        // An owner with no key has nothing sealed.
        if let [only] = versions[..] {
            keep_key(&mut tx, keys, owner, only + 1).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Moves up to `most` secrets of `owner` under the newest key, and retires the keys that seal nothing any more.
    /// True when there is one key left: call again until then.
    pub async fn reseal(&self, keys: &Keyring, owner: Owner, most: u32) -> Result<bool> {
        let mut tx = self.gate.begin().await?;
        let held = keys_of(&mut tx, keys, owner, i64::MAX).await?;
        // With one key, or none, there is nothing to move.
        let [(newest, seals), _, ..] = &held[..] else {
            return Ok(true);
        };
        let (account, space) = columns(owner);
        // What another server is moving, or somebody is changing, is left for the next step.
        let old: Vec<OldValue> = sqlx::query_as(
            "select id, account_id, space_id, kind, key_version, sealed from secret
             where owner = coalesce($1, $2) and key_version < $3
             limit $4 for no key update skip locked",
        )
        .bind(account)
        .bind(space)
        .bind(newest)
        .bind(i64::from(most))
        .fetch_all(&mut *tx)
        .await?;
        for (id, account, space, kind, version, sealed) in old {
            let place = Place {
                owner: owner_of(account, space)?,
                kind: Kind::read(&kind)?,
                id,
            };
            // Keys made after `held` was read are newer than anything asked for here.
            let (_, opens) = held
                .iter()
                .find(|(held, _)| *held == version)
                .ok_or(Error::Refused)?;
            let value = opens.open(place, &sealed)?;
            sqlx::query("update secret set key_version = $2, sealed = $3 where id = $1")
                .bind(id)
                .bind(newest)
                .bind(seals.seal(place, value.expose())?)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;

        // Apart from the step above: it waits for whoever is sealing, who may be waiting for a row of that step.
        let mut tx = self.gate.begin().await?;
        lock(&mut tx, owner, true).await?;
        sqlx::query(
            "delete from data_key k where owner = coalesce($1, $2)
             and version < (select max(version) from data_key where owner = k.owner)
             and not exists (select from secret where owner = k.owner and key_version = k.version)",
        )
        .bind(account)
        .bind(space)
        .execute(&mut *tx)
        .await?;
        let left: i64 =
            sqlx::query_scalar("select count(*) from data_key where owner = coalesce($1, $2)")
                .bind(account)
                .bind(space)
                .fetch_one(&mut *tx)
                .await?;
        tx.commit().await?;
        Ok(left == 1)
    }

    /// Wraps up to `most` data keys again with the master key that seals, from another one that is open. Gives how many
    /// are still wrapped by another: call again until there are none.
    pub async fn rewrap(&self, keys: &Keyring, most: u32) -> Result<u64> {
        let current = keys.current();
        let mut tx = self.gate.begin().await?;
        let old: Vec<OldKey> = sqlx::query_as(
            "select account_id, space_id, version, master, wrapped from data_key where master <> $1
             limit $2 for no key update skip locked",
        )
        .bind(current.0.as_slice())
        .bind(i64::from(most))
        .fetch_all(&mut *tx)
        .await?;
        for (account, space, version, master, key) in old {
            let owner = owner_of(account, space)?;
            let new = keys.rewrap(owner, version, &wrapped(master, key)?)?;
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
        }
        tx.commit().await?;
        let left: i64 = sqlx::query_scalar("select count(*) from data_key where master <> $1")
            .bind(current.0.as_slice())
            .fetch_one(&self.gate)
            .await?;
        Ok(left.unsigned_abs())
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
            kind: Kind::Password,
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
            while !db.reseal(&keys, owner, 10).await.unwrap() {}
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
            kind: Kind::Password,
            id: second.0,
        };
        sqlx::query(
            "insert into secret (id, account_id, kind, name, key_version, sealed)
             values ($1, me(), 'password', 'Posta', $2, $3)",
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
