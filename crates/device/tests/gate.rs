//! The way in when things go wrong, against a server stood in at the socket, which answers what a test tells it.

// The helpers of a test fail the test like the test itself.
#![allow(clippy::unwrap_used)]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use vera_device::{Access, AccessNote, Gate, Settings, Vault};
use vera_protocol::{DeviceKind, StartSignIn};

/// A keychain in memory, which can be told to refuse to erase one name.
#[derive(Clone, Default)]
struct Kept(
    Arc<Mutex<HashMap<String, Vec<u8>>>>,
    Arc<Mutex<Option<&'static str>>>,
);

impl Vault for Kept {
    fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.lock().unwrap().get(name).cloned())
    }
    fn write(&self, name: &str, secret: &[u8]) -> Result<(), String> {
        self.0.lock().unwrap().insert(name.into(), secret.into());
        Ok(())
    }
    fn erase(&self, name: &str) -> Result<(), String> {
        if *self.1.lock().unwrap() == Some(name) {
            return Err("locked".into());
        }
        self.0.lock().unwrap().remove(name);
        Ok(())
    }
}

/// What the server answers to a request whose first line starts so: a status line and a body.
type Answers = fn(&str) -> (&'static str, &'static str);

async fn server(answers: Answers) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        loop {
            let (mut line, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut asked = [0; 4096];
                let read = line.read(&mut asked).await.unwrap_or_default();
                let (status, body) = answers(&String::from_utf8_lossy(&asked[..read]));
                let answer = format!(
                    "HTTP/1.1 {status}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                drop(line.write_all(answer.as_bytes()).await);
            });
        }
    });
    address
}

struct Folder(PathBuf);

