//! Invitations in a browser and from the app, and everything that must not work: replays, links used, over or caught,
//! another site, too many tries.

use crate::{
    browser::Tab,
    world::{World, challenge, of_link},
};
use serde_json::{Value, json};
use sqlx::ConnectOptions;
use vera_protocol::{Role, SpaceKind};

/// A request of the page itself, with its cookie.
async fn post(world: &mut World, tab: &Tab, path: &str, body: &Value) -> (u64, Value) {
    let script = format!(
        "const r = await fetch({}, {{ method: 'POST', headers: {{ 'content-type': 'application/json' }}, \
         body: JSON.stringify({body}) }}); return [r.status, await r.json().catch(() => null)];",
        json!(path)
    );
    let said = world.browser.run(tab, &script).await;
    (said[0].as_u64().unwrap(), said[1].clone())
}

async fn database(world: &World, statement: &str) {
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(statement.to_string()))
        .execute(&mut db)
        .await
        .unwrap();
}

#[tokio::test]
async fn an_answer_an_invitation_and_a_code_work_once() {
    let mut world = World::new().await;
    let link = world.invitation("luca@example.com").await;
    let luca = world.browser.person().await;
    world.browser.look(&luca, "it-IT", false, 390).await;
    world.browser.visit(&luca, &link).await;
    let said = world.browser.text(&luca).await;
    assert!(
        said.contains("Ti hanno invitato in Vera") && said.contains("luca@example.com"),
        "{said}"
    );

    // Nobody without a name, and no passkey made in vain.
    world.browser.press(&luca, "create").await;
    assert!(world.browser.problem(&luca).await.contains("nome"));
    assert_eq!(world.browser.passkeys(&luca).await, 0);

    // The ceremony done by hand, to send its answer twice.
    let token = link.rsplit('/').next().unwrap();
    let body = json!({ "invite": token, "name": "Luca" });
    let script = format!(
        "const post = async (path, body) => {{ const r = await fetch(path, {{ method: 'POST', headers: \
         {{ 'content-type': 'application/json' }}, body: JSON.stringify(body) }}); return [r.status, await r.json()]; }}; \
         const [status, options] = await post('/passkey/create', {body}); \
         if (status !== 200 || options.publicKey.authenticatorSelection.residentKey !== 'required') return [status]; \
         const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey); \
         const answer = (await navigator.credentials.create({{ publicKey }})).toJSON(); \
         const done = {{ ceremony: options.ceremony, answer }}; \
         return [(await post('/passkey/create/done', done))[0], (await post('/passkey/create/done', done))[0]];"
    );
    assert_eq!(world.browser.run(&luca, &script).await, json!([200, 400]));

    // The link that made the account makes nothing more.
    world.browser.visit(&luca, &link).await;
    assert!(
        world
            .browser
            .text(&luca)
            .await
            .contains("Questo invito non è più valido")
    );
    assert_eq!(
        post(&mut world, &luca, "/passkey/create", &body).await.0,
        410
    );

    // A code goes to the app that asked and to no other, and once.
    let verifier = "the secret of the app that asked for it";
    world
        .visit(&luca, &format!("/signin?challenge={}", challenge(verifier)))
        .await;
    world.browser.press(&luca, "enter").await;
    let back = world.browser.done(&luca).await;
    let code = of_link(&back, "code");
    for wrong in ["", "another app's secret", &challenge(verifier)] {
        let caught = world.exchange(code, wrong, "Altro", "desktop").await;
        assert_eq!(caught.err(), Some(410), "{wrong}");
    }
    let me = world
        .exchange(code, verifier, "Portatile", "desktop")
        .await
        .ok()
        .unwrap();
    assert_eq!(
        world
            .exchange(code, verifier, "Portatile", "desktop")
            .await
            .err(),
        Some(410)
    );
    let device = crate::kit::Device::connect(&world.server, &me.token).await;
    assert_eq!(device.spaces[0].kind, SpaceKind::Personal);

    // Nor after five minutes.
    world
        .visit(&luca, &format!("/signin?challenge={}", challenge(verifier)))
        .await;
    world.browser.press(&luca, "enter").await;
    let back = world.browser.done(&luca).await;
    database(&world, "update flow set expires_at = now()").await;
    let late = world
        .exchange(of_link(&back, "code"), verifier, "Portatile", "desktop")
        .await;
    assert_eq!(late.err(), Some(410));
    world.end().await;
}

