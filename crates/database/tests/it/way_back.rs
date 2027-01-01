use crate::Fresh;
use sqlx::{AssertSqlSafe, ConnectOptions, types::Uuid};
use vera_database::{
    CODES, Connect, Connected, DueMail, End, Error, Secret, SecretId, Times, Which,
};
use vera_protocol::{
    AccountId, ActionId, Character, Colour, ConversationId, DeviceKind, Figure, Look, Mode, Reach,
    Refusal, Role,
};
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
    // Proved by the passkey the person always had, where the test gave them one.
    t.db.new_codes(account, &proof, Which::Passkey(b"old"))
        .await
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

/// A request by mail whose warning left and whose day is over: the link.
async fn link(t: &Fresh, email: &str) -> String {
    assert!(t.db.ask_back(email, "203.0.113.7", None).await.unwrap());
    let due = t.db.mails_due().await.unwrap().remove(0);
    assert!(matches!(due.mail, DueMail::Warning { .. }));
    t.db.warned(due.account).await.unwrap();
    sql(t, "update way_back set ready_at = now()").await;
    match t.db.mails_due().await.unwrap().remove(0).mail {
        DueMail::Link { link, .. } => link,
        DueMail::Warning { .. } | DueMail::GivenUp => panic!("no link"),
    }
}

#[tokio::test]
async fn a_code_works_once_is_spent_with_the_passkey_and_new_ones_cancel_the_old() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    assert_eq!(t.db.standing(luca).await.unwrap().codes_left, None);
    passkey(&t, luca, "old").await;
    let first = codes(&t, luca).await.unwrap();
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
    codes(&t, luca).await.unwrap();
    assert_eq!(leave(&t, "luca@example.com", &first[1]).await, None);
    assert_eq!(t.db.standing(luca).await.unwrap().codes_left, Some(8));
    t.end().await;
}

#[tokio::test]
async fn a_code_can_remove_every_other_way_and_device_at_once() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    passkey(&t, luca, "stolen").await;
    let (_, token) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    let first = codes(&t, luca).await.unwrap();
    let given = leave(&t, "luca@example.com", &first[0]).await.unwrap();
    let (_, removed) =
        t.db.passkey_after_code(&given, b"new", "k", true)
            .await
            .unwrap();
    let Some(End::Stripped(removed)) = removed else {
        panic!("{removed:?}");
    };
    assert_eq!((removed.devices.len(), removed.passkeys), (1, 1));
    // No new codes for a while, and the others of the sheet stay good: that is the answer to it.
    assert!(matches!(codes(&t, luca).await, Err(Error::CodesWait)));
    assert!(leave(&t, "luca@example.com", &first[1]).await.is_some());
    assert!(t.db.session(&token).await.unwrap().is_none());
    assert!(t.db.passkey(luca, b"stolen").await.unwrap().is_none());
    assert!(t.db.passkey(luca, b"new").await.unwrap().is_some());
    t.end().await;
}

