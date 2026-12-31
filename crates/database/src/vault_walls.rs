//! Each of the two walls alone, over the vault, as [`walls`](crate::walls) does over conversations: the owner of a
//! team, an administrator, a colleague, a guest, somebody who left and a stranger try everything on what is not theirs.

#![allow(clippy::unwrap_used)]

use crate::{
    Database, Error, Result, Secret, SecretId, Thing, TokenId,
    fresh::{Fresh, ROLES},
    roles,
    walls::FIRST_IS_DOWN,
};
use sqlx::{ConnectOptions, Connection, postgres::PgPoolOptions, types::Uuid};
use std::{fmt::Debug, time::Duration};
use vera_protocol::{AccountId, Role, SpaceId};
use vera_vault::{Keyring, Kind, Owner};

const MASTER: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

struct Story {
    keys: Keyring,
    /// Owns Studio Nord, where Sara is an administrator, Paolo a member and Giulia a guest.
    luca: AccountId,
    sara: AccountId,
    paolo: AccountId,
    giulia: AccountId,
    /// Was a member of Studio Nord and left.
    marta: AccountId,
    /// Has a team of their own and no part in Studio Nord.
    anna: AccountId,
    north: SpaceId,
    /// Luca's own, Sara's own (a provider account), Paolo's own, Marta's own.
    lucas: SecretId,
    saras: SecretId,
    paolos: SecretId,
    martas: SecretId,
    /// Studio Nord's: one added by Luca and one by Marta before she left.
    team: SecretId,
    hers: SecretId,
    /// Of Anna's team.
    other: SecretId,
    token: TokenId,
}

async fn story(db: &Database) -> Story {
    let keys = Keyring::parse(MASTER).unwrap();
    let open = async |name: &str| {
        let email = format!("{}@example.com", name.to_lowercase());
        db.open_account(name, &email).await.unwrap().0
    };
    let luca = open("Luca").await;
    let sara = open("Sara").await;
    let paolo = open("Paolo").await;
    let giulia = open("Giulia").await;
    let marta = open("Marta").await;
    let anna = open("Anna").await;
    let north = db.make_team(luca, "Studio Nord").await.unwrap();
    db.join(north, sara, Role::Admin).await.unwrap();
    db.join(north, paolo, Role::Member).await.unwrap();
    db.join(north, giulia, Role::Guest).await.unwrap();
    db.join(north, marta, Role::Member).await.unwrap();
    let riva = db.make_team(anna, "Officina Riva").await.unwrap();

    let add = async |who, owner, kind, name: &str| {
        let id = SecretId(Uuid::now_v7());
        let secret = Secret {
            id,
            owner,
            kind,
            name: name.into(),
        };
        db.add_secret(&keys, who, &secret, b"segreto")
            .await
            .unwrap();
        id
    };
    let own = |who| (who, Owner::Person(who), Kind::Key);
    let (who, owner, kind) = own(luca);
    let lucas = add(who, owner, kind, "1 Luca").await;
    let saras = add(sara, Owner::Person(sara), Kind::ProviderAccount, "2 Sara").await;
    let (who, owner, kind) = own(paolo);
    let paolos = add(who, owner, kind, "3 Paolo").await;
    let (who, owner, kind) = own(marta);
    let martas = add(who, owner, kind, "4 Marta").await;
    let shared = Owner::Space(north);
    let team = add(luca, shared, Kind::Key, "5 Nord").await;
    let hers = add(marta, shared, Kind::Key, "6 Nord").await;
    let other = add(anna, Owner::Space(riva), Kind::Key, "7 Riva").await;
    let (token, _) = db
        .give_token(
            luca,
            &[Thing::Provider("anthropic".into())],
            Duration::from_secs(600),
        )
        .await
        .unwrap();
    db.remove(north, marta).await.unwrap();
    Story {
        keys,
        luca,
        sara,
        paolo,
        giulia,
        marta,
        anna,
        north,
        lucas,
        saras,
        paolos,
        martas,
        team,
        hers,
        other,
        token,
    }
}

#[track_caller]
fn refused<T: Debug>(result: Result<T>) {
    assert!(
        matches!(result, Err(Error::No(_) | Error::Refused)),
        "{result:?}"
    );
}

