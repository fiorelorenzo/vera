//! A stand-in for Google or any other provider of OpenID Connect: it says yes for whoever `persona` names, and signs
//! what it says with a key of its own.

use axum::{
    Form, Json, Router,
    extract::{Query, State},
    http::StatusCode,
    response::Redirect,
    routing::{get, post},
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD as B64};
use openssl::{
    hash::MessageDigest,
    pkey::{PKey, Private},
    rsa::Rsa,
    sign::Signer,
};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::net::TcpListener;

pub const CLIENT: &str = "vera";
pub const SECRET: &str = "stand-in-secret";

#[derive(Debug, Clone, Default)]
pub struct Persona {
    pub subject: String,
    pub email: String,
    pub name: String,
    pub verified: bool,
}

impl Persona {
    pub fn new(subject: &str, email: &str, name: &str) -> Self {
        Self {
            subject: subject.into(),
            email: email.into(),
            name: name.into(),
            verified: true,
        }
    }
}

struct Code {
    nonce: String,
    challenge: String,
    persona: Persona,
}

struct Keys {
    signing: PKey<Private>,
    public: Value,
    id: &'static str,
}

impl Keys {
    fn new(id: &'static str) -> Self {
        let rsa = Rsa::generate(2048).unwrap();
        let public = json!({
            "kty": "RSA", "use": "sig", "alg": "RS256", "kid": id,
            "n": B64.encode(rsa.n().to_vec()), "e": B64.encode(rsa.e().to_vec()),
        });
        Self {
            signing: PKey::from_rsa(rsa).unwrap(),
            public,
            id,
        }
    }
}

#[derive(Clone)]
pub struct Provider {
    pub issuer: String,
    /// Who signs in next.
    pub persona: Arc<Mutex<Persona>>,
    /// A nonce other than the one asked for, to make a token of another sign-in.
    pub nonce: Arc<Mutex<Option<String>>>,
    codes: Arc<Mutex<HashMap<String, Code>>>,
    keys: Arc<Mutex<Keys>>,
    /// While set, it does not say what it is.
    pub down: Arc<AtomicBool>,
    /// How often it was asked what it is.
    pub asked: Arc<AtomicUsize>,
}

impl Provider {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider = Self {
            issuer: format!("http://{}", listener.local_addr().unwrap()),
            persona: Arc::default(),
            nonce: Arc::default(),
            codes: Arc::default(),
            keys: Arc::new(Mutex::new(Keys::new("one"))),
            down: Arc::default(),
            asked: Arc::default(),
        };
        let routes = Router::new()
            .route("/.well-known/openid-configuration", get(about))
            .route("/keys", get(keys))
            .route("/authorize", get(authorize))
            .route("/token", post(token))
            .route("/blank", get(|| async { "" }))
            .with_state(provider.clone());
        tokio::spawn(axum::serve(listener, routes).into_future());
        provider
    }

    pub fn is(&self, persona: Persona) {
        *self.persona.lock().unwrap() = persona;
    }

    /// It signs with a new key from now on, as providers do from time to time.
    pub fn change_keys(&self) {
        *self.keys.lock().unwrap() = Keys::new("two");
    }
}

async fn about(State(provider): State<Provider>) -> Result<Json<Value>, StatusCode> {
    provider.asked.fetch_add(1, Ordering::Relaxed);
    if provider.down.load(Ordering::Relaxed) {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let issuer = &provider.issuer;
    Ok(Json(json!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorize"),
        "token_endpoint": format!("{issuer}/token"),
        "jwks_uri": format!("{issuer}/keys"),
        "response_types_supported": ["code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["RS256"],
    })))
}

async fn keys(State(provider): State<Provider>) -> Json<Value> {
    Json(json!({ "keys": [provider.keys.lock().unwrap().public] }))
}

#[derive(Deserialize)]
struct Asked {
    redirect_uri: String,
    state: String,
    nonce: String,
    code_challenge: String,
    client_id: String,
}

async fn authorize(State(provider): State<Provider>, Query(asked): Query<Asked>) -> Redirect {
    assert_eq!(asked.client_id, CLIENT);
    let code = uuid::Uuid::new_v4().simple().to_string();
    provider.codes.lock().unwrap().insert(
        code.clone(),
        Code {
            nonce: asked.nonce,
            challenge: asked.code_challenge,
            persona: provider.persona.lock().unwrap().clone(),
        },
    );
    Redirect::to(&format!(
        "{}?code={code}&state={}",
        asked.redirect_uri, asked.state
    ))
}

#[derive(Deserialize)]
struct Exchange {
    code: String,
    code_verifier: String,
}

async fn token(
    State(provider): State<Provider>,
    Form(exchange): Form<Exchange>,
) -> Result<Json<Value>, StatusCode> {
    let code = provider.codes.lock().unwrap().remove(&exchange.code);
    let code = code.ok_or(StatusCode::BAD_REQUEST)?;
    if B64.encode(Sha256::digest(exchange.code_verifier.as_bytes())) != code.challenge {
        return Err(StatusCode::BAD_REQUEST);
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let nonce = provider.nonce.lock().unwrap().clone().unwrap_or(code.nonce);
    let who = code.persona;
    let claims = json!({
        "iss": provider.issuer, "aud": CLIENT, "sub": who.subject, "email": who.email, "name": who.name,
        "email_verified": who.verified, "nonce": nonce, "iat": now, "exp": now + 300,
    });
    let keys = provider.keys.lock().unwrap();
    let header = json!({ "alg": "RS256", "kid": keys.id });
    let body = format!(
        "{}.{}",
        B64.encode(header.to_string()),
        B64.encode(claims.to_string())
    );
    let mut signer = Signer::new(MessageDigest::sha256(), &keys.signing).unwrap();
    signer.update(body.as_bytes()).unwrap();
    let signature = B64.encode(signer.sign_to_vec().unwrap());
    Ok(Json(json!({
        "access_token": "unused", "token_type": "Bearer", "expires_in": 300,
        "id_token": format!("{body}.{signature}"),
    })))
}
