//! `vera-line` signs in to a server on its machine with nothing carried back by hand: the person uses their passkey
//! and the page sends the one-time answer to the program that waits (RFC 8252).

use crate::{browser::Tab, world::World, world::challenge};
use serde_json::Value;
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;

#[tokio::test]
async fn one_touch_signs_in_a_device_on_the_command_line() {
    let mut w = World::new().await;
    let tab: Tab = w.newcomer("Luca").await;
    let home = std::env::temp_dir().join(format!("vera-work-line-{}", uuid::Uuid::new_v4()));
    let program = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-line");
    assert!(program.exists(), "build it first: cargo build -p vera-line");
    let mut waiting = Command::new(program)
        .args(["--json", "sign-in", &w.origin])
        .env("VERA_LINE_HOME", &home)
        .env("VERA_BROWSER", "true")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(waiting.stdout.take().unwrap()).lines();
    let asked: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(asked["waiting"], true, "{asked}");

    w.visit(&tab, asked["open"].as_str().unwrap()).await;
    w.browser.press(&tab, "enter").await;
    w.browser
        .until(&tab, "document.body?.innerText.includes('Signed in.')")
        .await;
    let done: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(done["signed_in"], "luca@example.com", "{done}");
    assert!(waiting.wait().await.unwrap().success());
    let _ = std::fs::remove_dir_all(&home);

    // Nothing is sent anywhere but to this machine.
    let page = |back: &str| {
        format!(
            "/signin?challenge={}&back={back}",
            challenge("kept by the program")
        )
    };
    let (_, _, local) = w
        .request("GET", &page("http://127.0.0.1:4711/a1"), &[], None)
        .await;
    assert!(local.contains("data-back="));
    let (_, _, away) = w
        .request("GET", &page("http://example.com:4711/a1"), &[], None)
        .await;
    assert!(!away.contains("data-back="));
    w.end().await;
}
