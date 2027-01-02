//! Two pages at once in one browser, each with its ceremony, and passkeys that are refused: what the page says, what
//! the server writes in its log, and what the browser is told to forget.

use crate::{
    browser::Tab,
    provider::Persona,
    world::{World, challenge, of_link},
};
use serde_json::{Value, json};
use sqlx::ConnectOptions;

/// The browser's own ceremony, `create` or `get`, waits in this page until it is let go, as while its person looks for
/// their finger.
async fn hold(world: &mut World, tab: &Tab, ceremony: &str) {
    let script = format!(
        "const real = navigator.credentials.{ceremony}.bind(navigator.credentials); \
         const held = new Promise((resolve) => {{ window.letGo = resolve; }}); \
         navigator.credentials.{ceremony} = async (options) => {{ window.begun = true; await held; return real(options); }};"
    );
    world.browser.run(tab, &script).await;
}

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

#[tokio::test]
async fn an_account_is_made_in_one_tab_while_another_signs_in_and_the_waiting_app_gets_in() {
    let mut world = World::new().await;
    let link = world.invitation("luca@example.com").await;
    let invited = world.browser.person().await;
    world.browser.visit(&invited, &link).await;
    world.browser.write(&invited, "Luca").await;
    hold(&mut world, &invited, "create").await;
    world.browser.press(&invited, "create").await;
    world.browser.until(&invited, "window.begun").await;

    // Meanwhile the app opens its sign-in page beside it, and it is tried there.
    let verifier = "the secret of the app that waits";
    let signing = world.browser.another(&invited).await;
    world
        .visit(
            &signing,
            &format!("/signin?challenge={}", challenge(verifier)),
        )
        .await;
    hold(&mut world, &signing, "get").await;
    world.browser.press(&signing, "enter").await;
    world.browser.until(&signing, "window.begun").await;

    // The first goes through, and signs the waiting app in by the same act.
    world.browser.front(&invited).await;
    let_go(&mut world, &invited).await;
    let back = world.browser.done(&invited).await;
    assert!(
        world
            .browser
            .text(&invited)
            .await
            .contains("Return to Vera to go on")
    );
    let code = of_link(&back, "code");
    let app = world.exchange(code, verifier, "Portatile", "desktop").await;
    assert!(app.is_ok(), "{:?}", app.err());

    // The other one too, whenever its person gets to it.
    world.browser.sync(&invited, &signing).await;
    world.browser.front(&signing).await;
    let_go(&mut world, &signing).await;
    of_link(&world.browser.done(&signing).await, "code");
    world.end().await;
}

#[tokio::test]
async fn two_pages_of_an_account_each_keep_their_proof() {
    let mut world = World::new().await;
    let mut first = world.newcomer("Sara").await;
    let device = world.sign_in(&first, "Studio", "desktop").await;
    let one = world.page(&device.token).await;
    let two = world.page(&device.token).await;
    world.confirmed(&first, &one).await;
    let second = world.browser.another(&first).await;
    world.browser.sync(&first, &second).await;
    world.confirmed(&second, &two).await;

    // A passkey on another key, added on the first page after the second proved itself.
    world.browser.front(&first).await;
    world.browser.replace_authenticator(&mut first).await;
    world.browser.press(&first, "create").await;
    assert_eq!(
        world.browser.done(&first).await,
        "com.letsrebase.vera://account"
    );
    world.end().await;
}

#[tokio::test]
async fn two_journeys_to_the_provider_each_come_back() {
    let mut world = World::new().await;
    world
        .provider
        .is(Persona::new("p1", "paolo@example.com", "Paolo"));
    let link = world.invitation("paolo@example.com").await;
    let token = link.rsplit('/').next().unwrap();
    let first = world.browser.person().await;
    world.browser.visit(&first, &link).await;
    let second = world.browser.another(&first).await;
    world.browser.visit(&second, &link).await;
    let start = format!(
        "const answer = await fetch('/outside/start', {{ method: 'POST', headers: {{ 'content-type': \
         'application/json' }}, body: JSON.stringify({}) }}); return (await answer.json()).go;",
        json!({ "invite": token })
    );
    let Value::String(go) = world.browser.run(&first, &start).await else {
        panic!("the journey did not begin");
    };
    world.browser.run(&second, &start).await;
    world.browser.visit(&first, &go).await;
    assert_eq!(
        world.browser.done(&first).await,
        "com.letsrebase.vera://signin"
    );
    world.end().await;
}

#[tokio::test]
async fn a_passkey_nobody_knows_is_said_written_down_and_kept() {
    let mut world = World::new().await;
    let luca = world.newcomer("Luca").await;
    assert_eq!(world.browser.passkeys(&luca).await, 1);
    database(&world, "delete from passkey").await;
    let verifier = "x";
    world
        .visit(&luca, &format!("/signin?challenge={}", challenge(verifier)))
        .await;
    world.browser.press(&luca, "enter").await;
    let said = world.browser.problem(&luca).await;
    assert!(
        said.contains("No account of Vera uses this passkey"),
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
async fn a_passkey_made_for_an_account_that_was_not_made_is_forgotten() {
    let mut world = World::new().await;
    let link = world.invitation("giulia@example.com").await;
    let giulia = world.browser.person().await;
    world.browser.visit(&giulia, &link).await;
    world.browser.write(&giulia, "Giulia").await;
    hold(&mut world, &giulia, "create").await;
    world.browser.press(&giulia, "create").await;
    world.browser.until(&giulia, "window.begun").await;
    let done = world
        .administrator(&["uninvite", "--email", "giulia@example.com"])
        .await;
    assert!(done.status.success(), "{done:?}");
    let_go(&mut world, &giulia).await;
    let said = world.browser.problem(&giulia).await;
    assert!(said.contains("no longer valid"), "{said}");
    wrote(&world, "/passkey/create/done was refused, gone").await;
    assert_eq!(world.browser.passkeys(&giulia).await, 0);
    world.end().await;
}
