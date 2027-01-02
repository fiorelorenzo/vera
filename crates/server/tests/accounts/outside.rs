//! Getting in with an outside account such as Google: straight there and straight back to the app. It opens a new
//! account only with an invitation, and a known one only as the mailbox does: on a device that waits.

use crate::{
    provider::Persona,
    world::{World, challenge, of_link, signed_in},
};
use openidconnect::reqwest;
use serde_json::{Value, json};
use sqlx::ConnectOptions;
use std::sync::atomic::Ordering;

/// Where the app that keeps `verifier` opens the browser.
fn start(world: &World, verifier: &str) -> String {
    format!(
        "{}/enter/outside?challenge={}",
        world.origin,
        challenge(verifier)
    )
}

/// The journey there and back for the app that keeps `verifier`: the code it gets, or what went wrong.
async fn journey(world: &World, verifier: &str) -> Result<String, String> {
    let link = world.through_provider(&start(world, verifier)).await;
    match link.strip_prefix("com.letsrebase.vera://signin?outside=") {
        Some(_) => Ok(of_link(&link, "outside").into()),
        None => Err(link
            .strip_prefix("com.letsrebase.vera://signin?error=")
            .unwrap_or_else(|| panic!("not a link back to the app: {link}"))
            .into()),
    }
}

/// The app takes what the journey brought back.
async fn enter(world: &World, code: &str, verifier: &str) -> (u16, Value) {
    let proof = json!({ "outside": code });
    world
        .enter(proof, verifier, "Telefono", "phone", json!({}))
        .await
}

async fn joined_identities(world: &World) -> i64 {
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query_scalar("select count(*) from identity")
        .fetch_one(&mut db)
        .await
        .unwrap()
}

#[tokio::test]
async fn somebody_invited_gets_in_with_google_and_nothing_else_is_asked() {
    let world = World::new().await;
    world.invitation("paolo@example.com").await;
    world
        .provider
        .is(Persona::new("p1", "paolo@example.com", "Paolo Greco"));
    let code = journey(&world, "kept by the app").await.unwrap();
    // A code caught on the way opens nothing without the secret of the app that went.
    let (status, _) = enter(&world, &code, "another app's secret").await;
    assert_eq!(status, 410);
    let (status, said) = enter(&world, &code, "kept by the app").await;
    let me = signed_in(status, &said);
    assert_eq!(
        enter(&world, &code, "kept by the app").await.0,
        410,
        "twice"
    );
    let (_, account) = world
        .api("GET", "/api/account", Some(&me.token), None)
        .await;
    assert_eq!(
        (&account["name"], &account["held_until"]),
        (&json!("Paolo Greco"), &Value::Null),
        "{account}"
    );
    assert_eq!(joined_identities(&world).await, 1);
    // The next time, on a new device of theirs, Google counts as the mailbox does: it waits.
    let code = journey(&world, "the second").await.unwrap();
    let (status, said) = enter(&world, &code, "the second").await;
    let again = signed_in(status, &said);
    assert_eq!(again.account, me.account);
    let (_, account) = world
        .api("GET", "/api/account", Some(&again.token), None)
        .await;
    assert!(account["held_until"].is_i64(), "{account}");
    world.end().await;
}