/// Everything here holds with either wall alone.
async fn nobody_crosses(db: &Database, s: &Story) {
    let listed = async |who| {
        let secrets = db.secrets(who).await.unwrap();
        secrets.into_iter().map(|s| s.id).collect::<Vec<_>>()
    };
    assert_eq!(listed(s.luca).await, [s.lucas, s.team, s.hers]);
    assert_eq!(listed(s.sara).await, [s.saras, s.team, s.hers]);
    assert_eq!(listed(s.paolo).await, [s.paolos, s.team, s.hers]);
    assert_eq!(listed(s.giulia).await, []);
    // Her own follows her; the team's, what she added too, stays with the team.
    assert_eq!(listed(s.marta).await, [s.martas]);
    assert_eq!(listed(s.anna).await, [s.other]);

    let not_theirs = [
        (s.luca, vec![s.saras, s.paolos, s.martas, s.other]),
        // An administrator and nobody's own.
        (s.sara, vec![s.lucas, s.paolos, s.martas, s.other]),
        (s.paolo, vec![s.lucas, s.saras, s.martas, s.other]),
        (
            s.giulia,
            vec![
                s.lucas, s.saras, s.paolos, s.martas, s.team, s.hers, s.other,
            ],
        ),
        (
            s.marta,
            vec![s.lucas, s.saras, s.paolos, s.team, s.hers, s.other],
        ),
        (
            s.anna,
            vec![s.lucas, s.saras, s.paolos, s.martas, s.team, s.hers],
        ),
    ];
    for (who, secrets) in not_theirs {
        for id in secrets {
            refused(db.use_secret(&s.keys, who, id).await);
            refused(db.change_secret(&s.keys, who, id, b"mio").await);
            refused(db.remove_secret(who, id).await);
        }
    }
    // A member uses what somebody else added to their team, and changes nothing of it.
    refused(db.change_secret(&s.keys, s.paolo, s.team, b"mio").await);
    refused(db.remove_secret(s.paolo, s.team).await);
    // Nothing is put where one has no part, nor under another person's name, and a provider account is not shared.
    let put = async |who, owner, kind| {
        let secret = Secret {
            id: SecretId(Uuid::now_v7()),
            owner,
            kind,
            name: "Mio".into(),
        };
        db.add_secret(&s.keys, who, &secret, b"mio").await
    };
    for who in [s.giulia, s.marta, s.anna] {
        refused(put(who, Owner::Space(s.north), Kind::Key).await);
    }
    for who in [s.sara, s.paolo, s.anna] {
        refused(put(who, Owner::Person(s.luca), Kind::Key).await);
    }
    refused(put(s.luca, Owner::Space(s.north), Kind::ProviderAccount).await);

    // Who did what: each their own, and of a team whoever runs it, or whoever added the thing.
    for (who, owner) in [
        (s.sara, Owner::Person(s.luca)),
        (s.giulia, Owner::Space(s.north)),
        (s.marta, Owner::Space(s.north)),
        (s.anna, Owner::Space(s.north)),
        (s.luca, Owner::Person(s.marta)),
    ] {
        // With the database alone it is a record with no line in it.
        match db.secret_record(who, owner, None).await {
            Ok(lines) if FIRST_IS_DOWN.get() => assert_eq!(lines, [], "{who:?}"),
            other => refused(other),
        }
    }
    // Paolo has added nothing to the team.
    let none = db.secret_record(s.paolo, Owner::Space(s.north), None).await;
    assert_eq!(none.unwrap(), []);
    for who in [s.sara, s.paolo, s.anna] {
        assert_eq!(db.tokens(who).await.unwrap(), []);
        assert_eq!(db.revoke_tokens(who).await.unwrap(), 0);
        refused(db.revoke_token(who, s.token).await);
    }

    // Nothing was changed, and what is allowed still works.
    for (who, id) in [(s.luca, s.lucas), (s.paolo, s.hers), (s.marta, s.martas)] {
        let value = db.use_secret(&s.keys, who, id).await.unwrap();
        assert_eq!(value.expose(), b"segreto");
    }
    for who in [s.luca, s.sara] {
        let space = Owner::Space(s.north);
        let record = db.secret_record(who, space, None).await.unwrap();
        let first = record.first().unwrap();
        assert_eq!((first.secret, first.who), (s.hers, s.paolo));
        assert_eq!(first.name, "6 Nord");
    }
}

#[tokio::test]
async fn the_database_holds_alone() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    FIRST_IS_DOWN.set(true);
    nobody_crosses(&t.db, &s).await;
    FIRST_IS_DOWN.set(false);
    t.end().await;
}

#[tokio::test]
async fn the_function_holds_alone() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    // An administrator of Postgres: no rule of the tables applies to it.
    let open = Database {
        gate: t.db.gate.clone(),
        rotation: t.db.rotation.clone(),
        app: PgPoolOptions::new()
            .connect_with(t.place.clone())
            .await
            .unwrap(),
    };
    nobody_crosses(&open, &s).await;
    open.app.close().await;
    t.end().await;
}

