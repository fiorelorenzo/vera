//! `vera-line` gets into an install on its machine by the owner's door: only into an account its person made, as a
//! program that the app is told of at once and sends away like any other device.

use crate::{app::Folder, app::Kept, owner::Install};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;
use tokio::process::Command;
use vera_device::{Gate, Settings};
use vera_protocol::DeviceKind;

/// `vera-line` with a home of its own: what it exits with and the last line it writes.
async fn line(home: &Folder, args: &[&str]) -> (i32, Value) {
    let program = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-line");
    assert!(program.exists(), "build it first: cargo build -p vera-line");
    let output = Command::new(program)
        .arg("--json")
        .args(args)
        .env("VERA_LINE_HOME", home.path())
        .kill_on_drop(true)
        .output();
    let output = tokio::time::timeout(Duration::from_secs(60), output)
        .await
        .expect("it never ended")
        .unwrap();
    eprint!("{}", String::from_utf8_lossy(&output.stderr));
    let said = String::from_utf8(output.stdout).unwrap();
    let last = said.lines().last().unwrap_or("null");
    (
        output.status.code().unwrap(),
        serde_json::from_str(last).unwrap(),
    )
}

/// The programs the app is told of, once they are `names`.
async fn told(app: &Gate, names: &[&str]) {
    let mut team = app.device().await.unwrap().team();
    let end = tokio::time::timeout(Duration::from_secs(30), async {
        while let Some(team) = team.recv().await {
            if team
                .programs
                .iter()
                .map(|p| p.name.as_str())
                .eq(names.iter().copied())
            {
                return true;
            }
        }
        false
    });
    assert!(end.await.unwrap_or(false), "never told of {names:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_gets_in_by_the_owners_door_and_the_app_sends_it_away() {
    let install = Install::new().await;
    // As the installer writes it.
    let port: u16 = install
        .world
        .origin
        .rsplit(':')
        .next()
        .unwrap()
        .parse()
        .unwrap();
    std::fs::write(
        install.folder.join("install.json"),
        json!({ "port": port }).to_string(),
    )
    .unwrap();
    let home = Folder::new();
    let folder = install.folder.to_str().unwrap();
    let sign_in = ["sign-in", "--install", folder];

    // Nobody has an account: the program makes none, also when it sends a name.
    let (code, said) = line(&home, &sign_in).await;
    assert_eq!(code, 1, "{said}");
    let copies = Folder::new();
    let as_a_program = Settings {
        kind: DeviceKind::Program,
        ..install.settings(copies.path())
    };
    let program = Gate::open(as_a_program, Kept::default()).await;
    assert!(
        program
            .enter_as_owner(Some("Sara Riva"), "en")
            .await
            .is_err()
    );
    assert_eq!(install.count("account").await, 0);

    let copies = Folder::new();
    let app = Gate::open(install.settings(copies.path()), Kept::default()).await;
    app.enter_as_owner(Some("Luca Ferri"), "en").await.unwrap();

    let (code, said) = line(&home, &sign_in).await;
    assert_eq!(
        (code, &said["signed_in"]),
        (0, &json!("Luca Ferri")),
        "{said}"
    );
    // The app hears of it at once, and lists it as what it is.
    told(&app, &["Agente di sviluppo"]).await;
    let devices = app.devices().await.unwrap();
    let it = devices.iter().find(|d| d.kind == DeviceKind::Program);
    let it = it.expect("it is not among the devices").clone();
    assert_eq!(it.name, "Agente di sviluppo");
    assert_eq!(line(&home, &["list"]).await.0, 0);

    assert!(app.sign_out_device(it.id, it.name.clone()).await);
    told(&app, &[]).await;
    assert_eq!(line(&home, &["list"]).await.0, 5);
    drop(app);
    install.end().await;
}
