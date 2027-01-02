//! The owner's socket, with the app's own core (`vera_device::Gate`) against a real server: the person of the machine
//! gets in with their name and into the same account ever after, and nobody else gets anything.

use crate::{
    app::{Folder, Kept},
    fresh::Fresh,
    kit::program,
    world::World,
};
use serde_json::json;
use sqlx::ConnectOptions;
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::time;
use vera_device::{Access, AccessNote, Gate, Owner, Settings, Vault};
use vera_protocol::{Account, DeviceKind};

/// The install of one person: a folder for the socket, short enough for the system, and the server over it.
pub(crate) struct Install {
    pub folder: PathBuf,
    pub world: World,
}

impl Install {
    pub(crate) async fn new() -> Self {
        Self::told(&[]).await
    }

    async fn told(more: &[(&str, &str)]) -> Self {
        let name = format!(
            "vera-own-{}",
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        );
        let folder = std::env::temp_dir().join(name);
        std::fs::create_dir(&folder).unwrap();
        let socket = folder.join("owner/sock");
        // What a server that was killed left behind is in nobody's way.
        std::fs::create_dir(folder.join("owner")).unwrap();
        std::fs::set_permissions(folder.join("owner"), std::fs::Permissions::from_mode(0o700))
            .unwrap();
        drop(UnixListener::bind(&socket).unwrap());
        let mut told = vec![("VERA_OWNER_SOCKET", socket.to_str().unwrap())];
        told.extend(more);
        let world = World::with(&told).await;
        Self { folder, world }
    }

    fn socket(&self) -> PathBuf {
        self.folder.join("owner/sock")
    }

    /// How the app of the install is set up, with its copies in `copies`.
    pub(crate) fn settings(&self, copies: &Path) -> Settings {
        Settings {
            folder: copies.into(),
            server: Some(self.world.origin.clone()),
            name: "Studio".into(),
            kind: DeviceKind::Desktop,
            development: None,
            owner: Some(self.socket()),
        }
    }

    async fn app(&self, copies: &Path, kept: Kept) -> Arc<Gate> {
        Gate::open(self.settings(copies), kept).await
    }

    pub(crate) async fn count(&self, table: &str) -> i64 {
        let mut db = self.world.t.place.connect().await.unwrap();
        let statement = format!("select count(*) from {table}");
        sqlx::query_scalar(sqlx::AssertSqlSafe(statement))
            .fetch_one(&mut db)
            .await
            .unwrap()
    }

    async fn run_out(&self, statement: &str) {
        let mut db = self.world.t.place.connect().await.unwrap();
        sqlx::query(sqlx::AssertSqlSafe(statement.to_owned()))
            .execute(&mut db)
            .await
            .unwrap();
    }

    pub(crate) async fn end(self) {
        self.world.end().await;
        let _ = std::fs::remove_dir_all(self.folder);
    }
}

/// One run of the app, from its opening to its closing: on a runtime of its own, so that everything it started is gone
/// at the end, its hold on the copies too.
async fn run<T: Send + 'static>(run: impl Future<Output = T> + Send + 'static) -> T {
    let done =
        tokio::task::spawn_blocking(move || tokio::runtime::Runtime::new().unwrap().block_on(run));
    done.await.unwrap()
}

/// Opens the app, lets its person in with one press, and says as whom.
async fn press(settings: Settings, kept: Kept, before: Access) -> Account {
    run(async move {
        let app = Gate::open(settings, kept).await;
        until(&app, before).await;
        app.enter_as_owner(None, "it").await.unwrap();
        assert_eq!(*app.access().borrow(), Access::SignedIn);
        me(&app).await
    })
    .await
}

async fn until(gate: &Gate, access: Access) {
    let mut now = gate.access();
    time::timeout(Duration::from_secs(30), now.wait_for(|now| *now == access))
        .await
        .unwrap_or_else(|_| panic!("not {access:?}: {:?}", *gate.access().borrow()))
        .unwrap();
}

