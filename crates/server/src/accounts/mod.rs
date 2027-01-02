//! Sign-in, invitations and devices. The pages a person opens in their browser, the requests those pages make, and the
//! requests of the app. Who a person is comes from a passkey or an outside account proved to this server, never from
//! what a request says.

mod api;
mod back;
mod outside;
#[cfg(unix)]
pub mod owner;
pub mod pages;
mod passkey;
mod ways;

pub use api::Signed;
pub use back::send_links;
pub use outside::Outside;

use crate::{App, config::Public, limit::Doing, mail, words::Language};
use axum::{
    Json, Router,
    extract::{ConnectInfo, DefaultBodyLimit, FromRequestParts, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::net::{IpAddr, SocketAddr};
use vera_database::{Removed, Which};
use vera_protocol::{APP_SCHEME, AccountId};
use webauthn_rs::prelude::{DiscoverableAuthentication, PasskeyRegistration};

/// More than any request of these routes weighs: a passkey's answer is a few kilobytes.
const LARGEST: usize = 64 * 1024;

pub fn routes(app: App) -> Router<App> {
    // What a page of ours asks. The browser sends its cookie with it, so another site must not be able to make it.
    let asked_by_pages = Router::new()
        .route("/passkey/create", post(passkey::create))
        .route("/passkey/create/done", post(passkey::created))
        .route("/passkey/enter", post(passkey::enter))
        .route("/passkey/enter/done", post(passkey::entered))
        .route("/outside/start", post(outside::start))
        .route("/account/remove", post(ways::remove))
        .route("/account/codes", post(back::codes))
        .route("/way-back/code", post(back::use_code))
        .route("/way-back/mail", post(back::ask))
        .route("/way-back/stop", post(back::stop_by_mail))
        .layer(middleware::from_fn_with_state(app.clone(), same_origin));
    // What the app asks. No cookie counts here: it is who its token says, or nobody.
    let asked_by_the_app = Router::new()
        .route(
            "/api/session",
            post(api::exchange).delete(api::sign_out_this),
        )
        .route("/api/seen", get(api::seen))
        .route("/api/account", get(api::account))
        .route(
            "/api/permissions",
            get(api::permissions).put(api::set_permissions),
        )
        .route(
            "/api/devices",
            get(api::devices).delete(api::sign_out_others),
        )
        .route("/api/devices/{id}", delete(api::sign_out))
        .route("/api/way-back", delete(back::stop_from_device))
        .route("/api/computers/{id}", delete(api::remove_computer))
        .route("/api/computers/{id}/unshare", post(api::unshare))
        .route("/api/pages", post(api::page))
        .route("/api/join", post(api::ask_to_join))
        .route("/api/join/session", post(api::joined))
        .route("/api/join/look", post(api::look))
        .route("/api/join/approve", post(api::approve))
        .route("/api/join/refuse", post(api::refuse))
        .route(
            "/api/spaces/{space}/invites",
            get(api::invites).post(api::invite),
        )
        .route("/api/invites/{id}", delete(api::take_back));
    Router::new()
        .route("/invite/{token}", get(pages::invitation))
        .route("/signin", get(pages::sign_in))
        .route("/account", get(pages::account))
        .route("/way-back", get(pages::way_back))
        .route("/way-back/new", get(pages::way_back_link))
        .route("/way-back/stop", get(pages::way_back_stop))
        .route("/outside/back", get(outside::back))
        .route("/terms", get(pages::terms))
        .route("/privacy", get(pages::privacy))
        .route("/assets/{name}", get(pages::asset))
        .merge(asked_by_pages)
        .merge(asked_by_the_app)
        .layer(DefaultBodyLimit::max(LARGEST))
        .layer(middleware::from_fn_with_state(app, headers))
}

/// A refusal, which the page or the app says in the person's language, or a fault of ours.
#[derive(Debug)]
pub struct Fail {
    pub status: StatusCode,
    pub code: &'static str,
    cause: Option<String>,
}

impl Fail {
    pub const fn new(status: StatusCode, code: &'static str) -> Self {
        Self {
            status,
            code,
            cause: None,
        }
    }

    pub fn fault(cause: impl std::fmt::Display) -> Self {
        Self {
            cause: Some(cause.to_string()),
            ..Self::new(StatusCode::INTERNAL_SERVER_ERROR, "fault")
        }
    }
}

pub const GONE: Fail = Fail::new(StatusCode::GONE, "gone");
pub const TAKEN: Fail = Fail::new(StatusCode::CONFLICT, "taken");
pub const OTHER_ADDRESS: Fail = Fail::new(StatusCode::FORBIDDEN, "other_address");
pub const AGAIN: Fail = Fail::new(StatusCode::BAD_REQUEST, "again");
pub const LATER: Fail = Fail::new(StatusCode::TOO_MANY_REQUESTS, "later");
pub const PASSKEY_REFUSED: Fail = Fail::new(StatusCode::UNAUTHORIZED, "passkey_refused");
pub const NAME_NEEDED: Fail = Fail::new(StatusCode::BAD_REQUEST, "name_needed");
pub const OUTSIDE_UNKNOWN: Fail = Fail::new(StatusCode::UNAUTHORIZED, "outside_unknown");
pub const OUTSIDE_UNVERIFIED: Fail = Fail::new(StatusCode::FORBIDDEN, "outside_unverified");
pub const OUTSIDE_ELSEWHERE: Fail = Fail::new(StatusCode::CONFLICT, "outside_elsewhere");
pub const OUTSIDE_ALREADY: Fail = Fail::new(StatusCode::CONFLICT, "outside_already");
pub const OUTSIDE_REFUSED: Fail = Fail::new(StatusCode::UNAUTHORIZED, "outside_refused");
pub const NOT_PROVEN: Fail = Fail::new(StatusCode::UNAUTHORIZED, "not_proven");
pub const NOT_THIS_ACCOUNT: Fail = Fail::new(StatusCode::FORBIDDEN, "not_this_account");
pub const LAST_WAY: Fail = Fail::new(StatusCode::CONFLICT, "last_way");
pub const PASSKEY_ONLY: Fail = Fail::new(StatusCode::FORBIDDEN, "passkey_only");
pub const NOT_HERE: Fail = Fail::new(StatusCode::FORBIDDEN, "not_here");
pub const SIGNED_OUT: Fail = Fail::new(StatusCode::UNAUTHORIZED, "signed_out");
pub const NOT_ALLOWED: Fail = Fail::new(StatusCode::FORBIDDEN, "not_allowed");
pub const UNKNOWN: Fail = Fail::new(StatusCode::NOT_FOUND, "unknown");
pub const NOT_AN_ADDRESS: Fail = Fail::new(StatusCode::BAD_REQUEST, "not_an_address");
pub const NO_MAIL: Fail = Fail::new(StatusCode::SERVICE_UNAVAILABLE, "no_mail");
pub const MAIL_FAILED: Fail = Fail::new(StatusCode::BAD_GATEWAY, "mail_failed");
pub const WRONG_CODE: Fail = Fail::new(StatusCode::UNAUTHORIZED, "wrong_code");
pub const OVER: Fail = Fail::new(StatusCode::GONE, "over");
pub const CODES_WAIT: Fail = Fail::new(StatusCode::CONFLICT, "codes_wait");
pub const CODE_GUARD: Fail = Fail::new(StatusCode::CONFLICT, "code_guard");
pub const HELD: Fail = Fail::new(StatusCode::CONFLICT, "held");

impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        if let Some(cause) = self.cause {
            tracing::error!("a request failed: {cause}");
        }
        (self.status, Json(json!({ "error": self.code }))).into_response()
    }
}