/// The second wall under queries with no condition, as if whoever wrote them had forgotten it.
#[tokio::test]
async fn the_database_hides_what_a_query_of_the_vault_forgets() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    // Secrets, keys of owners, lines of the record and tokens that each one finds.
    for (who, seen) in [
        // His own and the team's two, the keys of both, his own line and the team's two.
        (s.luca, [3, 2, 3, 1]),
        (s.sara, [3, 2, 3, 0]),
        // A member who added nothing to the team reads no record of it: only the line of their own secret.
        (s.paolo, [3, 2, 1, 0]),
        (s.giulia, [0, 0, 0, 0]),
        (s.marta, [1, 1, 1, 0]),
        (s.anna, [1, 1, 1, 0]),
    ] {
        let mut tx = t.db.seen_by(who).await.unwrap();
        for (n, query) in [
            "select count(*) from secret",
            "select count(*) from data_key",
            "select count(*) from secret_use",
            "select count(id) from runner_token",
        ]
        .into_iter()
        .enumerate()
        {
            let count: i64 = sqlx::query_scalar(query).fetch_one(&mut *tx).await.unwrap();
            assert_eq!(count, seen[n], "{query} of {who:?}");
        }
    }

    // What writes without a condition reaches only what the person may touch.
    let touched = async |who, command: &'static str| {
        let mut tx = t.db.seen_by(who).await.unwrap();
        let done = sqlx::query(command).execute(&mut *tx).await;
        done.map(|done| done.rows_affected()).map_err(Error::from)
    };
    for command in [
        "update secret set sealed = ''",
        "delete from secret",
        "delete from runner_token",
    ] {
        assert_eq!(touched(s.giulia, command).await.unwrap(), 0, "{command}");
    }
    assert_eq!(
        touched(s.anna, "update secret set sealed = ''")
            .await
            .unwrap(),
        1
    );
    // A member who added nothing to the team removes their own and no more; an administrator the team's too.
    assert_eq!(touched(s.paolo, "delete from secret").await.unwrap(), 1);
    assert_eq!(
        touched(s.paolo, "update secret set sealed = ''")
            .await
            .unwrap(),
        1
    );
    assert_eq!(touched(s.sara, "delete from secret").await.unwrap(), 3);
    assert_eq!(
        touched(s.sara, "delete from runner_token").await.unwrap(),
        0
    );
    // What no account may do at all: change whose a secret is, touch a key, rewrite the record, read a token's hash.
    for command in [
        "update secret set account_id = me()",
        "update secret set name = 'Mio'",
        "update data_key set wrapped = ''",
        "delete from data_key",
        "delete from secret_use",
        "update secret_use set what = 'used'",
        "select token from runner_token",
    ] {
        refused(touched(s.luca, command).await);
    }
    // Nor add in another's name, a second key of their own, or a line that somebody else did.
    let mut tx = t.db.seen_by(s.paolo).await.unwrap();
    let theirs = sqlx::query(
        "insert into secret (id, account_id, kind, name, key_version, sealed, added_by)
         values (gen_random_uuid(), $1, 'key', 'Mio', 1, '', me())",
    )
    .bind(s.luca.0)
    .execute(&mut *tx)
    .await;
    refused(theirs.map_err(Error::from));
    for command in [
        "insert into data_key (account_id, version, wrapped, master) values (me(), 2, '', '')",
        "insert into secret_use (secret_id, account_id, added_by, name, who, what)
         select id, account_id, added_by, name, gen_random_uuid(), 'used' from secret where account_id = me()",
        "insert into runner_token (id, token, account_id, secrets, providers, expires_at)
         values (gen_random_uuid(), sha256(''), gen_random_uuid(), '{}', '{a}', now() + interval '1 hour')",
    ] {
        refused(touched(s.paolo, command).await);
    }
    // Lines forged in one's own name: about a secret that one may not use, filed under its owner or under one's own,
    // and about the team's, claiming to have added it, which would open its record.
    for (command, secret) in [
        (
            "insert into secret_use (secret_id, account_id, added_by, name, who, what)
             values ($1, $2, $2, 'Posta', me(), 'used')",
            s.lucas,
        ),
        (
            "insert into secret_use (secret_id, account_id, added_by, name, who, what)
             values ($1, me(), me(), 'Posta', me(), 'used')",
            s.lucas,
        ),
    ] {
        let mut tx = t.db.seen_by(s.paolo).await.unwrap();
        let forged = sqlx::query(command).bind(secret.0);
        let forged = if command.contains("$2") {
            forged.bind(s.luca.0)
        } else {
            forged
        };
        refused(forged.execute(&mut *tx).await.map_err(Error::from));
    }
    for command in [
        "insert into secret_use (secret_id, space_id, added_by, name, who, what)
         values ($1, $2, me(), '5 Nord', me(), 'used')",
        "insert into secret_use (secret_id, space_id, added_by, name, who, what)
         select id, space_id, added_by, name, me(), 'removed' from secret where id = $1 and space_id = $2",
    ] {
        let mut tx = t.db.seen_by(s.paolo).await.unwrap();
        let forged = sqlx::query(command)
            .bind(s.team.0)
            .bind(s.north.0)
            .execute(&mut *tx)
            .await;
        refused(forged.map_err(Error::from));
    }

    // The role that knows who people are reads no content and touches nothing of the vault but the tokens.
    for command in [
        "select sealed from secret",
        "select name from secret",
        "select wrapped from data_key",
        "select name from secret_use",
        "update secret set sealed = ''",
        "delete from data_key",
        "delete from runner_token",
    ] {
        let done = sqlx::query(command).execute(&t.db.gate).await;
        refused(done.map_err(Error::from));
    }
    // The role that rotates moves what is sealed, and reads no name and nothing outside the vault.
    for command in [
        "select name from secret",
        "select added_by from secret",
        "select name from secret_use",
        "select id from runner_token",
        "select email from account",
        "select title from conversation",
        "delete from secret",
        "update secret set name = 'Mio'",
    ] {
        let done = sqlx::query(command).execute(&t.db.rotation).await;
        refused(done.map_err(Error::from));
    }
    t.end().await;
}

