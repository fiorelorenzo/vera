//! A picture of every page at both widths, themes and languages, with the accessibility rules of axe checked on each.
//! Ignored because it needs axe, which the interface's packages bring:
//! `VERA_AXE=<axe.min.js> VERA_PICTURES=<folder> cargo test -p vera-server --test accounts -- --ignored`.

use crate::{
    browser::Tab,
    provider::Persona,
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

    // Each look at the pages is somebody else's, at an address of their own: the tries of all of them together are
    // more than one address is given in a minute.
    let mut world = World::with(&[("VERA_BEHIND_PROXY", "true")]).await;
    let mut address = 0;
    let luca = world.newcomer("Luca").await;
    let me = world.sign_in(&luca, "Portatile", "desktop").await;
    let north = world.team(me.account, "Studio Nord").await;
    let sara = world.newcomer("Sara").await;
    let invite_team = format!("/api/spaces/{}/invites", north.0);
    let mut links = Vec::new();
    for (email, role) in [
        ("giulia@example.com", "member"),
        ("sara@example.com", "guest"),
    ] {
        let body = json!({ "email": email, "role": role, "language": "it" });
        let (status, _) = world
            .api("POST", &invite_team, Some(&me.token), Some(body))
            .await;
        assert_eq!(status, 204);
        links.push(world.mail.invitation(email).await.link());
    }
    let own = world.invitation("paolo@example.com").await;
    let used = world.invitation("marta@example.com").await;
    let marta = world.browser.person().await;
    world.browser.visit(&marta, &used).await;
    world.browser.write(&marta, "Marta Rinaldi").await;
    world.browser.press(&marta, "create").await;
    world.browser.done(&marta).await;
    let account = world.page(&me.token).await;
    let signin = format!("/signin?challenge={}", challenge("kept by the app"));
    let visitor = world.browser.person().await;
    world
        .provider
        .is(Persona::new("x", "nobody@example.com", "Nobody"));
    // Somebody whose passkey no account has any more.
    let anna = world.newcomer("Anna").await;
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query(
        "delete from passkey where account_id = (select id from account where name = 'Anna')",
    )
    .execute(&mut db)
    .await
    .unwrap();

    for language in ["it", "en"] {
        for dark in [false, true] {
            for width in [390, 1280] {
                let theme = if dark { "dark" } else { "light" };
                camera.now = format!("{language}-{theme}-{width}");
                camera.width = width;
                address += 1;
                for tab in [&visitor, &sara, &anna, &luca] {
                    let from = format!("192.0.2.{address}");
                    world.browser.from(tab, &from).await;
                }
                for tab in [&visitor, &sara] {
                    world.browser.look(tab, language, dark, width).await;
                }
                for (page, path) in [
                    ("invite-team", links[0].as_str()),
                    ("invite-own", own.as_str()),
                    ("invite-gone", used.as_str()),
                    ("confirm-it-is-you", account.as_str()),
                    ("sign-in", signin.as_str()),
                    ("start-from-app", "/signin"),
                    ("way-back", "/way-back"),
                    ("way-back-over", "/way-back/new?t=over"),
                    ("terms", "/terms"),
                    ("privacy", "/privacy"),
                ] {
                    world.visit(&visitor, path).await;
                    camera.take(&mut world, &visitor, page).await;
                }
                // Whoever has no passkey presses the button: the page says what to do.
                world.visit(&visitor, &signin).await;
                world.browser.press(&visitor, "enter").await;
                world.browser.problem(&visitor).await;
                camera.take(&mut world, &visitor, "sign-in-not-done").await;
                world.browser.front(&anna).await;
                world.browser.look(&anna, language, dark, width).await;
                world.visit(&anna, &signin).await;
                world.browser.press(&anna, "enter").await;
                world.browser.problem(&anna).await;
                camera.take(&mut world, &anna, "passkey-unknown").await;
                world.browser.front(&visitor).await;
                world.visit(&visitor, &signin).await;
                world.browser.press(&visitor, "outside").await;
                world
                    .browser
                    .until(&visitor, "location.pathname === '/outside/back' && document.readyState === 'complete'")
                    .await;
                camera.take(&mut world, &visitor, "outside-refused").await;

                // A passkey is asked for in the tab in front.
                world.browser.front(&luca).await;
                let ways = world.page(&me.token).await;
                world.browser.look(&luca, language, dark, width).await;
                world.confirmed(&luca, &ways).await;
                camera.take(&mut world, &luca, "ways").await;
                world.browser.press(&luca, "codes").await;
                world
                    .browser
                    .until(&luca, "!document.getElementById('codes').hidden")
                    .await;
                camera.take(&mut world, &luca, "codes").await;
                world.browser.front(&sara).await;
                world.visit(&sara, &links[1]).await;
                camera.take(&mut world, &sara, "invite-known").await;
                world.visit(&sara, &signin).await;
                world.browser.press(&sara, "enter").await;
                world.browser.done(&sara).await;
                camera.take(&mut world, &sara, "done").await;
            }
        }
    }
    world.end().await;
    assert_eq!(camera.violations, Vec::<String>::new());
}
