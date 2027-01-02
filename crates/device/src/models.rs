//! The accounts of the person's models: the providers they can connect, their accounts, their yes for a team, and the
//! sign-ins under way. The server runs a sign-in; this device follows it, so that it is shown again after the app was
//! closed, and listens where the provider sends the browser back.
//!
//! Nothing secret passes through here but what the person types, on its way to the server: it is never kept or logged.

use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::{Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, watch};
use tokio::task::AbortHandle;
use tokio::time::{self, sleep};
use ts_rs::TS;
use uuid::Uuid;
use vera_protocol::{
    AccountLabel, AgentId, ConversationId, GoOnPaid, ModelAccount, ModelChoice, ModelChoices,
    ModelProvider, ModelSignIn, ModelUsage, PaidGoesOn, SignInStatus, SignInTyped, SpaceId,
    StartSignIn,
};

use crate::account::{Api, Failure, refusal};
use crate::gate::{Gate, Session, lock};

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
}

impl Following {
    fn change(&self, id: Uuid, change: impl FnOnce(&mut SigningIn)) {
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
        self.following.shown.subscribe()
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
                sign_in,
                offline: false,
                listening: false,
            });
        });
        let task = tokio::spawn(follow(self.clone(), session.clone(), id));
        tasks.insert(id, task.abort_handle());
    }
}

