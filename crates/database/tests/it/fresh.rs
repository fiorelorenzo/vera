//! A database of its own for each test. Also used by the tests inside this crate and by those of the server.

use sqlx::{
    AssertSqlSafe, ConnectOptions, Connection,
    postgres::{PgConnectOptions, PgConnection},
};
use std::str::FromStr;
use vera_database::{Database, Passwords, migrate};

/// A database of its own for each test, removed at the end.
pub struct Fresh {
    pub db: Database,
    pub place: PgConnectOptions,
    pub passwords: Passwords,
    admin: PgConnectOptions,
    name: String,
}

fn cluster() -> PgConnectOptions {
    let address = std::env::var("VERA_TEST_DATABASE")
        .expect("VERA_TEST_DATABASE is not set: run `pnpm test`, which starts a Postgres");
    PgConnectOptions::from_str(&address).unwrap()
}

/// Roles belong to the whole cluster, which every test and every test run beside this one share: whoever changes them
/// holds the connection this gives until they are done.
pub async fn alone_with_roles() -> PgConnection {
    let mut db = cluster().connect().await.unwrap();
    sqlx::query("select pg_advisory_lock(hashtext('vera tests change roles'))")
        .execute(&mut db)
        .await
        .unwrap();
    db
}

impl Fresh {
    pub async fn new() -> Self {
        let admin = cluster();
        let name = format!("vera_test_{}", uuid::Uuid::new_v4().simple());
        let mut db = admin.connect().await.unwrap();
        sqlx::query(AssertSqlSafe(format!("create database {name}")))
            .execute(&mut db)
            .await
            .unwrap();
        let place = admin.clone().database(&name);
        let passwords = Passwords {
            gate: "it's a 'gate'".into(),
            app: "app".into(),
            keys: "keys".into(),
        };
        let alone = alone_with_roles().await;
        migrate(&place, &passwords).await.unwrap();
        alone.close().await.unwrap();
        let db = Database::connect(&place, &passwords).await.unwrap();
        Self {
            db,
            place,
            passwords,
            admin,
            name,
        }
    }

    pub async fn end(self) {
        let mut db = self.admin.connect().await.unwrap();
        sqlx::query(AssertSqlSafe(format!(
            "drop database {} with (force)",
            self.name
        )))
        .execute(&mut db)
        .await
        .unwrap();
    }
}
