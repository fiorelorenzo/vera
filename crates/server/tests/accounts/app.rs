//! The app's own way in, as the desktop and the phone run it (`vera_device::Gate`), against a real server, with the
//! mail and the outside provider stood in for, and a real browser for the fingerprint.

use crate::{browser::Tab, provider::Persona, world::World};
use serde_json::json;
use sqlx::ConnectOptions;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::time;
use vera_device::{
    Access, AccessNote, Connection, Failure, Gate, Settings, Todo, Unfinished, Vault,
};
use vera_protocol::{DeviceKind, SessionId};

/// A keychain in memory, which outlives the gates opened over it.
#[derive(Clone, Default)]
pub(crate) struct Kept(Arc<Mutex<HashMap<String, Vec<u8>>>>);

impl Vault for Kept {
    fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        Ok(self.0.lock().unwrap().get(name).cloned())
    }
    fn write(&self, name: &str, secret: &[u8]) -> Result<(), String> {
        self.0.lock().unwrap().insert(name.into(), secret.into());
        Ok(())
    }
    fn erase(&self, name: &str) -> Result<(), String> {
        self.0.lock().unwrap().remove(name);
        Ok(())
    }
}

/// A folder of this run, gone with it.
pub(crate) struct Folder(std::path::PathBuf);

impl Folder {
    pub(crate) fn new() -> Self {
        let name = format!("vera-app-{}", uuid::Uuid::new_v4());
        let path = std::env::temp_dir().join(name);
        std::fs::create_dir(&path).unwrap();
        Self(path)
    }
    pub(crate) fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// The token a signed-in device keeps.
fn token_of(device: &Device) -> String {
    let kept = device.kept.read("session").unwrap().unwrap();
    let session: serde_json::Value = serde_json::from_slice(&kept).unwrap();
    session["token"].as_str().unwrap().into()
}

struct Device {
    folder: Folder,
    kept: Kept,
    gate: Arc<Gate>,
}

async fn open(server: &str, folder: &Path, kept: Kept, name: &str, kind: DeviceKind) -> Arc<Gate> {
    let settings = Settings {
        folder: folder.into(),
        server: Some(server.into()),
        name: name.into(),
        kind,
        development: None,
        owner: None,
    };
    Gate::open(settings, kept).await
}

const OUT: Access = Access::SignedOut {
    note: None,
    invited: false,
};

impl Device {
    async fn new(world: &World, name: &str, kind: DeviceKind) -> Self {
        let folder = Folder::new();
        let kept = Kept::default();
        let gate = open(&world.origin, folder.path(), kept.clone(), name, kind).await;
        Self { folder, kept, gate }
    }

    fn copies(&self) -> usize {
        std::fs::read_dir(self.folder.path()).unwrap().count()
    }

    fn access(&self) -> Access {
        *self.gate.access().borrow()
    }

    /// The numbers asked for `email` and typed, and the name when the server asks for it.
    async fn enters(&self, world: &World, email: &str, name: Option<&str>) {
        self.gate.ask_numbers(email, "en").await.unwrap();
        let entrance = self.gate.entrance().await.unwrap();
        assert_eq!(entrance.numbers_sent_to.as_deref(), Some(email));
        let mail = world.mail.with(email, &["code to get into Vera"]).await;
        let code = mail.numbers();
        let asked = self.gate.type_numbers(&code, None).await.unwrap();
        assert_eq!(
            asked,
            name.is_some(),
            "a name is asked of somebody new alone"
        );
        if let Some(name) = name {
            assert!(!self.gate.type_numbers(&code, Some(name)).await.unwrap());
        }
        assert_eq!(self.access(), Access::SignedIn);
    }

    /// The first time: invited, then numbers and a name.
    async fn joins(&self, world: &World, name: &str) -> String {
        let email = format!("{}@example.com", name.to_lowercase());
        world.invitation(&email).await;
        self.enters(world, &email, Some(name)).await;
        email
    }

    /// The id of the device called `name` in the list of this one.
    async fn id_of(&self, name: &str) -> SessionId {
        let listed = self.gate.devices().await.unwrap();
        listed.iter().find(|d| d.name == name).unwrap().id
    }

    async fn online(&self) {
        let mut connection = self.gate.device().await.unwrap().connection();
        let online = connection.wait_for(|now| *now == Connection::Online);
        time::timeout(Duration::from_secs(20), online)
            .await
            .expect("the device did not connect")
            .unwrap();
    }