#[tokio::test]
async fn a_passkey_signed_for_another_site_or_a_request_from_one_is_refused() {
    let mut world = World::new().await;
    let luca = world.newcomer("Luca").await;

    // Another server on this machine may ask for passkeys of the same host. What it gets is not for this one.
    let port = world
        .provider
        .issuer
        .rsplit(':')
        .next()
        .unwrap()
        .to_string();
    let origin = world.origin.clone();
    let ask = |path: &'static str| (path, [("origin", origin.clone())]);
    let (path, from) = ask("/passkey/enter");
    let (status, _, options) = world
        .request("POST", path, &[("origin", &from[0].1)], Some(json!({})))
        .await;
    assert_eq!(status, 200);
    let ceremony = serde_json::from_str::<Value>(&options).unwrap()["ceremony"].clone();
    world
        .browser
        .visit(&luca, &format!("http://localhost:{port}/blank"))
        .await;
    let script = format!(
        "const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON({options}.publicKey); \
         return (await navigator.credentials.get({{ publicKey }})).toJSON();"
    );
    let answer = world.browser.run(&luca, &script).await;
    let (status, _, said) = world
        .request(
            "POST",
            "/passkey/enter/done",
            &[("origin", &origin)],
            Some(json!({ "ceremony": ceremony, "answer": answer })),
        )
        .await;
    assert_eq!(
        (status, said.as_str()),
        (401, r#"{"error":"passkey_refused"}"#)
    );

    // A page of another site cannot ask anything in the person's browser.
    for (path, body) in [
        ("/passkey/enter", json!({})),
        ("/passkey/create", json!({ "page": "x" })),
        ("/outside/start", json!({})),
    ] {
        for from in [
            "https://elsewhere.example",
            "null",
            &format!("http://localhost:{port}"),
        ] {
            let (status, _, said) = world
                .request("POST", path, &[("origin", from)], Some(body.clone()))
                .await;
            assert_eq!(
                (status, said.as_str()),
                (403, r#"{"error":"not_here"}"#),
                "{path} {from}"
            );
        }
        assert_eq!(
            world.request("POST", path, &[], Some(body.clone())).await.0,
            403
        );
        // And it is never a link.
        assert_eq!(world.request("GET", path, &[], None).await.0, 405);
    }
    world.end().await;
}

#[tokio::test]
async fn a_team_invites_an_address_and_only_its_mailbox_gets_the_link() {
    let mut world = World::new().await;
    let luca = world.newcomer("Luca").await;
    let sara = world.newcomer("Sara").await;
    let owner = world.sign_in(&luca, "Portatile", "desktop").await;
    let member = world.sign_in(&sara, "Portatile di Sara", "desktop").await;
    let north = world.team(owner.account, "Studio Nord").await;
    let path = format!("/api/spaces/{}/invites", north.0);
    let invite = async |world: &World, token: &str, path: &str, email: &str, role: &str| {
        let body = json!({ "email": email, "role": role, "language": "it" });
        let (status, _, said) = world
            .request(
                "POST",
                path,
                &[("authorization", &format!("Bearer {token}"))],
                Some(body),
            )
            .await;
        (status, said)
    };

    // The same empty answer whether or not the address has an account.
    for email in ["sara@example.com", "giulia@example.com"] {
        assert_eq!(
            invite(&world, &owner.token, &path, email, "member").await,
            (204, String::new())
        );
    }
    let own = world.t.db.spaces(owner.account).await.unwrap()[0].id;
    let personal = format!("/api/spaces/{}/invites", own.0);
    assert_eq!(
        invite(&world, &owner.token, &personal, "x@example.com", "member")
            .await
            .0,
        403
    );
    assert_eq!(
        invite(&world, &owner.token, &path, "x@example.com", "owner")
            .await
            .0,
        403
    );
    assert_eq!(
        invite(&world, &owner.token, &path, "not an address", "member")
            .await
            .0,
        400
    );
    assert_eq!(
        invite(&world, &member.token, &path, "x@example.com", "member")
            .await
            .0,
        404
    );

    // Somebody with an account joins by signing in to it, and capitals do not make them somebody else.
    let link = world.mail.invitation("sara@example.com").await.link();
    world.browser.look(&sara, "it", false, 390).await;
    world.browser.visit(&sara, &link).await;
    let said = world.browser.text(&sara).await;
    for part in [
        "Studio Nord ti ha invitato",
        "Invito di Luca per sara@example.com",
        "Chat, password e spazio personale restano solo tuoi",
        "ha già un account",
    ] {
        assert!(said.contains(part), "{part}: {said}");
    }
    // A passkey of somebody else does not take her invitation.
    world.browser.visit(&luca, &link).await;
    world.browser.press(&luca, "enter").await;
    assert!(
        world
            .browser
            .problem(&luca)
            .await
            .contains("another address")
    );
    world.browser.visit(&sara, &link).await;
    world.browser.press(&sara, "enter").await;
    world.browser.done(&sara).await;
    let spaces = world.t.db.spaces(member.account).await.unwrap();
    assert!(
        spaces
            .iter()
            .any(|s| s.id == north && s.role == Role::Member)
    );
    assert_eq!(
        invite(&world, &member.token, &path, "x@example.com", "member")
            .await
            .0,
        403
    );

    // An address invited with other capitals than its account has.
    assert_eq!(
        invite(&world, &owner.token, &path, "SARA@Example.com", "guest")
            .await
            .0,
        204
    );
    let link = world.mail.invitation("SARA@Example.com").await.link();
    world.browser.visit(&sara, &link).await;
    assert!(
        world
            .browser
            .text(&sara)
            .await
            .contains("ha già un account")
    );

    // Listed for whoever runs the team, and taken back.
    let (status, waiting) = world.api("GET", &path, Some(&owner.token), None).await;
    assert_eq!(status, 200);
    let waiting = waiting.as_array().unwrap().clone();
    let giulia = waiting
        .iter()
        .find(|i| i["email"] == "giulia@example.com")
        .unwrap();
    assert_eq!(
        world.api("GET", &path, Some(&member.token), None).await.0,
        403
    );
    let id = format!("/api/invites/{}", giulia["id"].as_str().unwrap());
    assert_eq!(
        world.api("DELETE", &id, Some(&member.token), None).await.0,
        404
    );
    assert_eq!(
        world.api("DELETE", &id, Some(&owner.token), None).await.0,
        204
    );
    let link = world.mail.invitation("giulia@example.com").await.link();
    let giulia = world.browser.person().await;
    world.browser.visit(&giulia, &link).await;
    assert!(
        world
            .browser
            .text(&giulia)
            .await
            .contains("no longer valid")
    );

    // A mail that cannot be sent leaves nothing waiting.
    let before = world.api("GET", &path, Some(&owner.token), None).await.1;
    assert_eq!(
        invite(&world, &owner.token, &path, "x@refused.example", "member")
            .await
            .0,
        502
    );
    assert_eq!(
        world.api("GET", &path, Some(&owner.token), None).await.1,
        before
    );

    // One account cannot flood a mailbox, and doing so keeps nobody else from inviting it.
    let mut statuses = Vec::new();
    for _ in 0..4 {
        statuses.push(
            invite(&world, &owner.token, &path, "paolo@example.com", "guest")
                .await
                .0,
        );
    }
    assert_eq!(statuses, [204, 204, 204, 429]);
    let anna = world.newcomer("Anna").await;
    let admin = world.sign_in(&anna, "Portatile di Anna", "desktop").await;
    world
        .t
        .db
        .join(north, admin.account, Role::Admin)
        .await
        .unwrap();
    let again = invite(&world, &admin.token, &path, "paolo@example.com", "guest").await;
    assert_eq!(
        again.0, 204,
        "one account's flood keeps another from that mailbox"
    );
    world.end().await;
}

#[tokio::test]
async fn every_page_loads_nothing_from_elsewhere_and_is_shown_inside_nothing() {
    let world = World::new().await;
    for path in [
        "/signin",
        "/invite/x",
        "/account",
        "/terms",
        "/privacy",
        "/assets/page.js",
    ] {
        let (_, headers, _) = world.request("GET", path, &[], None).await;
        let header = |name: &str| {
            headers
                .get(name)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
        };
        let policy = header("content-security-policy");
        for rule in [
            "default-src 'none'",
            "script-src 'self';",
            "frame-ancestors 'none'",
            "base-uri 'none'",
        ] {
            assert!(policy.contains(rule), "{path}: {policy}");
        }
        assert!(!policy.contains("unsafe"), "{path}: {policy}");
        assert_eq!(header("referrer-policy"), "no-referrer", "{path}");
        assert_eq!(header("cache-control"), "no-store", "{path}");
        assert_eq!(header("x-content-type-options"), "nosniff", "{path}");
    }
    world.end().await;
}

#[tokio::test]
async fn a_name_in_a_mail_is_no_link() {
    let mut world = World::new().await;
    let tab = world.newcomer("Luca").await;
    let me = world
        .sign_in(&tab, "vedi evil.example.net", "desktop")
        .await;
    let told = world.mail.with("luca@example.com", &["signed in"]).await;
    assert!(!told.said.contains("evil.example.net"), "{}", told.said);
    assert!(
        told.said
            .replace('\u{2060}', "")
            .contains("vedi evil.example.net")
    );

    let north = world.team(me.account, "www.example.net").await;
    let body = json!({ "email": "sara@example.com", "role": "member", "language": "en" });
    let path = format!("/api/spaces/{}/invites", north.0);
    assert_eq!(
        world
            .api("POST", &path, Some(&me.token), Some(body))
            .await
            .0,
        204
    );
    let invited = world.mail.invitation("sara@example.com").await;
    assert!(
        !invited.said.contains("www.example.net"),
        "{}",
        invited.said
    );
    world.end().await;
}

#[tokio::test]
async fn nothing_long_or_odd_is_kept_for_somebody_who_is_not_signed_in() {
    let world = World::new().await;
    let long = "a".repeat(60_000);
    let challenge = challenge("x");
    let token = "a".repeat(64);
    let from = [("origin", world.origin.as_str())];
    for (path, body) in [
        ("/passkey/enter", json!({ "invite": long })),
        ("/passkey/enter", json!({ "page": long })),
        ("/passkey/create", json!({ "invite": long, "name": "Luca" })),
        ("/outside/start", json!({ "invite": long })),
        (
            "/outside/start",
            json!({ "challenge": challenge, "name": long }),
        ),
        ("/outside/start", json!({ "page": long, "prove": true })),
        (
            "/outside/start",
            json!({ "invite": token, "name": "Luca\nRiva" }),
        ),
    ] {
        let (status, _, said) = world.request("POST", path, &from, Some(body)).await;
        assert_eq!(status, 400, "{path}: {said}");
    }
    let mut db = world.t.place.connect().await.unwrap();
    let kept: i64 = sqlx::query_scalar("select count(*) from flow")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(kept, 0);
    world.end().await;
}

#[tokio::test]
async fn too_many_tries_stop_one_address_and_nobody_else() {
    // Behind a proxy, which writes who is asking.
    let world = World::with(&[("VERA_BEHIND_PROXY", "true")]).await;
    let enter = async |from: &str| {
        let headers = [("origin", world.origin.as_str()), ("x-forwarded-for", from)];
        world
            .request("POST", "/passkey/enter", &headers, Some(json!({})))
            .await
            .0
    };
    let mut tries = 0;
    // A few come back while it goes on, so the refusal is not at a number to be counted.
    let status = loop {
        // What a client writes itself comes first and changes nothing: only the proxy's own entry counts.
        let made_up = format!("198.51.100.{tries}, 203.0.113.7");
        let status = enter(&made_up).await;
        tries += 1;
        if status != 200 || tries == 200 {
            break status;
        }
    };
    assert_eq!((status, tries > 60), (429, true), "after {tries}");
    assert_eq!(enter("203.0.113.8").await, 200);
    world.end().await;
}
