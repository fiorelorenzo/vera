//! Signing in to a provider from the app: start, what to show, answer, cancel, done, one shape for every provider. The
//! sign-in runs in the account service of the server that started it; what the app is shown and what the person types
//! go through the database, so that the app can ask any server, also after a phone that slept. It ends by itself
//! after ten minutes.

use super::{
    Models,
    api::{SWITCHED_OFF, known, models_of, no_service},
};
use crate::{
    App,
    accounts::{Fail, LATER, Person, UNKNOWN, may},
    limit::Doing,
};
use anyhow::Context;
use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::time::{self, Instant};
use uuid::Uuid;
use vera_database::{Connect, Connected, Database, SecretId, SignIn};
use vera_protocol::AccountId;

/// The person has as many sign-ins open as one may: they end one, or wait for it to end.
const SIGN_INS_OPEN: Fail = Fail::new(StatusCode::CONFLICT, "sign_ins_open");
/// How often the server running a sign-in looks at it.
const STEP: Duration = Duration::from_millis(200);
/// How often it says it is still there.
const HEARTBEAT: Duration = Duration::from_secs(5);
/// How long a request waits for a change before it answers as things are.
const WAITS: Duration = Duration::from_secs(25);

/// What the app is shown.
#[derive(Default, Serialize, Deserialize)]
struct View {
    /// `working`, `connected`, `cancelled`, `expired` or `failed`.
    status: String,
    /// A page to open, with what the provider says, the code to type there and where it sends back.
    show: Option<Value>,
    ask: Option<Value>,
    /// The address the provider sends the browser to, or the code on its page, can be given.
    paste: bool,
    /// What was pasted did not belong to this sign-in.
    rejected: bool,
    progress: Option<String>,
    /// Why it failed.
    error: Option<String>,
    /// The account it connected.
    account: Option<Uuid>,
}

impl View {
    fn new(status: &str) -> Self {
        Self {
            status: status.into(),
            ..Self::default()
        }
    }

    fn failed(why: &str) -> Self {
        Self {
            error: Some(why.into()),
            ..Self::new("failed")
        }
    }
}

/// The sign-in as the app gets it: what the row says, unless it ended without saying so.
fn shown(id: Uuid, sign_in: &SignIn) -> Result<Value, Fail> {
    let mut view: View = serde_json::from_str(&sign_in.view).map_err(Fail::fault)?;
    if !sign_in.over {
        if sign_in.cancelled {
            view = View::new("cancelled");
        } else if sign_in.expired {
            view = View::new("expired");
        } else if sign_in.silent {
            view = View::failed("interrupted");
        }
    }
    let mut shown = serde_json::to_value(view).map_err(Fail::fault)?;
    let about = json!({ "id": id, "way": sign_in.way, "provider": sign_in.provider, "version": sign_in.version });
    if let (Some(shown), Value::Object(about)) = (shown.as_object_mut(), about) {
        shown.extend(about);
    }
    Ok(shown)
}

async fn row(db: &Database, actor: AccountId, id: Uuid) -> Result<SignIn, Fail> {
    db.sign_in(actor, id).await?.ok_or(UNKNOWN)
}

/// The sign-in once it has changed since `seen`, or as it is after a while.
async fn next(db: &Database, actor: AccountId, id: Uuid, seen: i32) -> Result<Value, Fail> {
    let until = Instant::now() + WAITS;
    loop {
        let sign_in = row(db, actor, id).await?;
        let ended = sign_in.over || sign_in.cancelled || sign_in.expired || sign_in.silent;
        if sign_in.version > seen || ended || Instant::now() >= until {
            return shown(id, &sign_in);
        }
        time::sleep(STEP).await;
    }
}

#[derive(Deserialize)]
pub struct Start {
    way: String,
    /// The account this sign-in connects again.
    replaces: Option<Uuid>,
    /// The person's yes to what omp says of the risk to their account.
    #[serde(default)]
    accept_risk: bool,
}

