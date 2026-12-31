//! Signing in with an account of somebody else (OpenID Connect): any provider, named by the environment. An outside
//! account never takes over one of ours: it is joined to an account only from inside, on a page that a device of that
//! account asked for, or opens a new account together with an invitation.

use super::{
    AGAIN, Ceremony, Client, Fail, ForAccount, GONE, OUTSIDE_REFUSED, OUTSIDE_UNKNOWN,
    OUTSIDE_UNVERIFIED, back_to_app, begin, entering, is_challenge, pages, resume,
};
use crate::{App, config};
use anyhow::{Context, bail};
use axum::{
    Json,
    extract::{Query, State},
    http::{HeaderMap, HeaderName},
    response::{IntoResponse, Response},
};
use openidconnect::{
    AuthorizationCode, ClientId, ClientSecret, CsrfToken, EndpointMaybeSet, EndpointNotSet,
    EndpointSet, IssuerUrl, Nonce, PkceCodeChallenge, PkceCodeVerifier, RedirectUrl, Scope,
    TokenResponse,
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

/// What a provider says of itself is read again after this long: it changes the keys it signs with.
const FRESH: Duration = Duration::from_secs(60 * 60);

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
    found: Mutex<Option<(Instant, Arc<Provider>)>>,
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

    /// What the provider says of itself, asked again when it is old. A provider that does not answer stops only the
    /// sign-ins with it.
    async fn provider(&self) -> Result<Arc<Provider>, Fail> {
        let mut found = self.found.lock().await;
        if let Some((at, provider)) = &*found
            && at.elapsed() < FRESH
        {
            return Ok(provider.clone());
        }
        let about = CoreProviderMetadata::discover_async(self.issuer.clone(), &self.http)
            .await
            .map_err(|error| Fail::fault(format!("the outside provider: {error}")))?;
        let provider = CoreClient::from_provider_metadata(
            about,
            self.client.clone(),
            Some(self.secret.clone()),
        )
        .set_redirect_uri(self.back.clone());
        let provider = Arc::new(provider);
        *found = Some((Instant::now(), provider.clone()));
        Ok(provider)
    }

    async fn vouched(&self, code: String, nonce: &str, verifier: String) -> Result<Vouched, Fail> {
        let provider = self.provider().await?;
        let tokens = provider
            .exchange_code(AuthorizationCode::new(code))
            .map_err(Fail::fault)?
            .set_pkce_verifier(PkceCodeVerifier::new(verifier))
            .request_async(&self.http)
            .await
            .map_err(|_| OUTSIDE_REFUSED)?;
        let claims = tokens
            .id_token()
            .ok_or(OUTSIDE_REFUSED)?
            .claims(&provider.id_token_verifier(), &Nonce::new(nonce.into()))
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
    Json(body): Json<Start>,
) -> Result<([(HeaderName, String); 1], Json<Leave>), Fail> {
    entering(&app, &client)?;
    let outside = app.outside.as_ref().ok_or(AGAIN)?;
    if body.challenge.as_deref().is_some_and(|c| !is_challenge(c)) {
        return Err(AGAIN);
    }
    if let Some(page) = &body.page {
        app.db.look("page", page).await?.ok_or(GONE)?;
    }
    if let Some(invite) = &body.invite {
        app.db.invitation(invite).await?.ok_or(GONE)?;
    }
    let provider = outside.provider().await?;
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
    let ceremony = Ceremony::Outside {
        state: state.into_secret(),
        nonce: nonce.secret().clone(),
        verifier: verifier.into_secret(),
        invite: body.invite,
        name: body.name,
        challenge: body.challenge,
        page: body.page,
    };
    Ok((
        begin(&app, &ceremony).await?,
        Json(Leave { go: url.into() }),
    ))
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
        Ok((go, said)) => pages::done(language, &go, said).into_response(),
        Err(fail) => pages::failed(language, fail),
    }
}

async fn returned(
    app: &App,
    client: &Client,
    headers: &HeaderMap,
    query: Back,
) -> Result<(String, pages::Said), Fail> {
    entering(app, client)?;
    let Ceremony::Outside {
        state,
        nonce,
        verifier,
        invite,
        name,
        challenge,
        page,
    } = resume(app, headers).await?
    else {
        return Err(AGAIN);
    };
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
    if let Some(page) = page {
        let kept = app.db.look("page", &page).await?.ok_or(GONE)?;
        let ForAccount { account } = serde_json::from_str(&kept).map_err(Fail::fault)?;
        if known != Some(account) {
            app.db.add_way(account, way, &page).await?;
        }
        return Ok((format!("{APP_SCHEME}://account"), pages::Said::WayAdded));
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
            app.db
                .accept_new(&invite, account, &name, Some(&email), way)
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
    Ok((back_to_app(app, account, challenge).await?, said))
}
