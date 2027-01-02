//! The fingerprint: a passkey kept by a device of the person, saved only by the device that asked for its page, and
//! taken away from the app. Signing in with it is not the mailbox: nothing waits.

use crate::world::{World, challenge, of_link};
use serde_json::{Value, json};

async fn passkeys(world: &World, token: &str) -> Vec<Value> {
    let (status, list) = world.api("GET", "/api/passkeys", Some(token), None).await;
    assert_eq!(status, 200);
    list.as_array().unwrap().clone()
}

#[tokio::test]
async fn a_fingerprint_page_somebody_else_made_gives_them_nothing() {
    let mut world = World::new().await;
    let attacker = world.newcomer("Paolo").await;
    let victim = world.newcomer("Sara").await;
    // The attacker makes a page of their own account and sends it to Sara, whose browser keeps a passkey for it.
    let (status, page) = world
        .api("POST", "/api/finger", Some(&attacker.token), None)
        .await;
    assert_eq!(status, 200);
    let hers = world.browser.person().await;
    world
        .browser
        .visit(&hers, page["url"].as_str().unwrap())
        .await;
    let link = world.browser.done(&hers).await;
    // What came of it goes to her app, which cannot keep it: it is not hers.
    let body = json!({ "code": of_link(&link, "code") });
    let (status, _) = world
        .api("POST", "/api/finger/save", Some(&victim.token), Some(body))
        .await;
    assert_eq!(status, 410);
    assert!(passkeys(&world, &attacker.token).await.is_empty());
    assert!(passkeys(&world, &victim.token).await.is_empty());
    world.end().await;
}

#[tokio::test]
async fn a_person_keeps_a_fingerprint_signs_in_with_it_and_takes_it_away() {
    let mut world = World::new().await;
    let me = world.newcomer("Luca").await;
    let tab = world.browser.person().await;
    world.finger(&me.token, &tab).await;
    world
        .mail
        .with("luca@example.com", &["A new fingerprint can get into"])
        .await;
    assert_eq!(passkeys(&world, &me.token).await.len(), 1);

    let again = world.sign_in(&tab, "Di nuovo", "desktop").await;
    assert_eq!(again.account, me.account);
    let (_, account) = world
        .api("GET", "/api/account", Some(&again.token), None)
        .await;
    assert_eq!(account["held_until"], Value::Null, "{account}");

    let kept = passkeys(&world, &me.token).await;
    assert!(kept[0]["used_at"].is_i64(), "{kept:?}");
    let id = kept[0]["id"].as_str().unwrap();
    let path = format!("/api/passkeys/{id}");
    let (status, _) = world.api("DELETE", &path, Some(&me.token), None).await;
    assert_eq!(status, 204);
    world
        .mail
        .with(
            "luca@example.com",
            &["A fingerprint was removed", "If this was not you"],
        )
        .await;
    assert!(passkeys(&world, &me.token).await.is_empty());
    // The browser still offers it, and it opens nothing.
    let page = format!("/signin?challenge={}", challenge("x"));
    world.visit(&tab, &page).await;
    let said = world.browser.problem(&tab).await;
    assert!(said.contains("No account of Vera uses"), "{said}");
    world.end().await;
}
