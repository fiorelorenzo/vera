//! Against a real Postgres. `pnpm test` starts one; otherwise set `VERA_TEST_DATABASE` to an administrator's address.

#![allow(clippy::unwrap_used)]

mod people;

use sqlx::{AssertSqlSafe, ConnectOptions, postgres::PgConnectOptions};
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

/// Roles belong to the whole cluster, so two tests may not change them together.
static ROLES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

impl Fresh {
    pub async fn new() -> Self {
        let address = std::env::var("VERA_TEST_DATABASE")
            .expect("VERA_TEST_DATABASE is not set: run `pnpm test`, which starts a Postgres");
        let admin = PgConnectOptions::from_str(&address).unwrap();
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
        };
        {
            let _alone = ROLES.lock().await;
            migrate(&place, &passwords).await.unwrap();
        }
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
