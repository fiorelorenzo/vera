//! Invitations, ways of signing in, the devices of a person and the code of a computer with no browser.

use crate::Fresh;
use sqlx::ConnectOptions;
use std::time::Duration;
use vera_database::{Database, Error, Join, Thing, Way, Which};
use vera_protocol::{
    AccountId, DeviceKind, Machine, Missing, Refusal, Role, SharedFolder, SpaceId, SpaceKind,
};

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
    t.db.accept_new(&token, sara, "Sara", "en", None, key(b"sara"))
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
        t.db.accept_new(&token, AccountId::new(), "Paolo", "en", None, key(b"paolo"))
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
        t.db.accept_new(&late, AccountId::new(), "Paolo", "en", None, key(b"paolo"))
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
            db.accept_new(&token, id, "Sara", "en", None, key(&credential))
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
            t.db.accept_new(token, AccountId::new(), "X", "en", None, key(b"x"))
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
        t.db.accept_new(&his, AccountId::new(), "D", "en", None, key(b"d"))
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
            "en",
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
        t.db.accept_new(&again, AccountId::new(), "G", "en", None, key(b"2"))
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
    t.db.accept_new(&token, luca, "Luca", "en", None, key(b"l"))
        .await
        .unwrap();
    assert_eq!(
        places(&t.db, luca).await,
        [(SpaceKind::Personal, Role::Owner)]
    );
    t.end().await;
}

const ISSUER: &str = "https://id.example.com";

fn google(subject: &str) -> Way<'_> {
    Way::Outside {
        issuer: ISSUER,
        subject,
    }
}

#[tokio::test]
async fn a_way_of_signing_in_changes_only_with_a_proof_that_is_spent_on_it() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let sara = account(&t.db, "Sara").await;
    let (session, _) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    // A page is not a proof, and there is none without a page.
    let page = t.db.keep("page", "{}", Some(session)).await.unwrap();
    assert_eq!(
        why(t.db.add_way(luca, google("1"), &page).await),
        Some(Refusal::Unknown)
    );
    assert_eq!(t.db.prove("made up", "{}").await.unwrap(), None);
    let proof = t.db.prove(&page, "{}").await.unwrap().unwrap();
    t.db.add_way(luca, google("1"), &proof).await.unwrap();
    assert_eq!(
        why(t.db.add_way(luca, key(b"k"), &proof).await),
        Some(Refusal::Unknown)
    );
    assert_eq!(t.db.outside_account(ISSUER, "1").await.unwrap(), Some(luca));

    // It opens one account and no more, and an account has one of each provider.
    let (other, _) =
        t.db.open_session(sara, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let hers = t.db.keep("page", "{}", Some(other)).await.unwrap();
    let proof = t.db.prove(&hers, "{}").await.unwrap().unwrap();
    let taken = t.db.add_way(sara, google("1"), &proof).await;
    assert!(
        matches!(&taken, Err(Error::Conflict(c)) if c == "identity_pkey"),
        "{taken:?}"
    );
    let proof = t.db.prove(&page, "{}").await.unwrap().unwrap();
    let two = t.db.add_way(luca, google("2"), &proof).await;
    assert!(
        matches!(&two, Err(Error::Conflict(c)) if c == "identity_account_id_issuer_key"),
        "{two:?}"
    );
    // What could not be done spent nothing.
    t.db.add_way(luca, key(b"k"), &proof).await.unwrap();
    let info = t.db.account(luca).await.unwrap().unwrap();
    assert_eq!((info.passkeys, info.issuers), (1, vec![ISSUER.to_string()]));

    // A page and a proof on it go with the device that asked for the page.
    let proof = t.db.prove(&page, "{}").await.unwrap().unwrap();
    t.db.sign_out(luca, session).await.unwrap();
    assert_eq!(t.db.look("page", &page).await.unwrap(), None);
    assert_eq!(
        why(t.db.add_way(luca, key(b"l"), &proof).await),
        Some(Refusal::Unknown)
    );
    t.end().await;
}

