//! Getting in with the mail: the six numbers, the session of a device, and what of it is held until a yes from one of
//! before.

use crate::{Fresh, give_token};
use sqlx::{AssertSqlSafe, ConnectOptions};
use std::time::Duration;
use vera_database::{Database, Thing, Typed};
use vera_protocol::{AccountId, DeviceKind};

async fn sql(t: &Fresh, query: &str) {
    let mut db = t.place.connect().await.unwrap();
    sqlx::query(AssertSqlSafe(query.to_owned()))
        .execute(&mut db)
        .await
        .unwrap();
}

/// Numbers that are not these.
fn not(code: &str) -> &'static str {
    if code == "000000" { "000001" } else { "000000" }
}

#[tokio::test]
async fn numbers_are_typed_only_by_who_asked_a_few_times_and_not_for_long() {
    let t = Fresh::new().await;
    let db = &t.db;
    let email = "sara@example.com";
    let right = Typed::Right(email.into());

    let code = db
        .new_numbers("app of Sara", email, None)
        .await
        .unwrap()
        .unwrap()
        .code;
    // Read by somebody else, they open nothing of theirs: not even the right ones.
    let stranger = db.type_numbers("another app", &code).await.unwrap();
    assert_eq!(stranger, Typed::Over);
    assert_eq!(db.type_numbers("app of Sara", &code).await.unwrap(), right);
    // Right they stay, while what follows them is said, and once spent they are gone.
    assert_eq!(db.type_numbers("app of Sara", &code).await.unwrap(), right);
    assert!(db.spend_numbers("app of Sara").await.unwrap());
    assert!(!db.spend_numbers("app of Sara").await.unwrap());
    assert_eq!(
        db.type_numbers("app of Sara", &code).await.unwrap(),
        Typed::Over
    );

    // New ones take the place of the old.
    let old = db
        .new_numbers("app of Sara", email, None)
        .await
        .unwrap()
        .unwrap()
        .code;
    let code = db
        .new_numbers("app of Sara", email, None)
        .await
        .unwrap()
        .unwrap()
        .code;
    if old != code {
        assert_eq!(
            db.type_numbers("app of Sara", &old).await.unwrap(),
            Typed::Wrong
        );
    }
    assert_eq!(db.type_numbers("app of Sara", &code).await.unwrap(), right);

    let code = db
        .new_numbers("late", email, None)
        .await
        .unwrap()
        .unwrap()
        .code;
    sql(&t, "update numbers set expires_at = now()").await;
    assert_eq!(db.type_numbers("late", &code).await.unwrap(), Typed::Over);

    // Five wrong ones, also typed at once, and they are gone: the right ones too.
    let code = db
        .new_numbers("guessing", email, None)
        .await
        .unwrap()
        .unwrap()
        .code;
    let mut guesses = tokio::task::JoinSet::new();
    for _ in 0..20 {
        let (db, guess) = (db.clone(), not(&code));
        guesses.spawn(async move { db.type_numbers("guessing", guess).await.unwrap() });
    }
    let said = guesses.join_all().await;
    let wrong = said.iter().filter(|said| **said == Typed::Wrong).count();
    assert_eq!(wrong, 4, "{said:?}");
    assert_eq!(
        db.type_numbers("guessing", &code).await.unwrap(),
        Typed::Over
    );
    t.end().await;
}

async fn held(db: &Database, token: &str) -> bool {
    db.session(token)
        .await
        .unwrap()
        .unwrap()
        .held_until
        .is_some()
}

