//! Signing in with an outside account: it opens a new account only with an invitation, and never takes one over.

use crate::{
    browser::Tab,
    provider::Persona,
    world::{World, challenge, of_link},
};

/// Opens the page, presses the outside button and waits for the end: the link back to the app, or what went wrong.
async fn outside(world: &mut World, tab: &Tab, path: &str) -> Result<String, String> {
    world.visit(tab, path).await;
    world.browser.press(tab, "outside").await;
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

    // Joined from inside, on a page a signed-in device asked for.
    let page = async |world: &World, token: &str| {
        let (_, page) = world.api("POST", "/api/pages", Some(token), None).await;
        page["url"].as_str().unwrap().to_string()
    };
    world.provider.is(persona);
    let url = page(&world, &me.token).await;
    refused(
        outside(&mut world, &luca, &url).await,
        "already joined to another account",
    );
    world
        .provider
        .is(Persona::new("l1", "luca.altro@example.com", "Luca"));
    let url = page(&world, &me.token).await;
    assert_eq!(
        outside(&mut world, &luca, &url).await.unwrap(),
        "com.letsrebase.vera://account"
    );
    world.visit(&luca, &url).await;
    assert!(world.browser.text(&luca).await.contains("no longer valid"));
    let link = outside(&mut world, &paolo, &path).await.unwrap();
    let back = world
        .exchange(of_link(&link, "code"), verifier, "Altro", "desktop")
        .await
        .ok()
        .unwrap();
    assert_eq!(back.account, me.account);
    // Once joined, the page offers no second one.
    let url = page(&world, &me.token).await;
    world.visit(&luca, &url).await;
    assert!(!world.browser.text(&luca).await.contains("Google"));
    world.end().await;
}
