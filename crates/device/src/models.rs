//! The accounts of the person's models: the providers they can connect, their accounts, their yes for a team, and the
//! sign-ins under way. The server runs a sign-in; this device follows it, so that it is shown again after the app was
//! closed, and listens where the provider sends the browser back (`returned`).
//!
//! Nothing secret passes through here but what the person types, on its way to the server: it is never kept or logged.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use tokio::task::AbortHandle;
use tokio::time::sleep;
use ts_rs::TS;
use uuid::Uuid;
use vera_protocol::{
    AccountLabel, AgentId, ConversationId, GoOnPaid, ModelAccount, ModelChoice, ModelChoices,
    ModelProvider, ModelSignIn, ModelUsage, PaidGoesOn, SignInStatus, SignInTyped, SpaceId,
    StartSignIn,
};

use crate::account::{Api, Failure, refusal};
use crate::gate::{Gate, Session, lock};
use crate::returned::{self, Listening};

/// A sign-in as the page shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct SigningIn {
    pub sign_in: ModelSignIn,
    /// The server does not answer now: it is asked again.
    pub offline: bool,
    /// This device listens where the provider sends the browser back.
    pub listening: bool,
}

/// What came of asking for a sign-in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "is", rename_all = "snake_case")]
#[ts(export)]
pub enum Started {
    Going {
        id: Uuid,
    },
    /// The person has to say yes to these words first.
    Risk {
        warning: String,
    },
}

#[derive(Deserialize)]
struct Refused {
    error: String,
    warning: String,
}

/// The sign-ins this device follows.
#[derive(Default)]
pub(crate) struct Following {
    shown: watch::Sender<Vec<SigningIn>>,
    tasks: Mutex<HashMap<Uuid, AbortHandle>>,
    pub(crate) returns: Listening,
    /// The ones the person began on this device and has not seen connected yet.
    here: Mutex<HashSet<Uuid>>,
    connected: watch::Sender<u32>,
}

impl Following {
    pub(crate) fn watch(&self) -> watch::Receiver<Vec<SigningIn>> {
        self.shown.subscribe()
    }

    pub(crate) fn change(&self, id: Uuid, change: impl FnOnce(&mut SigningIn)) {
        self.shown.send_if_modified(|shown| {
            let Some(held) = shown.iter_mut().find(|held| held.sign_in.id == id) else {
                return false;
            };
            let before = held.clone();
            change(held);
            *held != before
        });
    }

    fn drop_one(&self, id: Uuid) {
        if let Some(task) = lock(&self.tasks).remove(&id) {
            task.abort();
        }
        self.shown.send_modify(|shown| {
            shown.retain(|held| held.sign_in.id != id);
        });
    }

    /// Lets all of them go, as when the person signs out of this device.
    pub(crate) fn clear(&self) {
        lock(&self.tasks).drain().for_each(|(_, task)| task.abort());
        lock(&self.returns)
            .drain()
            .for_each(|(_, task)| task.abort());
        lock(&self.here).clear();
        self.shown.send_modify(Vec::clear);
    }
}

fn choices_of(agent: Option<AgentId>) -> String {
    match agent {
        Some(agent) => format!("/api/models/choices?agent={}", agent.0),
        None => "/api/models/choices".into(),
    }
}

const FIRST_PAUSE: Duration = Duration::from_millis(500);
const LONGEST_PAUSE: Duration = Duration::from_secs(5);

impl Gate {
    pub async fn model_providers(&self) -> Result<Vec<ModelProvider>, Failure> {
        self.ask(Method::GET, "/api/models/providers", None::<&()>)
            .await
    }

    pub async fn model_accounts(&self) -> Result<Vec<ModelAccount>, Failure> {
        self.ask(Method::GET, "/api/models/accounts", None::<&()>)
            .await
    }

    /// What the plan of an account has left.
    pub async fn model_usage(&self, id: Uuid) -> Result<ModelUsage, Failure> {
        let path = format!("/api/models/accounts/{id}/usage");
        self.ask(Method::GET, &path, None::<&()>).await
    }

    pub async fn name_model_account(&self, id: Uuid, label: Option<String>) -> Result<(), Failure> {
        let path = format!("/api/models/accounts/{id}/label");
        self.done(Method::PUT, &path, Some(&AccountLabel { label }))
            .await
    }

    pub async fn remove_model_account(&self, id: Uuid) -> Result<(), Failure> {
        let path = format!("/api/models/accounts/{id}");
        match self.done(Method::DELETE, &path, None::<&()>).await {
            // Gone already, from another device.
            Err(Failure::Unknown) => Ok(()),
            done => done,
        }
    }