#[tokio::test]
async fn the_day_starts_when_the_warning_has_left_and_a_mail_that_does_not_leave_ends() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    assert!(
        !t.db
            .ask_back("nobody@example.com", "203.0.113.7", None)
            .await
            .unwrap()
    );
    let ask = async || {
        t.db.ask_back("luca@example.com", "203.0.113.7", Some("Firefox"))
            .await
            .unwrap()
    };
    assert!(ask().await);
    assert!(!ask().await);
    let asked = t.db.standing(luca).await.unwrap().asked.unwrap();
    assert_eq!(
        (asked.address.as_str(), asked.browser.as_deref()),
        ("203.0.113.7", Some("Firefox"))
    );
    // Not sent: due again only later, and however long ago it was asked no link follows.
    assert_eq!(t.db.mails_due().await.unwrap().len(), 1);
    assert!(t.db.mails_due().await.unwrap().is_empty());
    sql(
        &t,
        "update way_back set asked_at = now() - interval '2 days'",
    )
    .await;
    for _ in 1..8 {
        sql(&t, "update way_back set next_try_at = now()").await;
        let due = t.db.mails_due().await.unwrap();
        assert!(
            matches!(due[..], [ref one] if matches!(one.mail, DueMail::Warning { .. })),
            "{due:?}"
        );
    }
    // Then it is given up, and can be asked again.
    sql(&t, "update way_back set next_try_at = now()").await;
    let due = t.db.mails_due().await.unwrap();
    assert!(
        matches!(due[..], [ref one] if one.mail == DueMail::GivenUp),
        "{due:?}"
    );
    assert!(ask().await);
    assert_eq!(t.db.mails_due().await.unwrap().len(), 1);
    t.db.warned(luca).await.unwrap();
    assert!(t.db.mails_due().await.unwrap().is_empty());
    sql(&t, "update way_back set ready_at = now()").await;
    // A link that did not leave is tried again, later.
    assert_eq!(t.db.mails_due().await.unwrap().len(), 1);
    t.db.link_not_sent(luca).await.unwrap();
    assert!(t.db.mails_due().await.unwrap().is_empty());
    sql(&t, "update way_back set next_try_at = now()").await;
    let DueMail::Link { link, stop } = t.db.mails_due().await.unwrap().remove(0).mail else {
        panic!("no link");
    };
    assert_eq!(t.db.link_account(&link).await.unwrap(), Some(luca));
    assert_eq!(t.db.stop_by_mail(&stop).await.unwrap(), Some(luca));
    assert_eq!(t.db.link_account(&link).await.unwrap(), None);
    t.end().await;
}

