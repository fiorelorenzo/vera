//! The model, as a runner reaches it: its token in, the answer streamed out. The token of a job opens the accounts of
//! its chains, that of a person's device the providers it names; what pays is an account of that person and of nobody
//! else. Taken back, over, its account removed or its provider switched off, the answer under way ends at once,
//! without the words that close a whole one.

use super::{
    LARGEST_REQUEST, Models, Running, SENDS_WITHIN, Stop, Unusable,
    owned::{Owned, resolve},
};
use crate::{App, limit::lock};
use axum::{
    Json,
    body::{Body, Bytes},
    extract::{Path, Request as Incoming, State},
    http::{HeaderName, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::{StreamExt, stream, stream::BoxStream};
use serde_json::json;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    sync::{broadcast, mpsc},
    time::{self, Instant},
};
use vera_database::{Connected, Database, ModelReach, ProviderAccount, SecretId, TokenId};
use vera_protocol::{AccountId, ConversationId, Fault};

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

/// What is told in the conversation of a job when its account cannot answer and no other takes over. A token of no
/// conversation tells nobody.
#[derive(Clone)]
struct Teller {
    db: Database,
    models: Arc<Models>,
    person: AccountId,
    conversation: Option<ConversationId>,
    /// Those of the conversation's own chain, one for each of its models.
    own: Vec<SecretId>,
    /// The name the runner asks by, which the conversation says the account by.
    name: Arc<str>,
}

impl Teller {
    async fn say(&self, account: SecretId, fault: Fault) {
        let Some(conversation) = self.conversation else {
            return;
        };
        let told = async {
            let accounts = self.db.provider_accounts(self.person).await?;
            let free = accounts.iter().any(|a| {
                a.id != account
                    && self.own.contains(&a.id)
                    && !a.held
                    && self.models.fault(a).is_none()
            });
            // Who takes over says it, naming both, once omp has moved. What stops an account stops all its models.
            if free {
                return Ok(());
            }
            // Before the refusal reaches the computer: the turn it ends finds the job waiting.
            if let Fault::Limited {
                back_at: Some(back_at),
            } = fault
            {
                self.db
                    .wait_for_plan(self.person, conversation, account, back_at)
                    .await?;
            }
            // Without them nothing is known to be paid by use, and the line says the fault alone.
            if let Err(error) = self.models.providers().await {
                tracing::warn!("the providers cannot be asked: {error:#}");
            }
            let goes_on = self.db.paid_goes_on(self.person).await?;
            let mine = Owned::new(&self.models, &accounts, |_| None).going_on(goes_on);
            // A job that already takes what is paid by use is offered no yes.
            let paying = self.own.iter().any(|id| *id != account && mine.by_use(*id));
            let Some(refused) = mine.account(account) else {
                return Ok(());
            };
            let paid_off = !paying && mine.waits_for_yes(Some(account));
            let notice = mine.line(refused, fault, paid_off);
            self.db.notice_once(self.person, conversation, notice).await
        };
        if let Err(error) = told.await {
            tracing::warn!(
                "a conversation was not told of the account of {}: {error}",
                self.name
            );
        }
    }
}

/// When the answer under way has to end.
struct Cutter {
    stops: broadcast::Receiver<Stop>,
    ends: Instant,
    db: Database,
    person: AccountId,
    token: TokenId,
    account: SecretId,
    provider: Arc<str>,
    way: String,
}

impl Cutter {
    /// Returns when it has to, with what took the account away if that is why.
    async fn cut(&mut self) -> Option<Fault> {
        loop {
            tokio::select! {
                biased;
                stop = self.stops.recv() => match stop {
                    Ok(Stop::Token(token)) if token == self.token => return None,
                    Ok(Stop::Account(account)) if account == self.account => return Some(Fault::Removed),
                    Ok(Stop::Provider(id)) if id == self.provider || *id == *self.way => return Some(Fault::Off),
                    Ok(Stop::Token(_) | Stop::Account(_) | Stop::Provider(_)) => {}
                    // Something was missed, or may have been.
                    Ok(Stop::All) | Err(_) => return None,
                },
                // The token of a job is kept going while its computer holds the conversation: asked again at its
                // end, so that an answer that outlasts it goes on.
                () = time::sleep_until(self.ends) => match self.db.token_lasts(self.person, self.token).await {
                    Ok(Some(lasts)) if !lasts.is_zero() => self.ends = Instant::now() + lasts,
                    Ok(_) => return None,
                    // A database without room for a moment ends no answer: what is taken back is heard apart.
                    Err(error) => {
                        tracing::warn!("a token cannot be looked at: {error}");
                        self.ends = Instant::now() + Duration::from_secs(1);
                    }
                },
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
        .filter(|a| a.provider == provider && !a.held && !models.off(&a.way))
        .collect();
    mine.sort_by_key(|a| (a.lost.is_some() || a.ended, a.limited_until.is_some()));
    mine.into_iter().next()
}

/// The account that answers for `name`, with this token: a job's by the account the name stands for, among those of
/// its chains; a device's by a provider it names.
fn answers(
    models: &Models,
    reach: &ModelReach,
    accounts: Vec<ProviderAccount>,
    name: &str,
) -> Option<ProviderAccount> {
    if reach.providers.iter().any(|p| p == name) {
        return chosen(models, accounts, name);
    }
    let account = resolve(&accounts, name)?;
    (reach.accounts.contains(&account.id) && !models.off(&account.way)).then(|| account.clone())
}

struct Request {
    name: Arc<str>,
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
            &request.name,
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
    teller: &Teller,
    account: ProviderAccount,
    request: Request,
) -> Result<reqwest::Response, Response> {
    let actor = teller.person;
    let provider = account.provider.clone();
    let id = account.id;
    let renewal = async |why| {
        if matches!(why, Unusable::Expired(_)) {
            teller.say(id, Fault::Ended).await;
        }
        unusable(&provider, why)
    };
    let (mut account, credential) = match models.credential(&app.db, actor, account, None).await {
        Ok(ready) => ready,
        Err(why) => return Err(renewal(why).await),
    };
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
        let (fresh, credential) = match models.credential(&app.db, actor, account, refused).await {
            Ok(ready) => ready,
            Err(why) => return Err(renewal(why).await),
        };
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
            teller.say(account.id, Fault::Ended).await;
        }
        reqwest::StatusCode::TOO_MANY_REQUESTS => {
            let stated: Option<u64> = answer
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|value| value.to_str().ok()?.parse().ok())
                .filter(|seconds| *seconds > 0);
            // Without one the account is left alone for a minute, and that minute starts no work again.
            app.db
                .limit_provider(actor, account.id, Duration::from_secs(stated.unwrap_or(60)))
                .await
                .map_err(fault)?;
            let back_at = stated.and_then(|seconds| {
                let at = SystemTime::now().checked_add(Duration::from_secs(seconds))?;
                i64::try_from(at.duration_since(UNIX_EPOCH).ok()?.as_millis()).ok()
            });
            teller.say(account.id, Fault::Limited { back_at }).await;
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

/// The bytes of one person's requests held at once, and of everybody's: a runner cannot have the server hold more of
/// its own, nor all there is.
const HELD_OF_ONE_PERSON: usize = 64 << 20;
const HELD: usize = 512 << 20;

/// The bytes of requests held now: over all, and of each person who has some.
#[derive(Default)]
pub struct Room(Mutex<(usize, HashMap<AccountId, usize>)>);

/// What one request holds of the room, until it is let go.
struct Share {
    room: Arc<Room>,
    person: AccountId,
    bytes: usize,
}

impl Share {
    fn new(room: Arc<Room>, person: AccountId) -> Self {
        Self {
            room,
            person,
            bytes: 0,
        }
    }

    /// Room for `more` bytes that are here: never for ones that are only announced, and never by waiting.
    fn take(&mut self, more: usize) -> Result<(), Unread> {
        let mut held = lock(&self.room.0);
        let (all, of) = &mut *held;
        let theirs = of.get(&self.person).copied().unwrap_or_default();
        if theirs + more > HELD_OF_ONE_PERSON {
            return Err(Unread::TooMuch);
        }
        if *all + more > HELD {
            return Err(Unread::NoRoom);
        }
        *all += more;
        of.insert(self.person, theirs + more);
        self.bytes += more;
        Ok(())
    }
}

impl Drop for Share {
    fn drop(&mut self) {
        let mut held = lock(&self.room.0);
        let (all, of) = &mut *held;
        *all -= self.bytes;
        if let Some(theirs) = of.get_mut(&self.person) {
            *theirs -= self.bytes;
            if *theirs == 0 {
                of.remove(&self.person);
            }
        }
    }
}

/// Why a runner's request was not read.
enum Unread {
    /// Too large, or cut off on its way.
    Broken,
    TooSlow,
    /// The person has as much held as one may.
    TooMuch,
    /// The server holds as much as it may.
    NoRoom,
}

/// The whole body, sent within `within`, and its share of the room, which grows as the bytes come: kept until the body
/// is let go.
async fn read(body: Body, mut share: Share, within: Duration) -> Result<(Bytes, Share), Unread> {
    let mut pieces = body.into_data_stream();
    let whole = async move {
        let mut read = Vec::new();
        while let Some(piece) = pieces.next().await {
            let piece = piece.map_err(|_| Unread::Broken)?;
            if read.len() + piece.len() > LARGEST_REQUEST {
                return Err(Unread::Broken);
            }
            share.take(piece.len())?;
            read.extend_from_slice(&piece);
        }
        Ok((Bytes::from(read), share))
    };
    time::timeout(within, whole)
        .await
        .unwrap_or(Err(Unread::TooSlow))
}

/// The answer as it comes, carried by a task of its own: a cut is heard, and the account's place is free, also while
/// the runner reads nothing. Cut, the answer just ends, and the connection to the account service goes with it, so
/// that the provider is told to stop.
fn relay(
    mut upstream: BoxStream<'static, reqwest::Result<Bytes>>,
    mut cutter: Cutter,
    running: Running,
    teller: Teller,
) -> Body {
    let (to, from) = mpsc::channel(1);
    tokio::spawn(async move {
        let _running = running;
        let fault = {
            // One wait for the whole answer: started anew at each piece, its look at the token would never end while
            // the pieces come fast.
            let cut = cutter.cut();
            tokio::pin!(cut);
            loop {
                let chunk = tokio::select! {
                    biased;
                    fault = &mut cut => break fault,
                    () = to.closed() => break None,
                    chunk = upstream.next() => match chunk {
                        Some(chunk) => chunk,
                        None => break None,
                    },
                };
                tokio::select! {
                    biased;
                    fault = &mut cut => break fault,
                    sent = to.send(chunk) => if sent.is_err() { break None },
                }
            }
        };
        if let Some(fault) = fault {
            // Told after the place is free and the provider let go.
            drop((to, upstream, _running));
            teller.say(cutter.account, fault).await;
        }
    });
    Body::from_stream(stream::unfold(from, |mut from| async move {
        from.recv().await.map(|chunk| (chunk, from))
    }))
}

/// The body is read only once the token was good: nobody else can have the server hold one.
pub async fn model(
    State(app): State<App>,
    Path((name, path)): Path<(String, String)>,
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
    let reach = match app.db.model_reach(token).await {
        Ok(Some(reach)) => reach,
        Ok(None) => return not_valid(),
        Err(error) => return fault(error),
    };
    let grant = reach.grant;
    let provider = name
        .split_once('~')
        .map_or(name.as_str(), |(p, _)| p)
        .to_owned();
    // A device's token opens the providers it names and nothing else.
    if reach.accounts.is_empty() && !reach.providers.contains(&provider) {
        return not_valid();
    }
    if models.off(&provider) {
        let message = format!("{provider} is switched off on this server");
        return refuse(StatusCode::FORBIDDEN, "permission_error", &message);
    }
    let accounts = match app.db.provider_accounts(grant.account).await {
        Ok(accounts) => accounts,
        Err(error) => return fault(error),
    };
    let Some(account) = answers(&models, &reach, accounts, &name) else {
        let message = format!("no account of {provider} is connected");
        return refuse(StatusCode::UNAUTHORIZED, "authentication_error", &message);
    };
    let name: Arc<str> = name.into();
    let teller = Teller {
        db: app.db.clone(),
        models: models.clone(),
        person: grant.account,
        conversation: grant.conversation,
        own: reach.own,
        name: name.clone(),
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
        db: app.db.clone(),
        person: grant.account,
        token: grant.id,
        account: account.id,
        provider: provider.into(),
        way: account.way.clone(),
    };
    let share = Share::new(models.room.clone(), grant.account);
    let read = tokio::select! {
        biased;
        _ = cutter.cut() => return not_valid(),
        read = read(body, share, SENDS_WITHIN) => read,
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
        Err(Unread::TooMuch) => {
            let mut answer = refuse(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_error",
                "too much is being sent at once",
            );
            answer.headers_mut().insert(header::RETRY_AFTER, 5.into());
            return answer;
        }
        Err(Unread::NoRoom) => return fault("too many requests are being read at once"),
    };
    let request = Request {
        name,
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
        fault = cutter.cut() => {
            if let Some(fault) = fault {
                teller.say(cutter.account, fault).await;
            }
            return not_valid();
        }
        answer = ask(&app, &models, &teller, account, request) => match answer {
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
    let body = relay(answer.bytes_stream().boxed(), cutter, running, teller);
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

    fn held(room: &Room) -> (usize, usize) {
        let held = lock(&room.0);
        (held.0, held.1.len())
    }

    #[tokio::test]
    async fn room_is_taken_as_bytes_come_and_one_person_never_takes_it_all() {
        let room = Arc::<Room>::default();
        let (sara, luca) = (AccountId::new(), AccountId::new());
        let soon = Duration::from_millis(100);
        let slow = read(stalled(), Share::new(room.clone(), sara), soon).await;
        assert!(matches!(slow, Err(Unread::TooSlow)));
        assert_eq!(held(&room), (0, 0), "its share is free again");

        let mut of_sara = Share::new(room.clone(), sara);
        assert!(of_sara.take(HELD_OF_ONE_PERSON - 1).is_ok());
        let mut more = Share::new(room.clone(), sara);
        assert!(matches!(more.take(2), Err(Unread::TooMuch)));
        let whole = read(Body::from("{}"), Share::new(room.clone(), luca), soon).await;
        assert!(whole.is_ok(), "somebody else's is still read");
        drop(whole);
        drop((of_sara, more));
        assert_eq!(held(&room), (0, 0));

        // Enough people together fill it, and then nobody's is taken until one is let go.
        let mut full: Vec<_> = (0..HELD / HELD_OF_ONE_PERSON)
            .map(|_| {
                let mut share = Share::new(room.clone(), AccountId::new());
                assert!(share.take(HELD_OF_ONE_PERSON).is_ok());
                share
            })
            .collect();
        assert!(matches!(
            Share::new(room.clone(), luca).take(1),
            Err(Unread::NoRoom)
        ));
        full.pop();
        assert!(Share::new(room, luca).take(1).is_ok());
    }
}