    /// The teams where the person said yes to their own plan.
    pub async fn team_plans(&self) -> Result<Vec<SpaceId>, Failure> {
        self.ask(Method::GET, "/api/models/plans", None::<&()>)
            .await
    }

    pub async fn set_team_plan(&self, space: SpaceId, yes: bool) -> Result<(), Failure> {
        let path = format!("/api/spaces/{}/plan", space.0);
        let method = if yes { Method::POST } else { Method::DELETE };
        self.done(method, &path, None::<&()>).await
    }

    /// Which models do each kind of work, for the person, or for one of their agents.
    pub async fn model_choices(&self, agent: Option<AgentId>) -> Result<ModelChoices, Failure> {
        self.ask(Method::GET, &choices_of(agent), None::<&()>).await
    }

    /// Takes a choice, and says what each kind of work gets from it.
    pub async fn set_model_choice(
        &self,
        agent: Option<AgentId>,
        choice: &ModelChoice,
    ) -> Result<ModelChoices, Failure> {
        self.ask(Method::PUT, &choices_of(agent), Some(choice))
            .await
    }

    /// The agent takes the person's own choice again.
    pub async fn forget_model_choice(&self, agent: AgentId) -> Result<(), Failure> {
        self.done(Method::DELETE, &choices_of(Some(agent)), None::<&()>)
            .await
    }

    /// Whether the chains go on with what is paid by use when the plans cannot, and what each kind of work gets then.
    pub async fn set_paid_goes_on(&self, on: bool) -> Result<ModelChoices, Failure> {
        let path = "/api/models/choices/paid";
        self.ask(Method::PUT, path, Some(&PaidGoesOn { on })).await
    }

    /// A job that waits for its plan goes on with what is paid by use: this one, or from now on every one.
    pub async fn go_on_job(
        &self,
        conversation: ConversationId,
        always: bool,
    ) -> Result<(), Failure> {
        let path = format!("/api/models/jobs/{}/paid", conversation.0);
        self.done(Method::POST, &path, Some(&GoOnPaid { always }))
            .await
    }

    /// The yes of one job, taken back.
    pub async fn stop_paying(&self, conversation: ConversationId) -> Result<(), Failure> {
        let path = format!("/api/models/jobs/{}/paid", conversation.0);
        self.done(Method::DELETE, &path, None::<&()>).await
    }

    /// The sign-ins under way and the ones that ended and were not dismissed, now and after every change.
    pub fn model_sign_ins(&self) -> watch::Receiver<Vec<SigningIn>> {
        self.following.watch()
    }

    /// Grows when a sign-in that the person is making on this device has connected its account, so that the app can
    /// come back in front of the browser.
    pub fn model_connections(&self) -> watch::Receiver<u32> {
        self.following.connected.subscribe()
    }

    /// Follows again the sign-ins that the server still has open.
    pub async fn resume_model_sign_ins(self: &Arc<Self>) -> Result<(), Failure> {
        let session = self.session().ok_or(Failure::SignedOut)?;
        let open: Vec<ModelSignIn> = self
            .ask(Method::GET, "/api/models/sign-ins", None::<&()>)
            .await?;
        for sign_in in open {
            self.follow(&session, sign_in);
        }
        Ok(())
    }

    pub async fn start_model_sign_in(
        self: &Arc<Self>,
        start: StartSignIn,
    ) -> Result<Started, Failure> {
        let session = self.session().ok_or(Failure::SignedOut)?;
        let api = Api::new(&session.server)?;
        let answer = api
            .sign_in(
                Method::POST,
                "/api/models/sign-ins",
                &session.token,
                Some(&start),
            )
            .await;
        let (status, body) = match answer {
            Ok(answer) => answer,
            Err(failure) => {
                // The reply was lost: it may be open all the same, and is then followed.
                let _ = self.resume_model_sign_ins().await;
                return Err(failure);
            }
        };
        if status == StatusCode::CREATED {
            let sign_in: ModelSignIn =
                serde_json::from_slice(&body).map_err(|_| Failure::Failed)?;
            let id = sign_in.id;
            lock(&self.following.here).insert(id);
            self.follow(&session, sign_in);
            return Ok(Started::Going { id });
        }
        if status == StatusCode::CONFLICT
            && let Ok(refused) = serde_json::from_slice::<Refused>(&body)
            && refused.error == "risk"
        {
            return Ok(Started::Risk {
                warning: refused.warning,
            });
        }
        let failure = refusal(status, &body);
        if failure == Failure::SignedOut {
            self.ended(&session.token).await;
        }
        Err(failure)
    }

