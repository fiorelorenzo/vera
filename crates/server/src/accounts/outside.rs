//! Signing in with an account of somebody else (OpenID Connect): any provider, named by the environment. An outside
//! account never takes over one of ours: it is joined to an account only from inside, on a page that a device of that
//! account asked for, or opens a new account together with an invitation.

use super::{
    AGAIN, AWAY, Ceremony, Client, Fail, GONE, Happened, NAME_NEEDED, NOT_THIS_ACCOUNT,
    OUTSIDE_REFUSED, OUTSIDE_UNKNOWN, OUTSIDE_UNVERIFIED, PASSKEY_ONLY, back_to_app, begin, cookie,
    entering, is_challenge, is_token, owner, pages, prove, proven, resume, set_cookie, tell,
    waiting_app,
};
use crate::{App, config};
use anyhow::{Context, bail};
use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, HeaderName},
    response::{IntoResponse, Redirect, Response},
};
use openidconnect::{
    AuthorizationCode, ClaimsVerificationError, ClientId, ClientSecret, CsrfToken,
    EndpointMaybeSet, EndpointNotSet, EndpointSet, IssuerUrl, Nonce, PkceCodeChallenge,
    PkceCodeVerifier, RedirectUrl, Scope, SignatureVerificationError, TokenResponse,
    core::{CoreAuthenticationFlow, CoreClient, CoreProviderMetadata},
    reqwest,
};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::Instant};
use vera_database::Way;
use vera_domain::person;
use vera_protocol::{APP_SCHEME, AccountId};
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

/// Who the provider says the person is.
struct Vouched {
    subject: String,
    /// Only an address the provider checked.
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

