use crate::Fresh;
use sqlx::{AssertSqlSafe, ConnectOptions, types::Uuid};
use vera_database::{CODES, Error, Gone, Secret, SecretId};
use vera_protocol::{AccountId, DeviceKind, Refusal};
use vera_vault::{Keyring, Kind, Owner};

const KEY: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

async fn sql(t: &Fresh, query: &str) {
    let mut db = t.place.connect().await.unwrap();
    sqlx::query(AssertSqlSafe(query.to_owned()))
        .execute(&mut db)
        .await
        .unwrap();
}

async fn codes(t: &Fresh, account: AccountId) -> Result<Vec<String>, Error> {
    let proof = t.db.keep("proof", "{}", None).await.unwrap();
    t.db.new_codes(account, &proof).await
}

#[tokio::test]
async fn a_code_works_once_and_new_ones_cancel_the_old() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    assert_eq!(t.db.standing(luca).await.unwrap().codes_left, None);
    let first = codes(&t, luca).await.unwrap();
    assert_eq!(first.len(), CODES);
    let use_code = async |email: &str, code: &str| t.db.use_code(email, code).await.unwrap();
    assert_eq!(use_code("sara@example.com", &first[0]).await, None);
    // As it was typed: without its dashes, in small letters.
    let typed = first[0].replace('-', " ").to_lowercase();
    assert_eq!(use_code("LUCA@example.com", &typed).await, Some(luca));
    assert_eq!(use_code("luca@example.com", &first[0]).await, None);
    let standing = t.db.standing(luca).await.unwrap();
    assert_eq!(standing.codes_left, Some(7));
    assert!(standing.code_used_at.is_some());
    codes(&t, luca).await.unwrap();
    assert_eq!(use_code("luca@example.com", &first[1]).await, None);
    assert_eq!(t.db.standing(luca).await.unwrap().codes_left, Some(8));
    t.end().await;
}

#[tokio::test]
async fn a_request_by_mail_waits_a_day_and_asking_again_changes_nothing() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    assert_eq!(t.db.ask_back("nobody@example.com").await.unwrap(), None);
    let asked = t.db.ask_back("luca@example.com").await.unwrap().unwrap();
    assert_eq!(asked.account, luca);
    let first = t.db.standing(luca).await.unwrap().asked.unwrap();
    assert_eq!(first.1 - first.0, 24 * 60 * 60 * 1000);
    assert_eq!(t.db.ask_back("luca@example.com").await.unwrap(), None);
    assert_eq!(t.db.standing(luca).await.unwrap().asked, Some(first));
    assert!(t.db.links_due().await.unwrap().is_empty());
    sql(&t, "update way_back set ready_at = now()").await;
    let due = t.db.links_due().await.unwrap();
    assert_eq!(due.len(), 1);
    // "It was not me" of the first mail still works once the link has left.
    assert!(due[0].stop != asked.stop);
    // One link is sent, once.
    assert!(t.db.links_due().await.unwrap().is_empty());
    let link = &due[0].link;
    assert_eq!(t.db.link_account(link).await.unwrap(), Some(luca));
    assert_eq!(t.db.stop_by_mail(&asked.stop).await.unwrap(), Some(luca));
    assert_eq!(t.db.link_account(link).await.unwrap(), None);
    t.end().await;
}

#[tokio::test]
async fn saying_it_was_not_me_ends_the_request_and_quiets_the_next_ones() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let asked = t.db.ask_back("luca@example.com").await.unwrap().unwrap();
    assert_eq!(t.db.stop_by_mail(&asked.stop).await.unwrap(), Some(luca));
    assert_eq!(t.db.stop_by_mail(&asked.stop).await.unwrap(), None);
    assert!(!t.db.stop_from_device(luca).await.unwrap());
    sql(&t, "update way_back set ready_at = now()").await;
    assert!(t.db.links_due().await.unwrap().is_empty());
    assert_eq!(t.db.standing(luca).await.unwrap().asked, None);
    assert_eq!(t.db.ask_back("luca@example.com").await.unwrap(), None);
    sql(
        &t,
        "update way_back set refused_at = now() - interval '25 hours'",
    )
    .await;
    assert!(t.db.ask_back("luca@example.com").await.unwrap().is_some());
    assert!(t.db.stop_from_device(luca).await.unwrap());
    t.end().await;
}

async fn add_secret(t: &Fresh, keys: &Keyring, by: AccountId, owner: Owner) -> SecretId {
    let secret = Secret {
        id: SecretId(Uuid::new_v4()),
        owner,
        kind: Kind::Key,
        name: "Posta".into(),
    };
    t.db.add_secret(keys, by, &secret, b"chiave").await.unwrap();
    secret.id
}

#[tokio::test]
async fn coming_back_by_mail_signs_everything_out_and_closes_the_vault_of_before() {
    let t = Fresh::new().await;
    let keys = Keyring::parse(KEY).unwrap();
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    sql(
        &t,
        &format!(
            "insert into passkey (id, account_id, key, made_at)
             values ('old', '{}', 'k', now() - interval '1 day')",
            luca.0
        ),
    )
    .await;
    let own = add_secret(&t, &keys, luca, Owner::Person(luca)).await;
    let team = add_secret(&t, &keys, luca, Owner::Space(north)).await;
    let (_, token) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    t.db.ask_back("luca@example.com").await.unwrap().unwrap();
    sql(&t, "update way_back set ready_at = now()").await;
    let link = t.db.links_due().await.unwrap().remove(0).link;

    assert_eq!(t.db.come_back(&link, b"new", "k").await.unwrap(), luca);
    assert!(matches!(
        t.db.come_back(&link, b"other", "k").await,
        Err(Error::No(Refusal::Unknown))
    ));
    assert!(t.db.session(&token).await.unwrap().is_none());
    assert!(t.db.standing(luca).await.unwrap().held_until.is_some());
    for old in [own, team] {
        let opened = t.db.use_secret(&keys, luca, old).await;
        assert!(matches!(opened, Err(Error::Held)), "{opened:?}");
    }
    let after = add_secret(&t, &keys, luca, Owner::Person(luca)).await;
    t.db.use_secret(&keys, luca, after).await.unwrap();

    // Whoever came in can take neither the ways of before away nor make codes of their own.
    let proof = t.db.keep("proof", "{}", None).await.unwrap();
    let removed = t.db.remove_way(luca, Gone::Passkey(b"old"), None, &proof);
    let removed = removed.await;
    assert!(matches!(removed, Err(Error::Held)), "{removed:?}");
    assert!(matches!(codes(&t, luca).await, Err(Error::Held)));

    // Nor does coming back a second time make the passkey of the first into one of before.
    t.db.ask_back("luca@example.com").await.unwrap().unwrap();
    sql(&t, "update way_back set ready_at = now()").await;
    let link = t.db.links_due().await.unwrap().remove(0).link;
    t.db.come_back(&link, b"newer", "k").await.unwrap();
    assert!(matches!(
        t.db.use_secret(&keys, luca, after).await,
        Err(Error::Held)
    ));
    t.db.signed_in_with_passkey(luca, b"new").await.unwrap();
    assert!(t.db.standing(luca).await.unwrap().held_until.is_some());
    t.db.signed_in_with_passkey(luca, b"old").await.unwrap();
    assert_eq!(t.db.standing(luca).await.unwrap().held_until, None);
    t.db.use_secret(&keys, luca, own).await.unwrap();
    t.end().await;
}
