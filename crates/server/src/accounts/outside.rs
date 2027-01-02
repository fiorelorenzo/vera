//! Getting in with an account of somebody else (OpenID Connect): any provider, named by the environment. The app opens
//! the system's browser here, which goes straight to the provider and back straight to the app: no page of ours in
//! between. An address the provider checked counts like the mailbox itself, and no more.

use super::{
    AGAIN, AWAY, Ceremony, Client, Fail, OUTSIDE_REFUSED, begin, cookie, entering, is_challenge,
    is_token, resume, set_cookie,
};
use crate::{App, config};
use anyhow::{Context, bail};
use axum::{
    extract::{Query, State},
    http::{HeaderMap, HeaderName},
    response::{IntoResponse, Redirect, Response},
};
use openidconnect::{
    AuthorizationCode, ClaimsVerificationError, ClientId, ClientSecret, CsrfToken,
    EndpointMaybeSet, EndpointNotSet, EndpointSet, IssuerUrl, Nonce, PkceCodeChallenge,
    PkceCodeVerifier, RedirectUrl, Scope, SignatureVerificationError, TokenResponse,
    core::{CoreAuthPrompt, CoreAuthenticationFlow, CoreClient, CoreProviderMetadata},
    reqwest,
};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};
use vera_protocol::APP_SCHEME;
use webauthn_rs::prelude::Url;

/// What a provider says of itself is read again after this long, and at once when it signs with a key we do not know.
const FRESH: Duration = Duration::from_secs(60 * 60);
/// A provider that did not answer is not asked again before this long: every request in between is told so at once,
/// and none waits behind another for the same silence.
const AGAIN_AFTER: Duration = Duration::from_secs(30);

type Provider = CoreClient<
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;

pub struct Outside {
    issuer: IssuerUrl,
    client: ClientId,
    secret: ClientSecret,
    /// What the button calls it, such as "Google".
    pub name: String,
    back: RedirectUrl,
    http: reqwest::Client,
    /// What the provider last said, or that it did not answer, and when.
    found: Mutex<Option<(Instant, Option<Arc<Provider>>)>>,
}

/// Who the provider says the person is, kept until the app that asked takes it.
#[derive(Serialize, Deserialize)]
pub struct Vouched {
    /// Of the app that asked.
    pub challenge: String,
    pub subject: String,
    /// Only an address the provider checked.
    pub email: Option<String>,
    pub name: Option<String>,
    pub invite: Option<String>,
}

/// What an identity token says.
struct Claims {
    subject: String,
    email: Option<String>,
    name: Option<String>,
}

impl Outside {
    /// `None` when no provider is named: VERA_OIDC_ISSUER, with VERA_OIDC_CLIENT_ID, VERA_OIDC_CLIENT_SECRET and
    /// VERA_OIDC_NAME. For Google the issuer is `https://accounts.google.com`.
    pub fn from_env(public: &config::Public) -> anyhow::Result<Option<Self>> {
        let Ok(issuer) = std::env::var("VERA_OIDC_ISSUER") else {
            return Ok(None);
        };
        let var = |name: &str| {
            std::env::var(name).with_context(|| format!("set {name} beside VERA_OIDC_ISSUER"))
        };
        let url = Url::parse(&issuer).context("VERA_OIDC_ISSUER is not an address")?;
        if url.scheme() != "https" && !config::local(&url) {
            bail!("VERA_OIDC_ISSUER is https");
        }
        Ok(Some(Self {
            issuer: IssuerUrl::new(issuer)?,
            client: ClientId::new(var("VERA_OIDC_CLIENT_ID")?),
            secret: ClientSecret::new(var("VERA_OIDC_CLIENT_SECRET")?),
            name: var("VERA_OIDC_NAME")?,
            back: RedirectUrl::new(format!("{}/outside/back", public.origin))?,
            // Following a redirect would let the provider's address send us anywhere.
            http: reqwest::ClientBuilder::new()
                .redirect(reqwest::redirect::Policy::none())
                .timeout(Duration::from_secs(20))
                .build()?,
            found: Mutex::default(),
        }))
    }

    pub fn issuer(&self) -> &str {
        self.issuer.as_str()
    }

    /// What the provider says of itself, asked again when it is old or no newer than `stale`. A provider that does not
    /// answer stops only the sign-ins with it.
    async fn provider(&self, stale: Option<Instant>) -> Result<(Instant, Arc<Provider>), Fail> {
        let silent = || Fail::fault("the outside provider does not answer");
        let mut found = self.found.lock().await;
        match &*found {
            Some((at, Some(provider)))
                if at.elapsed() < FRESH && stale.is_none_or(|stale| *at > stale) =>
            {
                return Ok((*at, provider.clone()));
            }
            Some((at, None)) if at.elapsed() < AGAIN_AFTER => return Err(silent()),
            _ => {}
        }
        let about = CoreProviderMetadata::discover_async(self.issuer.clone(), &self.http).await;
        let at = Instant::now();
        let about = match about {
            Ok(about) => about,
            Err(error) => {
                *found = Some((at, None));
                return Err(Fail::fault(format!("the outside provider: {error}")));
            }
        };
        let provider = CoreClient::from_provider_metadata(
            about,
            self.client.clone(),
            Some(self.secret.clone()),
        )
        .set_redirect_uri(self.back.clone());
        let provider = Arc::new(provider);
        *found = Some((at, Some(provider.clone())));
        Ok((at, provider))
    }

