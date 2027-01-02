//! The app's side of model accounts, as the desktop and the phone run it (`vera_device::Gate`), against a real server
//! and the stand-ins for the providers.
//!
//! `cargo test -p vera-server --test models page -- --ignored --nocapture` walks every kind of sign-in from the app's
//! page in Chrome, the page's commands answered by the device core: it runs `apps/app/src/models.real.test.ts`, with
//! the processor slowed six times unless `VERA_SLOW` says otherwise.

use crate::{
    look::{Computer, asked, notices},
    world::{Person, World},
};
use axum::{Json, Router, extract::State, routing::post};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{runtime::Runtime, time};
use uuid::Uuid;
use vera_device::{Failure, Gate, Settings, SigningIn, Started, Vault};
use vera_protocol::{
    AgentId, ConversationId, DeviceKind, ModelChoice, Notice, SignInStatus, SignInTyped, SpaceId,
    StartSignIn,
};

/// A keychain in memory, which outlives the apps opened over it.
#[derive(Clone, Default)]
struct Kept(Arc<Mutex<HashMap<String, Vec<u8>>>>);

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

/// The app of one person, in a runtime of its own so that closing it ends everything it does, as closing the app ends
/// its process.
struct App {
    runtime: Option<Runtime>,
    gate: Arc<Gate>,
    folder: PathBuf,
    kept: Kept,
    server: String,
    session: String,
}

