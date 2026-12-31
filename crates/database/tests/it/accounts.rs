//! Invitations, ways of signing in, the devices of a person and the code of a computer with no browser.

use crate::Fresh;
use sqlx::ConnectOptions;
use std::time::Duration;
use vera_database::{Database, Error, Join, Thing, Way};
use vera_protocol::{AccountId, DeviceKind, Refusal, Role, SpaceId, SpaceKind};

fn why<T: std::fmt::Debug>(result: Result<T, Error>) -> Option<Refusal> {
    match result {
        Err(Error::No(why)) => Some(why),
        other => panic!("not refused: {other:?}"),
    }
}

async fn account(db: &Database, name: &str) -> AccountId {
    let email = format!("{}@example.com", name.to_lowercase());
    db.open_account(name, &email).await.unwrap().0
}

fn key(id: &[u8]) -> Way<'_> {
    Way::Passkey { id, key: "{}" }
}

/// Every invitation is over, as eight days later.
async fn a_week_later(t: &Fresh) {
    let mut db = t.place.connect().await.unwrap();
    sqlx::query("update invite set expires_at = expires_at - interval '7 days 1 minute'")
        .execute(&mut db)
        .await
        .unwrap();
}

async fn places(db: &Database, who: AccountId) -> Vec<(SpaceKind, Role)> {
    let spaces = db.spaces(who).await.unwrap();
    spaces
        .iter()
        .map(|space| (space.kind, space.role))
        .collect()
}

async fn team(db: &Database) -> (AccountId, SpaceId) {
    let luca = account(db, "Luca").await;
    (luca, db.make_team(luca, "Studio Nord").await.unwrap())
}

#[tokio::test]
async fn an_invitation_works_once_and_for_seven_days() {
    let t = Fresh::new().await;
    let (luca, north) = team(&t.db).await;
    let (_, token) =
        t.db.invite(luca, north, "Sara@Example.com", Role::Member)
            .await
            .unwrap();
    let seen = t.db.invitation(&token).await.unwrap().unwrap();
    let to = seen.team.unwrap();
    assert_eq!(
        (
            seen.email.as_str(),
            to.name.as_str(),
            to.by.as_str(),
            to.role,
            to.people,
            seen.known
        ),
        (
            "Sara@Example.com",
            "Studio Nord",
            "Luca",
            Role::Member,
            1,
            false
        )
    );
    let sara = AccountId::new();
    t.db.accept_new(&token, sara, "Sara", None, key(b"sara"))
        .await
        .unwrap();
    assert_eq!(
        places(&t.db, sara).await,
        [
            (SpaceKind::Personal, Role::Owner),
            (SpaceKind::Team, Role::Member)
        ]
    );
    assert_eq!(t.db.invitation(&token).await.unwrap(), None);
    let again =
        t.db.accept_new(&token, AccountId::new(), "Paolo", None, key(b"paolo"))
            .await;
    assert_eq!(why(again), Some(Refusal::Unknown));
    assert_eq!(why(t.db.accept(&token, sara).await), Some(Refusal::Unknown));

    let (_, late) =
        t.db.invite(luca, north, "paolo@example.com", Role::Guest)
            .await
            .unwrap();
    a_week_later(&t).await;
    assert_eq!(t.db.invitation(&late).await.unwrap(), None);
    let taken =
        t.db.accept_new(&late, AccountId::new(), "Paolo", None, key(b"paolo"))
            .await;
    assert_eq!(why(taken), Some(Refusal::Unknown));
    assert_eq!(t.db.invites(luca, north).await.unwrap(), []);
    t.end().await;
}

#[tokio::test]
async fn two_that_take_one_invitation_at_once_leave_one_account() {
    let t = Fresh::new().await;
    let (luca, north) = team(&t.db).await;
    let (_, token) =
        t.db.invite(luca, north, "sara@example.com", Role::Member)
            .await
            .unwrap();
    let ids: Vec<_> = (0..8u8).map(|n| (AccountId::new(), [n])).collect();
    let mut taking = tokio::task::JoinSet::new();
    for (id, credential) in ids {
        let (db, token) = (t.db.clone(), token.clone());
        taking.spawn(async move {
            db.accept_new(&token, id, "Sara", None, key(&credential))
                .await
        });
    }
    let results = taking.join_all().await;
    let won = results.iter().filter(|result| result.is_ok()).count();
    assert_eq!(won, 1, "{results:?}");
    let mut db = t.place.connect().await.unwrap();
    let (accounts, passkeys): (i64, i64) =
        sqlx::query_as("select (select count(*) from account), (select count(*) from passkey)")
            .fetch_one(&mut db)
            .await
            .unwrap();
    assert_eq!((accounts, passkeys), (2, 1));
    t.end().await;
}