    async fn vouched(&self, code: String, nonce: &str, verifier: String) -> Result<Vouched, Fail> {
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
        Ok(Vouched {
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

#[derive(Deserialize)]
pub struct Start {
    invite: Option<String>,
    /// Of a new person taking an invitation, if they wrote one: otherwise the provider's.
    name: Option<String>,
    challenge: Option<String>,
    /// The page that a device asked for, to join the outside account to its account.
    page: Option<String>,
    /// On that page, to prove with the outside account joined already that its person is there.
    #[serde(default)]
    prove: bool,
}

#[derive(Serialize)]
pub struct Leave {
    go: String,
}

/// Asked by a button and never by a link: another site could open a link after signing the browser into the provider as
/// somebody else, who would then own the account.
pub async fn start(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Json(body): Json<Start>,
) -> Result<([(HeaderName, String); 1], Json<Leave>), Fail> {
    entering(&app, &client)?;
    let outside = app.outside.as_ref().ok_or(AGAIN)?;
    let odd = body.challenge.as_deref().is_some_and(|c| !is_challenge(c))
        || [&body.invite, &body.page]
            .into_iter()
            .flatten()
            .any(|token| !is_token(token));
    if odd {
        return Err(AGAIN);
    }
    let name = match body.name.filter(|name| !name.trim().is_empty()) {
        Some(name) => Some(person::name(&name).ok_or(NAME_NEEDED)?.to_string()),
        None => None,
    };
    if let Some(page) = &body.page {
        if body.prove {
            owner(&app, page).await?;
        } else {
            proven(&app, &headers, page).await?;
        }
    }
    if let Some(invite) = &body.invite {
        app.db.invitation(invite).await?.ok_or(GONE)?;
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
        .set_pkce_challenge(challenge)
        .url();
    let state = state.into_secret();
    let ceremony = Ceremony::Outside {
        state: state.clone(),
        nonce: nonce.secret().clone(),
        verifier: verifier.into_secret(),
        invite: body.invite,
        name,
        challenge: body.challenge,
        page: body.page,
        prove: body.prove,
    };
    // Named by the state the provider brings back, so that a second journey begun meanwhile does not replace this one.
    let token = begin(&app, &ceremony).await?;
    let cookie = set_cookie(&app.public, AWAY, Some(&state), &token);
    Ok(([cookie], Json(Leave { go: url.into() })))
}

#[derive(Deserialize)]
pub struct Back {
    code: Option<String>,
    #[serde(default)]
    state: String,
}

/// Where the provider sends the person back: a page that says how it went.
pub async fn back(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Query(query): Query<Back>,
) -> Response {
    let language = pages::language(&headers);
    match returned(&app, &client, &headers, query).await {
        Ok(Came::Done(go, said)) => pages::done(language, &go, said).into_response(),
        Ok(Came::Released(go, released, cookie)) => {
            ([cookie], pages::released(language, &go, &released)).into_response()
        }
        Ok(Came::Proven(cookie, page)) => {
            ([cookie], Redirect::to(&format!("/account?page={page}"))).into_response()
        }
        Err(fail) => pages::failed(language, fail),
    }
}

enum Came {
    /// The link into the app, and what the page says.
    Done(String, pages::Said),
    /// What was born while held is gone: the link, what was removed and the leave to make a passkey.
    Released(String, Vec<String>, (HeaderName, String)),
    /// The person of an account page is there: back to it, with the proof.
    Proven((HeaderName, String), String),
}

/// The name of the ceremony of this journey, as this browser keeps it.
fn journey<'a>(app: &App, headers: &'a HeaderMap, state: &str) -> Result<&'a str, Fail> {
    let named = cookie(headers, &app.public, AWAY, Some(state));
    named.ok_or_else(|| AGAIN.because("no journey of this browser has that state"))
}

async fn returned(
    app: &App,
    client: &Client,
    headers: &HeaderMap,
    query: Back,
) -> Result<Came, Fail> {
    entering(app, client)?;
    let Ceremony::Outside {
        state,
        nonce,
        verifier,
        invite,
        name,
        challenge,
        page,
        prove: proving,
    } = resume(app, journey(app, headers, &query.state)?).await?
    else {
        return Err(AGAIN);
    };
    // On an invitation's page the app that waits opened another tab.
    let challenge = challenge.or_else(|| invite.as_ref().and_then(|_| waiting_app(app, headers)));
    let outside = app.outside.as_ref().ok_or(AGAIN)?;
    // The person said no there, or somebody made up the address that brought them here.
    let code = query
        .code
        .filter(|_| query.state == state)
        .ok_or(OUTSIDE_REFUSED)?;
    let vouched = outside.vouched(code, &nonce, verifier).await?;
    let way = Way::Outside {
        issuer: outside.issuer(),
        subject: &vouched.subject,
    };
    let known = app
        .db
        .outside_account(outside.issuer(), &vouched.subject)
        .await?;
    if let Some(account) = known
        && let Some(removed) = app
            .db
            .signed_in_with_outside(account, outside.issuer())
            .await?
    {
        // The page it may have been asked on was born since, and is gone with the rest.
        if let Some(invite) = invite {
            app.db.accept(&invite, account).await?;
        }
        let go = back_to_app(app, account, challenge).await?;
        let (released, cookie) = super::back::released(app, account, removed, headers).await?;
        return Ok(Came::Released(go, released, cookie));
    }
    if let Some(page) = page {
        let account = owner(app, &page).await?;
        if proving {
            if known != Some(account) {
                return Err(NOT_THIS_ACCOUNT);
            }
            // The check that counts: an account with a passkey is proved by it alone.
            if !app.db.passkeys(account).await?.is_empty() {
                return Err(PASSKEY_ONLY);
            }
            return Ok(Came::Proven(prove(app, account, &page, None).await?, page));
        }
        let proof = proven(app, headers, &page).await?;
        let account = proof.account;
        if known != Some(account) {
            app.db.add_way(account, way, proof.token).await?;
            tell(app, account, Happened::OutsideAdded, proof.outside);
        }
        let go = format!("{APP_SCHEME}://account");
        return Ok(Came::Done(go, pages::Said::WaysChanged));
    }
    let account = match (known, invite) {
        (Some(account), None) => account,
        (Some(account), Some(invite)) => {
            app.db.accept(&invite, account).await?;
            account
        }
        (None, Some(invite)) => {
            let email = vouched.email.ok_or(OUTSIDE_UNVERIFIED)?;
            let account = AccountId::new();
            let name = [name, vouched.name]
                .iter()
                .flatten()
                .find_map(|name| person::name(name))
                .or_else(|| person::name(email.split('@').next().unwrap_or_default()))
                .ok_or(OUTSIDE_REFUSED)?
                .to_string();
            let language = pages::language(headers).code();
            app.db
                .accept_new(&invite, account, &name, language, Some(&email), way)
                .await?;
            account
        }
        (None, None) => return Err(OUTSIDE_UNKNOWN),
    };
    let said = if challenge.is_some() {
        pages::Said::BackToApp
    } else {
        pages::Said::NowSignIn
    };
    let go = back_to_app(app, account, challenge).await?;
    Ok(Came::Done(go, said))
}
