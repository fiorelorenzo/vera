//! Coming back after losing every way in: with a code, and by mail with its wait, as a person does it in a browser.

use crate::{
    browser::Tab,
    world::{World, challenge, of_link},
};
use serde_json::{Value, json};
use sqlx::{ConnectOptions, PgConnection};

async fn fill(world: &mut World, tab: &Tab, id: &str, value: &str) {
    let body = format!("document.getElementById('{id}').value = {};", json!(value));
    world.browser.run(tab, &body).await;
}

async fn account(world: &World, token: &str) -> Value {
    let (status, account) = world.api("GET", "/api/account", Some(token), None).await;
    assert_eq!(status, 200);
    account
}

/// Once the warning is recorded as sent, which is a moment after it arrives, makes its day be over.
async fn day_over(db: &mut PgConnection) {
    let update = "update way_back set ready_at = now() where ready_at is not null";
    for _ in 0..100 {
        let warned = sqlx::query(update).execute(&mut *db).await.unwrap();
        if warned.rows_affected() == 1 {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    panic!("the warning never left");
}

/// The codes made on the page of the account, as the person reads them.
async fn make_codes(world: &mut World, tab: &Tab, token: &str) -> Vec<String> {
    let url = world.page(token).await;
    world.confirmed(tab, &url).await;
    world.browser.press(tab, "codes").await;
    world
        .browser
        .until(tab, "document.querySelectorAll('#codes li').length === 8")
        .await;
    let codes = world
        .browser
        .run(
            tab,
            "return [...document.querySelectorAll('#codes li')].map((li) => li.textContent);",
        )
        .await;
    serde_json::from_value(codes).unwrap()
}

#[tokio::test]
async fn a_code_lets_back_in_whoever_lost_their_passkey_once() {
    let mut world = World::new().await;
    let desk = world.newcomer("Luca").await;
    let me = world.sign_in(&desk, "Portatile", "desktop").await;
    assert_eq!(account(&world, &me.token).await["codes_left"], Value::Null);
    // What a person does who cannot wait the days the guard lasts is said with the guard.
    let url = world.page(&me.token).await;
    world.confirmed(&desk, &url).await;
    let said = world.browser.text(&desk).await;
    let now = "To remove them all now, use another code and tick the box.";
    assert!(said.contains(now), "{said}");
    let codes = make_codes(&mut world, &desk, &me.token).await;
    assert_eq!(account(&world, &me.token).await["codes_left"], 8);

    // Another browser, with no passkey.
    let tab = world.browser.person().await;
    let verifier = "the-secret-of-another-app";
    let sign_in = format!("/way-back?challenge={}", challenge(verifier));
    world.visit(&tab, &sign_in).await;
    fill(&mut world, &tab, "email", "luca@example.com").await;
    fill(&mut world, &tab, "code", "AAAA-AAAA-AAAA").await;
    world.browser.press(&tab, "use-code").await;
    let problem = world.browser.problem(&tab).await;
    assert!(problem.contains("Wrong mail or code"), "{problem}");

    fill(&mut world, &tab, "code", &codes[0]).await;
    world.browser.press(&tab, "use-code").await;
    world
        .browser
        .until(&tab, "document.querySelector('button[data-do=\"back\"]')")
        .await;
    world.browser.press(&tab, "back").await;
    let link = world.browser.done(&tab).await;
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
        (json!(7), json!(2))
    );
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

#[tokio::test]
async fn by_mail_the_link_comes_after_the_wait_and_leaves_nothing_signed_in() {
    let mut world = World::new().await;
    let desk = world.newcomer("Sara").await;
    let me = world.sign_in(&desk, "Portatile", "desktop").await;
    let (_, asked) = world
        .api("POST", "/api/join", None, Some(json!({ "name": "studio" })))
        .await;
    world.let_in(&me.token, &asked["code"]).await;
    let secret = json!({ "secret": asked["secret"] });
    let (status, _) = world
        .api("POST", "/api/join/session", None, Some(secret))
        .await;
    assert_eq!(status, 200);

    let tab = world.browser.person().await;
    for email in ["nobody@example.com", "sara@example.com"] {
        world.visit(&tab, "/way-back").await;
        fill(&mut world, &tab, "email", email).await;
        world.browser.press(&tab, "ask-mail").await;
        world
            .browser
            .until(&tab, "!document.getElementById('asked').hidden")
            .await;
    }
    world
        .mail
        .with("sara@example.com", &["/way-back/stop?t="])
        .await;
    assert!(world.mail.of("nobody@example.com").is_empty());
    let waiting = account(&world, &me.token).await["asked_back"].clone();
    assert!(waiting["ready_at"].is_i64(), "{waiting}");

    let mut db = world.t.place.connect().await.unwrap();
    day_over(&mut db).await;
    let link = world
        .mail
        .with("sara@example.com", &["/way-back/new?t="])
        .await
        .link_to("/way-back/new?t=");
    world.visit(&tab, &link).await;
    world.browser.press(&tab, "back").await;
    assert_eq!(
        world.browser.done(&tab).await,
        "com.letsrebase.vera://signin"
    );
    world
        .mail
        .with("sara@example.com", &["got back into your account by mail"])
        .await;
    let (status, _) = world
        .api("GET", "/api/account", Some(&me.token), None)
        .await;
    assert_eq!(status, 401);
    let computers: i64 = sqlx::query_scalar("select count(*) from computer")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(computers, 0);

    let back = world.sign_in(&tab, "Nuovo", "desktop").await;
    let now = account(&world, &back.token).await;
    // Signing in with the passkey just made does not open what was closed.
    assert!(now["held_until"].is_i64(), "{now}");
    // Nor does the link work twice.
    world.visit(&tab, &link).await;
    let said = world.browser.text(&tab).await;
    assert!(said.contains("no longer valid"), "{said}");
    // Her old passkey is her, and opens it.
    let challenge = challenge("the-secret-of-her-app-which-is-long-enough");
    world
        .visit(&desk, &format!("/signin?challenge={challenge}"))
        .await;
    world.browser.press(&desk, "enter").await;
    world
        .browser
        .until(&desk, "!document.getElementById('released').hidden")
        .await;
    let (status, _) = world
        .api("GET", "/api/account", Some(&back.token), None)
        .await;
    assert_eq!(status, 401);
    world.end().await;
}

#[tokio::test]
async fn a_request_is_stopped_from_the_mail_or_from_a_device() {
    let mut world = World::new().await;
    let desk = world.newcomer("Luca").await;
    let me = world.sign_in(&desk, "Portatile", "desktop").await;
    let origin = world.origin.clone();
    let from_the_page = [("origin", origin.as_str())];
    let ask = json!({ "email": "luca@example.com" });
    let (status, _, _) = world
        .request("POST", "/way-back/mail", &from_the_page, Some(ask.clone()))
        .await;
    assert_eq!(status, 202);
    let stop = world
        .mail
        .with("luca@example.com", &["/way-back/stop?t="])
        .await
        .link_to("/way-back/stop?t=");

    // Opening the link stops nothing: a program that reads mails may.
    let tab = world.browser.person().await;
    world.visit(&tab, &stop).await;
    assert!(account(&world, &me.token).await["asked_back"].is_object());
    world.browser.press(&tab, "stop").await;
    world
        .browser
        .until(&tab, "!document.getElementById('stopped').hidden")
        .await;
    assert_eq!(account(&world, &me.token).await["asked_back"], Value::Null);
    world.mail.with("luca@example.com", &["was stopped"]).await;

    // Nothing waits any more, so the device has nothing to stop.
    let (status, _) = world
        .api("DELETE", "/api/way-back", Some(&me.token), None)
        .await;
    assert_eq!(status, 404);
    let (status, _) = world.api("DELETE", "/api/way-back", None, None).await;
    assert_eq!(status, 401);
    world.end().await;
}

/// The whole story: somebody reads the person's mail, waits the day, comes in, signs a device in, lets a computer of
/// theirs in and adds to the account. The person signs in with the passkey they always had, and all of it is gone.
#[tokio::test]
async fn a_thief_of_the_mail_loses_everything_when_the_person_returns() {
    let mut world = World::new().await;
    let desk = world.newcomer("Sara").await;
    world.sign_in(&desk, "Portatile", "desktop").await;

    let thief = world.browser.person().await;
    world.visit(&thief, "/way-back").await;
    fill(&mut world, &thief, "email", "sara@example.com").await;
    world.browser.press(&thief, "ask-mail").await;
    world
        .mail
        .with("sara@example.com", &["/way-back/stop?t="])
        .await;
    let mut db = world.t.place.connect().await.unwrap();
    day_over(&mut db).await;
    let link = world
        .mail
        .with("sara@example.com", &["/way-back/new?t="])
        .await
        .link_to("/way-back/new?t=");
    world.visit(&thief, &link).await;
    world.browser.press(&thief, "back").await;
    world.browser.done(&thief).await;
    let theirs = world.sign_in(&thief, "Di chissà chi", "desktop").await;
    let (_, asked) = world
        .api(
            "POST",
            "/api/join",
            None,
            Some(json!({ "name": "lontano" })),
        )
        .await;
    world.let_in(&theirs.token, &asked["code"]).await;
    let secret = json!({ "secret": asked["secret"] });
    let (status, _) = world
        .api("POST", "/api/join/session", None, Some(secret))
        .await;
    assert_eq!(status, 200);

    // She signs in with what she had. The page says what went.
    let verifier = "the-secret-of-her-app-which-is-long-enough";
    world
        .visit(&desk, &format!("/signin?challenge={}", challenge(verifier)))
        .await;
    world.browser.press(&desk, "enter").await;
    world
        .browser
        .until(&desk, "!document.getElementById('released').hidden")
        .await;
    let said = world.browser.text(&desk).await;
    for line in ["Di chissà chi", "lontano", "Passkeys removed: 1"] {
        assert!(said.contains(line), "{line}: {said}");
    }
    world
        .mail
        .with("sara@example.com", &["has been removed", "lontano"])
        .await;
    let (status, _) = world
        .api("GET", "/api/account", Some(&theirs.token), None)
        .await;
    assert_eq!(status, 401);
    let computers: i64 = sqlx::query_scalar("select count(*) from computer")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(computers, 0);
    // The thief's passkey signs in nowhere.
    world
        .visit(
            &thief,
            &format!("/signin?challenge={}", challenge(verifier)),
        )
        .await;
    world.browser.press(&thief, "enter").await;
    let problem = world.browser.problem(&thief).await;
    assert!(
        problem.contains("No account of Vera uses this passkey"),
        "{problem}"
    );
    world.end().await;
}
