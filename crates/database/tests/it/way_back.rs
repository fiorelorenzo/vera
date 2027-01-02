use crate::Fresh;
use sqlx::{AssertSqlSafe, ConnectOptions, Connection, PgConnection};
use vera_database::{CODES, Error, Removed};
use vera_protocol::{AccountId, DeviceKind};

async fn sql(t: &Fresh, query: &str) {
    let mut db = t.place.connect().await.unwrap();
    sqlx::query(AssertSqlSafe(query.to_owned()))
        .execute(&mut db)
        .await
        .unwrap();
}

/// A passkey as if it had been there for a day.
async fn passkey(t: &Fresh, account: AccountId, id: &str) {
    sql(
        t,
        &format!(
            "insert into passkey (id, account_id, key, made_at)
             values ('{id}', '{}', 'k', now() - interval '1 day')",
            account.0
        ),
    )
    .await;
}

/// The leave that a code gives a browser.
async fn leave(t: &Fresh, email: &str, code: &str) -> Option<String> {
    let (_, leave) = t.db.check_code(email, code).await.unwrap()?;
    Some(t.db.keep("newway", &leave, None).await.unwrap())
}

#[tokio::test]
async fn a_code_works_once_is_spent_with_the_passkey_and_new_ones_cancel_the_old() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    assert_eq!(t.db.standing(luca).await.unwrap().codes_left, None);
    let first = t.db.new_codes(luca).await.unwrap();
    assert_eq!(first.len(), CODES);
    assert_eq!(leave(&t, "sara@example.com", &first[0]).await, None);
    // As it was typed: without its dashes, in small letters.
    let typed = first[0].replace('-', " ").to_lowercase();
    let given = leave(&t, "LUCA@example.com", &typed).await.unwrap();
    // Typed and left there, it is still good.
    assert_eq!(t.db.standing(luca).await.unwrap().codes_left, Some(8));
    let (account, removed) =
        t.db.passkey_after_code(&given, b"new", "k", false)
            .await
            .unwrap();
    assert_eq!((account, removed), (luca, None));
    assert_eq!(leave(&t, "luca@example.com", &first[0]).await, None);
    let standing = t.db.standing(luca).await.unwrap();
    assert_eq!(standing.codes_left, Some(7));
    assert!(standing.code_used_at.is_some());
    t.db.new_codes(luca).await.unwrap();
    assert_eq!(leave(&t, "luca@example.com", &first[1]).await, None);
    assert_eq!(t.db.standing(luca).await.unwrap().codes_left, Some(8));
    t.end().await;
}

#[tokio::test]
async fn a_code_can_remove_every_other_way_and_device_at_once() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    passkey(&t, luca, "stolen").await;
    let (phone, token) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    // A device that signed itself out does not come back as itself after that.
    let word = t.db.leave(luca, phone).await.unwrap();
    let (_, other) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let first = t.db.new_codes(luca).await.unwrap();
    let given = leave(&t, "luca@example.com", &first[0]).await.unwrap();
    let (_, removed) =
        t.db.passkey_after_code(&given, b"new", "k", true)
            .await
            .unwrap();
    assert_eq!(
        removed,
        Some(Removed {
            devices: vec!["Portatile".into()],
            passkeys: 1,
            ..Removed::default()
        })
    );
    // No new codes for a while, and the others of the sheet stay good: that is the answer to it.
    assert!(matches!(t.db.new_codes(luca).await, Err(Error::CodesWait)));
    assert!(leave(&t, "luca@example.com", &first[1]).await.is_some());
    assert!(t.db.session(&token).await.unwrap().is_none());
    assert!(t.db.session(&other).await.unwrap().is_none());
    assert!(t.db.passkey(luca, b"stolen").await.unwrap().is_none());
    assert!(t.db.passkey(luca, b"new").await.unwrap().is_some());
    let back =
        t.db.enter(
            luca,
            "Telefono",
            DeviceKind::Phone,
            Some(&word),
            true,
            &Default::default(),
        )
        .await
        .unwrap();
    assert!(back.held_until.is_some());
    t.end().await;
}

#[tokio::test]
async fn after_a_code_a_device_that_came_since_removes_no_way_of_before() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    passkey(&t, luca, "old").await;
    let (before, _) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let first = t.db.new_codes(luca).await.unwrap();
    let given = leave(&t, "luca@example.com", &first[0]).await.unwrap();
    t.db.passkey_after_code(&given, b"new", "k", false)
        .await
        .unwrap();
    let (since, _) =
        t.db.open_session(luca, "Nuovo", DeviceKind::Desktop)
            .await
            .unwrap();
    let removed = t.db.remove_passkey(luca, since, b"old").await;
    assert!(matches!(removed, Err(Error::CodeGuard)), "{removed:?}");
    // What was made with the codes is theirs to remove, and a device of before does everything.
    t.db.remove_passkey(luca, since, b"new").await.unwrap();
    t.db.remove_passkey(luca, before, b"old").await.unwrap();
    t.end().await;
}

/// The list the removal works from has every table that names an account: a new one has to say what becomes of it.
#[tokio::test]
async fn every_kind_of_thing_an_account_has_is_on_the_list() {
    let t = Fresh::new().await;
    let mut db = PgConnection::connect_with(&t.place).await.unwrap();
    let missing: Vec<String> = sqlx::query_scalar(
        "select c.conrelid::regclass::text || '.' || a.attname
         from pg_constraint c
         join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
         where c.contype = 'f' and c.confrelid = 'account'::regclass
             and not exists (
                 select from account_kinds() k
                 where k.kind = c.conrelid::regclass::text and k.by_column = a.attname
             )",
    )
    .fetch_all(&mut db)
    .await
    .unwrap();
    assert!(missing.is_empty(), "say what becomes of: {missing:?}");
    t.end().await;
}