#[tokio::test]
async fn a_way_is_taken_away_but_never_the_last_one() {
    let t = Fresh::new().await;
    let (_, token) = t.db.invite_account("luca@example.com").await.unwrap();
    let luca = AccountId::new();
    t.db.accept_new(&token, luca, "Luca", "it", None, key(b"first"))
        .await
        .unwrap();
    let (session, _) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let page = t.db.keep("page", "{}", Some(session)).await.unwrap();
    let proof = async || t.db.prove(&page, "{}").await.unwrap().unwrap();
    let only =
        t.db.remove_way(
            luca,
            Which::Passkey(b"first"),
            Some(ISSUER),
            &proof().await,
            Which::Passkey(b"first"),
        )
        .await;
    assert_eq!(why(only), Some(Refusal::NotAllowed));
    t.db.add_way(luca, google("1"), &proof().await)
        .await
        .unwrap();
    // Not somebody else's, whatever the proof.
    let none =
        t.db.remove_way(
            luca,
            Which::Passkey(b"second"),
            Some(ISSUER),
            &proof().await,
            Which::Passkey(b"first"),
        )
        .await;
    assert_eq!(why(none), Some(Refusal::Unknown));
    let made_up =
        t.db.remove_way(
            luca,
            Which::Passkey(b"first"),
            Some(ISSUER),
            "made up",
            Which::Passkey(b"first"),
        )
        .await;
    assert_eq!(why(made_up), Some(Refusal::Unknown));

    // An account of a provider this server no longer has signs nobody in: it is not a way that is left.
    for now in [Some("https://other.example.com"), None] {
        let proof = proof().await;
        let last =
            t.db.remove_way(
                luca,
                Which::Passkey(b"first"),
                now,
                &proof,
                Which::Passkey(b"first"),
            )
            .await;
        assert_eq!(why(last), Some(Refusal::NotAllowed), "{now:?}");
    }

    // Both at once: one goes, and the account is still entered with the other.
    let (one, two) = (proof().await, proof().await);
    let (passkey, outside) = tokio::join!(
        t.db.remove_way(
            luca,
            Which::Passkey(b"first"),
            Some(ISSUER),
            &one,
            Which::Passkey(b"first")
        ),
        t.db.remove_way(
            luca,
            Which::Outside(ISSUER),
            Some(ISSUER),
            &two,
            Which::Passkey(b"first")
        ),
    );
    assert_ne!(passkey.is_ok(), outside.is_ok(), "{passkey:?} {outside:?}");
    let ways = t.db.ways(luca).await.unwrap();
    assert_eq!(ways.passkeys.len() + ways.outside.len(), 1);
    assert_eq!(t.db.account(luca).await.unwrap().unwrap().language, "it");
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
async fn a_computer_with_no_browser_is_let_in_once_and_only_as_it_was_looked_at() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let (session, _) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    let (code, secret) =
        t.db.ask_to_join("Server dello studio", None, None, "203.0.113.9")
            .await
            .unwrap();
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Waiting);
    assert_eq!(t.db.look_join("WRONGONE").await.unwrap(), None);
    // As a person types it.
    let typed = format!("{}-{}", &code[..4], &code[4..]).to_lowercase();
    let seen = t.db.look_join(&typed).await.unwrap().unwrap();
    assert_eq!(
        (seen.name.as_str(), seen.address.as_str()),
        ("Server dello studio", "203.0.113.9")
    );
    assert!(seen.asked_at > 0);
    // Looking lets nothing in.
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Waiting);
    assert_eq!(
        t.db.approve(session, seen.request)
            .await
            .unwrap()
            .as_deref(),
        Some("Server dello studio")
    );
    assert_eq!(t.db.approve(session, seen.request).await.unwrap(), None);
    assert_eq!(t.db.look_join(&code).await.unwrap(), None);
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

    // A yes is for the request that was looked at, not for whatever has its code later.
    let (code, _) =
        t.db.ask_to_join("Mio", None, None, "203.0.113.9")
            .await
            .unwrap();
    let seen = t.db.look_join(&code).await.unwrap().unwrap();
    let mut db = t.place.connect().await.unwrap();
    sqlx::query("delete from joining")
        .execute(&mut db)
        .await
        .unwrap();
    let (_, other) =
        t.db.ask_to_join("Di un altro", None, None, "198.51.100.1")
            .await
            .unwrap();
    sqlx::query("update joining set code = $1")
        .bind(&code)
        .execute(&mut db)
        .await
        .unwrap();
    assert_eq!(t.db.approve(session, seen.request).await.unwrap(), None);
    assert_eq!(t.db.joined(&other).await.unwrap(), Join::Waiting);

    // Signing out whoever said yes, before the computer came back, takes the yes back.
    let (code, secret) =
        t.db.ask_to_join("Altro", None, None, "203.0.113.9")
            .await
            .unwrap();
    let seen = t.db.look_join(&code).await.unwrap().unwrap();
    t.db.approve(session, seen.request).await.unwrap();
    t.db.sign_out(luca, session).await.unwrap();
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Gone);

    // Nor after ten minutes.
    let (code, secret) =
        t.db.ask_to_join("Tardi", None, None, "203.0.113.9")
            .await
            .unwrap();
    let seen = t.db.look_join(&code).await.unwrap().unwrap();
    sqlx::query("update joining set expires_at = now()")
        .execute(&mut db)
        .await
        .unwrap();
    let (other, _) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    assert_eq!(t.db.look_join(&code).await.unwrap(), None);
    assert_eq!(t.db.approve(other, seen.request).await.unwrap(), None);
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
    // Each asks with a session that stays signed in.
    let token = async |who| {
        let session = if who == luca { phone } else { hers };
        let things = std::slice::from_ref(&thing);
        let given =
            t.db.give_token(who, session, things, Duration::from_secs(60))
                .await;
        given.unwrap().unwrap().1
    };
    let works = async |token: &str| t.db.token_grant(token, &thing).await.unwrap().is_some();
    let (own, others) = (token(luca).await, token(sara).await);
    assert_eq!(t.db.sign_out(luca, hers).await.unwrap(), None);
    assert!(works(own.expose()).await);
    t.db.sign_out_others(luca, phone).await.unwrap();
    assert!(t.db.session(&desk_token).await.unwrap().is_none());
    assert!(t.db.session(&phone_token).await.unwrap().is_some());
    assert!(t.db.session(&hers_token).await.unwrap().is_some());
    assert!(!works(own.expose()).await);
    assert!(works(others.expose()).await);

    let own = token(luca).await;
    // When the tokens cannot be taken back, the device is not signed out either: asked again, it still does both.
    let mut db = t.place.connect().await.unwrap();
    for statement in [
        "create function no() returns trigger language plpgsql as $$ begin raise 'no'; end $$",
        "create trigger no before delete on runner_token for each row execute function no()",
    ] {
        sqlx::query(statement).execute(&mut db).await.unwrap();
    }
    assert!(t.db.sign_out(luca, phone).await.is_err());
    assert!(t.db.session(&phone_token).await.unwrap().is_some());
    assert!(works(own.expose()).await);
    sqlx::query("drop trigger no on runner_token")
        .execute(&mut db)
        .await
        .unwrap();
    assert!(t.db.sign_out(luca, phone).await.unwrap().is_some());
    assert!(!works(own.expose()).await);
    assert!(works(others.expose()).await);
    t.end().await;
}