#[tokio::test]
async fn an_outside_account_takes_no_account_over_and_opens_none_uninvited() {
    let mut world = World::new().await;
    let luca = world.newcomer("Luca").await;
    // An address the provider did not check proves nothing.
    let mut persona = Persona::new("p1", "luca@example.com", "Somebody");
    persona.verified = false;
    world.provider.is(persona);
    let code = journey(&world, "a").await.unwrap();
    let (status, said) = enter(&world, &code, "a").await;
    assert_eq!(
        (status, &said["error"]),
        (403, &json!("outside_unverified"))
    );
    // One that has no invitation opens nothing.
    world
        .provider
        .is(Persona::new("x1", "nobody@example.com", "Nobody"));
    let code = journey(&world, "b").await.unwrap();
    let (status, said) = enter(&world, &code, "b").await;
    assert_eq!((status, &said["error"]), (403, &json!("not_invited")));
    // A changed mailbox: the provider now answers for an address that has an account. It is the mailbox of that
    // account, and no more: the device waits, is said, and the outside account is joined to nothing.
    world
        .provider
        .is(Persona::new("x9", "LUCA@example.com", "Luca"));
    let code = journey(&world, "c").await.unwrap();
    let (status, said) = enter(&world, &code, "c").await;
    let other = signed_in(status, &said);
    assert_eq!(other.account, luca.account);
    let (_, account) = world
        .api("GET", "/api/account", Some(&other.token), None)
        .await;
    assert!(account["held_until"].is_i64(), "{account}");
    assert_eq!(joined_identities(&world).await, 0);
    world
        .mail
        .with(
            "luca@example.com",
            &["got into your account with your mail"],
        )
        .await;

    // The answer has to be the one that was asked for.
    *world.provider.nonce.lock().unwrap() = Some("somebody else's".into());
    assert_eq!(journey(&world, "d").await, Err("outside_refused".into()));
    *world.provider.nonce.lock().unwrap() = None;
    // A return that no app started.
    let (status, headers, _) = world
        .request("GET", "/outside/back?code=x&state=y", &[], None)
        .await;
    assert_eq!(status, 303);
    assert_eq!(
        headers["location"],
        "com.letsrebase.vera://signin?error=again"
    );
    world.end().await;
}

/// Begins a journey without following it: where it goes, and the cookie that names it.
async fn begin(world: &World, http: &reqwest::Client, verifier: &str) -> (String, String) {
    let answer = http.get(start(world, verifier)).send().await.unwrap();
    let there = answer.headers()["location"].to_str().unwrap().to_string();
    let cookie = answer.headers()["set-cookie"].to_str().unwrap();
    (there, cookie.split(';').next().unwrap().into())
}

#[tokio::test]
async fn each_journey_comes_back_with_its_own_state_and_no_other() {
    let world = World::new().await;
    world
        .provider
        .is(Persona::new("p1", "paolo@example.com", "Paolo"));
    let http = reqwest::ClientBuilder::new()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let origin = world.origin.clone();
    let back = async |there: &str| {
        let answer = http.get(there).send().await.unwrap();
        let back = answer.headers()["location"].to_str().unwrap();
        back.strip_prefix(&origin).unwrap().to_string()
    };
    let end = async |path: &str, cookie: &str| {
        let (_, headers, _) = world
            .request("GET", path, &[("cookie", cookie)], None)
            .await;
        headers["location"].to_str().unwrap().to_string()
    };
    let (first, one) = begin(&world, &http, "first").await;
    let (second, two) = begin(&world, &http, "second").await;
    let cookies = format!("{one}; {two}");
    // Another state is no journey of this browser: nothing waits for it.
    let changed = back(&first).await;
    let changed = format!("{}&state=another", changed.split("&state=").next().unwrap());
    assert!(end(&changed, &cookies).await.ends_with("?error=again"));
    // Both finish, the later one first.
    for there in [second, first] {
        let link = end(&back(&there).await, &cookies).await;
        assert!(link.contains("?outside="), "{link}");
    }
    world.end().await;
}

#[tokio::test]
async fn a_provider_that_falls_silent_is_not_asked_by_every_request() {
    let world = World::new().await;
    world.provider.down.store(true, Ordering::Relaxed);
    for _ in 0..3 {
        assert_eq!(journey(&world, "x").await, Err("fault".into()));
    }
    assert_eq!(world.provider.asked.load(Ordering::Relaxed), 1);
    world.end().await;
}

#[tokio::test]
async fn a_provider_that_changes_its_keys_is_understood_at_once() {
    let world = World::new().await;
    world
        .provider
        .is(Persona::new("p1", "paolo@example.com", "Paolo"));
    journey(&world, "one").await.unwrap();
    world.provider.change_keys();
    let code = journey(&world, "two").await.unwrap();
    // Read and believed: what is left is that nobody invited them.
    assert_eq!(enter(&world, &code, "two").await.0, 403);
    world.end().await;
}
