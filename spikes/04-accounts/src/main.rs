//! Accounts, spaces, invites and devices: the thin path that decides whether the server can be written in Rust.

mod device;
mod outside;
mod passkey;
mod spaces;

use axum::{
    Json, Router,
    extract::{FromRequestParts, Request, State},
    http::{HeaderMap, Method, StatusCode, header, request::Parts},
    middleware::{self, Next},
    response::{Html, IntoResponse, Response},
    routing::{delete, get, post},
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD as B64};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction};
use std::sync::Arc;
use uuid::Uuid;
use webauthn_rs::{Webauthn, WebauthnBuilder, prelude::Url};

pub struct Server {
    /// Knows who people are, cannot read what they write.
    pub gate: PgPool,
    /// Sees only what the account of the transaction may see.
    pub app: PgPool,
    pub webauthn: Webauthn,
    pub outside: outside::Provider,
    pub origin: String,
}
pub type Shared = State<Arc<Server>>;

/// A refusal the person can read, or a fault of ours that they cannot.
pub enum Fail {
    No(StatusCode, &'static str),
    Fault(String),
}
pub type Answer<T = Json<Value>> = Result<T, Fail>;
impl IntoResponse for Fail {
    fn into_response(self) -> Response {
        match self {
            Fail::No(status, why) => (status, Json(json!({ "error": why }))).into_response(),
            Fail::Fault(why) => {
                eprintln!("fault: {why}");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({ "error": "fault" })),
                )
                    .into_response()
            }
        }
    }
}
impl<E: std::error::Error> From<E> for Fail {
    fn from(e: E) -> Self {
        Fail::Fault(format!("{e:?}"))
    }
}
pub const fn no(status: StatusCode, why: &'static str) -> Fail {
    Fail::No(status, why)
}

/// 32 random bytes for the person, their hash for the database.
pub fn secret() -> (String, Vec<u8>) {
    let raw: [u8; 32] = rand::random();
    let token = B64.encode(raw);
    let hash = hash(&token);
    (token, hash)
}
pub fn hash(token: &str) -> Vec<u8> {
    Sha256::digest(token.as_bytes()).to_vec()
}
pub fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let all = headers.get(header::COOKIE)?.to_str().ok()?;
    all.split("; ")
        .find_map(|c| c.strip_prefix(name)?.strip_prefix('='))
        .map(str::to_owned)
}
/// `__Host-` ties the cookie to this address alone: no other site or subdomain can set it.
pub fn set_cookie(name: &str, value: &str, seconds: u32) -> (header::HeaderName, String) {
    (
        header::SET_COOKIE,
        format!("{name}={value}; Path=/; Max-Age={seconds}; HttpOnly; Secure; SameSite=Lax"),
    )
}
pub const SESSION: &str = "__Host-session";
pub const FLOW: &str = "__Host-flow";

/// Keeps the first half of a sign-in for the second.
pub async fn keep(
    server: &Server,
    kind: &str,
    state: Value,
) -> Answer<(header::HeaderName, String)> {
    let (token, hash) = secret();
    sqlx::query("insert into flow (token, kind, state) values ($1, $2, $3)")
        .bind(hash)
        .bind(kind)
        .bind(state)
        .execute(&server.gate)
        .await?;
    Ok(set_cookie(FLOW, &token, 300))
}
/// Gives it back once.
pub async fn take(server: &Server, headers: &HeaderMap, kind: &str) -> Answer<Value> {
    let token = cookie(headers, FLOW).ok_or(no(StatusCode::BAD_REQUEST, "start again"))?;
    let state: Option<(Value, bool)> = sqlx::query_as(
        "delete from flow where token = $1 and kind = $2 returning state, expires_at > now()",
    )
    .bind(hash(&token))
    .bind(kind)
    .fetch_optional(&server.gate)
    .await?;
    match state {
        Some((state, true)) => Ok(state),
        _ => Err(no(StatusCode::BAD_REQUEST, "start again")),
    }
}

