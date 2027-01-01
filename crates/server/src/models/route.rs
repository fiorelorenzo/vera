//! The model, as a runner reaches it: its token in, the answer streamed out. The token names providers of one person;
//! what pays is an account of that person and of nobody else. Taken back, over, its account removed or its provider
//! switched off, the answer under way ends at once, without the words that close a whole one.

use super::{LARGEST_REQUEST, Models, Running, Stop, Unusable};
use crate::App;
use axum::{
    Json,
    body::{Body, Bytes},
    extract::{Path, Request as Incoming, State},
    http::{HeaderName, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::{StreamExt, stream, stream::BoxStream};
use serde_json::json;
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::broadcast,
    time::{self, Instant},
};
use vera_database::{Connected, ProviderAccount, SecretId, Thing, TokenId};
use vera_protocol::AccountId;

/// What a runner may ask, and nothing else of the account: a model, and the list of them.
const INFERENCE: &[(Method, &str)] = &[
    (Method::GET, "v1/models"),
    (Method::GET, "v1/pi/models"),
    (Method::POST, "v1/pi/stream"),
    (Method::POST, "v1/chat/completions"),
    (Method::POST, "v1/messages"),
    (Method::POST, "v1/responses"),
];

/// The headers of a request that say something about what is asked. Everything else, cookies and proofs first of all,
/// stays here.
const PASSED: &[&str] = &[
    "content-type",
    "content-encoding",
    "accept",
    "anthropic-version",
    "anthropic-beta",
    "x-session-id",
    "idempotency-key",
];
const ANSWERED: &[&str] = &["content-type", "retry-after", "x-request-id", "request-id"];

/// An error in the words a model's client reads.
fn refuse(status: StatusCode, kind: &str, message: &str) -> Response {
    let body = json!({ "type": "error", "error": { "type": kind, "message": message } });
    (status, Json(body)).into_response()
}

fn not_valid() -> Response {
    refuse(
        StatusCode::UNAUTHORIZED,
        "authentication_error",
        "this token is not valid",
    )
}

fn fault(cause: impl std::fmt::Display) -> Response {
    tracing::error!("a model request failed: {cause}");
    refuse(
        StatusCode::SERVICE_UNAVAILABLE,
        "api_error",
        "the model cannot be reached now",
    )
}

fn unusable(provider: &str, why: Unusable) -> Response {
    match why {
        Unusable::Expired(why) => refuse(
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            &format!(
                "Your {provider} access has ended ({why}). Connect it again in Vera, in Models and accounts."
            ),
        ),
        Unusable::Later(why) => fault(why),
        Unusable::Database(error) => fault(error),
    }
}

/// When the answer under way has to end.
struct Cutter {
    stops: broadcast::Receiver<Stop>,
    ends: Instant,
    token: TokenId,
    account: SecretId,
    provider: Arc<str>,
    way: String,
}

impl Cutter {
    /// Returns when it has to.
    async fn cut(&mut self) {
        loop {
            tokio::select! {
                biased;
                stop = self.stops.recv() => match stop {
                    Ok(Stop::Token(token)) if token == self.token => return,
                    Ok(Stop::Account(account)) if account == self.account => return,
                    Ok(Stop::Provider(id)) if id == self.provider || *id == *self.way => return,
                    Ok(Stop::Token(_) | Stop::Account(_) | Stop::Provider(_)) => {}
                    // Something was missed, or may have been.
                    Ok(Stop::All) | Err(_) => return,
                },
                () = time::sleep_until(self.ends) => return,
            }
        }
    }
}

/// The account that pays: the first one connected that works and has not reached its limit, else the first that
/// works, else the first, to say why not.
fn chosen(
    models: &Models,
    accounts: Vec<ProviderAccount>,
    provider: &str,
) -> Option<ProviderAccount> {
    let mut mine: Vec<_> = accounts
        .into_iter()
        .filter(|a| a.provider == provider && !models.off(&a.way))
        .collect();
    mine.sort_by_key(|a| (a.lost.is_some() || a.ended, a.limited_until.is_some()));
    mine.into_iter().next()
}

struct Request {
    method: Method,
    path: String,
    headers: reqwest::header::HeaderMap,
    body: Bytes,
}

async fn send(
    models: &Models,
    actor: AccountId,
    provider: &str,
    account: &ProviderAccount,
    credential: &[u8],
    request: &Request,
) -> anyhow::Result<reqwest::Response> {
    models
        .service
        .model(
            request.method.as_str(),
            &request.path,
            request.headers.clone(),
            actor,
            account.id,
            provider,
            credential,
            request.body.clone(),
        )
        .await
}

/// Sends the request with the account's credential, renewing it once when the provider refuses it, and keeps what the
/// provider said of the account.
async fn ask(
    app: &App,
    models: &Arc<Models>,
    actor: AccountId,
    account: ProviderAccount,
    request: Request,
) -> Result<reqwest::Response, Response> {
    let provider = account.provider.clone();
    let renewal = |why| unusable(&provider, why);
    let (mut account, credential) = models
        .credential(&app.db, actor, account, None)
        .await
        .map_err(renewal)?;
    let mut answer = send(
        models,
        actor,
        &provider,
        &account,
        credential.expose(),
        &request,
    )
    .await
    .map_err(fault)?;
    if answer.status() == reqwest::StatusCode::UNAUTHORIZED
        && account.connected == Connected::SignIn
    {
        let refused = Some(account.version);
        let (fresh, credential) = models
            .credential(&app.db, actor, account, refused)
            .await
            .map_err(renewal)?;
        account = fresh;
        answer = send(
            models,
            actor,
            &provider,
            &account,
            credential.expose(),
            &request,
        )
        .await
        .map_err(fault)?;
    }
    match answer.status() {
        // A key the provider refuses is no good any more. A sign-in it refuses even after a renewal still renews:
        // what it refused is the request, and the account stays.
        reqwest::StatusCode::UNAUTHORIZED if account.connected == Connected::Key => {
            app.db
                .lose_provider(
                    actor,
                    account.id,
                    account.version,
                    "the provider refuses it",
                )
                .await
                .map_err(fault)?;
        }
        reqwest::StatusCode::TOO_MANY_REQUESTS => {
            let seconds = answer
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok()?.parse().ok())
                .unwrap_or(60);
            app.db
                .limit_provider(actor, account.id, Duration::from_secs(seconds))
                .await
                .map_err(fault)?;
        }
        // The service's own refusal: the two do not have the same secret.
        reqwest::StatusCode::NETWORK_AUTHENTICATION_REQUIRED => {
            return Err(fault(
                "the account service does not take the server's secret",
            ));
        }
        _ => {}
    }
    Ok(answer)
}