#[tokio::test]
async fn an_invitation_taken_back_replaced_or_of_somebody_removed_opens_nothing() {
    let t = Fresh::new().await;
    let (luca, north) = team(&t.db).await;
    let anna = account(&t.db, "Anna").await;
    t.db.join(north, anna, Role::Admin).await.unwrap();

    let (id, taken_back) =
        t.db.invite(luca, north, "a@example.com", Role::Member)
            .await
            .unwrap();
    t.db.take_back(luca, id).await.unwrap();
    assert_eq!(why(t.db.take_back(luca, id).await), Some(Refusal::Unknown));
    let (_, old) =
        t.db.invite(luca, north, "b@example.com", Role::Member)
            .await
            .unwrap();
    let (_, new) =
        t.db.invite(anna, north, "B@EXAMPLE.COM", Role::Guest)
            .await
            .unwrap();
    // Made by somebody who is removed before it is taken.
    let (_, hers) =
        t.db.invite(anna, north, "c@example.com", Role::Admin)
            .await
            .unwrap();
    assert_eq!(t.db.invites(luca, north).await.unwrap().len(), 2);
    t.db.remove(north, anna).await.unwrap();
    for token in [&taken_back, &old, &new, &hers] {
        assert_eq!(t.db.invitation(token).await.unwrap(), None);
        let taken =
            t.db.accept_new(token, AccountId::new(), "X", None, key(b"x"))
                .await;
        assert_eq!(why(taken), Some(Refusal::Unknown));
    }

    // Whoever stops running the team stops inviting to it, however that happens.
    let marco = account(&t.db, "Marco").await;
    t.db.join(north, marco, Role::Admin).await.unwrap();
    let (_, his) =
        t.db.invite(marco, north, "d@example.com", Role::Member)
            .await
            .unwrap();
    let mut db = t.place.connect().await.unwrap();
    sqlx::query(
        "update membership set role = 'member' where account_id = $1 and space_kind = 'team'",
    )
    .bind(marco.0)
    .execute(&mut db)
    .await
    .unwrap();
    assert_eq!(t.db.invitation(&his).await.unwrap(), None);
    let taken =
        t.db.accept_new(&his, AccountId::new(), "D", None, key(b"d"))
            .await;
    assert_eq!(why(taken), Some(Refusal::Unknown));

    // Somebody removed is not brought back by an invitation that was waiting for their address.
    let sara = account(&t.db, "Sara").await;
    t.db.join(north, sara, Role::Member).await.unwrap();
    let (_, waiting) =
        t.db.invite(luca, north, "SARA@example.com", Role::Admin)
            .await
            .unwrap();
    t.db.remove(north, sara).await.unwrap();
    assert_eq!(
        why(t.db.accept(&waiting, sara).await),
        Some(Refusal::Unknown)
    );
    assert_eq!(
        places(&t.db, sara).await,
        [(SpaceKind::Personal, Role::Owner)]
    );
    t.end().await;
}

#[tokio::test]
async fn an_invitation_is_only_for_its_address_and_never_into_a_personal_space() {
    let t = Fresh::new().await;
    let (luca, north) = team(&t.db).await;
    let own = t.db.spaces(luca).await.unwrap()[0].id;
    let personal =
        t.db.invite(luca, own, "sara@example.com", Role::Member)
            .await;
    assert_eq!(why(personal), Some(Refusal::NotAllowed));
    let owner =
        t.db.invite(luca, north, "sara@example.com", Role::Owner)
            .await;
    assert_eq!(why(owner), Some(Refusal::NotAllowed));
    let nowhere =
        t.db.invite(luca, SpaceId::new(), "sara@example.com", Role::Member)
            .await;
    assert_eq!(why(nowhere), Some(Refusal::Unknown));

    let (_, token) =
        t.db.invite(luca, north, "giulia@example.com", Role::Admin)
            .await
            .unwrap();
    let sara = account(&t.db, "Sara").await;
    assert_eq!(
        why(t.db.accept(&token, sara).await),
        Some(Refusal::NotAllowed)
    );
    // A provider that vouches for another address does not take it either.
    let other =
        t.db.accept_new(
            &token,
            AccountId::new(),
            "G",
            Some("evil@example.net"),
            key(b"g"),
        )
        .await;
    assert_eq!(why(other), Some(Refusal::NotAllowed));
    // Neither try used it, and capitals do not make another address.
    let giulia = account(&t.db, "Giulia").await;
    t.db.accept(&token, giulia).await.unwrap();
    assert_eq!(places(&t.db, giulia).await.len(), 2);

    // An address that has an account cannot get a second one, however it is written.
    let (_, again) =
        t.db.invite(luca, north, "GIULIA@example.com", Role::Member)
            .await
            .unwrap();
    assert!(t.db.invitation(&again).await.unwrap().unwrap().known);
    let second =
        t.db.accept_new(&again, AccountId::new(), "G", None, key(b"2"))
            .await;
    assert!(
        matches!(&second, Err(Error::Conflict(c)) if c == "account_email"),
        "{second:?}"
    );
    assert!(t.db.invitation(&again).await.unwrap().is_some());
    t.end().await;
}