/// What the database says when a sign-in cannot be done.
impl From<vera_database::Error> for Fail {
    fn from(error: vera_database::Error) -> Self {
        use vera_database::Error;
        use vera_protocol::Refusal;
        match error {
            Error::No(Refusal::NotAllowed) => OTHER_ADDRESS,
            Error::No(_) => GONE,
            Error::Busy => LATER,
            Error::Held => HELD,
            Error::CodesWait => CODES_WAIT,
            Error::CodeGuard => CODE_GUARD,
            Error::Conflict(rule) => match rule.as_str() {
                "account_email" => TAKEN,
                // Two invitations of one address at the same moment.
                "invite_one" => LATER,
                "identity_pkey" => OUTSIDE_ELSEWHERE,
                "identity_account_id_issuer_key" => OUTSIDE_ALREADY,
                "passkey_pkey" => PASSKEY_REFUSED,
                _ => Fail::fault(format!("the database refused: {rule}")),
            },
            error => Fail::fault(error),
        }
    }
}

/// The address of whoever asks.
pub struct Client {
    pub address: IpAddr,
    /// As the limits count it: the whole network of an IPv6 address.
    pub network: IpAddr,
}

impl FromRequestParts<App> for Client {
    type Rejection = Fail;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self, Fail> {
        let ConnectInfo(peer) = ConnectInfo::<SocketAddr>::from_request_parts(parts, app)
            .await
            .map_err(Fail::fault)?;
        // The proxy adds its own entry last: the ones before it are whatever the client wrote.
        let through = app.public.behind_proxy.then(|| {
            let all = parts
                .headers
                .get_all("x-forwarded-for")
                .iter()
                .next_back()?;
            let last = all.to_str().ok()?.rsplit(',').next()?.trim();
            // Some proxies write the port too.
            let with_port = || last.parse::<SocketAddr>().map(|address| address.ip());
            last.parse().or_else(|_| with_port()).ok()
        });
        let address = through.flatten().unwrap_or(peer.ip());
        Ok(Self {
            address,
            network: crate::limit::network(address),
        })
    }
}