async fn enter(
    db: &Database,
    who: AccountId,
    known: Option<&str>,
    new: bool,
) -> vera_database::Entered {
    db.enter(
        who,
        "Telefono",
        DeviceKind::Phone,
        known,
        new,
        &Default::default(),
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn a_new_device_is_held_until_one_of_before_says_yes() {
    let t = Fresh::new().await;
    let db = &t.db;
    let (luca, _) = db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = db.open_account("Sara", "sara@example.com").await.unwrap();
    let first = enter(db, luca, None, false).await;
    let new = enter(db, luca, None, true).await;
    let hers = enter(db, sara, None, false).await;
    assert!(!held(db, &first.token).await);
    assert!(held(db, &new.token).await);
    assert!(new.held_until.is_some());

    // Not by itself, and not by somebody else.
    assert_eq!(
        db.admit(luca, new.session, new.session).await.unwrap(),
        None
    );
    assert_eq!(
        db.admit(sara, hers.session, new.session).await.unwrap(),
        None
    );
    assert_eq!(
        db.admit(luca, hers.session, new.session).await.unwrap(),
        None
    );
    assert!(held(db, &new.token).await);
    let named = db.admit(luca, first.session, new.session).await.unwrap();
    assert_eq!(named.as_deref(), Some("Telefono"));
    assert!(!held(db, &new.token).await);
    assert_eq!(
        db.admit(luca, first.session, new.session).await.unwrap(),
        None
    );

    // Or a week later by itself.
    let another = enter(db, luca, None, true).await;
    sql(&t, "update session set held_until = held_until - interval '7 days' where held_until is not null").await;
    assert!(!held(db, &another.token).await);
    t.end().await;
}

#[tokio::test]
async fn a_device_that_signed_itself_out_comes_back_as_it_left() {
    let t = Fresh::new().await;
    let db = &t.db;
    let (luca, _) = db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = db.open_account("Sara", "sara@example.com").await.unwrap();
    let mine = enter(db, luca, None, false).await;
    let word = db.leave(luca, mine.session).await.unwrap();
    assert!(db.session(&mine.token).await.unwrap().is_none());
    // Of that account alone, and once.
    let theirs = enter(db, sara, Some(&word), true).await;
    assert!(theirs.held_until.is_some());
    let back = enter(db, luca, Some(&word), true).await;
    assert_eq!(back.held_until, None);
    let twice = enter(db, luca, Some(&word), true).await;
    assert!(twice.held_until.is_some());

    // Held when it left: its word is worth nothing, so that the wait is not sat out while it is not listed.
    let word = db.leave(luca, twice.session).await.unwrap();
    sql(
        &t,
        "update known_device set held_until = now() - interval '1 hour'",
    )
    .await;
    let again = enter(db, luca, Some(&word), true).await;
    assert!(again.held_until.is_some());

    // "Sign out all the others" forgets them too.
    let word = db.leave(luca, back.session).await.unwrap();
    db.sign_out_others(luca, again.session).await.unwrap();
    assert!(
        enter(db, luca, Some(&word), true)
            .await
            .held_until
            .is_some()
    );
    t.end().await;
}

#[tokio::test]
async fn a_held_device_lets_in_no_computer_and_gets_no_token() {
    let t = Fresh::new().await;
    let db = &t.db;
    let (luca, _) = db.open_account("Luca", "luca@example.com").await.unwrap();
    let new = enter(db, luca, None, true).await;
    let (code, secret) = db
        .ask_to_join("Server", None, None, "203.0.113.9")
        .await
        .unwrap();
    let seen = db.look_join(&code).await.unwrap().unwrap();
    assert_eq!(db.approve(new.session, seen.request).await.unwrap(), None);
    assert_eq!(
        db.joined(&secret).await.unwrap(),
        vera_database::Join::Waiting
    );
    let things = [Thing::Provider("anthropic".into())];
    let given = db
        .give_token(luca, new.session, &things, Duration::from_secs(60))
        .await
        .unwrap();
    assert!(given.is_none());
    // The same from a device that is not held.
    give_token(db, luca, &things, Duration::from_secs(60))
        .await
        .unwrap();
    t.end().await;
}

#[tokio::test]
async fn where_a_device_got_in_from_is_forgotten_when_its_wait_ends_with_nobody_getting_in() {
    let t = Fresh::new().await;
    let db = &t.db;
    let (luca, _) = db.open_account("Luca", "luca@example.com").await.unwrap();
    enter(db, luca, None, true).await;
    sql(
        &t,
        "update session set entered_from = '192.0.2.7', system = 'mac'",
    )
    .await;
    let kept = |count| {
        format!(
            "do $$ begin assert (select count(*) from session
             where entered_from is not null or system is not null) = {count}; end $$"
        )
    };
    db.forget_origins().await.unwrap();
    sql(&t, &kept(1)).await;
    sql(
        &t,
        "update session set held_until = now() - interval '1 second'",
    )
    .await;
    db.forget_origins().await.unwrap();
    sql(&t, &kept(0)).await;
    t.end().await;
}

#[tokio::test]
async fn the_word_of_a_device_that_signed_out_lasts_ninety_days() {
    let t = Fresh::new().await;
    let db = &t.db;
    let (luca, _) = db.open_account("Luca", "luca@example.com").await.unwrap();
    for (days, held_again) in [(89, false), (91, true)] {
        let device = enter(db, luca, None, false).await;
        let word = db.leave(luca, device.session).await.unwrap();
        sql(
            &t,
            &format!("update known_device set made_at = now() - interval '{days} days'"),
        )
        .await;
        let back = enter(db, luca, Some(&word), true).await;
        assert_eq!(held(db, &back.token).await, held_again, "after {days} days");
    }
    t.end().await;
}
