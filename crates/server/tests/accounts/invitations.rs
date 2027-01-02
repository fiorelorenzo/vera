//! Invitations taken in the app by the same act that gets in, and everything that must not work: replays, links used,
//! over or caught, another site, too many tries.

use crate::world::{World, challenge, of_link, secret, signed_in};
use serde_json::{Value, json};
use sqlx::ConnectOptions;
use vera_protocol::{Role, SpaceKind};

async fn database(world: &World, statement: &str) {
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(statement.to_string()))
        .execute(&mut db)
        .await
        .unwrap();
}

#[tokio::test]
async fn an_invitation_the_numbers_and_a_code_work_once() {
    let mut world = World::new().await;
    let link = world.invitation("luca@example.com").await;
    let token = link.rsplit('/').next().unwrap();
    // The link shows whose it is, and opens the app.
    let luca = world.browser.person().await;
    world.browser.look(&luca, "it-IT", false, 390).await;
    world.browser.visit(&luca, &link).await;
    let said = world.browser.text(&luca).await;
    assert!(
        said.contains("Ti hanno invitato in Vera") && said.contains("entra con luca@example.com"),
        "{said}"
    );
    let opens = world
        .browser
        .run(
            &luca,
            "return document.querySelector('a.button').getAttribute('href');",
        )
        .await;
    assert_eq!(
        opens,
        json!(format!("com.letsrebase.vera://invite?token={token}"))
    );
    let path = format!("/api/invitation/{token}");
    let (status, seen) = world.api("GET", &path, None, None).await;
    assert_eq!(
        (status, seen),
        (
            200,
            json!({ "email": "luca@example.com", "team": null, "by": null })
        )
    );

    // Somebody new is asked their name after the numbers, which then work once.
    let verifier = secret();
    let proof = json!({ "numbers": world.numbers("luca@example.com", &verifier).await });
    let (status, said) = world
        .enter(proof.clone(), &verifier, "Portatile", "desktop", json!({}))
        .await;
    assert_eq!((status, said), (200, json!({ "is": "name" })));
    let name = json!({ "name": "Luca" });
    let (status, said) = world
        .enter(
            proof.clone(),
            &verifier,
            "Portatile",
            "desktop",
            name.clone(),
        )
        .await;
    let me = signed_in(status, &said);
    let (status, said) = world
        .enter(proof, &verifier, "Portatile", "desktop", name)
        .await;
    assert_eq!((status, &said["error"]), (410, &json!("numbers_over")));
    let device = crate::kit::Device::connect(&world.server, &me.token).await;
    assert_eq!(device.spaces[0].kind, SpaceKind::Personal);

    // The link that made the account makes nothing more.
    world.browser.visit(&luca, &link).await;
    assert!(
        world
            .browser
            .text(&luca)
            .await
            .contains("Questo invito non è più valido")
    );
    assert_eq!(world.api("GET", &path, None, None).await.0, 410);

    // A code of the fingerprint goes to the app that asked and to no other, and once.
    world.finger(&me.token, &luca).await;
    let verifier = "the secret of the app that asked for it";
    let page = format!("/signin?challenge={}", challenge(verifier));
    world.visit(&luca, &page).await;
    let back = world.browser.done(&luca).await;
    let code = of_link(&back, "code");
    for wrong in ["", "another app's secret", &challenge(verifier)] {
        let caught = world.exchange(code, wrong, "Altro", "desktop").await;
        assert_eq!(caught.err(), Some(410), "{wrong}");
    }
    let again = world
        .exchange(code, verifier, "Portatile", "desktop")
        .await
        .ok()
        .unwrap();
    // A fingerprint is not the mailbox: nothing waits.
    let (_, account) = world
        .api("GET", "/api/account", Some(&again.token), None)
        .await;
    assert_eq!(account["held_until"], Value::Null, "{account}");
    assert_eq!(
        world
            .exchange(code, verifier, "Portatile", "desktop")
            .await
            .err(),
        Some(410)
    );

    // Nor after five minutes.
    world.visit(&luca, &page).await;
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
    let me = world.newcomer("Luca").await;
    let luca = world.browser.person().await;
    world.finger(&me.token, &luca).await;

    // Another server on this machine may ask for passkeys of the same host. What it gets is not for this one.
    let port = world
        .provider
        .issuer
        .rsplit(':')
        .next()
        .unwrap()
        .to_string();
    let origin = world.origin.clone();
    let (status, _, options) = world
        .request(
            "POST",
            "/passkey/enter",
            &[("origin", &origin)],
            Some(json!({})),
        )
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
        ("/way-back/code", json!({ "email": "x", "code": "x" })),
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
    let owner = world.newcomer("Luca").await;
    let member = world.newcomer("Sara").await;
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

    // The link says who invites, to what, and with which address.
    let link = world.mail.invitation("sara@example.com").await.link();
    let sara = world.browser.person().await;
    world.browser.look(&sara, "it", false, 390).await;
    world.browser.visit(&sara, &link).await;
    let said = world.browser.text(&sara).await;
    for part in [
        "Studio Nord ti ha invitato",
        "Invito di Luca",
        "entra con sara@example.com",
    ] {
        assert!(said.contains(part), "{part}: {said}");
    }
    // Somebody else does not take her invitation; she does, with one yes on a device of hers.
    let take = format!("/api/invitation/{}", link.rsplit('/').next().unwrap());
    let (status, said) = world.api("POST", &take, Some(&owner.token), None).await;
    assert_eq!((status, &said["error"]), (403, &json!("other_address")));
    let (status, said) = world.api("POST", &take, Some(&member.token), None).await;
    assert_eq!((status, said), (200, json!({ "team": "Studio Nord" })));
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

    // Whoever reads her mailbox and gets in on a new device joins nothing by that: it waits for a yes, and lives past
    // the week a held device waits.
    let riva = world.team(owner.account, "Officina Riva").await;
    let other = format!("/api/spaces/{}/invites", riva.0);
    assert_eq!(
        invite(&world, &owner.token, &other, "SARA@Example.com", "guest")
            .await
            .0,
        204
    );
    let link = world.mail.invitation("SARA@Example.com").await.link();
    let more = json!({ "invite": link.rsplit('/').next().unwrap() });
    let verifier = secret();
    let code = world.numbers("sara@example.com", &verifier).await;
    let proof = json!({ "numbers": code });
    let (status, said) = world
        .enter(proof, &verifier, "Telefono", "phone", more)
        .await;
    assert_eq!(
        (status, &said["team"], &said["waits"]),
        (200, &Value::Null, &json!(true)),
        "{said}"
    );
    let phone = signed_in(status, &said);
    let spaces = world.t.db.spaces(member.account).await.unwrap();
    assert!(!spaces.iter().any(|s| s.id == riva), "{spaces:?}");
    let (_, pending) = world.api("GET", &other, Some(&owner.token), None).await;
    let week_ahead = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis()
        + 13 * 24 * 60 * 60 * 1000;
    assert!(
        pending[0]["ends"].as_u64().unwrap() > week_ahead as u64,
        "{pending}"
    );
    // After the yes of a device of hers, the phone takes it.
    let (_, listed) = world
        .api("GET", "/api/devices", Some(&member.token), None)
        .await;
    let new = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["name"] == "Telefono")
        .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let admit = format!("/api/devices/{new}/admit");
    let (status, _) = world.api("POST", &admit, Some(&member.token), None).await;
    assert_eq!(status, 204);
    let take = format!("/api/invitation/{}", link.rsplit('/').next().unwrap());
    let (status, said) = world.api("POST", &take, Some(&phone.token), None).await;
    assert_eq!((status, said), (200, json!({ "team": "Officina Riva" })));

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
    let admin = world.newcomer("Anna").await;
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
        "/finger?page=x",
        "/way-back",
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
    let me = world.newcomer("Luca").await;
    world
        .get_in(
            "luca@example.com",
            "vedi evil.example.net",
            "desktop",
            json!({}),
        )
        .await;
    let told = world
        .mail
        .with("luca@example.com", &["got into your account"])
        .await;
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
    let from = [("origin", world.origin.as_str())];
    for (path, body) in [
        ("/passkey/enter", json!({ "challenge": long })),
        ("/passkey/create", json!({ "page": long })),
        (
            "/passkey/create",
            json!({ "code": true, "challenge": long }),
        ),
        (
            "/api/entry/numbers",
            json!({ "email": "a@example.com", "challenge": long, "language": "en" }),
        ),
        (
            "/api/entry/numbers",
            json!({ "email": long, "challenge": challenge, "language": "en" }),
        ),
        (
            "/api/entry",
            json!({ "proof": { "outside": long }, "verifier": "x", "device": "x", "kind": "phone", "language": "en" }),
        ),
    ] {
        let (status, _, said) = world.request("POST", path, &from, Some(body)).await;
        assert!((400..500).contains(&status), "{path}: {status} {said}");
    }
    let mut db = world.t.place.connect().await.unwrap();
    let kept: i64 =
        sqlx::query_scalar("select (select count(*) from flow) + (select count(*) from numbers)")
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