/// The last line of the tables, under both walls: who seals in a space that is one person's, a sign-in to a model
/// that a team would share, or the password of a site, is refused by the table itself.
#[tokio::test]
async fn the_tables_refuse_what_nobody_may_keep() {
    let t = Fresh::new().await;
    let keys = Keyring::parse(MASTER).unwrap();
    let (luca, own) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let secret = |owner, kind| Secret {
        id: SecretId(Uuid::now_v7()),
        owner,
        kind,
        name: "Posta".into(),
    };
    let mine = secret(Owner::Person(luca), Kind::Key);
    t.db.add_secret(&keys, luca, &mine, b"x").await.unwrap();
    let there = secret(Owner::Space(own), Kind::Key);
    let refused_by_table = t.db.add_secret(&keys, luca, &there, b"x").await;
    assert!(
        matches!(refused_by_table, Err(Error::Conflict(_))),
        "{refused_by_table:?}"
    );
    let team = secret(Owner::Space(north), Kind::Key);
    t.db.add_secret(&keys, luca, &team, b"x").await.unwrap();
    // Passwords of sites wait for the lock with the person's passkey.
    let mut tx = t.db.seen_by(luca).await.unwrap();
    let password = sqlx::query(
        "insert into secret (id, account_id, kind, name, key_version, sealed, added_by)
         values (gen_random_uuid(), me(), 'password', 'Posta', 1, '', me())",
    )
    .execute(&mut *tx)
    .await;
    assert!(
        matches!(password.map_err(Error::from), Err(Error::Conflict(rule)) if rule == "secret_kind_check")
    );
    drop(tx);
    let mut tx = t.db.seen_by(luca).await.unwrap();
    let shared = sqlx::query(
        "insert into secret (id, space_id, kind, name, key_version, sealed, added_by)
         values (gen_random_uuid(), $1, 'provider_account', 'Modello', 1, '', me())",
    )
    .bind(north.0)
    .execute(&mut *tx)
    .await;
    assert!(
        matches!(shared.map_err(Error::from), Err(Error::Conflict(rule)) if rule == "provider_account_is_one_persons")
    );
    t.end().await;
}

#[tokio::test]
async fn a_role_of_rotation_with_more_power_stops_the_migration() {
    let t = Fresh::new().await;
    let _alone = ROLES.lock().await;
    let mut db = t.place.connect().await.unwrap();
    // Roles are of the whole cluster, which others share: the change is undone before anybody else sees it.
    let mut tx = db.begin().await.unwrap();
    sqlx::query("grant pg_monitor to vera_keys")
        .execute(&mut *tx)
        .await
        .unwrap();
    let refused = roles::set_up(&mut tx, &t.passwords).await;
    assert!(
        matches!(refused, Err(Error::Role("vera_keys"))),
        "{refused:?}"
    );
    tx.rollback().await.unwrap();
    drop(_alone);
    t.end().await;
}