#[tokio::test]
async fn saying_it_was_not_me_ends_the_request_and_quiets_the_next_ones() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let ask = async || {
        t.db.ask_back("luca@example.com", "203.0.113.7", None)
            .await
            .unwrap()
    };
    assert!(ask().await);
    let DueMail::Warning { stop } = t.db.mails_due().await.unwrap().remove(0).mail else {
        panic!("no warning");
    };
    t.db.warned(luca).await.unwrap();
    assert_eq!(t.db.stop_by_mail(&stop).await.unwrap(), Some(luca));
    assert_eq!(t.db.stop_by_mail(&stop).await.unwrap(), None);
    assert!(!t.db.stop_from_device(luca).await.unwrap());
    sql(&t, "update way_back set ready_at = now()").await;
    assert!(t.db.mails_due().await.unwrap().is_empty());
    assert_eq!(t.db.standing(luca).await.unwrap().asked, None);
    assert!(!ask().await);
    sql(
        &t,
        "update way_back set refused_at = now() - interval '25 hours'",
    )
    .await;
    assert!(ask().await);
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
async fn while_held_what_was_there_is_neither_opened_nor_changed_nor_removed() {
    let t = Fresh::new().await;
    let keys = Keyring::parse(KEY).unwrap();
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    passkey(&t, luca, "old").await;
    let talk = ConversationId::new();
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent =
        t.db.add_agent(luca, "Elia", Some(&look), None)
            .await
            .unwrap();
    t.db.start_with(luca, talk, north, "Listino", Reach::Private, Some(agent))
        .await
        .unwrap();
    let mode = async || {
        let mut direct = t.place.connect().await.unwrap();
        sqlx::query_scalar::<_, String>("select mode from conversation where id = $1")
            .bind(talk.0)
            .fetch_one(&mut direct)
            .await
            .unwrap()
    };
    let own = add_secret(&t, &keys, luca, Owner::Person(luca)).await;
    let team = add_secret(&t, &keys, luca, Owner::Space(north)).await;
    let (_, token) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let link = link(&t, "luca@example.com").await;

    assert_eq!(t.db.come_back(&link, b"new", "k").await.unwrap(), luca);
    assert!(matches!(
        t.db.come_back(&link, b"other", "k").await,
        Err(Error::No(Refusal::Unknown))
    ));
    assert!(t.db.session(&token).await.unwrap().is_none());
    assert!(t.db.standing(luca).await.unwrap().held_until.is_some());
    for old in [own, team] {
        let opened = t.db.use_secret(&keys, luca, old).await.map(drop);
        assert!(matches!(opened, Err(Error::Held)), "{opened:?}");
        let changed = t.db.change_secret(&keys, luca, old, b"altra").await;
        assert!(matches!(changed, Err(Error::Held)), "{changed:?}");
        let removed = t.db.remove_secret(luca, old).await;
        assert!(matches!(removed, Err(Error::Held)), "{removed:?}");
    }
    let after = add_secret(&t, &keys, luca, Owner::Person(luca)).await;
    t.db.use_secret(&keys, luca, after).await.unwrap();

    // Whoever came in can take neither the ways of before away nor make codes of their own.
    let proof = t.db.keep("proof", "{}", None).await.unwrap();
    let removed = t.db.remove_way(
        luca,
        Which::Passkey(b"old"),
        None,
        &proof,
        Which::Passkey(b"new"),
    );
    assert!(matches!(removed.await, Err(Error::Held)));
    assert!(matches!(codes(&t, luca).await, Err(Error::Held)));

    // Nor does coming back a second time make the passkey of the first into one of before.
    let link = self::link(&t, "luca@example.com").await;
    t.db.come_back(&link, b"newer", "k").await.unwrap();
    assert!(matches!(
        t.db.use_secret(&keys, luca, after).await.map(drop),
        Err(Error::Held)
    ));
    assert_eq!(
        t.db.signed_in_with_passkey(luca, b"new").await.unwrap(),
        None
    );
    assert!(t.db.standing(luca).await.unwrap().held_until.is_some());

    // The way of before wins: the vault opens and what was born since is gone.
    let (_, theirs) =
        t.db.open_session(luca, "Altro", DeviceKind::Desktop)
            .await
            .unwrap();
    // Whoever came in may have loosened what an agent does unasked.
    t.db.set_mode(luca, talk, ActionId::new(), Mode::Yolo, i64::MAX)
        .await
        .unwrap();
    assert_eq!(mode().await, "yolo");
    let removed =
        t.db.signed_in_with_passkey(luca, b"old")
            .await
            .unwrap()
            .unwrap();
    assert_eq!(
        (removed.devices, removed.passkeys),
        (vec!["Altro".to_string()], 2)
    );
    assert!(t.db.session(&theirs).await.unwrap().is_none());
    assert!(t.db.passkey(luca, b"new").await.unwrap().is_none());
    assert!(t.db.passkey(luca, b"old").await.unwrap().is_some());
    assert_eq!(t.db.standing(luca).await.unwrap().held_until, None);
    assert_eq!(mode().await, "auto");
    // And the conversation says so, as after any other change of mode.
    let mut direct = t.place.connect().await.unwrap();
    let said: String = sqlx::query_scalar(
        "select e.body from event e join conversation c on c.id = e.conversation_id and c.mode_changed = e.n
         where c.id = $1 and c.last = e.n",
    )
    .bind(talk.0)
    .fetch_one(&mut direct)
    .await
    .unwrap();
    let said: vera_protocol::What = serde_json::from_str(&said).unwrap();
    assert_eq!(
        said,
        vera_protocol::What::Mode {
            mode: Mode::Auto,
            by: luca,
        }
    );
    t.db.use_secret(&keys, luca, own).await.unwrap();
    t.end().await;
}

/// Found by review: a model account added between two returns by mail made the person's own key fail for ever.
#[tokio::test]
async fn a_way_of_before_gets_in_after_two_returns_and_a_model_account() {
    let t = Fresh::new().await;
    let keys = Keyring::parse(KEY).unwrap();
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    passkey(&t, luca, "old").await;
    let first = link(&t, "luca@example.com").await;
    t.db.come_back(&first, b"one", "k").await.unwrap();
    let connect = Connect {
        provider: "anthropic",
        way: "anthropic",
        connected: Connected::Key,
        who: Some("thief"),
        times: Times {
            renew_at: None,
            ends_at: None,
        },
        replaces: None,
    };
    t.db.connect_provider(&keys, luca, connect, b"k")
        .await
        .unwrap();
    let second = link(&t, "luca@example.com").await;
    t.db.come_back(&second, b"two", "k").await.unwrap();

    let removed =
        t.db.signed_in_with_passkey(luca, b"old")
            .await
            .unwrap()
            .unwrap();
    assert_eq!(removed.models, ["anthropic"]);
    assert!(t.db.provider_accounts(luca).await.unwrap().is_empty());
    t.end().await;
}

