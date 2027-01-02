//! The app's own way in, as the desktop and the phone run it (`vera_device::Gate`), against a real server and with a
//! real browser for the pages.

use crate::{browser::Tab, world::World};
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
use vera_protocol::DeviceKind;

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

    /// The browser is opened at the app's address and the person proves who they are; the link comes back.
    async fn enters(&self, world: &mut World, tab: &Tab) {
        let address = self.gate.sign_in("it", "dark").await.unwrap();
        let waiting = Access::Waiting { note: None };
        assert_eq!(*self.gate.access().borrow(), waiting);
        // Anybody can send a link: a wrong code spends nothing.
        self.gate
            .link("com.letsrebase.vera://signin?code=whatever")
            .await;
        let note = Some(AccessNote::Expired);
        assert_eq!(*self.gate.access().borrow(), Access::Waiting { note });
        world.visit(tab, &address).await;
        world.browser.press(tab, "enter").await;
        let link = world.browser.done(tab).await;
        self.gate.link(&link).await;
        assert_eq!(*self.gate.access().borrow(), Access::SignedIn);
        // The same link a second time changes nothing.
        self.gate.link(&link).await;
        assert_eq!(*self.gate.access().borrow(), Access::SignedIn);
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
            .unwrap_or_else(|_| panic!("not {access:?}: {:?}", *self.gate.access().borrow()))
            .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn an_invited_person_enters_on_two_devices_and_removing_one_ends_its_access() {
    let mut world = World::new().await;
    let tab = world.newcomer("Sara").await;
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    let phone = Device::new(&world, "iPhone", DeviceKind::Phone).await;

    // A link nobody asked for opens nothing.
    desk.gate
        .link("com.letsrebase.vera://signin?code=whatever")
        .await;
    assert_eq!(
        *desk.gate.access().borrow(),
        Access::SignedOut { note: None }
    );

    desk.enters(&mut world, &tab).await;
    phone.enters(&mut world, &tab).await;
    desk.online().await;
    phone.online().await;
    assert!(phone.copies() > 0);
    let account = desk.gate.account().await.unwrap();
    assert_eq!(account.name, "Sara");

    // A restart finds the session in the keychain.
    let listed = desk.gate.devices().await.unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed[0].current && listed[0].name == "Studio");
    let other = listed[1].id;

    desk.gate.sign_out_device(other, "iPhone".into()).await;
    assert_eq!(desk.gate.standing().borrow().pending, []);
    phone
        .until(Access::SignedOut {
            note: Some(AccessNote::Ended),
        })
        .await;
    assert_eq!(phone.copies(), 0, "the copy is erased");
    assert!(
        phone.kept.0.lock().unwrap().values().all(|v| v == b"[]"),
        "and its keys"
    );
    assert_eq!(phone.gate.account().await.unwrap_err(), Failure::SignedOut);
    assert_eq!(desk.gate.devices().await.unwrap().len(), 1);

    // Signing out here tells the server and erases.
    desk.gate.sign_out().await;
    assert_eq!(
        *desk.gate.access().borrow(),
        Access::SignedOut { note: None }
    );
    assert_eq!(desk.copies(), 0);
    assert!(desk.kept.0.lock().unwrap().values().all(|v| v == b"[]"));
    let mut db = world.t.place.connect().await.unwrap();
    let sessions: i64 = sqlx::query_scalar("select count(*) from session")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(sessions, 0);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn words_that_never_left_are_kept_for_the_same_account_when_a_device_is_removed() {
    let mut world = World::new().await;
    let tab = world.newcomer("Giulia").await;
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    let phone = Device::new(&world, "iPhone", DeviceKind::Phone).await;
    desk.enters(&mut world, &tab).await;
    phone.enters(&mut world, &tab).await;
    let begun = "Preventivo per Paolo Greco";
    let written = phone.gate.device().await.unwrap();
    written.set_draft(None, begun.into()).await.unwrap();
    drop(written);

    let listed = desk.gate.devices().await.unwrap();
    desk.gate
        .sign_out_device(listed[1].id, "iPhone".into())
        .await;
    phone
        .until(Access::SignedOut {
            note: Some(AccessNote::Kept),
        })
        .await;
    assert!(phone.copies() > 0);
    // Nothing of the session stays.
    assert!(!phone.kept.0.lock().unwrap().contains_key("session"));
    assert_eq!(phone.gate.standing().borrow().kept, 1);

    phone.enters(&mut world, &tab).await;
    let drafts = phone.gate.device().await.unwrap().drafts().await.unwrap();
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].text, begun);
    assert_eq!(phone.gate.standing().borrow().kept, 0);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_computers_a_device_let_in_are_given_back_and_can_be_removed() {
    let mut world = World::new().await;
    let tab = world.newcomer("Paolo").await;
    let desk = Device::new(&world, "Studio", DeviceKind::Desktop).await;
    let phone = Device::new(&world, "iPhone", DeviceKind::Phone).await;
    desk.enters(&mut world, &tab).await;
    phone.enters(&mut world, &tab).await;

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

    let listed = desk.gate.devices().await.unwrap();
    desk.gate
        .sign_out_device(listed[1].id, "iPhone".into())
        .await;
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

    phone
        .until(Access::SignedOut {
            note: Some(AccessNote::Ended),
        })
        .await;

    // A reply that was lost: signing the same device out again still gives the computers it had let in.
    let (status, asked) = world
        .api("POST", "/api/join", None, Some(json!({ "name": "Server" })))
        .await;
    assert_eq!(status, 200);
    phone.enters(&mut world, &tab).await;
    world.let_in(&token_of(&phone), &asked["code"]).await;
    let secret = json!({ "secret": asked["secret"] });
    let (status, _) = world
        .api("POST", "/api/join/session", None, Some(secret))
        .await;
    assert_eq!(status, 200);
    let listed = desk.gate.devices().await.unwrap();
    let path = format!("/api/devices/{}", listed[1].id.0);
    let token = token_of(&desk);
    let (status, _) = world.api("DELETE", &path, Some(&token), None).await;
    assert_eq!(status, 200);
    desk.gate
        .sign_out_device(listed[1].id, "iPhone".into())
        .await;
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
    let gone = listed[1].id;
    let (status, all) = world
        .api("DELETE", "/api/devices", Some(&token), None)
        .await;
    assert_eq!(status, 200);
    assert_eq!(all["computers"], json!([]), "those are already out");
    desk.gate.give_up(&pending[0].todo);
    desk.gate.sign_out_others(vec![gone]).await;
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

    let page = desk.gate.ways_page("en", "light").await.unwrap();
    assert!(
        page.starts_with(&format!("{}/account?page=", world.origin)),
        "{page}"
    );
    assert!(page.ends_with("&lang=en&theme=light"), "{page}");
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
