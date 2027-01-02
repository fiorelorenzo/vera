//! Two pages at once in one browser, each with its ceremony, and passkeys that are refused: what the page says, what
//! the server writes in its log, and what the browser is told to forget.

use crate::{
    browser::Tab,
    world::{World, challenge, of_link},
};
use serde_json::json;
use sqlx::ConnectOptions;

async fn let_go(world: &mut World, tab: &Tab) {
    world.browser.run(tab, "window.letGo();").await;
}

async fn database(world: &World, statement: &str) {
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query(sqlx::AssertSqlSafe(statement.to_owned()))
        .execute(&mut db)
        .await
        .unwrap();
}

/// Whether the server wrote a line holding `text`, waited for a moment.
async fn wrote(world: &World, text: &str) {
    for _ in 0..100 {
        if world
            .server
            .log
            .lock()
            .unwrap()
            .iter()
            .any(|line| line.contains(text))
        {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the log never said {text:?}");
}

/// The page that keeps a fingerprint, as the app asks for it.
async fn page(world: &World, token: &str) -> String {
    let (status, page) = world.api("POST", "/api/finger", Some(token), None).await;
    assert_eq!(status, 200);
    page["url"].as_str().unwrap().into()
}

/// Saves what the page of `tab` made, as the app of `token` does.
async fn saved(world: &mut World, tab: &Tab, token: &str) {
    let link = world.browser.done(tab).await;
    let body = json!({ "code": of_link(&link, "code") });
    let (status, said) = world
        .api("POST", "/api/finger/save", Some(token), Some(body))
        .await;
    assert_eq!(status, 204, "{said}");
}

#[tokio::test]
async fn two_pages_of_an_account_each_keep_their_ceremony() {
    let mut world = World::new().await;
    let me = world.newcomer("Sara").await;
    let first = world.browser.person().await;
    let second = world.browser.another(&first).await;
    let one = page(&world, &me.token).await;
    let two = page(&world, &me.token).await;
    world.browser.hold(&first, "create").await;
    world.browser.visit(&first, &one).await;
    world.browser.until(&first, "window.begun").await;
    world.browser.front(&second).await;
    world.browser.visit(&second, &two).await;
    saved(&mut world, &second, &me.token).await;
    world.browser.front(&first).await;
    let_go(&mut world, &first).await;
    saved(&mut world, &first, &me.token).await;
    world.end().await;
}

#[tokio::test]
async fn a_passkey_nobody_knows_is_said_written_down_and_kept() {
    let mut world = World::new().await;
    let me = world.newcomer("Luca").await;
    let luca = world.browser.person().await;
    world.finger(&me.token, &luca).await;
    assert_eq!(world.browser.passkeys(&luca).await, 1);
    database(&world, "delete from passkey").await;
    world
        .visit(&luca, &format!("/signin?challenge={}", challenge("x")))
        .await;
    let said = world.browser.problem(&luca).await;
    assert!(
        said.contains("No account of Vera uses this fingerprint"),
        "{said}"
    );
    wrote(
        &world,
        "/passkey/enter/done was refused, passkey_unknown: no account has this passkey",
    )
    .await;
    // It may be another server's on this machine, or newer than the copy the database came from.
    assert_eq!(world.browser.passkeys(&luca).await, 1);
    world.end().await;
}

#[tokio::test]
async fn a_passkey_made_for_a_device_signed_out_meanwhile_is_forgotten() {
    let mut world = World::new().await;
    let me = world.newcomer("Giulia").await;
    let giulia = world.browser.person().await;
    let page = page(&world, &me.token).await;
    world.browser.hold(&giulia, "create").await;
    world.browser.visit(&giulia, &page).await;
    world.browser.until(&giulia, "window.begun").await;
    let (status, _) = world
        .api("DELETE", "/api/session", Some(&me.token), None)
        .await;
    assert_eq!(status, 200);
    let_go(&mut world, &giulia).await;
    world.browser.problem(&giulia).await;
    wrote(&world, "/passkey/create/done was refused, gone").await;
    assert_eq!(world.browser.passkeys(&giulia).await, 0);
    world.end().await;
}
