//! The ways of signing in to an account: changed only after its person signs in on the same page with one they have,
//! whoever made the page and whoever holds it.

use crate::{
    browser::Tab,
    world::{SignedIn, World},
};
use serde_json::json;

/// A passkey added on a confirmed page, to an authenticator that does not have one.
async fn add_passkey(world: &mut World, tab: &mut Tab, url: &str) {
    world.confirmed(tab, url).await;
    world.browser.replace_authenticator(tab).await;
    world.browser.press(tab, "create").await;
    assert_eq!(
        world.browser.done(tab).await,
        "com.letsrebase.vera://account"
    );
}

async fn passkeys(world: &World, me: &SignedIn) -> u64 {
    let (_, account) = world
        .api("GET", "/api/account", Some(&me.token), None)
        .await;
    account["passkeys"].as_u64().unwrap()
}

#[tokio::test]
async fn a_page_somebody_else_made_adds_nothing_and_says_nothing_of_them() {
    let mut world = World::new().await;
    let attacker = world.newcomer("Paolo").await;
    let theirs = world.sign_in(&attacker, "Suo", "desktop").await;
    let victim = world.newcomer("Sara").await;
    let hers = world.sign_in(&victim, "Portatile", "desktop").await;

    // The attacker makes a page of their own account and sends it to Sara.
    let url = world.page(&theirs.token).await;
    world.browser.visit(&victim, &url).await;
    let said = world.browser.text(&victim).await;
    assert!(said.contains("Confirm it is you"), "{said}");
    assert!(
        !said.contains("paolo@example.com") && !said.contains("Add a passkey"),
        "{said}"
    );
    // Her passkey is not one of that account, so the page stays shut.
    world.browser.press(&victim, "prove").await;
    let problem = world.browser.problem(&victim).await;
    assert!(
        problem.contains("not of the account of this page"),
        "{problem}"
    );
    assert_eq!(passkeys(&world, &theirs).await, 1);
    assert_eq!(passkeys(&world, &hers).await, 1);
    world.end().await;
}

#[tokio::test]
async fn whoever_holds_a_device_for_a_minute_can_make_a_page_and_change_nothing_on_it() {
    let mut world = World::new().await;
    let desk = world.newcomer("Luca").await;
    let me = world.sign_in(&desk, "Portatile", "desktop").await;
    // The token of the device, in somebody else's browser.
    let url = world.page(&me.token).await;
    let token = url.rsplit('=').next().unwrap().to_string();
    let thief = world.browser.person().await;
    world.browser.visit(&thief, &url).await;
    let origin = world.origin.clone();
    let from_the_page = [("origin", origin.as_str())];
    for (path, body) in [
        ("/passkey/create", json!({ "page": token })),
        ("/outside/start", json!({ "page": token })),
        (
            "/account/remove",
            json!({ "page": token, "passkey": "AAAA" }),
        ),
    ] {
        let (status, _, said) = world
            .request("POST", path, &from_the_page, Some(body))
            .await;
        assert_eq!(
            (status, said.as_str()),
            (401, r#"{"error":"not_proven"}"#),
            "{path}"
        );
    }
    world.browser.press(&thief, "prove").await;
    assert!(world.browser.problem(&thief).await.contains("was not used"));
    assert_eq!(world.browser.passkeys(&thief).await, 0);
    world.end().await;
}

#[tokio::test]
async fn a_person_adds_and_removes_passkeys_and_never_the_last_one() {
    let mut world = World::new().await;
    let mut desk = world.newcomer("Luca").await;
    let me = world.sign_in(&desk, "Portatile", "desktop").await;
    let url = world.page(&me.token).await;
    world.confirmed(&desk, &url).await;
    let said = world.browser.text(&desk).await;
    assert!(
        said.contains("luca@example.com") && !said.contains("Remove"),
        "{said}"
    );

    // A proof is for one change: the next asks again.
    let url = world.page(&me.token).await;
    add_passkey(&mut world, &mut desk, &url).await;
    world
        .mail
        .with("luca@example.com", &["A new passkey can sign in"])
        .await;
    assert_eq!(passkeys(&world, &me).await, 2);
    world.browser.visit(&desk, &url).await;
    assert!(
        world
            .browser
            .text(&desk)
            .await
            .contains("Confirm it is you")
    );
    // The new one signs in, and proves.
    world.confirmed(&desk, &url).await;

    // Removed: the older one, with the newer proving.
    let rows = world
        .browser
        .run(
            &desk,
            "return document.querySelectorAll('.ways li').length;",
        )
        .await;
    assert_eq!(rows, json!(2));
    world.browser.press(&desk, "remove").await;
    assert_eq!(
        world.browser.done(&desk).await,
        "com.letsrebase.vera://account"
    );
    world
        .mail
        .with(
            "luca@example.com",
            &["A passkey was removed", "If this was not you"],
        )
        .await;
    assert_eq!(passkeys(&world, &me).await, 1);
    world.end().await;
}
