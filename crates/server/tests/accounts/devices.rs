//! The devices of a person: a second one, signing them out, and the code of a computer with no browser.

use crate::{kit, world::World};
use serde_json::json;
use std::time::Duration;
use tokio::time;

/// The status `/live` answers this token with.
async fn refused_live(world: &World, token: &str) -> Option<u16> {
    kit::open(&world.server, Some(token)).await.err()
}

#[tokio::test]
async fn an_invited_person_signs_in_on_two_devices_and_signing_one_out_ends_it_at_once() {
    let mut world = World::new().await;
    let desk = world.newcomer("Luca").await;
    let first = world.sign_in(&desk, "Portatile di Luca", "desktop").await;
    let phone_tab = world.browser.person().await;
    world.browser.sync(&desk, &phone_tab).await;
    let phone = world.sign_in(&phone_tab, "Telefono di Luca", "phone").await;
    assert_eq!(first.account, phone.account);

    let mut desktop = kit::Device::connect(&world.server, &first.token).await;
    let mut handset = kit::Device::connect(&world.server, &phone.token).await;
    let (status, devices) = world
        .api("GET", "/api/devices", Some(&first.token), None)
        .await;
    assert_eq!(status, 200);
    let devices = devices.as_array().unwrap().clone();
    let listed: Vec<_> = devices
        .iter()
        .map(|d| {
            (
                d["name"].as_str().unwrap(),
                d["kind"].as_str().unwrap(),
                d["current"] == true,
            )
        })
        .collect();
    assert!(
        listed.contains(&("Portatile di Luca", "desktop", true)),
        "{listed:?}"
    );
    assert!(
        listed.contains(&("Telefono di Luca", "phone", false)),
        "{listed:?}"
    );
    assert_eq!(listed.len(), 2);

    // The phone let a computer in. Signing the phone out names it: it stays until its person says otherwise.
    let (_, asked) = world
        .api(
            "POST",
            "/api/join",
            None,
            Some(json!({ "name": "Server dello studio" })),
        )
        .await;
    world.let_in(&phone.token, &asked["code"]).await;
    let secret = json!({ "secret": asked["secret"] });
    let (status, _) = world
        .api("POST", "/api/join/session", None, Some(secret))
        .await;
    assert_eq!(status, 200);
    let other = devices.iter().find(|d| d["current"] == false).unwrap();
    let id = other["id"].as_str().unwrap();
    let (status, left) = world
        .api(
            "DELETE",
            &format!("/api/devices/{id}"),
            Some(&first.token),
            None,
        )
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        left["computers"][0]["name"], "Server dello studio",
        "{left}"
    );
    // Its live connection ends at once, and its token opens nothing any more.
    time::timeout(Duration::from_secs(3), handset.closed())
        .await
        .expect("the signed-out device is still connected");
    assert_eq!(refused_live(&world, &phone.token).await, Some(401));
    for path in ["/api/devices", "/api/account"] {
        assert_eq!(
            world.api("GET", path, Some(&phone.token), None).await.0,
            401
        );
    }
    // And only its: the one that stays is still connected.
    desktop.ping("still here").await;
    // Its person is told of each device that signs in.
    world
        .mail
        .with("luca@example.com", &["Telefono di Luca", "signed in"])
        .await;

    // All the others at once.
    let again = world.sign_in(&phone_tab, "Telefono di Luca", "phone").await;
    let mut handset = kit::Device::connect(&world.server, &again.token).await;
    let (status, left) = world
        .api("DELETE", "/api/devices", Some(&first.token), None)
        .await;
    assert_eq!((status, left), (200, json!({ "computers": [] })));
    handset.closed().await;
    assert_eq!(
        world
            .api("GET", "/api/devices", Some(&first.token), None)
            .await
            .1
            .as_array()
            .unwrap()
            .len(),
        1
    );
    // And itself.
    assert_eq!(
        world
            .api("DELETE", "/api/session", Some(&first.token), None)
            .await
            .0,
        204
    );
    assert_eq!(refused_live(&world, &first.token).await, Some(401));
    world.end().await;
}