#[tokio::test]
async fn signing_a_device_out_names_the_computers_it_had_let_in() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let (phone, _) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    let (desk, _) =
        t.db.open_session(luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let join = async |by, name| {
        let (code, secret) =
            t.db.ask_to_join(name, None, None, "203.0.113.9")
                .await
                .unwrap();
        let seen = t.db.look_join(&code).await.unwrap().unwrap();
        t.db.approve(by, seen.request).await.unwrap();
        assert!(matches!(
            t.db.joined(&secret).await.unwrap(),
            Join::In { .. }
        ));
    };
    join(phone, "Server").await;
    join(desk, "Altro").await;
    let stay = t.db.sign_out(luca, phone).await.unwrap().unwrap();
    let names: Vec<_> = stay.iter().map(|computer| computer.name.as_str()).collect();
    assert_eq!(names, ["Server"]);
    let listed = t.db.computers(luca).await.unwrap();
    assert!(listed.iter().any(|computer| computer.id == stay[0].id));
    // Asked again, as after a reply that was lost: the same, while the computer is there.
    assert_eq!(t.db.sign_out(luca, phone).await.unwrap().unwrap(), stay);
    // Every other one at once: what is signed out with them is not named as still in.
    assert_eq!(t.db.sign_out_others(luca, desk).await.unwrap(), []);
    t.end().await;
}

#[tokio::test]
async fn a_computer_says_of_itself_and_only_its_person_reads_it() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let sara = account(&t.db, "Sara").await;
    let (_, token) =
        t.db.add_computer(luca, "Server dello studio")
            .await
            .unwrap();
    let runner = t.db.runner(&token).await.unwrap().unwrap();
    assert_eq!(t.db.computers(luca).await.unwrap()[0].machine, None);
    let said = Machine {
        version: "0.2.0".into(),
        system: "Ubuntu 24.04 (x86_64)".into(),
        free: Some(12_000_000_000),
        folders: vec![SharedFolder {
            path: "/home/luca/lavori".into(),
            work: true,
            usual: false,
            repository: false,
            missing: false,
            not_shared: None,
        }],
        ..Machine::default()
    };
    t.db.described(runner, &said).await.unwrap();
    assert_eq!(
        t.db.computers(luca).await.unwrap()[0].machine,
        Some(Box::new(said))
    );
    assert!(t.db.computers(sara).await.unwrap().is_empty());
    t.end().await;
}

#[tokio::test]
async fn a_computer_that_was_refused_is_never_let_in() {
    let t = Fresh::new().await;
    let luca = account(&t.db, "Luca").await;
    let (session, _) =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap();
    let missing = Missing::Bubblewrap;
    let (code, secret) =
        t.db.ask_to_join(
            "Server",
            Some("Ubuntu 24.04"),
            Some(&missing),
            "203.0.113.9",
        )
        .await
        .unwrap();
    let seen = t.db.look_join(&code).await.unwrap().unwrap();
    assert_eq!(
        (seen.system.as_deref(), &seen.missing),
        (Some("Ubuntu 24.04"), &Some(missing))
    );
    assert!(t.db.refuse_join(seen.request).await.unwrap());
    assert_eq!(t.db.approve(session, seen.request).await.unwrap(), None);
    assert_eq!(t.db.joined(&secret).await.unwrap(), Join::Gone);
    assert!(t.db.computers(luca).await.unwrap().is_empty());
    t.end().await;
}
