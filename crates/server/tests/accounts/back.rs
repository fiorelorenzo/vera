//! Coming back with no mailbox left: recovery codes made in the app, and typed on the page in a browser.

use crate::{
    browser::Tab,
    world::{World, challenge, of_link},
};
use serde_json::{Value, json};

async fn fill(world: &mut World, tab: &Tab, id: &str, value: &str) {
    let body = format!("document.getElementById('{id}').value = {};", json!(value));
    world.browser.run(tab, &body).await;
}

async fn account(world: &World, token: &str) -> Value {
    let (status, account) = world.api("GET", "/api/account", Some(token), None).await;
    assert_eq!(status, 200);
    account
}

/// The codes made in the app, once the numbers prove that the person is there.
async fn make_codes(world: &World, token: &str, email: &str) -> Vec<String> {
    let (status, said) = world
        .api("POST", "/api/codes/numbers", Some(token), None)
        .await;
    assert_eq!(status, 202, "{said}");
    let mail = world.mail.with(email, &["code to get into Vera"]).await;
    let right = mail.numbers();
    let wrong = if right == "000000" {
        "000001"
    } else {
        "000000"
    };
    let body = json!({ "code": wrong });
    let (status, said) = world
        .api("POST", "/api/codes", Some(token), Some(body))
        .await;
    assert_eq!((status, &said["error"]), (401, &json!("wrong_numbers")));
    let body = json!({ "code": right });
    let (status, said) = world
        .api("POST", "/api/codes", Some(token), Some(body))
        .await;
    assert_eq!(status, 200, "{said}");
    serde_json::from_value(said["codes"].clone()).unwrap()
}

/// On the page of the way back: the mail, a code, and with `only` the box that removes everything else.
async fn come_back(world: &mut World, tab: &Tab, code: &str, verifier: &str, only: bool) -> String {
    let page = format!("/way-back?challenge={}", challenge(verifier));
    world.visit(tab, &page).await;
    fill(world, tab, "email", "luca@example.com").await;
    fill(world, tab, "code", code).await;
    world.browser.press(tab, "use-code").await;
    world
        .browser
        .until(tab, "document.querySelector('button[data-do=\"back\"]')")
        .await;
    if only {
        world
            .browser
            .run(tab, "document.getElementById('only').checked = true;")
            .await;
    }
    world.browser.press(tab, "back").await;
    world.browser.done(tab).await
}

#[tokio::test]
async fn a_code_lets_back_in_whoever_lost_their_mailbox_once() {
    let mut world = World::new().await;
    let me = world.newcomer("Luca").await;
    assert_eq!(account(&world, &me.token).await["codes_left"], Value::Null);
    let codes = make_codes(&world, &me.token, "luca@example.com").await;
    assert_eq!(account(&world, &me.token).await["codes_left"], 8);
    world
        .mail
        .with("luca@example.com", &["New recovery codes were made"])
        .await;

    // Another browser, with no passkey.
    let tab = world.browser.person().await;
    let verifier = "the-secret-of-another-app";
    world.visit(&tab, "/way-back").await;
    fill(&mut world, &tab, "email", "luca@example.com").await;
    fill(&mut world, &tab, "code", "AAAA-AAAA-AAAA").await;
    world.browser.press(&tab, "use-code").await;
    let problem = world.browser.problem(&tab).await;
    assert!(problem.contains("Wrong mail or code"), "{problem}");

    let link = come_back(&mut world, &tab, &codes[0], verifier, false).await;
    let back = world
        .exchange(of_link(&link, "code"), verifier, "Nuovo", "desktop")
        .await
        .unwrap_or_else(|status| panic!("{status}"));
    assert_eq!(back.account, me.account);
    world
        .mail
        .with("luca@example.com", &["recovery code was used"])
        .await;
    let now = account(&world, &me.token).await;
    assert_eq!(
        (now["codes_left"].clone(), now["passkeys"].clone()),
        (json!(7), json!(1))
    );
    // A code is not the mailbox: nothing waits.
    let now = account(&world, &back.token).await;
    assert_eq!(now["held_until"], Value::Null);

    let again = world.browser.person().await;
    world.visit(&again, "/way-back").await;
    fill(&mut world, &again, "email", "luca@example.com").await;
    fill(&mut world, &again, "code", &codes[0]).await;
    world.browser.press(&again, "use-code").await;
    let problem = world.browser.problem(&again).await;
    assert!(problem.contains("Wrong mail or code"), "{problem}");
    world.end().await;
}

/// Somebody reads the person's mail and gets a device in. It waits, and the person throws it out with everything else.
#[tokio::test]
async fn whoever_reads_the_mail_waits_and_a_code_throws_them_out() {
    let mut world = World::new().await;
    let me = world.newcomer("Luca").await;
    let codes = make_codes(&world, &me.token, "luca@example.com").await;
    let thief = world
        .get_in("luca@example.com", "Di chissà chi", "desktop", json!({}))
        .await;
    assert!(account(&world, &thief.token).await["held_until"].is_i64());
    let (status, _) = world
        .api("POST", "/api/codes/numbers", Some(&thief.token), None)
        .await;
    assert_eq!(status, 403);

    let tab = world.browser.person().await;
    let verifier = "the-secret-of-her-app-which-is-long-enough";
    let link = come_back(&mut world, &tab, &codes[0], verifier, true).await;
    let back = world
        .exchange(of_link(&link, "code"), verifier, "Mio", "desktop")
        .await
        .ok()
        .unwrap();
    assert_eq!(back.account, me.account);
    for gone in [&thief.token, &me.token] {
        let (status, _) = world.api("GET", "/api/account", Some(gone), None).await;
        assert_eq!(status, 401);
    }
    world
        .mail
        .with(
            "luca@example.com",
            &["removed every other way", "Di chissà chi"],
        )
        .await;
    world.end().await;
}
