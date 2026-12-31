//! The devices of a person: a second one, signing them out, the code of a computer with no browser and a page to add a
//! way of signing in.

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

    let desktop = kit::Device::connect(&world.server, &first.token).await;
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

    let other = devices.iter().find(|d| d["current"] == false).unwrap();
    let id = other["id"].as_str().unwrap();
    let (status, _) = world
        .api(
            "DELETE",
            &format!("/api/devices/{id}"),
            Some(&first.token),
            None,
        )
        .await;
    assert_eq!(status, 204);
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
    drop(desktop);

    // All the others at once.
    let again = world.sign_in(&phone_tab, "Telefono di Luca", "phone").await;
    let mut handset = kit::Device::connect(&world.server, &again.token).await;
    let (status, _) = world
        .api("DELETE", "/api/devices", Some(&first.token), None)
        .await;
    assert_eq!(status, 204);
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
async fn a_computer_with_no_browser_joins_with_a_code_typed_on_a_signed_in_device() {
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
    // Nobody types it without being signed in.
    assert_eq!(
        world
            .api("POST", "/api/join/approve", None, Some(code.clone()))
            .await
            .0,
        401
    );
    let (status, approved) = world
        .api(
            "POST",
            "/api/join/approve",
            Some(&me.token),
            Some(code.clone()),
        )
        .await;
    assert_eq!(
        (status, approved["name"].as_str()),
        (200, Some("Server dello studio"))
    );
    assert_eq!(
        world
            .api("POST", "/api/join/approve", Some(&me.token), Some(code))
            .await
            .0,
        410
    );
    let (status, session) = poll(&world).await;
    assert_eq!(status, 200);
    assert_eq!(poll(&world).await.0, 410);
    let token = session["token"].as_str().unwrap();
    let computer = kit::Device::connect(&world.server, token).await;
    assert_eq!(computer.spaces.len(), 1);
    // It runs agents: nothing of the account is its to see or change.
    for (method, path) in [
        ("GET", "/api/devices"),
        ("DELETE", "/api/devices"),
        ("GET", "/api/account"),
        ("POST", "/api/pages"),
        ("POST", "/api/join/approve"),
    ] {
        let body = (path == "/api/join/approve").then(|| json!({ "code": "AAAAAAAA" }));
        let status = world.api(method, path, Some(token), body).await.0;
        assert_eq!(status, 403, "{method} {path}");
    }
    let (_, devices) = world
        .api("GET", "/api/devices", Some(&me.token), None)
        .await;
    let headless = devices
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["kind"] == "headless");
    assert_eq!(headless.unwrap()["name"], "Server dello studio");

    // Codes are not to be guessed: after a few wrong ones that account waits, and only that account.
    let wrong = json!({ "code": "AAAAAAAA" });
    let mut statuses = Vec::new();
    for _ in 0..12 {
        let (status, _) = world
            .api(
                "POST",
                "/api/join/approve",
                Some(&me.token),
                Some(wrong.clone()),
            )
            .await;
        statuses.push(status);
    }
    assert_eq!(statuses.last(), Some(&429), "{statuses:?}");
    world.end().await;
}

#[tokio::test]
async fn a_signed_in_device_adds_a_passkey_on_a_page_that_works_once() {
    let mut world = World::new().await;
    let desk = world.newcomer("Luca").await;
    let me = world.sign_in(&desk, "Portatile", "desktop").await;
    let (status, page) = world.api("POST", "/api/pages", Some(&me.token), None).await;
    assert_eq!(status, 200);
    let url = page["url"].as_str().unwrap().to_string();

    // A new authenticator, as when the old one is lost.
    let other = world.browser.person().await;
    world.browser.visit(&other, &url).await;
    assert!(
        world
            .browser
            .text(&other)
            .await
            .contains("luca@example.com")
    );
    world.browser.press(&other, "create").await;
    assert_eq!(
        world.browser.done(&other).await,
        "com.letsrebase.vera://account"
    );
    let (_, account) = world
        .api("GET", "/api/account", Some(&me.token), None)
        .await;
    assert_eq!(account["passkeys"], 2);
    let back = world.sign_in(&other, "Portatile nuovo", "desktop").await;
    assert_eq!(back.account, me.account);

    let again = world.browser.person().await;
    world.browser.visit(&again, &url).await;
    assert!(world.browser.text(&again).await.contains("no longer valid"));

    // A page made by a device goes with it.
    let (_, page) = world.api("POST", "/api/pages", Some(&me.token), None).await;
    world
        .api("DELETE", "/api/session", Some(&me.token), None)
        .await;
    world
        .browser
        .visit(&again, page["url"].as_str().unwrap())
        .await;
    assert!(world.browser.text(&again).await.contains("no longer valid"));
    assert_eq!(world.browser.passkeys(&again).await, 0);
    world.end().await;
}