/// Counts one try to get in from this address.
pub fn entering(app: &App, client: &Client) -> Result<(), Fail> {
    may(app, Doing::Entering(client.network))
}

pub fn may(app: &App, doing: Doing) -> Result<(), Fail> {
    app.limits.may(doing).then_some(()).ok_or(LATER)
}

/// What a sign-in remembers between its two requests. Each kind is taken only by the request that answers it.
#[derive(Serialize, Deserialize)]
pub enum Ceremony {
    /// A passkey for a new account, taking an invitation.
    Create {
        account: AccountId,
        name: String,
        invite: String,
        registration: PasskeyRegistration,
    },
    /// One more passkey, on a page that a device asked for.
    Add {
        account: AccountId,
        page: String,
        registration: PasskeyRegistration,
    },
    Enter {
        invite: Option<String>,
        challenge: Option<String>,
        /// The page of an account whose person is proving that they are there, before changing its ways in.
        page: Option<String>,
        authentication: DiscoverableAuthentication,
    },
    /// Away at the outside provider.
    Outside {
        state: String,
        nonce: String,
        verifier: String,
        invite: Option<String>,
        name: Option<String>,
        challenge: Option<String>,
        page: Option<String>,
        /// On a page, proving with the outside account joined to it that its person is there, and not joining one.
        prove: bool,
    },
    /// A new passkey for somebody who lost every way in, on a code they used or a link mailed after the wait.
    Back {
        account: AccountId,
        with: Back,
        /// Of the app that asked, to get back into it.
        challenge: Option<String>,
        registration: PasskeyRegistration,
    },
}

#[derive(Serialize, Deserialize)]
pub enum Back {
    /// The leave a code gave this browser, and whether every other way in is to go.
    Code {
        leave: String,
        only: bool,
    },
    Link(String),
}

/// A page kept for a device: whose account it adds a way of signing in to.
#[derive(Serialize, Deserialize)]
pub struct ForAccount {
    pub account: AccountId,
}

/// A code on its way back to the app.
#[derive(Serialize, Deserialize)]
pub struct Returning {
    pub account: AccountId,
    /// SHA-256 of the secret of the app that asked, in URL-safe base64.
    pub challenge: String,
}

/// A cookie of a ceremony, as it is named over `https` and over `http`. `__Host-` ties it to this server alone: no other
/// site or subdomain can set it. A server without `https` is on this machine, and WebKit keeps no `Secure` cookie of it,
/// not even of `localhost`: there it goes without both, or nobody could sign in from Safari.
#[derive(Clone, Copy)]
struct Cookie {
    https: &'static str,
    http: &'static str,
}
const NEW_WAY: Cookie = Cookie {
    https: "__Host-newway",
    http: "vera_newway",
};

