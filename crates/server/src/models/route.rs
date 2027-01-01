//! The model, as a runner reaches it: its token in, the answer streamed out. The token names providers of one person;
//! what pays is an account of that person and of nobody else. Taken back, over, its account removed or its provider
//! switched off, the answer under way ends at once, without the words that close a whole one.

use super::{LARGEST_REQUEST, Models, Running, SENDS_WITHIN, Stop, Unusable};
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
    sync::{OwnedSemaphorePermit, Semaphore, broadcast, mpsc},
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

/// Why a runner's request was not read.
enum Unread {
    /// Too large, or cut off on its way.
    Broken,
    TooSlow,
    /// The server holds as many requests as it may, and none made room in time.
    NoRoom,
}

/// The whole body, sent within `within`, and a share of `room` as large as it is: kept until the body is let go, so
/// that requests sent together, or a byte at a time, never fill the server's memory.
async fn read(
    body: Body,
    length: Option<u64>,
    room: Arc<Semaphore>,
    within: Duration,
) -> Result<(Bytes, OwnedSemaphorePermit), Unread> {
    const SHARE: usize = 1 << 20;
    let largest = LARGEST_REQUEST as u64;
    // Its length, where it says it; the most it may be, where it does not.
    let size = length.unwrap_or(largest).min(largest) as usize;
    let shares = u32::try_from(size.div_ceil(SHARE).max(1)).unwrap_or(u32::MAX);
    let until = Instant::now() + within;
    let held = time::timeout_at(until, room.acquire_many_owned(shares))
        .await
        .ok()
        .and_then(Result::ok)
        .ok_or(Unread::NoRoom)?;
    match time::timeout_at(until, axum::body::to_bytes(body, LARGEST_REQUEST)).await {
        Ok(Ok(bytes)) => Ok((bytes, held)),
        Ok(Err(_)) => Err(Unread::Broken),
        Err(_) => Err(Unread::TooSlow),
    }
}

/// The answer as it comes, carried by a task of its own: a cut is heard, and the account's place is free, also while
/// the runner reads nothing. Cut, the answer just ends, and the connection to the account service goes with it, so
/// that the provider is told to stop.
fn relay(
    mut upstream: BoxStream<'static, reqwest::Result<Bytes>>,
    mut cutter: Cutter,
    running: Running,
) -> Body {
    let (to, from) = mpsc::channel(1);
    tokio::spawn(async move {
        let _running = running;
        loop {
            let chunk = tokio::select! {
                biased;
                () = cutter.cut() => break,
                () = to.closed() => break,
                chunk = upstream.next() => match chunk {
                    Some(chunk) => chunk,
                    None => break,
                },
            };
            tokio::select! {
                biased;
                () = cutter.cut() => break,
                sent = to.send(chunk) => if sent.is_err() { break },
            }
        }
    });
    Body::from_stream(stream::unfold(from, |mut from| async move {
        from.recv().await.map(|chunk| (chunk, from))
    }))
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
    let mut cutter = Cutter {
        stops,
        ends: Instant::now() + grant.lasts,
        token: grant.id,
        account: account.id,
        provider: provider.into(),
        way: account.way.clone(),
    };
    let length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok()?.parse().ok());
    let read = tokio::select! {
        biased;
        () = cutter.cut() => return not_valid(),
        read = read(body, length, models.room.clone(), SENDS_WITHIN) => read,
    };
    let (body, held) = match read {
        Ok(read) => read,
        Err(Unread::Broken) => {
            return refuse(
                StatusCode::PAYLOAD_TOO_LARGE,
                "request_too_large",
                "the request is too large or was cut off",
            );
        }
        Err(Unread::TooSlow) => {
            return refuse(
                StatusCode::REQUEST_TIMEOUT,
                "invalid_request_error",
                "the request took too long to arrive",
            );
        }
        Err(Unread::NoRoom) => return fault("too many requests are being read at once"),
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
    // The request's bytes went with it: their share of the room is free.
    drop(held);
    let body = relay(answer.bytes_stream().boxed(), cutter, running);
    response.body(body).unwrap_or_else(fault)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    /// A body of which one piece comes, and never the rest.
    fn stalled() -> Body {
        let first = stream::once(async { Ok::<_, std::convert::Infallible>(Bytes::from("{")) });
        Body::from_stream(first.chain(stream::pending()))
    }

    #[tokio::test]
    async fn a_request_that_does_not_arrive_is_let_go_and_only_so_many_are_held_at_once() {
        let room = Arc::new(Semaphore::new(40));
        let soon = Duration::from_millis(100);
        let slow = read(stalled(), Some(10), room.clone(), soon).await;
        assert!(matches!(slow, Err(Unread::TooSlow)));
        assert_eq!(room.available_permits(), 40, "its share is free again");

        // One that says no length may be the largest there is, and takes that much room.
        let (_, held) = read(Body::from("{}"), None, room.clone(), soon)
            .await
            .unwrap_or_else(|_| panic!("not read"));
        assert_eq!(room.available_permits(), 8);
        let second = read(Body::from("{}"), None, room.clone(), soon).await;
        assert!(matches!(second, Err(Unread::NoRoom)));
        drop(held);
        assert!(read(Body::from("{}"), None, room, soon).await.is_ok());
    }
}