async fn me(gate: &Gate) -> Account {
    gate.account().await.unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_gets_the_person_in_and_back_in_after_everything() {
    let install = Install::new().await;
    let copies = Folder::new();
    let kept = Kept::default();
    // An install told no address takes none from an invitation to somebody else.
    install.world.invitation("sara@example.com").await;
    let mode = |path: PathBuf| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(install.folder.join("owner")), 0o700);
    assert_eq!(mode(install.socket()), 0o600);

    // The first opening, and what can happen while the app stays open.
    let other_copies = Folder::new();
    let (settings, other) = (
        install.settings(copies.path()),
        install.settings(other_copies.path()),
    );
    let keychain = kept.clone();
    let first = run(async move {
        let app = Gate::open(settings, keychain).await;
        let suggested = "Luca Ferri".to_owned();
        assert_eq!(
            app.owner(|| suggested.clone()).await,
            Owner::New { suggested }
        );
        // Nobody without a name.
        for name in [None, Some("  ")] {
            assert!(app.enter_as_owner(name, "it").await.is_err(), "{name:?}");
        }
        app.enter_as_owner(Some("Luca Ferri"), "it").await.unwrap();
        assert_eq!(*app.access().borrow(), Access::SignedIn);
        let first = me(&app).await;
        assert_eq!(
            (first.name.as_str(), first.email.as_str(), first.passkeys),
            ("Luca Ferri", "", 0)
        );
        assert_eq!(app.devices().await.unwrap().len(), 1);
        let known = Owner::Known {
            name: "Luca Ferri".into(),
        };
        assert_eq!(app.owner(String::new).await, known);

        // Signed out here: one press, and the same person, whatever name is sent along.
        app.sign_out().await;
        assert_eq!(*app.access().borrow(), Access::SignedOut { note: None });
        app.enter_as_owner(Some("Sara Riva"), "en").await.unwrap();
        assert_eq!(me(&app).await.id, first.id);
        assert_eq!(me(&app).await.name, "Luca Ferri");

        // Ended from another device.
        let other = Gate::open(other, Kept::default()).await;
        other.enter_as_owner(None, "it").await.unwrap();
        let mine = other.devices().await.unwrap();
        let that = mine.iter().find(|device| !device.current).unwrap();
        assert!(other.sign_out_device(that.id, that.name.clone()).await);
        let note = Some(AccessNote::Ended);
        until(&app, Access::SignedOut { note }).await;
        app.enter_as_owner(None, "it").await.unwrap();
        assert_eq!(me(&app).await.id, first.id);
        first.id
    })
    .await;

    // Run out while the app was closed.
    install
        .run_out("update session set expires_at = now()")
        .await;
    let ended = Access::SignedOut {
        note: Some(AccessNote::Ended),
    };
    let settings = install.settings(copies.path());
    assert_eq!(press(settings, kept.clone(), ended).await.id, first);

    // The keychain lost the session.
    kept.erase("session").unwrap();
    let out = Access::SignedOut { note: None };
    let settings = install.settings(copies.path());
    assert_eq!(press(settings, kept.clone(), out).await.id, first);

    // It lost everything, the key of the copy that is still there too.
    let settings = install.settings(copies.path());
    assert_eq!(press(settings, Kept::default(), out).await.id, first);

    // Reinstalled over the data that was kept: no copy, no keychain.
    let fresh = Folder::new();
    let settings = install.settings(fresh.path());
    assert_eq!(press(settings, Kept::default(), out).await.id, first);
    assert_eq!(install.count("account where email = ''").await, 1);
    assert_eq!(install.count("account").await, 1);
    assert_eq!(install.count("invite").await, 1);
    install.end().await;
}

