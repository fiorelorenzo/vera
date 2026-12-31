//! The roles of the database. They belong to the whole cluster, not to one database, so a cluster holds one
//! installation.

use crate::{Error, Passwords, Result};
use base64::{Engine, prelude::BASE64_STANDARD};
use hmac::{Hmac, KeyInit, Mac};
use sha2::{Digest, Sha256};
use sqlx::{AssertSqlSafe, PgConnection};

pub(crate) const KEEPER: &str = "vera_keeper";
pub(crate) const GATE: &str = "vera_gate";
pub(crate) const APP: &str = "vera_app";
/// Moves sealed values from one key to the next, and can do nothing else.
pub(crate) const KEYS: &str = "vera_keys";

/// Makes the four roles, or takes the ones that are there, and gives the three that log in their passwords.
pub(crate) async fn set_up(db: &mut PgConnection, passwords: &Passwords) -> Result<()> {
    // Nothing of this goes into the server's log. Only an administrator of Postgres may say so: elsewhere, as on a
    // managed database, the log still holds no password, since none is sent.
    for quiet in [
        "set log_statement = 'none'",
        "set log_min_duration_statement = -1",
        "set log_min_error_statement = 'panic'",
    ] {
        match sqlx::query(quiet)
            .execute(&mut *db)
            .await
            .map_err(Error::from)
        {
            Ok(_) | Err(Error::Refused) => {}
            Err(error) => return Err(error),
        }
    }
    // Two migrations of one installation take turns, until the connection is closed.
    sqlx::query("select pg_advisory_lock(hashtext('vera roles'))")
        .execute(&mut *db)
        .await?;
    for role in [KEEPER, GATE, APP, KEYS] {
        if !exists(db, role).await? {
            let made = sqlx::query(AssertSqlSafe(format!("create role {role}")))
                .execute(&mut *db)
                .await;
            if let Err(error) = made {
                // Another migration made it in between.
                let code = error.as_database_error().and_then(|e| e.code());
                if !matches!(code.as_deref(), Some("42710" | "23505")) {
                    return Err(error.into());
                }
            }
        }
    }
    // A role that was there before may be more than ours: then the rules of the tables would not hold for it. The one
    // that owns the tables is not held by them at all, so nobody may log in as it.
    for role in [KEEPER, GATE, APP, KEYS] {
        let too_much: bool = sqlx::query_scalar(
            "select rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication
                 or (rolname = $2 and rolcanlogin)
                 or exists (select from pg_auth_members where member = r.oid)
             from pg_roles r where rolname = $1",
        )
        .bind(role)
        .bind(KEEPER)
        .fetch_one(&mut *db)
        .await?;
        if too_much {
            return Err(Error::Role(role));
        }
    }
    sqlx::query("grant vera_keeper to current_user")
        .execute(&mut *db)
        .await?;
    for (role, password) in [
        (GATE, &passwords.gate),
        (APP, &passwords.app),
        (KEYS, &passwords.keys),
    ] {
        // Postgres takes no parameter here, so it writes the quoted command itself.
        let command: String =
            sqlx::query_scalar("select format('alter role %I login password %L', $1, $2)")
                .bind(role)
                .bind(verifier(password))
                .fetch_one(&mut *db)
                .await?;
        sqlx::query(AssertSqlSafe(command))
            .execute(&mut *db)
            .await?;
    }
    Ok(())
}

async fn exists(db: &mut PgConnection, role: &str) -> Result<bool> {
    let there = sqlx::query_scalar("select exists (select from pg_roles where rolname = $1)")
        .bind(role)
        .fetch_one(db)
        .await?;
    Ok(there)
}

fn hmac(key: &[u8], data: &[u8]) -> [u8; 32] {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("a key of any length will do");
    mac.update(data);
    mac.finalize().into_bytes().into()
}

/// What Postgres keeps of a password (SCRAM-SHA-256, RFC 5802), computed here so that the password itself is never
/// sent in a statement.
fn verifier(password: &str) -> String {
    const ROUNDS: u32 = 4096;
    let mut salt = [0; 16];
    getrandom::fill(&mut salt).expect("the system gives no random numbers");
    // As the client does when it logs in; what cannot be prepared is taken as it is, as Postgres does.
    let password = stringprep::saslprep(password).unwrap_or(password.into());
    let password = password.as_bytes();
    let mut block = hmac(password, &[&salt[..], &1u32.to_be_bytes()].concat());
    let mut salted = block;
    for _ in 1..ROUNDS {
        block = hmac(password, &block);
        salted.iter_mut().zip(block).for_each(|(a, b)| *a ^= b);
    }
    let stored = Sha256::digest(hmac(&salted, b"Client Key"));
    let server = hmac(&salted, b"Server Key");
    format!(
        "SCRAM-SHA-256${ROUNDS}:{}${}:{}",
        BASE64_STANDARD.encode(salt),
        BASE64_STANDARD.encode(stored),
        BASE64_STANDARD.encode(server)
    )
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::fresh::{Fresh, alone_with_roles};
    use sqlx::{ConnectOptions, Connection};

    #[tokio::test]
    async fn a_keeper_or_a_login_with_more_power_stops_the_migration() {
        let t = Fresh::new().await;
        let alone = alone_with_roles().await;
        let mut db = t.place.connect().await.unwrap();
        for (change, role) in [
            ("alter role vera_app createrole", "vera_app"),
            ("alter role vera_gate replication", "vera_gate"),
            ("alter role vera_gate createdb", "vera_gate"),
            ("alter role vera_keys createrole", "vera_keys"),
            ("alter role vera_keeper login", "vera_keeper"),
            ("alter role vera_keeper bypassrls", "vera_keeper"),
            ("grant pg_monitor to vera_keeper", "vera_keeper"),
        ] {
            // Roles are of the whole cluster, which others share: the change is undone before anybody sees it.
            let mut tx = db.begin().await.unwrap();
            sqlx::query(change).execute(&mut *tx).await.unwrap();
            let refused = set_up(&mut tx, &t.passwords).await;
            assert!(
                matches!(refused, Err(Error::Role(named)) if named == role),
                "{change}: {refused:?}"
            );
            tx.rollback().await.unwrap();
        }
        drop(alone);
        t.end().await;
    }

    #[tokio::test]
    async fn a_role_with_too_much_power_stops_the_migration() {
        let t = Fresh::new().await;
        let alone = alone_with_roles().await;
        let mut db = t.place.connect().await.unwrap();
        // Roles are of the whole cluster, which others share: the change is undone before anybody else sees it.
        let mut tx = db.begin().await.unwrap();
        sqlx::query("grant pg_monitor to vera_app")
            .execute(&mut *tx)
            .await
            .unwrap();
        let refused = set_up(&mut tx, &t.passwords).await;
        assert!(
            matches!(refused, Err(Error::Role("vera_app"))),
            "{refused:?}"
        );
        tx.rollback().await.unwrap();
        drop(alone);
        t.end().await;
    }
}