impl Folder {
    fn new() -> Self {
        let name = format!("vera-gate-{}", uuid::Uuid::new_v4());
        let path = std::env::temp_dir().join(name);
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    fn copies(&self) -> usize {
        std::fs::read_dir(&self.0).unwrap().count()
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

async fn open(server: &str, folder: &Path, kept: Kept, signed_in: bool) -> Arc<Gate> {
    let settings = Settings {
        folder: folder.into(),
        server: Some(server.into()),
        name: "Studio".into(),
        kind: DeviceKind::Desktop,
        development: signed_in.then(|| (server.into(), "token".into())),
        owner: None,
    };
    Gate::open(settings, kept).await
}

/// A session is over only when the server says so in its own words: anything else in front of it, or a server that
/// fails, takes nothing away.
#[tokio::test]
async fn a_refusal_that_is_not_the_servers_own_erases_nothing() {
    let proxy: Answers = |asked| match asked {
        // A proxy that wants a password of its own.
        asked if asked.starts_with("GET /live") => ("401 Unauthorized", "Authorization Required"),
        _ => ("401 Unauthorized", "Authorization Required"),
    };
    let broken: Answers = |asked| match asked {
        asked if asked.starts_with("GET /live") => ("401 Unauthorized", ""),
        _ => ("500 Internal Server Error", r#"{"error":"fault"}"#),
    };
    for answers in [proxy, broken] {
        let folder = Folder::new();
        let gate = open(&server(answers).await, &folder.0, Kept::default(), true).await;
        tokio::time::sleep(Duration::from_secs(2)).await;
        assert_eq!(*gate.access().borrow(), Access::SignedIn);
        assert!(folder.copies() > 0);
    }
}

#[tokio::test]
async fn the_servers_own_words_end_the_session_and_erase() {
    let over: Answers = |_| ("401 Unauthorized", r#"{"error":"signed_out"}"#);
    let folder = Folder::new();
    let gate = open(&server(over).await, &folder.0, Kept::default(), true).await;
    let mut access = gate.access();
    let ended = Access::SignedOut {
        note: Some(AccessNote::Ended),
        invited: false,
    };
    tokio::time::timeout(
        Duration::from_secs(10),
        access.wait_for(|now| *now == ended),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(folder.copies(), 0);
}

/// A person who comes back from the browser after the sign-in was given up is told, and not left waiting.
#[tokio::test]
async fn a_link_that_comes_too_late_says_so() {
    let up: Answers = |_| ("200 OK", "{}");
    let folder = Folder::new();
    let kept = Kept::default();
    let server = server(up).await;
    let gate = open(&server, &folder.0, kept.clone(), false).await;
    gate.sign_in("it", "light").await.unwrap();
    let asked = kept.read("sign-in").unwrap().unwrap();
    let mut asked: serde_json::Value = serde_json::from_slice(&asked).unwrap();
    asked["at"] = 0.into();
    kept.write("sign-in", asked.to_string().as_bytes()).unwrap();

    gate.link("com.letsrebase.vera://signin?code=late").await;
    let note = Some(AccessNote::Expired);
    assert_eq!(*gate.access().borrow(), Access::Waiting { note });
}

/// A server that is there and takes nothing.
const FAULTY: Answers = |_| ("500 Internal Server Error", r#"{"error":"fault"}"#);

fn signed_in_before(server: &str) -> Kept {
    let kept = Kept::default();
    let session = serde_json::json!({ "server": server, "token": "token", "account": "luca" });
    kept.write("session", session.to_string().as_bytes())
        .unwrap();
    kept
}

/// Nothing asked and not done is forgotten with the app.
#[tokio::test]
async fn what_was_not_done_is_still_said_after_the_app_is_closed() {
    let server = server(FAULTY).await;
    let kept = signed_in_before(&server);
    let folder = Folder::new();
    let gate = open(&server, &folder.0, kept.clone(), false).await;
    let device = vera_protocol::SessionId(uuid::Uuid::new_v4());
    assert!(!gate.sign_out_device(device, "iPhone".into()).await);
    drop(gate);
    tokio::time::sleep(Duration::from_millis(200)).await;

    let gate = open(&server, &folder.0, kept, false).await;
    let pending = gate.standing().borrow().pending.clone();
    assert_eq!(pending.len(), 1, "{pending:?}");
    assert_eq!(pending[0].failed, Some(vera_device::Failure::Failed));
}

/// A file that cannot go stops the erasure before the key and the session, and the next start finishes it.
#[tokio::test]
async fn what_could_not_be_erased_goes_at_the_next_start() {
    let server = server(FAULTY).await;
    let kept = signed_in_before(&server);
    let folder = Folder::new();
    let gate = open(&server, &folder.0, kept.clone(), false).await;
    // A folder where a file of the copy would be is not removed as a file is.
    let name = vera_device::copy_name(&server, "luca");
    let stuck = folder.0.join(format!("{name}.db-journal"));
    std::fs::create_dir(&stuck).unwrap();
    gate.sign_out().await;
    assert!(kept.read(&name).unwrap().is_some(), "the key stays");
    assert!(kept.read("session").unwrap().is_some());
    drop(gate);

    std::fs::remove_dir(&stuck).unwrap();
    let gate = open(&server, &folder.0, kept.clone(), false).await;
    assert_eq!(
        *gate.access().borrow(),
        Access::SignedOut {
            note: None,
            invited: false,
        }
    );
    assert!(kept.read(&name).unwrap().is_none());
    assert!(kept.read("session").unwrap().is_none());
    assert_eq!(folder.copies(), 0);
}

/// A keychain that does not let the session go does not sign the next start back in.
#[tokio::test]
async fn a_session_the_keychain_did_not_erase_is_not_used_again() {
    let server = server(FAULTY).await;
    let kept = signed_in_before(&server);
    let folder = Folder::new();
    let gate = open(&server, &folder.0, kept.clone(), false).await;
    *kept.1.lock().unwrap() = Some("session");
    gate.sign_out().await;
    drop(gate);

    let gate = open(&server, &folder.0, kept.clone(), false).await;
    assert_eq!(
        *gate.access().borrow(),
        Access::SignedOut {
            note: None,
            invited: false,
        }
    );
    *kept.1.lock().unwrap() = None;
    drop(gate);
    open(&server, &folder.0, kept.clone(), false).await;
    assert!(kept.read("session").unwrap().is_none());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_sign_in_on_its_way_when_its_person_signs_out_is_not_shown() {
    let url = server(|asked| {
        if asked.starts_with("POST /api/models/sign-ins ") {
            std::thread::sleep(Duration::from_secs(1));
            return (
                "201 Created",
                r#"{"id":"0192f0c1-0000-7000-8000-000000000001","way":"deepseek","provider":"deepseek","replaces":null,"version":1,"status":"working","show":null,"ask":null,"paste":false,"rejected":false,"progress":null,"error":null,"account":null}"#,
            );
        }
        ("204 No Content", "")
    })
    .await;
    let folder = Folder::new();
    let gate = open(&url, &folder.0, Kept::default(), true).await;
    let starting = gate.clone();
    let start = tokio::spawn(async move {
        let asked = StartSignIn {
            way: "deepseek".into(),
            replaces: None,
            accept_risk: false,
        };
        starting.start_model_sign_in(asked).await
    });
    tokio::time::sleep(Duration::from_millis(300)).await;
    gate.sign_out().await;
    start.await.unwrap().unwrap();
    assert!(gate.model_sign_ins().borrow().is_empty());
}

/// The app closed in the middle of the way in opens where the person was: the browser only if it had been opened.
#[tokio::test]
async fn numbers_that_did_not_leave_or_were_given_up_do_not_reopen_on_the_browser() {
    let answers: Answers = |asked| match asked {
        a if a.starts_with("GET /api/ways-in") => ("200 OK", r#"{"mail":true,"outside":null}"#),
        a if a.contains("down@example.com") => {
            ("500 Internal Server Error", r#"{"error":"fault"}"#)
        }
        _ => ("202 Accepted", ""),
    };
    let server = server(answers).await;
    let folder = Folder::new();
    let kept = Kept::default();
    let out = Access::SignedOut {
        note: None,
        invited: false,
    };
    let reopened = || open(&server, &folder.0, kept.clone(), false);

    // Never sent.
    let gate = reopened().await;
    assert!(gate.ask_numbers("down@example.com", "en").await.is_err());
    assert_eq!(*reopened().await.access().borrow(), out);

    // Sent, and a send that fails after does not lose what can still be typed.
    gate.ask_numbers("luca@example.com", "en").await.unwrap();
    assert!(gate.ask_numbers("down@example.com", "en").await.is_err());
    let again = reopened().await;
    assert_eq!(*again.access().borrow(), out);
    let entrance = again.entrance().await.unwrap();
    assert_eq!(
        entrance.numbers_sent_to.as_deref(),
        Some("luca@example.com")
    );

    // The address given up.
    again.forget_numbers().await;
    assert_eq!(*reopened().await.access().borrow(), out);
}

/// Closed at "what is your name", after an outside account, the app opens there again.
#[tokio::test]
async fn the_app_closed_at_the_name_opens_at_the_name() {
    let answers: Answers = |asked| match asked {
        a if a.starts_with("POST /api/entry") => ("200 OK", r#"{"is":"name"}"#),
        _ => ("200 OK", r#"{"mail":true,"outside":"Google"}"#),
    };
    let server = server(answers).await;
    let folder = Folder::new();
    let kept = Kept::default();
    let gate = open(&server, &folder.0, kept.clone(), false).await;
    gate.sign_in_outside("en", "light").await.unwrap();
    gate.link(&format!(
        "{}://signin?outside=abc",
        vera_protocol::APP_SCHEME
    ))
    .await;
    assert_eq!(*gate.access().borrow(), Access::Naming);
    let again = open(&server, &folder.0, kept, false).await;
    assert_eq!(*again.access().borrow(), Access::Naming);
}
