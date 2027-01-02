//! A picture of every page at both widths, themes and languages, with the accessibility rules of axe checked on each.
//! Ignored because it needs axe, which the interface's packages bring:
//! `VERA_AXE=<axe.min.js> VERA_PICTURES=<folder> cargo test -p vera-server --test accounts -- --ignored`.

use crate::{
    browser::Tab,
    world::{World, challenge},
};
use serde_json::{Value, json};
use sqlx::ConnectOptions;
use std::path::PathBuf;

struct Camera {
    axe: String,
    folder: PathBuf,
    /// Like "it-light-390".
    now: String,
    width: u32,
    violations: Vec<String>,
}

impl Camera {
    async fn take(&mut self, world: &mut World, tab: &Tab, page: &str) {
        let name = format!("{page}-{}", self.now);
        let png = world.browser.picture(tab).await;
        std::fs::write(self.folder.join(format!("{name}.png")), png).unwrap();
        let script = format!(
            "{}\nconst found = await window.axe.run(document); \
             return found.violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target.join(' ')).join(', '));",
            self.axe
        );
        for violation in world.browser.run(tab, &script).await.as_array().unwrap() {
            self.violations.push(format!("{name}: {violation}"));
        }
        let seen = world
            .browser
            .run(
                tab,
                "return [document.documentElement.scrollWidth, \
                 performance.getEntriesByType('resource').map((e) => new URL(e.name).origin)];",
            )
            .await;
        if seen[0].as_u64().unwrap() > u64::from(self.width) {
            self.violations.push(format!("{name}: scrolls sideways"));
        }
        // Nothing is loaded from anywhere else.
        for origin in seen[1].as_array().unwrap() {
            if *origin != Value::String(world.origin.clone()) {
                self.violations.push(format!("{name}: loads from {origin}"));
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs axe and a folder for the pictures"]
async fn every_page_in_both_languages_themes_and_widths() {
    let axe = std::env::var("VERA_AXE").expect("set VERA_AXE to axe.min.js");
    let folder = PathBuf::from(std::env::var("VERA_PICTURES").expect("set VERA_PICTURES"));
    std::fs::create_dir_all(&folder).unwrap();
    let mut camera = Camera {
        axe: std::fs::read_to_string(axe).unwrap(),
        folder,
        now: String::new(),
        width: 0,
        violations: Vec::new(),
    };

    let mut world = World::new().await;
    let me = world.newcomer("Luca").await;
    let north = world.team(me.account, "Studio Nord").await;
    let invite_team = format!("/api/spaces/{}/invites", north.0);
    let body = json!({ "email": "giulia@example.com", "role": "member", "language": "it" });
    let (status, _) = world
        .api("POST", &invite_team, Some(&me.token), Some(body))
        .await;
    assert_eq!(status, 204);
    let team = world.mail.invitation("giulia@example.com").await.link();
    let own = world.invitation("paolo@example.com").await;
    let signin = format!("/signin?challenge={}", challenge("kept by the app"));
    let visitor = world.browser.person().await;
    // Somebody whose passkey no account has any more.
    let anna = world.newcomer("Anna").await;
    let hers = world.browser.person().await;
    world.finger(&anna.token, &hers).await;
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query("delete from passkey")
        .execute(&mut db)
        .await
        .unwrap();

    for language in ["it", "en"] {
        for dark in [false, true] {
            for width in [390, 1280] {
                let theme = if dark { "dark" } else { "light" };
                camera.now = format!("{language}-{theme}-{width}");
                camera.width = width;
                for tab in [&visitor, &hers] {
                    world.browser.look(tab, language, dark, width).await;
                }
                world.browser.front(&visitor).await;
                for (page, path) in [
                    ("invite-team", team.as_str()),
                    ("invite-own", own.as_str()),
                    ("invite-gone", "/invite/over"),
                    ("start-from-app", "/signin"),
                    ("way-back", "/way-back"),
                    ("terms", "/terms"),
                    ("privacy", "/privacy"),
                ] {
                    world.visit(&visitor, path).await;
                    camera.take(&mut world, &visitor, page).await;
                }
                // With no passkey the window closes with nothing: pressing says what to do.
                world.visit(&visitor, &signin).await;
                camera.take(&mut world, &visitor, "sign-in").await;
                world.browser.press(&visitor, "enter").await;
                world.browser.problem(&visitor).await;
                camera.take(&mut world, &visitor, "sign-in-not-done").await;
                world.browser.front(&hers).await;
                world.visit(&hers, &signin).await;
                world.browser.problem(&hers).await;
                camera.take(&mut world, &hers, "passkey-unknown").await;

                // The fingerprint page keeps one and says it is done; each round on a new authenticator.
                let (_, page) = world
                    .api("POST", "/api/finger", Some(&me.token), None)
                    .await;
                let visitor_finger = world.browser.person().await;
                world
                    .browser
                    .look(&visitor_finger, language, dark, width)
                    .await;
                world
                    .visit(&visitor_finger, page["url"].as_str().unwrap())
                    .await;
                world.browser.done(&visitor_finger).await;
                camera
                    .take(&mut world, &visitor_finger, "finger-done")
                    .await;
            }
        }
    }
    world.end().await;
    assert_eq!(camera.violations, Vec::<String>::new());
}