pub struct Who {
    pub account: Uuid,
    pub session: Uuid,
    pub device: Option<Uuid>,
}
impl FromRequestParts<Arc<Server>> for Who {
    type Rejection = Fail;
    async fn from_request_parts(parts: &mut Parts, server: &Arc<Server>) -> Answer<Who> {
        let bearer = parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|h| h.to_str().ok()?.strip_prefix("Bearer "))
            .map(str::to_owned);
        let from_device = bearer.is_some();
        let token = bearer
            .or_else(|| cookie(&parts.headers, SESSION))
            .ok_or(no(StatusCode::UNAUTHORIZED, "sign in"))?;
        let row: Option<(Uuid, Uuid, Option<Uuid>)> = sqlx::query_as(
            "select account_id, id, device_id from session where token = $1 and expires_at > now()",
        )
        .bind(hash(&token))
        .fetch_optional(&server.gate)
        .await?;
        match row {
            // A device's token is not a cookie, and a person's is not a bearer.
            Some((account, session, device)) if device.is_some() == from_device => Ok(Who {
                account,
                session,
                device,
            }),
            _ => Err(no(StatusCode::UNAUTHORIZED, "sign in")),
        }
    }
}
/// Somebody in front of a screen, not one of their devices.
pub struct Person(pub Who);
impl FromRequestParts<Arc<Server>> for Person {
    type Rejection = Fail;
    async fn from_request_parts(parts: &mut Parts, server: &Arc<Server>) -> Answer<Person> {
        let who = Who::from_request_parts(parts, server).await?;
        if who.device.is_some() {
            Err(no(StatusCode::FORBIDDEN, "only a person can do this"))
        } else {
            Ok(Person(who))
        }
    }
}

/// Everything read or written in this transaction is limited to what `account` may see.
pub async fn seen_by(server: &Server, account: Uuid) -> Answer<Transaction<'static, Postgres>> {
    let mut tx = server.app.begin().await?;
    sqlx::query("select set_config('app.account', $1, true)")
        .bind(account.to_string())
        .execute(&mut *tx)
        .await?;
    Ok(tx)
}