    async fn until(&self, access: Access) {
        let mut now = self.gate.access();
        time::timeout(Duration::from_secs(20), now.wait_for(|now| *now == access))
            .await
            .unwrap_or_else(|_| panic!("not {access:?}: {:?}", self.access()))
            .unwrap();
    }
}

fn ended(note: AccessNote) -> Access {
    Access::SignedOut {
        note: Some(note),
        invited: false,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_person_joins_from_an_invitation_and_a_new_phone_waits_for_the_yes_of_the_computer() {
    let world = World::new().await;
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    let phone = Device::new(&world, "iPhone", DeviceKind::Phone).await;

    // A link nobody asked for opens nothing.
    desk.gate
        .link("com.letsrebase.vera://signin?code=whatever")
        .await;
    assert_eq!(desk.access(), OUT);
    // The link of the invitation is said on the way in, and shows whom it is for.
    let link = world.invitation("sara@example.com").await;
    let token = link.rsplit('/').next().unwrap();
    desk.gate
        .link(&format!("com.letsrebase.vera://invite?token={token}"))
        .await;
    let invited = Access::SignedOut {
        note: None,
        invited: true,
    };
    assert_eq!(desk.access(), invited);
    let shown = desk.gate.invitation().await.unwrap().unwrap();
    assert_eq!(shown.email, "sara@example.com");
    desk.enters(&world, "sara@example.com", Some("Sara")).await;
    let account = desk.gate.account().await.unwrap();
    assert_eq!((account.name.as_str(), account.held_until), ("Sara", None));

    phone.enters(&world, "sara@example.com", None).await;
    desk.online().await;
    phone.online().await;
    assert!(phone.copies() > 0);
    let mine = phone.gate.account().await.unwrap();
    assert!(mine.held_until.is_some() && mine.another, "{mine:?}");
    assert_eq!(
        phone.gate.look_computer("AAAA-AAAA").await.unwrap_err(),
        Failure::Held
    );
    let waiting = desk.gate.account().await.unwrap().waiting;
    assert_eq!(waiting[0].name, "iPhone");
    desk.gate.admit(waiting[0].id).await.unwrap();
    assert_eq!(phone.gate.account().await.unwrap().held_until, None);

    // A restart finds the session in the keychain.
    let listed = desk.gate.devices().await.unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().any(|d| d.current && d.name == "Studio"));
    let other = desk.id_of("iPhone").await;

    // A tablet of hers with the link of an invitation: nothing is taken by getting in, and it is offered there after
    // the yes.
    let owner = Device::new(&world, "Officina", DeviceKind::Desktop).await;
    owner.joins(&world, "Luca").await;
    let riva = world
        .team(owner.gate.account().await.unwrap().id, "Officina Riva")
        .await;
    let path = format!("/api/spaces/{}/invites", riva.0);
    let body = json!({ "email": "sara@example.com", "role": "member", "language": "en" });
    let (status, _) = world
        .api("POST", &path, Some(&token_of(&owner)), Some(body))
        .await;
    assert_eq!(status, 204);
    let link = world.mail.invitation("sara@example.com").await.link();
    let token = link.rsplit('/').next().unwrap();
    let tablet = Device::new(&world, "Tablet", DeviceKind::Phone).await;
    tablet
        .gate
        .link(&format!("com.letsrebase.vera://invite?token={token}"))
        .await;
    tablet.enters(&world, "sara@example.com", None).await;
    let standing = tablet.gate.standing().borrow().clone();
    assert!(
        standing.invited && standing.joined.is_none(),
        "{standing:?}"
    );
    let early = tablet.gate.accept_invitation().await;
    assert_eq!(early.unwrap_err(), Failure::Held);
    let new = desk.id_of("Tablet").await;
    desk.gate.admit(new).await.unwrap();
    tablet.gate.accept_invitation().await.unwrap();
    let standing = tablet.gate.standing().borrow().clone();
    assert_eq!(standing.joined.as_deref(), Some("Officina Riva"));
    assert!(!standing.invited);
    desk.gate.sign_out_device(new, "Tablet".into()).await;
    owner.gate.sign_out().await;

    desk.gate.sign_out_device(other, "iPhone".into()).await;
    assert_eq!(desk.gate.standing().borrow().pending, []);
    phone.until(ended(AccessNote::Ended)).await;
    assert_eq!(phone.copies(), 0, "the copy is erased");
    assert!(
        phone.kept.0.lock().unwrap().values().all(|v| v == b"[]"),
        "and its keys"
    );
    assert_eq!(phone.gate.account().await.unwrap_err(), Failure::SignedOut);
    assert_eq!(desk.gate.devices().await.unwrap().len(), 1);

    // Signing out here tells the server and erases, and keeps the word to come back with.
    desk.gate.sign_out().await;
    assert_eq!(desk.access(), OUT);
    assert_eq!(desk.copies(), 0);
    let mut db = world.t.place.connect().await.unwrap();
    let sessions: i64 = sqlx::query_scalar("select count(*) from session")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(sessions, 0);
    // Which brings it back as it left: not a new device, though nobody is left to say yes.
    desk.enters(&world, "sara@example.com", None).await;
    assert_eq!(desk.gate.account().await.unwrap().held_until, None);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn words_that_never_left_are_kept_for_the_same_account_when_a_device_is_removed() {
    let world = World::new().await;
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    let phone = Device::new(&world, "iPhone", DeviceKind::Phone).await;
    let email = desk.joins(&world, "Giulia").await;
    phone.enters(&world, &email, None).await;
    let begun = "Preventivo per Paolo Greco";
    let written = phone.gate.device().await.unwrap();
    written.set_draft(None, begun.into()).await.unwrap();
    drop(written);

    let other = desk.id_of("iPhone").await;
    desk.gate.sign_out_device(other, "iPhone".into()).await;
    phone.until(ended(AccessNote::Kept)).await;
    assert!(phone.copies() > 0);
    // Nothing of the session stays.
    assert!(!phone.kept.0.lock().unwrap().contains_key("session"));
    assert_eq!(phone.gate.standing().borrow().kept, 1);

    phone.enters(&world, &email, None).await;
    let drafts = phone.gate.device().await.unwrap().drafts().await.unwrap();
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].text, begun);
    assert_eq!(phone.gate.standing().borrow().kept, 0);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_computers_a_device_let_in_are_given_back_and_can_be_removed() {
    let world = World::new().await;
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    let phone = Device::new(&world, "iPhone", DeviceKind::Phone).await;
    let email = desk.joins(&world, "Paolo").await;
    phone.enters(&world, &email, None).await;
    let new = desk.id_of("iPhone").await;
    desk.gate.admit(new).await.unwrap();

    let (status, asked) = world
        .api("POST", "/api/join", None, Some(json!({ "name": "Server" })))
        .await;
    assert_eq!(status, 200);
    let seen = phone
        .gate
        .look_computer(asked["code"].as_str().unwrap())
        .await
        .unwrap();
    assert_eq!(seen.name, "Server");
    phone.gate.approve_computer(seen.request).await.unwrap();
    let secret = json!({ "secret": asked["secret"] });
    let (status, _) = world
        .api("POST", "/api/join/session", None, Some(secret))
        .await;
    assert_eq!(status, 200);
    assert_eq!(
        phone.gate.look_computer("AAAA-AAAA").await.unwrap_err(),
        Failure::Expired
    );

    desk.gate.sign_out_device(new, "iPhone".into()).await;
    let pending = desk.gate.standing().borrow().pending.clone();
    let [Unfinished { todo, failed, .. }] = pending.as_slice() else {
        panic!("one computer to decide about: {pending:?}");
    };
    let Todo::Decide { computer, name } = todo.clone() else {
        panic!("not a computer to decide about: {todo:?}");
    };
    assert_eq!((name.as_str(), *failed), ("Server", None));
    desk.gate.remove_computer(computer, name.clone()).await;
    assert_eq!(desk.gate.standing().borrow().pending, []);
    // Twice is as once.
    desk.gate.remove_computer(computer, name).await;
    assert_eq!(desk.gate.standing().borrow().pending, []);

    phone.until(ended(AccessNote::Ended)).await;

    // A reply that was lost: signing the same device out again still gives the computers it had let in.
    let (status, asked) = world
        .api("POST", "/api/join", None, Some(json!({ "name": "Server" })))
        .await;
    assert_eq!(status, 200);
    phone.enters(&world, &email, None).await;
    let new = desk.id_of("iPhone").await;
    desk.gate.admit(new).await.unwrap();
    world.let_in(&token_of(&phone), &asked["code"]).await;
    let secret = json!({ "secret": asked["secret"] });
    let (status, _) = world
        .api("POST", "/api/join/session", None, Some(secret))
        .await;
    assert_eq!(status, 200);
    let path = format!("/api/devices/{}", new.0);
    let token = token_of(&desk);
    let (status, _) = world.api("DELETE", &path, Some(&token), None).await;
    assert_eq!(status, 200);
    desk.gate.sign_out_device(new, "iPhone".into()).await;
    let pending = desk.gate.standing().borrow().pending.clone();
    assert!(
        matches!(
            pending.as_slice(),
            [Unfinished {
                todo: Todo::Decide { .. },
                ..
            }]
        ),
        "{pending:?}"
    );

    // The same when the lost reply was of signing out all the others: asked again with the devices that were to go.
    let (status, all) = world
        .api("DELETE", "/api/devices", Some(&token), None)
        .await;
    assert_eq!(status, 200);
    assert_eq!(all["computers"], json!([]), "those are already out");
    desk.gate.give_up(&pending[0].todo);
    desk.gate.sign_out_others(vec![new]).await;
    let pending = desk.gate.standing().borrow().pending.clone();
    assert!(
        matches!(
            pending.as_slice(),
            [Unfinished {
                todo: Todo::Decide { .. },
                ..
            }]
        ),
        "{pending:?}"
    );
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_fingerprint_kept_after_the_first_job_gets_back_in_with_one_press() {
    let mut world = World::new().await;
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    desk.joins(&world, "Luca").await;
    assert_eq!(desk.gate.entrance().await.unwrap().finger, None);
    let tab: Tab = world.browser.person().await;
    let page = desk.gate.finger_page("en", "light").await.unwrap();
    assert!(
        page.starts_with(&format!("{}/finger?page=", world.origin)),
        "{page}"
    );
    assert!(page.ends_with("&lang=en&theme=light"), "{page}");
    world.visit(&tab, &page).await;
    let link = world.browser.done(&tab).await;
    desk.gate.link(&link).await;
    assert_eq!(desk.gate.passkeys().await.unwrap().len(), 1);
    assert_eq!(
        desk.gate.entrance().await.unwrap().finger.as_deref(),
        Some("Luca")
    );

    desk.gate.sign_out().await;
    assert_eq!(
        desk.gate.entrance().await.unwrap().finger.as_deref(),
        Some("Luca")
    );
    let address = desk.gate.sign_in("en", "light").await.unwrap();
    assert_eq!(desk.access(), Access::Waiting { note: None });
    // Anybody can send a link: a wrong code spends nothing.
    desk.gate
        .link("com.letsrebase.vera://signin?code=whatever")
        .await;
    let note = Some(AccessNote::Expired);
    assert_eq!(desk.access(), Access::Waiting { note });
    world.visit(&tab, &address).await;
    let link = world.browser.done(&tab).await;
    desk.gate.link(&link).await;
    assert_eq!(desk.access(), Access::SignedIn);
    // The same link a second time changes nothing.
    desk.gate.link(&link).await;
    assert_eq!(desk.access(), Access::SignedIn);
    assert_eq!(desk.gate.account().await.unwrap().held_until, None);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn somebody_invited_gets_in_with_google_from_the_app() {
    let world = World::new().await;
    world.invitation("giulia@example.com").await;
    world
        .provider
        .is(Persona::new("g1", "giulia@example.com", "Giulia Conti"));
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    let entrance = desk.gate.entrance().await.unwrap();
    assert_eq!(
        (entrance.mail, entrance.outside.as_deref()),
        (true, Some("Google"))
    );
    let address = desk.gate.sign_in_outside("en", "light").await.unwrap();
    let link = world.through_provider(&address).await;
    desk.gate.link(&link).await;
    assert_eq!(desk.access(), Access::SignedIn);
    let account = desk.gate.account().await.unwrap();
    assert_eq!(account.name, "Giulia Conti");
    // Somebody nobody invited is told so, back in the app.
    desk.gate.sign_out().await;
    world
        .provider
        .is(Persona::new("n1", "nobody@example.com", "Nobody"));
    let address = desk.gate.sign_in_outside("en", "light").await.unwrap();
    let link = world.through_provider(&address).await;
    desk.gate.link(&link).await;
    assert_eq!(desk.access(), ended(AccessNote::NotInvited));
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_pages_are_in_the_language_and_theme_of_the_app_that_opened_them() {
    let mut world = World::new().await;
    let tab = world.browser.person().await;
    let lang = "document.documentElement.lang";
    let theme = "document.documentElement.dataset.theme";
    for (language, look) in [("it", "dark"), ("en", "light")] {
        let folder = Folder::new();
        let kind = DeviceKind::Desktop;
        let gate = open(
            &world.origin,
            folder.path(),
            Kept::default(),
            "Studio",
            kind,
        )
        .await;
        let address = gate.sign_in(language, look).await.unwrap();
        world.visit(&tab, &address).await;
        let said = world
            .browser
            .run(&tab, &format!("return [{lang}, {theme}]"))
            .await;
        assert_eq!(said, json!([language, look]));
        // The pages after it in the same tab, whose address says nothing.
        world.visit(&tab, "/terms").await;
        let said = world
            .browser
            .run(&tab, &format!("return [{lang}, {theme}]"))
            .await;
        assert_eq!(said, json!([language, look]));
        gate.cancel().await;
    }
    world.end().await;
}