    async fn claims(&self, code: String, nonce: &str, verifier: String) -> Result<Claims, Fail> {
        let (read, provider) = self.provider(None).await?;
        let tokens = provider
            .exchange_code(AuthorizationCode::new(code))
            .map_err(Fail::fault)?
            .set_pkce_verifier(PkceCodeVerifier::new(verifier))
            .request_async(&self.http)
            .await
            .map_err(|_| OUTSIDE_REFUSED)?;
        let token = tokens.id_token().ok_or(OUTSIDE_REFUSED)?;
        let nonce = Nonce::new(nonce.into());
        let newer;
        let claims = match token.claims(&provider.id_token_verifier(), &nonce) {
            // Signed with a key that came after what we read.
            Err(ClaimsVerificationError::SignatureVerification(
                SignatureVerificationError::NoMatchingKey,
            )) => {
                newer = self.provider(Some(read)).await?.1;
                token.claims(&newer.id_token_verifier(), &nonce)
            }
            claims => claims,
        }
        .map_err(|_| OUTSIDE_REFUSED)?;
        Ok(Claims {
            subject: claims.subject().to_string(),
            email: claims
                .email()
                .filter(|_| claims.email_verified() == Some(true))
                .map(|email| email.to_string()),
            name: claims
                .name()
                .and_then(|name| name.get(None))
                .map(|name| name.to_string()),
        })
    }
}

/// Where the browser goes back to the app, with what went wrong.
fn failed(fail: &Fail) -> Redirect {
    Redirect::to(&format!("{APP_SCHEME}://signin?error={}", fail.code))
}

#[derive(Deserialize)]
pub struct Start {
    challenge: String,
    invite: Option<String>,
}

/// The app opened the browser here: straight on to the provider, which always asks which account.
pub async fn start(State(app): State<App>, client: Client, Query(query): Query<Start>) -> Response {
    match away(&app, &client, query).await {
        Ok((cookie, go)) => ([cookie], Redirect::to(&go)).into_response(),
        Err(fail) => {
            let back = failed(&fail);
            // Logs what was ours.
            let mut response = back.into_response();
            response
                .extensions_mut()
                .extend(fail.into_response().extensions().clone());
            response
        }
    }
}

async fn away(
    app: &App,
    client: &Client,
    query: Start,
) -> Result<((HeaderName, String), String), Fail> {
    entering(app, client)?;
    let outside = app.outside.as_ref().ok_or(AGAIN)?;
    if !is_challenge(&query.challenge) {
        return Err(AGAIN);
    }
    let (_, provider) = outside.provider(None).await?;
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let (url, state, nonce) = provider
        .authorize_url(
            CoreAuthenticationFlow::AuthorizationCode,
            CsrfToken::new_random,
            Nonce::new_random,
        )
        .add_scope(Scope::new("email".into()))
        .add_scope(Scope::new("profile".into()))
        // A press there, so that a page that only sends a browser here signs nothing in by itself.
        .add_prompt(CoreAuthPrompt::SelectAccount)
        .set_pkce_challenge(challenge)
        .url();
    let state = state.into_secret();
    let ceremony = Ceremony::Outside {
        state: state.clone(),
        nonce: nonce.secret().clone(),
        verifier: verifier.into_secret(),
        invite: query.invite.filter(|invite| is_token(invite)),
        challenge: query.challenge,
    };
    // Named by the state the provider brings back, so that a second journey begun meanwhile does not replace this one.
    let token = begin(app, &ceremony).await?;
    let cookie = set_cookie(&app.public, AWAY, Some(&state), &token);
    Ok((cookie, url.into()))
}

#[derive(Deserialize)]
pub struct Back {
    code: Option<String>,
    #[serde(default)]
    state: String,
}

/// Where the provider sends the person back: on to the app, with a code that only the app that asked can use.
pub async fn back(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Query(query): Query<Back>,
) -> Response {
    match returned(&app, &client, &headers, query).await {
        Ok(code) => Redirect::to(&format!("{APP_SCHEME}://signin?outside={code}")).into_response(),
        Err(fail) => {
            let mut response = failed(&fail).into_response();
            response
                .extensions_mut()
                .extend(fail.into_response().extensions().clone());
            response
        }
    }
}

async fn returned(
    app: &App,
    client: &Client,
    headers: &HeaderMap,
    query: Back,
) -> Result<String, Fail> {
    entering(app, client)?;
    let named = cookie(headers, &app.public, AWAY, Some(&query.state))
        .ok_or_else(|| AGAIN.because("no journey of this browser has that state"))?;
    let Ceremony::Outside {
        state,
        nonce,
        verifier,
        invite,
        challenge,
    } = resume(app, named).await?
    else {
        return Err(AGAIN);
    };
    let outside = app.outside.as_ref().ok_or(AGAIN)?;
    // The person said no there, or somebody made up the address that brought them here.
    let code = query
        .code
        .filter(|_| query.state == state)
        .ok_or(OUTSIDE_REFUSED)?;
    let claims = outside.claims(code, &nonce, verifier).await?;
    let vouched = serde_json::to_string(&Vouched {
        challenge,
        subject: claims.subject,
        email: claims.email,
        name: claims.name,
        invite,
    })
    .map_err(Fail::fault)?;
    Ok(app.db.keep("vouched", &vouched, None).await?)
}