pub async fn start(
    State(app): State<App>,
    Person(me): Person,
    Json(body): Json<Start>,
) -> Result<Response, Fail> {
    let models = models_of(&app)?;
    let actor = me.account;
    let providers = models.service.providers().await.map_err(no_service)?;
    let (provider, way) = providers
        .iter()
        .find_map(|p| {
            let way = p.ways.iter().find(|w| w.id == body.way)?;
            Some((p.provider.clone(), way.clone()))
        })
        .ok_or(UNKNOWN)?;
    if models.off(&provider) || models.off(&way.id) {
        return Err(SWITCHED_OFF);
    }
    let replaces = body.replaces.map(SecretId);
    if let Some(id) = replaces {
        let account = app.db.provider_account(actor, id).await?;
        account.filter(|a| a.provider == provider).ok_or(UNKNOWN)?;
    }
    if let Some(warning) = &way.warning {
        if !body.accept_risk {
            let refused = json!({ "error": "risk", "warning": warning });
            return Ok((StatusCode::CONFLICT, Json(refused)).into_response());
        }
        app.db.accept_risk(actor, &provider, warning).await?;
    }
    may(&app, Doing::SigningIn(actor))?;
    let id = Uuid::now_v7();
    let view = serde_json::to_string(&View::new("working")).map_err(Fail::fault)?;
    // Written first: the person's own open ones are counted before the service starts a process for one more.
    let room = app
        .db
        .start_sign_in(actor, id, &provider, &way.id, replaces, &view)
        .await?;
    if !room {
        return Err(SIGN_INS_OPEN);
    }
    let started = models.service.start_sign_in(&way.id).await;
    let service_id = match started {
        Ok(Some(service_id)) => service_id,
        not => {
            let view = serde_json::to_string(&View::failed("interrupted")).map_err(Fail::fault)?;
            app.db.show_sign_in(actor, id, Some(&view), true).await?;
            return Err(not.map_or_else(no_service, |_| LATER));
        }
    };
    let driver = Driver {
        db: app.db.clone(),
        models,
        actor,
        id,
        provider,
        way: way.id,
        replaces,
        service_id,
    };
    tokio::spawn(driver.run());
    // With something to show, where the provider is quick enough.
    let first = next(&app.db, actor, id, 0).await?;
    Ok((StatusCode::CREATED, Json(first)).into_response())
}

/// The sign-ins that still go on, for an app that slept or was closed.
pub async fn open(State(app): State<App>, Person(me): Person) -> Result<Json<Vec<Value>>, Fail> {
    models_of(&app)?;
    let mut open = Vec::new();
    for id in app.db.open_sign_ins(me.account).await? {
        open.push(shown(id, &row(&app.db, me.account, id).await?)?);
    }
    Ok(Json(open))
}

#[derive(Deserialize)]
pub struct Seen {
    seen: Option<i32>,
}

