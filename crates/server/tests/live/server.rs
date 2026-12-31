//! The program itself: its commands and how it ends.

use crate::{
    fresh::Fresh,
    kit::{Device, Server, program},
};
use std::{
    io::Write,
    net::TcpStream,
    process::Command,
    time::{Duration, Instant},
};
use vera_protocol::{Role, SpaceKind};

#[tokio::test]
async fn the_development_command_opens_an_account_that_connects() {
    let t = Fresh::new().await;
    let arguments = [
        "dev-session",
        "--name",
        "Luca",
        "--email",
        "luca@example.com",
    ];
    let done = program(&t).args(arguments).output().unwrap();
    assert!(done.status.success(), "{done:?}");
    let token = String::from_utf8(done.stdout).unwrap();
    let server = Server::start(&t);
    let device = Device::connect(&server, token.trim()).await;
    assert_eq!(
        (device.spaces[0].kind, device.spaces[0].role),
        (SpaceKind::Personal, Role::Owner)
    );
    // A secret on the command line would show to everybody in the list of processes.
    for secret in ["--database", "--app-password", "--gate-password"] {
        let done = program(&t).args(["serve", secret, "x"]).output().unwrap();
        assert!(!done.status.success(), "{secret}");
    }
    t.end().await;
}

#[tokio::test]
async fn the_development_command_is_refused_on_a_server_that_others_reach() {
    let t = Fresh::new().await;
    let arguments = [
        "dev-session",
        "--name",
        "Luca",
        "--email",
        "luca@example.com",
    ];
    for url in [
        Some("https://vera.example.com"),
        Some("http://vera.example.com"),
        None,
    ] {
        let mut command = program(&t);
        match url {
            Some(url) => command.env("VERA_URL", url),
            None => command.env_remove("VERA_URL"),
        };
        let done = command.args(arguments).output().unwrap();
        assert!(!done.status.success(), "{url:?}");
        assert!(done.stdout.is_empty(), "{url:?}");
    }
    // Nothing was opened on the way.
    assert!(t.db.open_account("Luca", "luca@example.com").await.is_ok());
    t.end().await;
}

#[cfg(unix)]
fn ask_to_stop(server: &Server) {
    let id = server.process.id().to_string();
    let sent = Command::new("kill").args(["-TERM", &id]).status().unwrap();
    assert!(sent.success());
}

#[cfg(unix)]
fn ended_within(server: &mut Server, time: Duration) -> bool {
    let start = Instant::now();
    while start.elapsed() < time {
        if server.process.try_wait().unwrap().is_some() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    false
}

#[cfg(unix)]
#[tokio::test]
async fn live_connections_do_not_hold_the_end_and_a_second_signal_ends_at_once() {
    let t = Fresh::new().await;
    let (_, token) = crate::kit::person(&t, "Luca").await;
    let mut server = Server::start(&t);
    let mut device = Device::connect(&server, &token).await;
    ask_to_stop(&server);
    assert!(ended_within(&mut server, Duration::from_secs(5)));
    device.closed().await;

    let mut server = Server::start(&t);
    // A request that never finishes arriving.
    let mut slow = TcpStream::connect(&server.address).unwrap();
    slow.write_all(b"GET /health HTTP/1.1\r\n").unwrap();
    std::thread::sleep(Duration::from_millis(200));
    ask_to_stop(&server);
    assert!(!ended_within(&mut server, Duration::from_secs(1)));
    ask_to_stop(&server);
    assert!(ended_within(&mut server, Duration::from_secs(2)));
    t.end().await;
}