pub struct NewAccount<'a> {
    pub id: Uuid,
    pub name: &'a str,
    pub email: &'a str,
}
/// An account and its personal space.
pub async fn make_account(
    tx: &mut Transaction<'static, Postgres>,
    new: NewAccount<'_>,
) -> Answer<()> {
    let made = sqlx::query(
        "insert into account (id, name, email) values ($1, $2, $3) on conflict do nothing",
    )
    .bind(new.id)
    .bind(new.name)
    .bind(new.email)
    .execute(&mut **tx)
    .await?;
    if made.rows_affected() == 0 {
        return Err(no(
            StatusCode::CONFLICT,
            "this address already has an account: sign in, then add this way of signing in",
        ));
    }
    let space = Uuid::new_v4();
    sqlx::query("insert into space (id, kind, name) values ($1, 'personal', $2)")
        .bind(space)
        .bind(new.name)
        .execute(&mut **tx)
        .await?;
    sqlx::query("insert into membership (space_id, account_id, role) values ($1, $2, 'owner')")
        .bind(space)
        .bind(new.id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
pub async fn open_session(
    tx: &mut Transaction<'static, Postgres>,
    headers: &HeaderMap,
    account: Uuid,
) -> Answer<(header::HeaderName, String)> {
    let (token, hash) = secret();
    let agent = headers
        .get(header::USER_AGENT)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("unknown");
    sqlx::query("insert into session (id, token, account_id, agent, expires_at) values ($1, $2, $3, $4, now() + interval '30 days')").bind(Uuid::new_v4()).bind(hash).bind(account).bind(agent).execute(&mut **tx).await?;
    Ok(set_cookie(SESSION, &token, 30 * 86400))
}

async fn sessions(State(server): Shared, Person(me): Person) -> Answer {
    let rows: Vec<(Uuid, String, Option<String>)> = sqlx::query_as("select s.id, s.agent, d.name from session s left join device d on d.id = s.device_id where s.account_id = $1 and s.expires_at > now() order by s.made_at").bind(me.account).fetch_all(&server.gate).await?;
    Ok(Json(rows.into_iter().map(|(id, agent, device)| json!({ "id": id, "agent": agent, "device": device, "this": id == me.session })).collect()))
}
async fn end_session(
    State(server): Shared,
    Person(me): Person,
    axum::extract::Path(id): axum::extract::Path<Uuid>,
) -> Answer {
    let done = sqlx::query("delete from session where id = $1 and account_id = $2")
        .bind(id)
        .bind(me.account)
        .execute(&server.gate)
        .await?;
    Ok(Json(json!({ "ended": done.rows_affected() })))
}

/// A page of another site cannot make the browser act here: whatever changes something must come from our own pages.
async fn same_origin(State(server): Shared, request: Request, next: Next) -> Response {
    let reads = matches!(*request.method(), Method::GET | Method::HEAD);
    let bearer = request.headers().contains_key(header::AUTHORIZATION)
        || request.uri().path().starts_with("/device/")
            && !request.headers().contains_key(header::COOKIE);
    let ours = request
        .headers()
        .get(header::ORIGIN)
        .is_some_and(|o| o.as_bytes() == server.origin.as_bytes());
    if reads || bearer || ours {
        next.run(request).await
    } else {
        no(StatusCode::FORBIDDEN, "not from here").into_response()
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let var = |name: &str| std::env::var(name).map_err(|_| format!("{name} is missing"));
    let database = var("DATABASE")?;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
    let origin = format!("http://localhost:{}", listener.local_addr()?.port());
    let connect =
        |user: &str| PgPool::connect_lazy(&format!("postgres://{user}:{user}@{database}"));
    let url = Url::parse(&origin)?;
    let server = Arc::new(Server {
        gate: connect("gate")?,
        app: connect("app")?,
        webauthn: WebauthnBuilder::new("localhost", &url)?
            .rp_name("vera-next")
            .build()?,
        outside: outside::Provider::find(&var("ISSUER")?, &format!("{origin}/outside/back"))
            .await?,
        origin: origin.clone(),
    });
    // The first person has nobody to invite them.
    if let Ok(email) = var("FIRST") {
        let (token, hash) = secret();
        sqlx::query("insert into invite (id, email, role, token) values ($1, $2, 'member', $3)")
            .bind(Uuid::new_v4())
            .bind(email)
            .bind(hash)
            .execute(&server.gate)
            .await?;
        println!("INVITE {token}");
    }
    let routes = Router::new()
        .route(
            "/",
            get(|| async { Html("<!doctype html><title>vera-next</title>") }),
        )
        .route("/passkey/new", post(passkey::start))
        .route("/passkey/new/done", post(passkey::finish))
        .route("/passkey/enter", post(passkey::enter))
        .route("/passkey/enter/done", post(passkey::entered))
        .route("/outside/start", get(outside::start))
        .route("/outside/add", post(outside::add))
        .route("/outside/back", get(outside::back))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}", delete(end_session))
        .route("/spaces", get(spaces::list).post(spaces::make))
        .route("/spaces/{space}/invites", post(spaces::invite))
        .route("/spaces/{space}/members/{account}", delete(spaces::remove))
        .route("/invites/{token}", get(spaces::look).post(spaces::accept))
        .route(
            "/spaces/{space}/notes",
            get(spaces::notes).post(spaces::write),
        )
        .route("/device/start", post(device::start))
        .route("/device/approve", post(device::approve))
        .route("/device/token", post(device::token))
        .route("/devices/{id}", delete(device::remove))
        .layer(middleware::from_fn_with_state(server.clone(), same_origin))
        .with_state(server);
    println!("READY {origin}");
    axum::serve(listener, routes).await?;
    Ok(())
}