#[tokio::test]
async fn an_account_of_ones_own_is_invited_by_the_administrator_alone() {
    let t = Fresh::new().await;
    let (_, first) = t.db.invite_account("luca@example.com").await.unwrap();
    let (_, token) = t.db.invite_account("Luca@example.com").await.unwrap();
    assert_eq!(t.db.invitation(&first).await.unwrap(), None);
    let seen = t.db.invitation(&token).await.unwrap().unwrap();
    assert_eq!((seen.team, seen.known), (None, false));
    assert!(
        t.db.take_back_account_invite("LUCA@example.com")
            .await
            .unwrap()
    );
    assert!(
        !t.db
            .take_back_account_invite("luca@example.com")
            .await
            .unwrap()
    );
    assert_eq!(t.db.invitation(&token).await.unwrap(), None);

    let (_, token) = t.db.invite_account("luca@example.com").await.unwrap();
    let luca = AccountId::new();
    t.db.accept_new(&token, luca, "Luca", None, key(b"l"))
        .await
        .unwrap();
    assert_eq!(
        places(&t.db, luca).await,
        [(SpaceKind::Personal, Role::Owner)]
    );
    t.end().await;
}

#[tokio::test]
async fn a_way_of_signing_in_is_added_only_from_a_page_of_a_device_and_once() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let sara = account(&t.db, "Sara").await;
    let (session, _) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let google = Way::Outside {
        issuer: "https://id.example.com",
        subject: "1",
    };
    assert_eq!(
        why(t.db.add_way(luca, google, "made up").await),
        Some(Refusal::Unknown)
    );
    let page = t.db.keep("page", "{}", Some(session)).await.unwrap();
    t.db.add_way(luca, google, &page).await.unwrap();
    assert_eq!(
        why(t.db.add_way(luca, key(b"k"), &page).await),
        Some(Refusal::Unknown)
    );
    assert_eq!(
        t.db.outside_account("https://id.example.com", "1")
            .await
            .unwrap(),
        Some(luca)
    );

    // It opens one account and no more, and an account has one of each provider.
    let (other, _) =
        t.db.open_session(sara, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let page = t.db.keep("page", "{}", Some(other)).await.unwrap();
    let taken = t.db.add_way(sara, google, &page).await;
    assert!(
        matches!(&taken, Err(Error::Conflict(c)) if c == "identity_pkey"),
        "{taken:?}"
    );
    let page = t.db.keep("page", "{}", Some(session)).await.unwrap();
    let second = Way::Outside {
        issuer: "https://id.example.com",
        subject: "2",
    };
    let two = t.db.add_way(luca, second, &page).await;
    assert!(
        matches!(&two, Err(Error::Conflict(c)) if c == "identity_account_id_issuer_key"),
        "{two:?}"
    );
    let info = t.db.account(luca).await.unwrap().unwrap();
    assert_eq!(
        (info.passkeys, info.issuers),
        (0, vec!["https://id.example.com".to_string()])
    );

    // A page goes with the device that asked for it.
    let page = t.db.keep("page", "{}", Some(session)).await.unwrap();
    assert!(t.db.look("page", &page).await.unwrap().is_some());
    t.db.sign_out(luca, session).await.unwrap();
    assert_eq!(t.db.look("page", &page).await.unwrap(), None);
    t.end().await;
}