const CEREMONY: Cookie = Cookie {
    https: "__Host-flow",
    http: "vera_flow",
};
const PROOF: Cookie = Cookie {
    https: "__Host-proof",
    http: "vera_proof",
};

/// The name of the cookie where `public` is reached, and whether it is `Secure`.
fn named(public: &Public, cookie: Cookie) -> (&'static str, &'static str) {
    if public.url.scheme() == "https" {
        (cookie.https, "; Secure")
    } else {
        (cookie.http, "")
    }
}

fn set_cookie(public: &Public, cookie: Cookie, token: &str) -> (HeaderName, String) {
    let (name, secure) = named(public, cookie);
    let cookie = format!("{name}={token}; Path=/; Max-Age=300; HttpOnly{secure}; SameSite=Lax");
    (header::SET_COOKIE, cookie)
}

fn cookie<'a>(headers: &'a HeaderMap, public: &Public, wanted: Cookie) -> Option<&'a str> {
    let (name, _) = named(public, wanted);
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|pair| pair.trim().strip_prefix(name)?.strip_prefix('='))
}

async fn begin(app: &App, ceremony: &Ceremony) -> Result<[(HeaderName, String); 1], Fail> {
    let state = serde_json::to_string(ceremony).map_err(Fail::fault)?;
    let token = app.db.keep("ceremony", &state, None).await?;
    Ok([set_cookie(&app.public, CEREMONY, &token)])
}

/// The ceremony of this browser, once.
async fn resume(app: &App, headers: &HeaderMap) -> Result<Ceremony, Fail> {
    let token = cookie(headers, &app.public, CEREMONY).ok_or(AGAIN)?;
    let state = app.db.take("ceremony", token).await?.ok_or(AGAIN)?;
    serde_json::from_str(&state).map_err(Fail::fault)
}

/// The account of a page that one of its devices asked for.
async fn owner(app: &App, page: &str) -> Result<AccountId, Fail> {
    let kept = app.db.look("page", page).await?.ok_or(GONE)?;
    let ForAccount { account } = serde_json::from_str(&kept).map_err(Fail::fault)?;
    Ok(account)
}

/// That somebody signed in, in this browser, to the account of this page: what a change of its ways in asks for.
/// A page alone is not enough, since anybody can make one for their own account and send it to somebody else, and
/// whoever holds a device for a minute can make one for its owner.
///
/// Only a passkey proves it for an account that has one. A provider such as Google says no more than that this browser
/// has a session with it, which whoever sits at an unlocked computer has too. For an account with no passkey it is the
/// one proof there is, and it is not as good: the mail about the change says that nothing else was needed.
#[derive(Serialize, Deserialize)]
struct Proof {
    account: AccountId,
    /// The page it was given on, by its hash.
    page: [u8; 32],
    /// The passkey that proved it; without one, an outside account did.
    passkey: Option<Vec<u8>>,
}

/// What a browser showed of itself to change how an account signs in.
pub struct Proven<'a> {
    pub account: AccountId,
    /// To spend on the change.
    pub token: &'a str,
    pub outside: bool,
    /// The passkey that proved it, if one did.
    pub passkey: Option<Vec<u8>>,
}

/// Gives the browser the proof, to spend on one change.
async fn prove(
    app: &App,
    account: AccountId,
    page: &str,
    passkey: Option<Vec<u8>>,
) -> Result<(HeaderName, String), Fail> {
    let state = serde_json::to_string(&Proof {
        account,
        page: Sha256::digest(page.as_bytes()).into(),
        passkey,
    })
    .map_err(Fail::fault)?;
    let token = app.db.prove(page, &state).await?.ok_or(GONE)?;
    Ok(set_cookie(&app.public, PROOF, &token))
}

/// The way that proved the person is there: a passkey, or the account at the outside provider of this server.
fn proved_by<'a>(app: &'a App, proof: &'a Proven<'_>) -> Which<'a> {
    match &proof.passkey {
        Some(id) => Which::Passkey(id),
        None => Which::Outside(app.outside.as_ref().map_or("", |outside| outside.issuer())),
    }
}