    /// Gives the sign-in what the person typed: an answer to its question, or the address or code of the provider.
    pub async fn tell_model_sign_in(&self, id: Uuid, typed: SignInTyped) -> Result<(), Failure> {
        let path = format!("/api/models/sign-ins/{id}");
        self.done(Method::POST, &path, Some(&typed)).await
    }

    pub async fn cancel_model_sign_in(&self, id: Uuid) -> Result<(), Failure> {
        let path = format!("/api/models/sign-ins/{id}");
        match self.done(Method::DELETE, &path, None::<&()>).await {
            Ok(()) | Err(Failure::Unknown) => {
                self.following.drop_one(id);
                Ok(())
            }
            failed => failed,
        }
    }

    /// Stops showing a sign-in that has ended.
    pub fn forget_model_sign_in(&self, id: Uuid) {
        self.following.drop_one(id);
    }

    fn follow(self: &Arc<Self>, session: &Session, sign_in: ModelSignIn) {
        let id = sign_in.id;
        let mut tasks = lock(&self.following.tasks);
        // Signed out while it was asked: nothing of it is for whoever comes next.
        if !self.session().is_some_and(|now| now.token == session.token) {
            return;
        }
        if tasks.contains_key(&id) {
            return;
        }
        // A page that comes back here is shown only once this device listens for it: the app opens it at once.
        let mut unheard = sign_in.clone();
        unheard.show.take_if(|page| page.returns_to.is_some());
        // The server keeps one sign-in of a provider going: an earlier one of it is shown no more.
        self.following.shown.send_modify(|shown| {
            shown.retain(|held| {
                let keep = held.sign_in.provider != sign_in.provider;
                if !keep && let Some(task) = tasks.remove(&held.sign_in.id) {
                    task.abort();
                }
                keep
            });
            shown.push(SigningIn {
                sign_in: unheard,
                offline: false,
                listening: false,
            });
        });
        let task = tokio::spawn(follow(self.clone(), session.clone(), sign_in));
        tasks.insert(id, task.abort_handle());
    }
}

/// Asks how the sign-in stands, again at every change, until it ends.
async fn follow(gate: Arc<Gate>, session: Session, first: ModelSignIn) {
    let Ok(api) = Api::new(&session.server) else {
        return;
    };
    let id = first.id;
    let path = format!("/api/models/sign-ins/{id}");
    let mut pause = FIRST_PAUSE;
    let mut tried = false;
    // The browser comes back to this device.
    let mut heard = false;
    let mut news = Some(first);
    let mut seen = 0;
    loop {
        if let Some(sign_in) = news.take() {
            seen = sign_in.version;
            let status = sign_in.status;
            let back = sign_in
                .show
                .as_ref()
                .and_then(|page| Some((page, page.returns_to.as_deref()?)));
            let listening = match back {
                Some((page, back)) if !tried && status == SignInStatus::Working => {
                    tried = true;
                    heard = returned::listen(&gate, &session, id, page, back).await;
                    Some(heard)
                }
                _ => None,
            };
            gate.following.change(id, |held| {
                held.listening = listening.unwrap_or(held.listening);
                held.sign_in = sign_in;
                held.offline = false;
            });
            // Begun here, or heard here also by an app that was closed meanwhile: the person is on this device.
            if status == SignInStatus::Connected
                && (lock(&gate.following.here).remove(&id) || heard)
            {
                gate.following.connected.send_modify(|times| *times += 1);
            }
            if status != SignInStatus::Working {
                break;
            }
        }
        let changed = format!("{path}?seen={seen}");
        let answer = api
            .sign_in(Method::GET, &changed, &session.token, None::<&()>)
            .await
            .and_then(|(status, body)| {
                if !status.is_success() {
                    return Err(refusal(status, &body));
                }
                serde_json::from_slice::<ModelSignIn>(&body).map_err(|_| Failure::Failed)
            });
        match answer {
            Ok(sign_in) => {
                pause = FIRST_PAUSE;
                news = Some(sign_in);
            }
            Err(Failure::Unknown) => {
                gate.following.drop_one(id);
                break;
            }
            Err(Failure::SignedOut) => {
                // Apart: leaving the session stops this task.
                let gate = gate.clone();
                let token = session.token.clone();
                tokio::spawn(async move { gate.ended(&token).await });
                break;
            }
            Err(_) => {
                gate.following.change(id, |held| held.offline = true);
                sleep(pause).await;
                pause = (pause * 2).min(LONGEST_PAUSE);
            }
        }
    }
}