pub async fn show(
    State(app): State<App>,
    Person(me): Person,
    Path(id): Path<Uuid>,
    Query(Seen { seen }): Query<Seen>,
) -> Result<Json<Value>, Fail> {
    models_of(&app)?;
    Ok(Json(
        next(&app.db, me.account, id, seen.unwrap_or(-1)).await?,
    ))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Typed {
    Answer(String),
    Paste(String),
}

pub async fn tell(
    State(app): State<App>,
    Person(me): Person,
    Path(id): Path<Uuid>,
    Json(typed): Json<Typed>,
) -> Result<StatusCode, Fail> {
    let models = models_of(&app)?;
    // Sealed at once: it can be a key, or the code of a return.
    let command = serde_json::to_vec(&typed).map_err(Fail::fault)?;
    app.db
        .tell_sign_in(&models.keys, me.account, id, &command)
        .await
        .map_err(known)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn cancel(
    State(app): State<App>,
    Person(me): Person,
    Path(id): Path<Uuid>,
) -> Result<StatusCode, Fail> {
    models_of(&app)?;
    // One that is over has nothing left to cancel, and one of somebody else is not there.
    row(&app.db, me.account, id).await?;
    app.db.cancel_sign_in(me.account, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// What runs one sign-in to its end.
struct Driver {
    db: Database,
    models: Arc<Models>,
    actor: AccountId,
    id: Uuid,
    provider: String,
    way: String,
    replaces: Option<SecretId>,
    service_id: String,
}

impl Driver {
    async fn run(self) {
        let end = match self.follow().await {
            Ok(Some(view)) => view,
            // Gone with its account.
            Ok(None) => {
                self.models.service.cancel(&self.service_id).await;
                return;
            }
            Err(error) => {
                tracing::warn!("a sign-in stopped: {error:#}");
                View::failed("interrupted")
            }
        };
        if end.status != "connected" {
            self.models.service.cancel(&self.service_id).await;
        }
        if let Err(error) = self.write(&end, true).await {
            tracing::warn!("the end of a sign-in was not written: {error:#}");
        }
    }

    async fn write(&self, view: &View, over: bool) -> anyhow::Result<()> {
        let view = serde_json::to_string(view)?;
        self.db
            .show_sign_in(self.actor, self.id, Some(&view), over)
            .await?;
        Ok(())
    }

    /// Passes between the person and the service until the sign-in ends.
    async fn follow(&self) -> anyhow::Result<Option<View>> {
        let mut seen = 0;
        let mut heard = Instant::now();
        loop {
            time::sleep(STEP).await;
            let Some(sign_in) = self.db.sign_in(self.actor, self.id).await? else {
                return Ok(None);
            };
            if sign_in.cancelled {
                return Ok(Some(View::new("cancelled")));
            }
            if sign_in.expired {
                return Ok(Some(View::new("expired")));
            }
            if self.models.off(&self.provider) || self.models.off(&self.way) {
                return Ok(Some(View::failed("switched_off")));
            }
            if sign_in.told
                && let Some(typed) = self
                    .db
                    .take_sign_in_command(&self.models.keys, self.actor, self.id)
                    .await?
            {
                self.models
                    .service
                    .tell(&self.service_id, typed.expose())
                    .await?;
            }
            let state = self.models.service.sign_in(&self.service_id).await?;
            if state.version != seen {
                seen = state.version;
                let mut view = View {
                    status: state.status,
                    show: state.show,
                    ask: state.ask,
                    paste: state.paste,
                    rejected: state.rejected,
                    progress: state.progress,
                    error: state.error,
                    account: None,
                };
                match view.status.as_str() {
                    "working" => {
                        self.write(&view, false).await?;
                        heard = Instant::now();
                    }
                    "connected" => {
                        let done = state.done.context("no credential came")?;
                        view.account = Some(self.connect(done).await?.0);
                        return Ok(Some(view));
                    }
                    _ => return Ok(Some(view)),
                }
            } else if heard.elapsed() >= HEARTBEAT {
                self.db
                    .show_sign_in(self.actor, self.id, None, false)
                    .await?;
                heard = Instant::now();
            }
        }
    }

    /// Seals what the sign-in gave, as the account of whoever signed in.
    async fn connect(&self, done: super::service::Done) -> anyhow::Result<SecretId> {
        let _under_way = self.models.under_way.read().await;
        let connected = match done.credential.get("type").and_then(Value::as_str) {
            Some("api_key") => Connected::Key,
            _ => Connected::SignIn,
        };
        let connect = Connect {
            provider: &self.provider,
            way: &self.way,
            connected,
            who: done.facts.who.as_deref(),
            times: done.facts.times(),
            replaces: self.replaces,
        };
        let credential = serde_json::to_vec(&done.credential)?;
        Ok(self
            .db
            .connect_provider(&self.models.keys, self.actor, connect, &credential)
            .await?)
    }
}