/// The account of the page and the proof this browser holds for it.
async fn proven<'a>(app: &App, headers: &'a HeaderMap, page: &str) -> Result<Proven<'a>, Fail> {
    let account = owner(app, page).await?;
    let token = cookie(headers, &app.public, PROOF).ok_or(NOT_PROVEN)?;
    let kept = app.db.look("proof", token).await?.ok_or(NOT_PROVEN)?;
    let proof: Proof = serde_json::from_str(&kept).map_err(Fail::fault)?;
    let here: [u8; 32] = Sha256::digest(page.as_bytes()).into();
    if proof.account != account || proof.page != here {
        return Err(NOT_PROVEN);
    }
    Ok(Proven {
        account,
        token,
        outside: proof.passkey.is_none(),
        passkey: proof.passkey,
    })
}

/// What the account's person is told by mail.
pub enum Happened {
    DeviceSignedIn(String),
    ComputerLetIn(String),
    PasskeyAdded,
    PasskeyRemoved,
    OutsideAdded,
    OutsideRemoved(String),
    CodeUsed,
    CameBack,
    /// A way in of before removed what was born while the account was held.
    Released(Removed),
    /// A code removed every other way in, device and computer.
    Stripped(Removed),
    CodesMade,
    /// A request by mail was stopped.
    Stopped,
}

/// Sends the notice on the side: what was done is done whether or not the mail leaves. `only_outside` says that a
/// sign-in with the outside provider was all that the change asked for.
pub fn tell(app: &App, account: AccountId, happened: Happened, only_outside: bool) {
    let Some(mail) = app.mail.clone() else { return };
    let db = app.db.clone();
    let provider = app.outside.as_ref().map(|outside| outside.name.clone());
    tokio::spawn(async move {
        let info = match db.account(account).await {
            Ok(Some(info)) => info,
            Ok(None) => return,
            Err(error) => return tracing::warn!("a notice was not sent: {error}"),
        };
        // Whoever was let in on their own machine may have given no address.
        if info.email.is_empty() {
            return;
        }
        let provider = provider.unwrap_or_default();
        let notice = match &happened {
            Happened::DeviceSignedIn(name) => mail::Notice::Device(name),
            Happened::ComputerLetIn(name) => mail::Notice::Computer(name),
            Happened::PasskeyAdded => mail::Notice::PasskeyAdded,
            Happened::PasskeyRemoved => mail::Notice::PasskeyRemoved,
            Happened::OutsideAdded => mail::Notice::OutsideAdded(&provider),
            Happened::OutsideRemoved(provider) => mail::Notice::OutsideRemoved(provider),
            Happened::CodeUsed => mail::Notice::CodeUsed,
            Happened::CameBack => mail::Notice::CameBack,
            Happened::Released(removed) => mail::Notice::Released(removed),
            Happened::Stripped(removed) => mail::Notice::Stripped(removed),
            Happened::CodesMade => mail::Notice::CodesMade,
            Happened::Stopped => mail::Notice::Stopped,
        };
        let language = Language::from_code(&info.language).unwrap_or(Language::English);
        let only = only_outside.then_some(provider.as_str());
        if let Err(error) = mail.notice(&info.email, language, notice, only).await {
            tracing::warn!("a notice was not sent: {error:#}");
        }
    });
}

/// Whether this can be a secret of ours, such as an invitation or a page: what cannot is not even kept.
pub fn is_token(text: &str) -> bool {
    text.len() == 64 && text.bytes().all(|c| c.is_ascii_hexdigit())
}