/// Asks how the sign-in stands, again at every change, until it ends.
async fn follow(gate: Arc<Gate>, session: Session, id: Uuid) {
    let Ok(api) = Api::new(&session.server) else {
        return;
    };
    let path = format!("/api/models/sign-ins/{id}");
    let mut pause = FIRST_PAUSE;
    // Dropped when this ends, it stops the listening.
    let mut listening: Option<oneshot::Sender<()>> = None;
    loop {
        let now = gate
            .following
            .shown
            .borrow()
            .iter()
            .find(|held| held.sign_in.id == id)
            .map(|held| held.sign_in.clone());
        let Some(now) = now else { break };
        if now.status != SignInStatus::Working {
            break;
        }
        if listening.is_none()
            && let Some(back) = now
                .show
                .as_ref()
                .and_then(|show| show.returns_to.as_deref())
            && let Some(returned) = Return::listen(back).await
        {
            let (stop, stopped) = oneshot::channel();
            tokio::spawn(returned.catch(api.clone(), session.token.clone(), path.clone(), stopped));
            listening = Some(stop);
            gate.following.change(id, |held| held.listening = true);
        }
        let seen = format!("{path}?seen={}", now.version);
        let answer = api
            .sign_in(Method::GET, &seen, &session.token, None::<&()>)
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
                gate.following.change(id, |held| {
                    held.sign_in = sign_in;
                    held.offline = false;
                });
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
    gate.following.change(id, |held| held.listening = false);
}

/// The address on this device where a provider sends the browser back, and who listens there.
struct Return {
    address: Url,
    listeners: Vec<TcpListener>,
}

/// What the browser is shown, in both languages: this page is not the app's, and does not know which one it is in.
const RETURNED: &str = "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">\
<title>Vera</title><p lang=it>Fatto. Torna in Vera.<p lang=en>Done. Go back to Vera.";
const NOT_RETURNED: &str = "<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\">\
<title>Vera</title><p lang=it>Vera non ha raggiunto il server. Copia l'indirizzo di questa pagina e incollalo in Vera.\
<p lang=en>Vera could not reach the server. Copy this page's address and paste it in Vera.";
/// A request of a browser is smaller than this.
const LARGEST_REQUEST: usize = 16 * 1024;
const REQUEST_PATIENCE: Duration = Duration::from_secs(10);

impl Return {
    /// Nothing for an address that is not on this device, or whose port another program holds: the person then pastes
    /// the address themselves.
    async fn listen(address: &str) -> Option<Self> {
        let address = Url::parse(address).ok()?;
        if address.scheme() != "http"
            || !matches!(address.host_str(), Some("localhost" | "127.0.0.1"))
        {
            return None;
        }
        let port = address.port()?;
        // A browser takes `localhost` for either: a program holding one of the two would get the return.
        let mut listeners = vec![TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.ok()?];
        match TcpListener::bind((Ipv6Addr::LOCALHOST, port)).await {
            Ok(listener) => listeners.push(listener),
            Err(error) if error.kind() == io::ErrorKind::AddrInUse => return None,
            // A device with no IPv6.
            Err(_) => {}
        }
        Some(Self { address, listeners })
    }

    async fn accept(&self) -> io::Result<TcpStream> {
        let first = &self.listeners[0];
        let Some(second) = self.listeners.get(1) else {
            return first.accept().await.map(|(stream, _)| stream);
        };
        tokio::select! {
            accepted = first.accept() => accepted,
            accepted = second.accept() => accepted,
        }
        .map(|(stream, _)| stream)
    }

    /// Hands the server each return to the address, until `stop` is dropped.
    async fn catch(self, api: Api, token: String, path: String, mut stop: oneshot::Receiver<()>) {
        loop {
            let stream = tokio::select! {
                _ = &mut stop => return,
                stream = self.accept() => stream,
            };
            let Ok(stream) = stream else {
                sleep(FIRST_PAUSE).await;
                continue;
            };
            // One that is slow or wrong holds the next for no longer than this.
            let _ = time::timeout(REQUEST_PATIENCE, self.answer(stream, &api, &token, &path)).await;
        }
    }

    async fn answer(
        &self,
        mut stream: TcpStream,
        api: &Api,
        token: &str,
        path: &str,
    ) -> io::Result<()> {
        let mut request = Vec::new();
        let mut part = [0; 2048];
        while !request.windows(4).any(|end| end == b"\r\n\r\n") {
            let read = stream.read(&mut part).await?;
            if read == 0 || request.len() + read > LARGEST_REQUEST {
                return Ok(());
            }
            request.extend_from_slice(&part[..read]);
        }
        let (status, page) = match returned(&self.address, &request) {
            Some(arrived) => {
                let typed = SignInTyped::Paste(arrived.into());
                let told = api.hand(Method::POST, path, token, &typed).await;
                match told {
                    Ok(()) => ("200 OK", RETURNED),
                    Err(_) => ("502 Bad Gateway", NOT_RETURNED),
                }
            }
            // A browser also asks for an icon.
            None => ("404 Not Found", ""),
        };
        let head = format!(
            "HTTP/1.1 {status}\r\ncontent-type: text/html; charset=utf-8\r\ncontent-length: {}\r\n\
             cache-control: no-store\r\nreferrer-policy: no-referrer\r\nconnection: close\r\n\r\n",
            page.len()
        );
        stream.write_all(head.as_bytes()).await?;
        stream.write_all(page.as_bytes()).await?;
        stream.shutdown().await
    }
}

/// The address the browser was sent to, when the request is a return to `address`.
fn returned(address: &Url, request: &[u8]) -> Option<Url> {
    let line = request.split(|&byte| byte == b'\r').next()?;
    let line = std::str::from_utf8(line).ok()?;
    let target = line.strip_prefix("GET ")?.split(' ').next()?;
    // Only a path of this address: `//host/...` would be read as another one.
    if !target.starts_with('/') || target.starts_with("//") {
        return None;
    }
    let arrived = address.join(target).ok()?;
    (arrived.path() == address.path() && arrived.query().is_some()).then_some(arrived)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_return_to_the_address_of_the_sign_in_is_one() {
        let address =
            Url::parse("http://localhost:54545/callback").unwrap_or_else(|e| panic!("{e}"));
        let of = |line: &str| {
            returned(
                &address,
                format!("{line}\r\nHost: localhost\r\n\r\n").as_bytes(),
            )
            .map(String::from)
        };
        assert_eq!(
            of("GET /callback?code=abc&state=s HTTP/1.1").as_deref(),
            Some("http://localhost:54545/callback?code=abc&state=s")
        );
        for other in [
            "GET /callback HTTP/1.1",
            "GET /favicon.ico HTTP/1.1",
            "POST /callback?code=abc HTTP/1.1",
            "GET //evil.example/callback?code=abc HTTP/1.1",
            "GET http://evil.example/callback?code=abc HTTP/1.1",
        ] {
            assert_eq!(of(other), None, "{other}");
        }
    }
}