#[tokio::test]
async fn a_computer_with_no_browser_is_looked_at_before_it_is_let_in() {
    let mut world = World::new().await;
    let desk = world.newcomer("Luca").await;
    let me = world.sign_in(&desk, "Portatile", "desktop").await;
    let (status, asked) = world
        .api(
            "POST",
            "/api/join",
            None,
            Some(json!({ "name": "Server dello studio" })),
        )
        .await;
    assert_eq!(status, 200);
    let secret = json!({ "secret": asked["secret"] });
    let poll = async |world: &World| {
        world
            .api("POST", "/api/join/session", None, Some(secret.clone()))
            .await
    };
    assert_eq!(poll(&world).await.0, 202);
    let code = json!({ "code": asked["code"] });
    // Nobody looks or says yes without being signed in.
    assert_eq!(
        world
            .api("POST", "/api/join/look", None, Some(code.clone()))
            .await
            .0,
        401
    );
    // The code alone lets nothing in: what is let in is what was looked at.
    assert_eq!(
        world
            .api(
                "POST",
                "/api/join/approve",
                Some(&me.token),
                Some(code.clone())
            )
            .await
            .0,
        422
    );
    let (status, seen) = world
        .api(
            "POST",
            "/api/join/look",
            Some(&me.token),
            Some(code.clone()),
        )
        .await;
    assert_eq!(
        (status, seen["name"].as_str(), seen["address"].as_str()),
        (200, Some("Server dello studio"), Some("127.0.0.1"))
    );
    assert!(seen["asked_at"].as_i64().unwrap() > 0);
    assert_eq!(poll(&world).await.0, 202, "looking let it in");
    let request = json!({ "request": seen["request"] });
    assert_eq!(
        world
            .api("POST", "/api/join/approve", None, Some(request.clone()))
            .await
            .0,
        401
    );
    let (status, approved) = world
        .api(
            "POST",
            "/api/join/approve",
            Some(&me.token),
            Some(request.clone()),
        )
        .await;
    assert_eq!(
        (status, approved["name"].as_str()),
        (200, Some("Server dello studio"))
    );
    world
        .mail
        .with("luca@example.com", &["Server dello studio", "was let into"])
        .await;
    assert_eq!(
        world
            .api("POST", "/api/join/approve", Some(&me.token), Some(request))
            .await
            .0,
        410
    );
    let (status, session) = poll(&world).await;
    assert_eq!(status, 200);
    assert_eq!(poll(&world).await.0, 410);
    // It is a computer and no sign-in: its token opens the runner's line only, and nothing of the account.
    let token = session["token"].as_str().unwrap();
    let computer = world.t.db.runner(token).await.unwrap().unwrap();
    assert_eq!(computer.account, me.account);
    assert_eq!(refused_live(&world, token).await, Some(401));
    for (method, path, body) in [
        ("GET", "/api/devices", None),
        ("DELETE", "/api/devices", None),
        ("GET", "/api/account", None),
        ("POST", "/api/pages", None),
        (
            "POST",
            "/api/join/look",
            Some(json!({ "code": "AAAAAAAA" })),
        ),
        (
            "POST",
            "/api/join/approve",
            Some(json!({ "request": seen["request"] })),
        ),
    ] {
        let status = world.api(method, path, Some(token), body).await.0;
        assert_eq!(status, 401, "{method} {path}");
    }

    // Codes are not to be guessed: after a few wrong ones that account waits.
    let wrong = json!({ "code": "AAAAAAAA" });
    let mut statuses = Vec::new();
    for _ in 0..12 {
        let (status, _) = world
            .api(
                "POST",
                "/api/join/look",
                Some(&me.token),
                Some(wrong.clone()),
            )
            .await;
        statuses.push(status);
    }
    assert_eq!(statuses.last(), Some(&429), "{statuses:?}");
    world.end().await;
}