/// Whether this can be the challenge of an app: SHA-256 in URL-safe base64.
pub fn is_challenge(text: &str) -> bool {
    text.len() == 43
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// Where the page sends its person once they are in. With the challenge of an app, a code that only that app can turn
/// into a session: another one that catches the link holds no secret for it.
async fn back_to_app(
    app: &App,
    account: AccountId,
    challenge: Option<String>,
) -> Result<String, Fail> {
    let Some(challenge) = challenge else {
        return Ok(format!("{APP_SCHEME}://signin"));
    };
    let state = serde_json::to_string(&Returning { account, challenge }).map_err(Fail::fault)?;
    let code = app.db.keep("return", &state, None).await?;
    Ok(format!("{APP_SCHEME}://signin?code={code}"))
}

/// A page of another site cannot make the browser act here: what changes something comes from our own pages.
async fn same_origin(State(app): State<App>, request: Request, next: Next) -> Response {
    let ours = request
        .headers()
        .get(header::ORIGIN)
        .is_some_and(|origin| origin.as_bytes() == app.public.origin.as_bytes());
    if request.method() == Method::GET || ours {
        next.run(request).await
    } else {
        NOT_HERE.into_response()
    }
}

/// The language the app opened the pages in, which counts over the browser's and is remembered for a while: the way
/// back from an outside provider has no address of ours to carry it.
fn asked_language(request: &Request) -> (Option<&'static str>, bool) {
    let known = |value: &str| match value {
        "it" => Some("it"),
        "en" => Some("en"),
        _ => None,
    };
    let query = request.uri().query().unwrap_or_default();
    let in_query = query
        .split('&')
        .find_map(|pair| known(pair.strip_prefix("lang=")?));
    if in_query.is_some() {
        return (in_query, true);
    }
    let cookies = request.headers().get_all(header::COOKIE).iter();
    let kept = cookies
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .find_map(|pair| known(pair.trim().strip_prefix("vera_lang=")?));
    (kept, false)
}

/// What every answer of these routes says to the browser. Nothing runs or loads that is not of this server, no page is
/// shown inside another, no address with a token leaves in a `Referer`, and nothing is kept.
pub async fn headers(State(app): State<App>, mut request: Request, next: Next) -> Response {
    let (language, new) = asked_language(&request);
    if let Some(language) = language {
        let value = HeaderValue::from_static(language);
        request.headers_mut().insert(header::ACCEPT_LANGUAGE, value);
    }
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    if let Some(language) = language.filter(|_| new) {
        let secure = if app.public.url.scheme() == "https" {
            "; Secure"
        } else {
            ""
        };
        let cookie =
            format!("vera_lang={language}; Path=/; Max-Age=3600; SameSite=Lax; HttpOnly{secure}");
        if let Ok(value) = HeaderValue::from_str(&cookie) {
            headers.append(header::SET_COOKIE, value);
        }
    }
    let mut set = |name: &'static str, value: &'static str| {
        headers.insert(
            HeaderName::from_static(name),
            HeaderValue::from_static(value),
        );
    };
    set(
        "content-security-policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; \
         form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    set("x-content-type-options", "nosniff");
    set("x-frame-options", "DENY");
    set("referrer-policy", "no-referrer");
    set("cross-origin-opener-policy", "same-origin");
    set("cross-origin-resource-policy", "same-origin");
    set("cache-control", "no-store");
    if app.public.url.scheme() == "https" {
        set("strict-transport-security", "max-age=31536000");
    }
    response
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    /// Safari keeps no `Secure` cookie of `http://localhost`: one there would leave every passkey ceremony without its
    /// cookie, and nobody could sign in.
    #[test]
    fn a_cookie_is_secure_over_https_and_plain_over_http() {
        let at = |url: &str| Public {
            programs_sign_in: false,
            url: url.parse().unwrap(),
            origin: url.into(),
            behind_proxy: false,
        };
        let (_, cookie_here) = set_cookie(&at("http://localhost:8740"), CEREMONY, "t");
        assert_eq!(
            cookie_here,
            "vera_flow=t; Path=/; Max-Age=300; HttpOnly; SameSite=Lax"
        );
        let there = at("https://vera.example.com");
        let (_, cookie_there) = set_cookie(&there, CEREMONY, "t");
        assert_eq!(
            cookie_there,
            "__Host-flow=t; Path=/; Max-Age=300; HttpOnly; Secure; SameSite=Lax"
        );
        let mut headers = HeaderMap::new();
        headers.insert(
            header::COOKIE,
            "__Host-flow=t; vera_flow=other".parse().unwrap(),
        );
        assert_eq!(cookie(&headers, &there, CEREMONY), Some("t"));
    }
}