#[tokio::test]
async fn the_box_beside_a_code_of_before_tells_what_the_release_removed_too() {
    let t = Fresh::new().await;
    let keys = Keyring::parse(KEY).unwrap();
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    passkey(&t, luca, "old").await;
    let first = codes(&t, luca).await.unwrap();
    let back = link(&t, "luca@example.com").await;
    t.db.come_back(&back, b"mail", "k").await.unwrap();
    add_secret(&t, &keys, luca, Owner::Person(luca)).await;
    let given = leave(&t, "luca@example.com", &first[0]).await.unwrap();
    let (_, end) =
        t.db.passkey_after_code(&given, b"new", "k", true)
            .await
            .unwrap();
    let Some(End::Stripped(removed)) = end else {
        panic!("{end:?}");
    };
    // The vault item and the passkey of the mail went with the release, the passkey of before with the box.
    assert_eq!(removed.vault, ["Posta"]);
    assert_eq!(removed.passkeys, 2);
    t.end().await;
}

#[tokio::test]
async fn after_a_code_only_a_way_of_before_makes_codes_or_removes_the_ways_of_before() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    passkey(&t, luca, "old").await;
    let first = codes(&t, luca).await.unwrap();
    let given = leave(&t, "luca@example.com", &first[0]).await.unwrap();
    t.db.passkey_after_code(&given, b"new", "k", false)
        .await
        .unwrap();
    // A second code does not make the passkey of the first into one of before.
    let given = leave(&t, "luca@example.com", &first[1]).await.unwrap();
    t.db.passkey_after_code(&given, b"newer", "k", false)
        .await
        .unwrap();
    let proof = async || t.db.keep("proof", "{}", None).await.unwrap();
    let made =
        t.db.new_codes(luca, &proof().await, Which::Passkey(b"new"))
            .await;
    assert!(matches!(made, Err(Error::CodeGuard)), "{made:?}");
    let remove = async |way: &[u8], by: &[u8]| {
        t.db.remove_way(
            luca,
            Which::Passkey(way),
            None,
            &proof().await,
            Which::Passkey(by),
        )
        .await
    };
    let removed = remove(b"old", b"new").await;
    assert!(matches!(removed, Err(Error::CodeGuard)), "{removed:?}");
    // What was made with the codes is theirs to remove, and the way of before does everything.
    remove(b"newer", b"new").await.unwrap();
    remove(b"new", b"old").await.unwrap();
    codes(&t, luca).await.unwrap();
    t.end().await;
}

#[tokio::test]
async fn while_held_nobody_invites_or_accepts_into_a_team() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let theirs = t.db.make_team(sara, "Officina Riva").await.unwrap();
    let (_, token) =
        t.db.invite(sara, theirs, "luca@example.com", Role::Member)
            .await
            .unwrap();
    passkey(&t, luca, "old").await;
    let back = link(&t, "luca@example.com").await;
    t.db.come_back(&back, b"new", "k").await.unwrap();
    let invited =
        t.db.invite(luca, north, "paolo@example.com", Role::Admin)
            .await;
    assert!(matches!(invited, Err(Error::Held)), "{invited:?}");
    let accepted = t.db.accept(&token, luca).await;
    assert!(matches!(accepted, Err(Error::Held)), "{accepted:?}");
    let made = t.db.make_team(luca, "Altro").await;
    assert!(matches!(made, Err(Error::Held)), "{made:?}");
    t.db.signed_in_with_passkey(luca, b"old").await.unwrap();
    t.db.accept(&token, luca).await.unwrap();
    t.end().await;
}