struct Relay {
    upstream: BoxStream<'static, reqwest::Result<Bytes>>,
    cutter: Cutter,
    _running: Running,
}

/// The body is read only once the token was good: nobody else can have the server hold one.
pub async fn model(
    State(app): State<App>,
    Path((provider, path)): Path<(String, String)>,
    incoming: Incoming,
) -> Response {
    let (parts, body) = incoming.into_parts();
    let (method, headers) = (parts.method, parts.headers);
    let Some(models) = app.models.clone() else {
        return refuse(StatusCode::NOT_FOUND, "not_found_error", "no such route");
    };
    let Some(token) = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok()?.strip_prefix("Bearer "))
        .or_else(|| headers.get("x-api-key")?.to_str().ok())
    else {
        return not_valid();
    };
    if !INFERENCE.iter().any(|(m, p)| *m == method && *p == path) {
        return refuse(StatusCode::NOT_FOUND, "not_found_error", "no such route");
    }
    // Heard from before the token is looked at: what is taken back after it is not missed.
    let stops = models.stops.subscribe();
    let thing = Thing::Provider(provider.clone());
    let grant = match app.db.token_grant(token, &thing).await {
        Ok(Some(grant)) => grant,
        Ok(None) => return not_valid(),
        Err(error) => return fault(error),
    };
    if models.off(&provider) {
        let message = format!("{provider} is switched off on this server");
        return refuse(StatusCode::FORBIDDEN, "permission_error", &message);
    }
    let accounts = match app.db.provider_accounts(grant.account).await {
        Ok(accounts) => accounts,
        Err(error) => return fault(error),
    };
    let Some(account) = chosen(&models, accounts, &provider) else {
        let message = format!("no account of {provider} is connected");
        return refuse(StatusCode::UNAUTHORIZED, "authentication_error", &message);
    };
    let running = match models.start(account.id) {
        Ok(running) => running,
        Err(seconds) => {
            let mut answer = refuse(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "too many requests on this account at once",
            );
            answer
                .headers_mut()
                .insert(header::RETRY_AFTER, seconds.into());
            return answer;
        }
    };
    let Ok(body) = axum::body::to_bytes(body, LARGEST_REQUEST).await else {
        return refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            "request_too_large",
            "the request is too large or was cut off",
        );
    };
    let mut cutter = Cutter {
        stops,
        ends: Instant::now() + grant.lasts,
        token: grant.id,
        account: account.id,
        provider: provider.into(),
        way: account.way.clone(),
    };
    let request = Request {
        method,
        path,
        headers: PASSED
            .iter()
            .filter_map(|name| {
                let name = HeaderName::from_static(name);
                let value = headers.get(&name)?.clone();
                Some((name, value))
            })
            .collect(),
        body,
    };
    let answer = tokio::select! {
        biased;
        () = cutter.cut() => return not_valid(),
        answer = ask(&app, &models, grant.account, account, request) => match answer {
            Ok(answer) => answer,
            Err(refused) => return refused,
        },
    };

    let mut response = Response::builder().status(answer.status().as_u16());
    for name in ANSWERED {
        if let Some(value) = answer.headers().get(*name) {
            response = response.header(*name, value);
        }
    }
    let relay = Relay {
        upstream: answer.bytes_stream().boxed(),
        cutter,
        _running: running,
    };
    // Cut, the answer just ends: the connection to the account service goes with it, and the provider is told to stop.
    let body = stream::unfold(relay, |mut relay| async move {
        tokio::select! {
            biased;
            () = relay.cutter.cut() => None,
            chunk = relay.upstream.next() => chunk.map(|chunk| (chunk, relay)),
        }
    });
    response.body(Body::from_stream(body)).unwrap_or_else(fault)
}