impl App {
    async fn new(world: &World, person: &Person) -> Self {
        let folder = std::env::temp_dir().join(format!("vera-page-{}", Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        let server = format!("http://{}", world.server.address);
        Self::open(folder, Kept::default(), server, person.session.clone()).await
    }

    async fn open(folder: PathBuf, kept: Kept, server: String, session: String) -> Self {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let settings = Settings {
            folder: folder.clone(),
            server: Some(server.clone()),
            name: "Studio".into(),
            kind: DeviceKind::Desktop,
            development: Some((server.clone(), session.clone())),
            owner: None,
        };
        let gate = runtime.spawn(Gate::open(settings, kept.clone())).await;
        Self {
            runtime: Some(runtime),
            gate: gate.unwrap(),
            folder,
            kept,
            server,
            session,
        }
    }

    /// Closed and opened again.
    async fn restart(&mut self) {
        let runtime = self.runtime.take().unwrap();
        tokio::task::spawn_blocking(move || runtime.shutdown_timeout(Duration::from_secs(10)))
            .await
            .unwrap();
        let (folder, kept) = (self.folder.clone(), self.kept.clone());
        let again = Self::open(folder, kept, self.server.clone(), self.session.clone()).await;
        // The folder stays: what goes is only the one replaced.
        let mut old = std::mem::replace(self, again);
        old.folder = PathBuf::new();
    }

    /// Runs on the app's own runtime, so that what it starts there ends with it.
    async fn run<T: Send + 'static>(
        &self,
        ask: impl AsyncFnOnce(Arc<Gate>) -> T + Send + 'static,
    ) -> T {
        let gate = self.gate.clone();
        let handle = self.runtime.as_ref().unwrap().handle().clone();
        tokio::task::spawn_blocking(move || handle.block_on(ask(gate)))
            .await
            .unwrap()
    }

    /// The sign-in once `wanted` holds of what the app shows of it.
    async fn until(&self, wanted: impl Fn(&SigningIn) -> bool) -> SigningIn {
        let mut shown = self.gate.model_sign_ins();
        let found = time::timeout(
            Duration::from_secs(60),
            shown.wait_for(|all| all.iter().any(&wanted)),
        )
        .await;
        let all = match found {
            Ok(all) => all.unwrap().clone(),
            Err(_) => panic!("still {:?}", *self.gate.model_sign_ins().borrow()),
        };
        all.into_iter().find(|s| wanted(s)).unwrap()
    }
}

impl Drop for App {
    fn drop(&mut self) {
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
        if !self.folder.as_os_str().is_empty() {
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }
}

fn start(way: &str) -> StartSignIn {
    StartSignIn {
        way: way.into(),
        replaces: None,
        accept_risk: false,
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_outlives_the_app_and_takes_the_return_on_this_device() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let mut app = App::new(&world, &sara).await;
    let started = app
        .run(async |gate| gate.start_model_sign_in(start("openai-codex")).await)
        .await;
    let Ok(Started::Going { id }) = started else {
        panic!("{started:?}");
    };
    // The page is shown only once this device listens for it.
    let shown = app.until(|s| s.sign_in.show.is_some()).await;
    assert!(shown.listening);

    // Closed and opened again, it is followed and listened for without being asked.
    app.restart().await;
    let shown = app.until(|s| s.sign_in.id == id && s.listening).await;
    let page = shown.sign_in.show.unwrap();
    let back = page.returns_to.unwrap().replace("localhost", "127.0.0.1");
    let get = async |address: String| {
        let answer = world.http.get(address).send().await.unwrap();
        (answer.status().as_u16(), answer.text().await.unwrap())
    };
    // Any page on the web can call the address: one that is not of this sign-in ends nothing, not even one with no
    // state at all, which omp would take.
    // A connection that says nothing, as a browser opens ahead of time, keeps nobody waiting.
    let port_and_host = back.split('/').nth(2).unwrap();
    let _silent = tokio::net::TcpStream::connect(port_and_host).await.unwrap();
    let asked = time::Instant::now();
    for forged in [
        "code=forged&state=forged",
        "code=forged",
        "error=access_denied",
    ] {
        let (status, said) = get(format!("{back}?{forged}")).await;
        assert_eq!(status, 200);
        assert!(said.contains("This page is from another attempt"), "{said}");
    }
    assert!(
        asked.elapsed() < Duration::from_secs(8),
        "{:?}",
        asked.elapsed()
    );
    let held = app.until(|s| s.sign_in.id == id).await.sign_in;
    assert!(
        held.status == SignInStatus::Working && !held.rejected,
        "{held:?}"
    );
    assert_eq!(
        get(back.replace("/auth/callback", "/favicon.ico")).await.0,
        404
    );
    let returned = world.browse(&page.url, "sara").await;
    let (status, said) = get(returned.replace("localhost", "127.0.0.1")).await;
    assert_eq!(status, 200, "{said}");
    assert!(said.contains("Go back to Vera"), "{said}");
    // The browser is told once the account is there, and the app is asked to come in front of it.
    app.until(|s| s.sign_in.status == SignInStatus::Connected)
        .await;
    assert_eq!(*app.gate.model_connections().borrow(), 1);
    let accounts = app.run(async |gate| gate.model_accounts().await).await;
    assert_eq!(
        accounts.unwrap()[0].who.as_deref(),
        Some("sara@example.com")
    );

    // A key typed into it goes to the server and nowhere else.
    let started = app
        .run(async |gate| gate.start_model_sign_in(start("deepseek")).await)
        .await;
    let Ok(Started::Going { id }) = started else {
        panic!("{started:?}");
    };
    app.until(|s| s.sign_in.id == id && s.sign_in.ask.as_ref().is_some_and(|a| a.secret))
        .await;
    let typed = SignInTyped::Answer("key-sara".into());
    app.run(async move |gate| gate.tell_model_sign_in(id, typed).await)
        .await
        .unwrap();
    app.until(|s| s.sign_in.id == id && s.sign_in.status == SignInStatus::Connected)
        .await;
    app.run(async move |gate| gate.forget_model_sign_in(id))
        .await;
    assert!(
        !app.gate
            .model_sign_ins()
            .borrow()
            .iter()
            .any(|s| s.sign_in.id == id)
    );
    let kept: Vec<_> = app.kept.0.lock().unwrap().values().cloned().collect();
    assert!(
        !kept
            .iter()
            .any(|value| String::from_utf8_lossy(value).contains("key-sara"))
    );

    // What the server refuses comes with why.
    let risk = app
        .run(async |gate| gate.start_model_sign_in(start("qwen-portal")).await)
        .await;
    assert!(matches!(risk, Ok(Started::Risk { .. })), "{risk:?}");
    std::fs::write(world.service.folder.join("off"), "cursor\n").unwrap();
    time::sleep(Duration::from_millis(1500)).await;
    let off = app
        .run(async |gate| gate.start_model_sign_in(start("cursor")).await)
        .await;
    assert_eq!(off, Err(Failure::SwitchedOff));
    let mut third = None;
    // Two open are the most: neither of these listens on a port that another test of this file's process takes.
    for way in ["perplexity", "kiro", "github-copilot"] {
        third = Some(
            app.run(async move |gate| gate.start_model_sign_in(start(way)).await)
                .await,
        );
    }
    assert_eq!(third.unwrap(), Err(Failure::Busy));
    drop(app);
    world.end().await;
}

#[derive(Clone)]
struct Bridge {
    world: Arc<World>,
    apps: Arc<HashMap<String, tokio::sync::Mutex<App>>>,
    /// Work of a team waiting for its person's yes, by the app that walks to it.
    waiting: Arc<HashMap<String, Waiting>>,
}

/// Words said in a team's conversation, and the computer that holds it.
struct Waiting {
    person: Person,
    team: SpaceId,
    computer: Computer,
    conversation: ConversationId,
}

#[derive(Deserialize)]
struct Asked {
    app: String,
    command: String,
    #[serde(default)]
    args: Value,
}

fn given<T: serde::de::DeserializeOwned>(args: &Value, name: &str) -> T {
    serde_json::from_value(args[name].clone()).unwrap()
}

fn answered<T: serde::Serialize>(done: Result<T, Failure>) -> Value {
    match done {
        Ok(value) => json!({ "ok": value }),
        Err(failure) => json!({ "err": failure }),
    }
}

/// A command of the page, answered as `apps/app/src-tauri/src/models.rs` answers it.
async fn invoke(State(bridge): State<Bridge>, Json(asked): Json<Asked>) -> Json<Value> {
    let mut app = bridge.apps[&asked.app].lock().await;
    let Asked { command, args, .. } = asked;
    if command == "restart" {
        app.restart().await;
        return Json(json!({ "ok": null }));
    }
    let said = app
        .run(async move |gate| match command.as_str() {
            "model_providers" => answered(gate.model_providers().await),
            "model_accounts" => answered(gate.model_accounts().await),
            "model_usage" => answered(gate.model_usage(given(&args, "id")).await),
            "name_model_account" => answered(
                gate.name_model_account(given(&args, "id"), given(&args, "label"))
                    .await,
            ),
            "remove_model_account" => answered(gate.remove_model_account(given(&args, "id")).await),
            "model_choices" => answered(gate.model_choices(given(&args, "agent")).await),
            "set_model_choice" => {
                let choice: ModelChoice = given(&args, "choice");
                answered(gate.set_model_choice(given(&args, "agent"), &choice).await)
            }
            "set_paid_goes_on" => answered(gate.set_paid_goes_on(given(&args, "on")).await),
            "stop_paying" => answered(gate.stop_paying(given(&args, "conversation")).await),
            "go_on_job" => answered(
                gate.go_on_job(given(&args, "conversation"), given(&args, "always"))
                    .await,
            ),
            "forget_model_choice" => answered(
                gate.forget_model_choice(given::<AgentId>(&args, "agent"))
                    .await,
            ),
            "team_plans" => answered(gate.team_plans().await),
            "set_team_plan" => answered(
                gate.set_team_plan(given::<SpaceId>(&args, "space"), given(&args, "yes"))
                    .await,
            ),
            "model_sign_ins" => json!({ "ok": *gate.model_sign_ins().borrow() }),
            "resume_model_sign_ins" => answered(gate.resume_model_sign_ins().await),
            "start_model_sign_in" => {
                let start = StartSignIn {
                    way: given(&args, "way"),
                    replaces: given(&args, "replaces"),
                    accept_risk: given(&args, "acceptRisk"),
                };
                answered(gate.start_model_sign_in(start).await)
            }
            "tell_model_sign_in" => answered(
                gate.tell_model_sign_in(given(&args, "id"), given(&args, "typed"))
                    .await,
            ),
            "cancel_model_sign_in" => answered(gate.cancel_model_sign_in(given(&args, "id")).await),
            "forget_model_sign_in" => {
                gate.forget_model_sign_in(given(&args, "id"));
                json!({ "ok": null })
            }
            other => panic!("the page asked for {other}"),
        })
        .await;
    Json(said)
}

async fn stand_in(State(bridge): State<Bridge>, Json(said): Json<Value>) -> Json<Value> {
    Json(bridge.world.stand_in(said).await)
}

/// Whether the conversation was told it needs the yes, and whether the computer was since given models for the words.
async fn words(State(bridge): State<Bridge>, Json(said): Json<Value>) -> Json<Value> {
    let waiting = &bridge.waiting[said["app"].as_str().unwrap()];
    let told = notices(&bridge.world, &waiting.person, waiting.conversation).await;
    Json(json!({
        "asked": told.contains(&Notice::AskPlan { space: waiting.team }),
        "left": waiting.computer.token(waiting.conversation).is_some(),
    }))
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "drives Chrome: run it by hand"]
async fn page_walks_every_kind_of_sign_in() {
    let world = World::new().await;
    // Two people for each language, since one person starts only so many sign-ins at once.
    let mut apps = HashMap::new();
    let mut teams = HashMap::new();
    let mut waiting = HashMap::new();
    for (lang, name) in [
        ("it", "Sara"),
        ("it-2", "Giulia"),
        ("en", "Luca"),
        ("en-2", "Paolo"),
    ] {
        let person = world.person(name).await;
        let team = world.t.db.make_team(person.account, "Studio Nord").await;
        let team = team.unwrap();
        teams.insert(lang, team.0);
        apps.insert(
            lang.to_owned(),
            tokio::sync::Mutex::new(App::new(&world, &person).await),
        );
        if lang.ends_with("-2") {
            let db = &world.t.db;
            let (computer, token) = db.add_computer(person.account, "Portatile").await.unwrap();
            let conversation = asked(&world, &person, team, computer).await;
            let here = Waiting {
                computer: Computer::connect(&world, computer, &token).await,
                person,
                team,
                conversation,
            };
            waiting.insert(lang.to_owned(), here);
        }
    }
    let bridge = Bridge {
        world: Arc::new(world),
        apps: Arc::new(apps),
        waiting: Arc::new(waiting),
    };
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let served = tokio::spawn(
        axum::serve(
            listener,
            Router::new()
                .route("/invoke", post(invoke))
                .route("/stand-in", post(stand_in))
                .route("/words", post(words))
                .with_state(bridge.clone()),
        )
        .into_future(),
    );
    let status = tokio::process::Command::new("pnpm")
        .args(["vitest", "run", "apps/app/src/models.real.test.ts"])
        .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../.."))
        .env("VERA_BRIDGE", format!("http://{address}"))
        .env("VERA_TEAMS", json!(teams).to_string())
        .env(
            "VERA_SLOW",
            std::env::var("VERA_SLOW").unwrap_or_else(|_| "6".into()),
        )
        .status()
        .await
        .unwrap();
    served.abort();
    assert!(status.success(), "the page's walk failed");
    let Bridge {
        world,
        apps,
        waiting,
    } = bridge;
    drop((apps, waiting));
    if let Some(world) = Arc::into_inner(world) {
        world.end().await;
    }
}