#[tokio::test]
async fn what_is_kept_for_a_sign_in_is_given_once_and_not_for_long() {
    let t = Fresh::new().await;
    let token = t.db.keep("return", "code", None).await.unwrap();
    assert_eq!(t.db.take("ceremony", &token).await.unwrap(), None);
    let mut two = tokio::task::JoinSet::new();
    for _ in 0..4 {
        let (db, token) = (t.db.clone(), token.clone());
        two.spawn(async move { db.take("return", &token).await.unwrap() });
    }
    let got: Vec<_> = two.join_all().await.into_iter().flatten().collect();
    assert_eq!(got, ["code"]);

    let token = t.db.keep("return", "code", None).await.unwrap();
    let mut db = t.place.connect().await.unwrap();
    sqlx::query("update flow set expires_at = now()")
        .execute(&mut db)
        .await
        .unwrap();
    assert_eq!(t.db.look("return", &token).await.unwrap(), None);
    assert_eq!(t.db.take("return", &token).await.unwrap(), None);
    t.end().await;
}

#[tokio::test]
async fn a_computer_with_no_browser_is_let_in_once_by_its_code() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let (session, _) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    let (code, secret) = t.db.ask_to_join("Server dello studio").await.unwrap();
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Waiting);
    assert_eq!(t.db.approve(session, "WRONGONE").await.unwrap(), None);
    // As a person types it.
    let typed = format!("{}-{}", &code[..4], &code[4..]).to_lowercase();
    assert_eq!(
        t.db.approve(session, &typed).await.unwrap().as_deref(),
        Some("Server dello studio")
    );
    assert_eq!(t.db.approve(session, &code).await.unwrap(), None);
    let Join::In { account, token } = t.db.joined(&secret).await.unwrap() else {
        panic!("not let in");
    };
    assert_eq!(account, luca);
    // A computer of the person, and no sign-in of theirs: its token opens nothing of the account.
    assert!(t.db.session(&token).await.unwrap().is_none());
    let runner = t.db.runner(&token).await.unwrap().unwrap();
    assert_eq!(runner.account, luca);
    let computers = t.db.computers(luca).await.unwrap();
    assert_eq!(computers[0].name, "Server dello studio");
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Gone);

    // Signing out whoever said yes, before the computer came back, takes the yes back.
    let (code, secret) = t.db.ask_to_join("Altro").await.unwrap();
    t.db.approve(session, &code).await.unwrap();
    t.db.sign_out(luca, session).await.unwrap();
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Gone);

    // Nor after ten minutes.
    let (code, secret) = t.db.ask_to_join("Tardi").await.unwrap();
    let mut db = t.place.connect().await.unwrap();
    sqlx::query("update joining set expires_at = now()")
        .execute(&mut db)
        .await
        .unwrap();
    let (other, _) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    assert_eq!(t.db.approve(other, &code).await.unwrap(), None);
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Gone);
    t.end().await;
}

#[tokio::test]
async fn a_person_sees_and_signs_out_their_own_devices_only() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let sara = account(&t.db, "Sara").await;
    let (desk, desk_token) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let (phone, phone_token) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    let (hers, hers_token) =
        t.db.open_session(sara, "Suo", DeviceKind::Desktop)
            .await
            .unwrap();
    let listed = t.db.sessions(luca, desk).await.unwrap();
    let seen: Vec<_> = listed
        .iter()
        .map(|d| (d.name.as_str(), d.kind, d.current))
        .collect();
    assert!(
        seen.contains(&("Portatile", DeviceKind::Desktop, true)),
        "{seen:?}"
    );
    assert!(
        seen.contains(&("Telefono", DeviceKind::Phone, false)),
        "{seen:?}"
    );
    assert_eq!(seen.len(), 2);

    // Signing out takes back the tokens of the runners of that person, and of nobody else.
    let thing = Thing::Provider("anthropic".into());
    let token = async |who| {
        let things = std::slice::from_ref(&thing);
        let given = t.db.give_token(who, things, Duration::from_secs(60)).await;
        given.unwrap().1
    };
    let works = async |token: &str| t.db.token_grant(token, &thing).await.unwrap().is_some();
    let (own, others) = (token(luca).await, token(sara).await);
    assert!(!t.db.sign_out(luca, hers).await.unwrap());
    assert!(works(own.expose()).await);
    t.db.sign_out_others(luca, phone).await.unwrap();
    assert!(t.db.session(&desk_token).await.unwrap().is_none());
    assert!(t.db.session(&phone_token).await.unwrap().is_some());
    assert!(t.db.session(&hers_token).await.unwrap().is_some());
    assert!(!works(own.expose()).await);
    assert!(works(others.expose()).await);

    let own = token(luca).await;
    assert!(t.db.sign_out(luca, phone).await.unwrap());
    assert!(!works(own.expose()).await);
    assert!(works(others.expose()).await);
    t.end().await;
}
