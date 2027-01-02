//! Signing in with an outside account: it opens a new account only with an invitation, and never takes one over.

use crate::{
    browser::Tab,
    provider::Persona,
    world::{World, challenge, of_link},
};
use openidconnect::reqwest;
use serde_json::json;
use std::sync::atomic::Ordering;

/// Opens the page, presses the outside button and waits for the end: the link back to the app, or what went wrong.
async fn outside(world: &mut World, tab: &Tab, path: &str) -> Result<String, String> {
    world.visit(tab, path).await;
    world.browser.press(tab, "outside").await;
    came_back(world, tab).await
}

async fn came_back(world: &mut World, tab: &Tab) -> Result<String, String> {
    world
        .browser
        .until(
            tab,
            "location.pathname === '/outside/back' && document.readyState === 'complete'",
        )
        .await;
    let link = world
        .browser
        .run(
            tab,
            "return document.querySelector('main[data-go]')?.dataset.go ?? null;",
        )
        .await;
    match link.as_str() {
        Some(link) => Ok(link.to_string()),
        None => Err(world.browser.text(tab).await),
    }
}

fn refused(result: Result<String, String>, because: &str) {
    let said = result.expect_err("it was accepted");
    assert!(said.contains(because), "{because}: {said}");
}

async fn joined_identities(world: &World) -> i64 {
    use sqlx::ConnectOptions;
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query_scalar("select count(*) from identity")
        .fetch_one(&mut db)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_outside_account_opens_an_invited_account_and_never_takes_one_over() {
    let mut world = World::new().await;
    let luca = world.newcomer("Luca").await;
    let me = world.sign_in(&luca, "Portatile", "desktop").await;
    let paolo = world.browser.person().await;
    let invite = world.invitation("paolo@example.com").await;
    let invite = invite.strip_prefix(&world.origin).unwrap().to_string();

    // An address nobody checked, another address, and a token made for another sign-in.
    let mut persona = Persona::new("p1", "paolo@example.com", "Paolo Greco");
    persona.verified = false;
    world.provider.is(persona.clone());
    refused(
        outside(&mut world, &paolo, &invite).await,
        "has not verified",
    );
    world
        .provider
        .is(Persona::new("p1", "evil@example.net", "Evil"));
    refused(
        outside(&mut world, &paolo, &invite).await,
        "another address",
    );
    persona.verified = true;
    world.provider.is(persona.clone());
    *world.provider.nonce.lock().unwrap() = Some("somebody else's".into());
    refused(
        outside(&mut world, &paolo, &invite).await,
        "did not confirm",
    );
    *world.provider.nonce.lock().unwrap() = None;
    // A return that no page of ours started.
    world.visit(&paolo, "/outside/back?code=x&state=y").await;
    assert!(world.browser.text(&paolo).await.contains("open too long"));
    assert_eq!(joined_identities(&world).await, 0);

    // The invited address, verified: the account opens, and the outside account enters it from then on.
    assert_eq!(
        outside(&mut world, &paolo, &invite).await.unwrap(),
        "com.letsrebase.vera://signin"
    );
    let verifier = "kept by the app";
    let path = format!("/signin?challenge={}", challenge(verifier));
    let link = outside(&mut world, &paolo, &path).await.unwrap();
    let phone = world
        .exchange(of_link(&link, "code"), verifier, "Telefono", "phone")
        .await
        .ok()
        .unwrap();
    assert_ne!(phone.account, me.account);
    let (_, account) = world
        .api("GET", "/api/account", Some(&phone.token), None)
        .await;
    assert_eq!(account["name"], "Paolo Greco");
    assert_eq!(account["outside"]["joined"], true);

    // Unknown, it opens nothing: not even the account whose address it carries.
    world
        .provider
        .is(Persona::new("x9", "LUCA@example.com", "Luca"));
    refused(
        outside(&mut world, &paolo, &path).await,
        "No account is joined",
    );
    // Nor with an invitation to that address: that account is entered with its passkey.
    let again = world.invitation("Luca@Example.com").await;
    let again = again.strip_prefix(&world.origin).unwrap().to_string();
    world.visit(&paolo, &again).await;
    assert!(
        world
            .browser
            .text(&paolo)
            .await
            .contains("already has an account")
    );
    let said = world
        .browser
        .run(
            &paolo,
            &format!(
                "const r = await fetch('/outside/start', {{ method: 'POST', headers: {{ 'content-type': \
                 'application/json' }}, body: JSON.stringify({{ invite: '{}' }}) }}); return (await r.json()).go;",
                again.rsplit('/').next().unwrap()
            ),
        )
        .await;
    world.visit(&paolo, said.as_str().unwrap()).await;
    assert!(
        world
            .browser
            .text(&paolo)
            .await
            .contains("already has an account")
    );
    assert_eq!(joined_identities(&world).await, 1);

    // Joined from inside, on a page of a signed-in device, once its person proved to be there with their passkey.
    world.provider.is(persona);
    let url = world.page(&me.token).await;
    world.confirmed(&luca, &url).await;
    refused(
        joined(&mut world, &luca).await,
        "already joined to another account",
    );
    world
        .provider
        .is(Persona::new("l1", "luca.altro@example.com", "Luca"));
    let url = world.page(&me.token).await;
    world.confirmed(&luca, &url).await;
    assert_eq!(
        joined(&mut world, &luca).await.unwrap(),
        "com.letsrebase.vera://account"
    );
    world
        .mail
        .with("luca@example.com", &["Sign-in with Google was joined"])
        .await;
    let link = outside(&mut world, &paolo, &path).await.unwrap();
    let back = world
        .exchange(of_link(&link, "code"), verifier, "Altro", "desktop")
        .await
        .ok()
        .unwrap();
    assert_eq!(back.account, me.account);

    // Once joined, there is no second one to add.
    let url = world.page(&me.token).await;
    world.confirmed(&luca, &url).await;
    let said = world.browser.text(&luca).await;
    assert!(
        !said.contains("Join Google") && said.contains("Google"),
        "{said}"
    );

    // His account has a passkey, so what the provider says is no proof for it: not offered, and refused.
    let url = world.page(&me.token).await;
    world.visit(&luca, &url).await;
    assert!(!world.browser.text(&luca).await.contains("Google"));
    refused(forced(&mut world, &luca, &url).await, "has a passkey");

    // Paolo has only Google: there it is the one proof, for his own page and no other.
    let theirs = world.page(&phone.token).await;
    world.visit(&luca, &theirs).await;
    world.browser.press(&luca, "prove-outside").await;
    refused(
        came_back(&mut world, &luca).await,
        "not of the account of this page",
    );
    world
        .provider
        .is(Persona::new("p1", "paolo@example.com", "Paolo Greco"));
    world.visit(&paolo, &theirs).await;
    world.browser.press(&paolo, "prove-outside").await;
    world
        .browser
        .until(
            &paolo,
            "document.querySelector('button[data-do=\"create\"]')",
        )
        .await;
    let said = world.browser.text(&paolo).await;
    assert!(!said.contains("Remove"), "{said}");
    world.browser.press(&paolo, "create").await;
    world.browser.done(&paolo).await;
    world
        .mail
        .with(
            "paolo@example.com",
            &["A new passkey", "Only the Google sign-in was needed"],
        )
        .await;
    // Now that he has one, the provider proves nothing for him either.
    let theirs = world.page(&phone.token).await;
    world.visit(&paolo, &theirs).await;
    assert!(!world.browser.text(&paolo).await.contains("Google"));
    refused(forced(&mut world, &paolo, &theirs).await, "has a passkey");
    world
        .provider
        .is(Persona::new("l1", "luca.altro@example.com", "Luca"));

    // Taken away, it opens nothing any more.
    let url = world.page(&me.token).await;
    world.confirmed(&luca, &url).await;
    let script = "document.querySelector('button[data-issuer]').click();";
    world.browser.run(&luca, script).await;
    world.browser.done(&luca).await;
    world
        .mail
        .with("luca@example.com", &["Sign-in with Google was removed"])
        .await;
    world
        .provider
        .is(Persona::new("l1", "luca.altro@example.com", "Luca"));
    refused(
        outside(&mut world, &paolo, &path).await,
        "No account is joined",
    );
    world.end().await;
}

/// What the button that is not shown would do: asks to prove with the provider, and goes where that leads.
async fn forced(world: &mut World, tab: &Tab, url: &str) -> Result<String, String> {
    let page = url.rsplit('=').next().unwrap();
    let script = format!(
        "const r = await fetch('/outside/start', {{ method: 'POST', headers: {{ 'content-type': \
         'application/json' }}, body: JSON.stringify({{ page: '{page}', prove: true }}) }}); \
         return (await r.json()).go;"
    );
    let go = world.browser.run(tab, &script).await;
    world.visit(tab, go.as_str().unwrap()).await;
    came_back(world, tab).await
}

/// Presses the button that joins the outside account on a confirmed page, and waits for the end.
async fn joined(world: &mut World, tab: &Tab) -> Result<String, String> {
    world.browser.press(tab, "outside").await;
    came_back(world, tab).await
}

#[tokio::test]
async fn the_return_from_the_provider_has_to_carry_the_state_that_was_sent() {
    let world = World::new().await;
    world
        .provider
        .is(Persona::new("p1", "paolo@example.com", "Paolo"));
    let invite = world.invitation("paolo@example.com").await;
    let token = invite.rsplit('/').next().unwrap();
    let origin = world.origin.clone();
    // The provider's answer is read without following it.
    let http = reqwest::ClientBuilder::new()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    // Another state is no journey of this browser: nothing waits for it.
    for (changed, expected) in [(true, 400), (false, 200)] {
        let body = json!({ "invite": token });
        let (status, headers, said) = world
            .request("POST", "/outside/start", &[("origin", &origin)], Some(body))
            .await;
        assert_eq!(status, 200, "{said}");
        let cookie = headers["set-cookie"].to_str().unwrap();
        let cookie = cookie.split(';').next().unwrap().to_string();
        let go: serde_json::Value = serde_json::from_str(&said).unwrap();
        let answer = http.get(go["go"].as_str().unwrap()).send().await.unwrap();
        let back = answer.headers()["location"].to_str().unwrap();
        let mut back = back.strip_prefix(&origin).unwrap().to_string();
        if changed {
            back = format!("{}&state=another", back.split("&state=").next().unwrap());
        }
        let (status, _, said) = world
            .request("GET", &back, &[("cookie", &cookie)], None)
            .await;
        assert_eq!(status, expected, "changed: {changed}: {said}");
    }
    world.end().await;
}

#[tokio::test]
async fn a_provider_that_falls_silent_is_not_asked_by_every_request() {
    let world = World::new().await;
    let invite = world.invitation("paolo@example.com").await;
    let token = invite.rsplit('/').next().unwrap();
    world.provider.down.store(true, Ordering::Relaxed);
    let origin = world.origin.clone();
    for _ in 0..3 {
        let body = json!({ "invite": token });
        let (status, _, _) = world
            .request("POST", "/outside/start", &[("origin", &origin)], Some(body))
            .await;
        assert_eq!(status, 500);
    }
    assert_eq!(world.provider.asked.load(Ordering::Relaxed), 1);
    world.end().await;
}

#[tokio::test]
async fn a_provider_that_changes_its_keys_is_understood_at_once() {
    let mut world = World::new().await;
    world
        .provider
        .is(Persona::new("p1", "paolo@example.com", "Paolo"));
    let paolo = world.browser.person().await;
    let invite = world.invitation("paolo@example.com").await;
    let invite = invite.strip_prefix(&world.origin).unwrap().to_string();
    outside(&mut world, &paolo, &invite).await.unwrap();
    world.provider.change_keys();
    let path = format!("/signin?challenge={}", challenge("kept by the app"));
    outside(&mut world, &paolo, &path).await.unwrap();
    world.end().await;
}