/// A data folder put back by a copy, or anything else gone wrong with the door, keeps at most the door shut.
#[tokio::test]
async fn whatever_is_wrong_with_the_door_the_server_starts() {
    // Short, as the system wants the path of a socket.
    let name = format!("vera-d-{}", &uuid::Uuid::new_v4().simple().to_string()[..8]);
    let folder = std::env::temp_dir().join(name);
    std::fs::create_dir(&folder).unwrap();
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    let open_to_others = |path: &Path| {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    let shut = async |socket: &Path| {
        // `World` is there once the server answers.
        let world = World::with(&[("VERA_OWNER_SOCKET", socket.to_str().unwrap())]).await;
        world.end().await;
    };
    let made = |name: &str| {
        let made = folder.join(name);
        std::fs::create_dir(&made).unwrap();
        made
    };

    // The socket's own folder, brought back with looser modes, is closed again.
    let own = made("o");
    open_to_others(&own);
    shut(&own.join("s")).await;
    assert_eq!(mode(&own), 0o700);

    // A folder with other things in it is somebody's: it is left as it is, with no door.
    let theirs = made("t");
    std::fs::write(theirs.join("notes"), "x").unwrap();
    open_to_others(&theirs);
    shut(&theirs.join("s")).await;
    assert_eq!(mode(&theirs), 0o755);
    assert!(!theirs.join("s").exists());

    // Something else where the socket is to be, which is left alone.
    let taken = made("k");
    std::fs::set_permissions(&taken, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::fs::write(taken.join("s"), "x").unwrap();
    shut(&taken.join("s")).await;
    assert_eq!(std::fs::read_to_string(taken.join("s")).unwrap(), "x");

    // Longer than the system takes for a socket.
    shut(&made("l").join("s".repeat(120))).await;
    std::fs::remove_dir_all(folder).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_install_told_an_address_gives_it_to_the_person_who_gets_in() {
    let install = Install::told(&[("VERA_OWNER_EMAIL", "luca@example.com")]).await;
    // As an installer before this one did, and a week goes by before the app is opened.
    let arguments = [
        "invite",
        "--link",
        "--email",
        "luca@example.com",
        "--language",
        "it",
    ];
    let done = install.world.administrator(&arguments).await;
    assert!(done.status.success(), "{done:?}");
    let link = String::from_utf8(done.stdout).unwrap();
    let link = link.trim();
    // A page opened from this link speaks the person's language, whatever the browser speaks.
    assert!(link.ends_with("?lang=it"), "{link}");
    install
        .run_out("update invite set expires_at = now()")
        .await;
    // Somebody else is invited before the person gets in: theirs is not the person's.
    install.world.invitation("sara@example.com").await;

    // Two openings at once make one person.
    let (here, there) = (Folder::new(), Folder::new());
    let one = install.app(here.path(), Kept::default()).await;
    let two = install.app(there.path(), Kept::default()).await;
    let (first, second) = tokio::join!(
        one.enter_as_owner(Some("Luca Ferri"), "it"),
        two.enter_as_owner(Some("Luca Ferri"), "it")
    );
    first.unwrap();
    second.unwrap();
    assert_eq!(me(&one).await.id, me(&two).await.id);
    assert_eq!(me(&one).await.email, "luca@example.com");
    assert_eq!(install.count("account").await, 1);
    // The person's invitation is spent, and its link makes nothing more; the other one waits for whom it was sent to.
    assert_eq!(
        install
            .count("invite where email = 'sara@example.com'")
            .await,
        1
    );
    assert_eq!(install.count("invite").await, 1);
    drop((one, two));
    install.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn nothing_of_the_owners_socket_is_served_on_the_ports() {
    let install = Install::new().await;
    let world = &install.world;
    let origin = ("origin", world.origin.as_str());
    let body = json!({ "name": "Luca", "device": "x", "language": "it" });
    for (method, path) in [("GET", "/owner"), ("POST", "/owner/session")] {
        let body = (method == "POST").then(|| body.clone());
        let (status, _, _) = world.request(method, path, &[origin], body).await;
        assert_eq!(status, 404, "{path}");
    }
    assert_eq!(install.count("account").await, 0);
    install.end().await;
}

/// What a server that ends at once says.
fn refused(mut command: Command) -> String {
    let mut server = command
        .arg("serve")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let start = Instant::now();
    while server.try_wait().unwrap().is_none() {
        if start.elapsed() > Duration::from_secs(20) {
            server.kill().unwrap();
            panic!("the server started: {command:?}");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let done = server.wait_with_output().unwrap();
    assert!(!done.status.success());
    String::from_utf8_lossy(&done.stderr).into_owned()
}

#[tokio::test]
async fn a_server_that_others_reach_has_no_owners_socket() {
    let t = Fresh::new().await;
    let folder = Folder::new();
    let socket = folder.path().join("s");
    let served = |url: &str, listen: &str, proxy: &str| {
        let mut command = program(&t);
        command
            .env("VERA_OWNER_SOCKET", &socket)
            .env("VERA_URL", url)
            .env("VERA_LISTEN", listen)
            .env("VERA_BEHIND_PROXY", proxy)
            .env("VERA_SMTP", "smtp://localhost:1")
            .env("VERA_MAIL_FROM", "Vera <vera@example.com>");
        command
    };
    for command in [
        served("https://vera.example.com", "127.0.0.1:0", "true"),
        served("http://localhost:8740", "0.0.0.0:0", "false"),
        served("http://localhost:8740", "127.0.0.1:0,[::]:0", "false"),
        served("http://localhost:8740", "127.0.0.1:0", "true"),
    ] {
        let said = refused(command);
        assert!(said.contains("only this machine reaches"), "{said}");
        assert!(!socket.exists());
    }
    t.end().await;
}
