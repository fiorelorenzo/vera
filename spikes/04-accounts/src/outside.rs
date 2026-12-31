//! Signing in with somebody else's account (OpenID Connect).

use crate::*;
use axum::{extract::Query, response::Redirect};
use openidconnect::{core::*, *};
use serde::{Deserialize, Serialize};

type Client = CoreClient<
    EndpointSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointNotSet,
    EndpointMaybeSet,
    EndpointMaybeSet,
>;
pub struct Provider {
    client: Client,
    http: reqwest::Client,
}
impl Provider {
    pub async fn find(issuer: &str, back: &str) -> Result<Self, Box<dyn std::error::Error>> {
        // Following a redirect would let the provider's address send us anywhere.
        let http = reqwest::ClientBuilder::new()
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let about =
            CoreProviderMetadata::discover_async(IssuerUrl::new(issuer.into())?, &http).await?;
        let client = CoreClient::from_provider_metadata(
            about,
            ClientId::new("vera-next".into()),
            Some(ClientSecret::new("trial".into())),
        )
        .set_redirect_uri(RedirectUrl::new(back.into())?);
        Ok(Self { client, http })
    }
}

#[derive(Deserialize)]
pub struct Start {
    invite: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct Pending {
    state: CsrfToken,
    nonce: Nonce,
    verifier: PkceCodeVerifier,
    invite: Option<String>,
    /// Somebody already in who adds this way of signing in.
    account: Option<Uuid>,
}
pub async fn start(State(server): Shared, Query(q): Query<Start>) -> Answer<impl IntoResponse> {
    let (flow, url) = leave(&server, q.invite, None).await?;
    Ok(([flow], Redirect::to(url.as_str())))
}
/// Not a link: another site could open it after entering the provider as somebody else, who would then own this account.
pub async fn add(State(server): Shared, Person(me): Person) -> Answer<impl IntoResponse> {
    let (flow, url) = leave(&server, None, Some(me.account)).await?;
    Ok(([flow], Json(json!({ "go": url }))))
}
async fn leave(
    server: &Server,
    invite: Option<String>,
    account: Option<Uuid>,
) -> Answer<((header::HeaderName, String), Url)> {
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let flow = CoreAuthenticationFlow::AuthorizationCode;
    let request =
        server
            .outside
            .client
            .authorize_url(flow, CsrfToken::new_random, Nonce::new_random);
    let (url, state, nonce) = request
        .add_scope(Scope::new("email".into()))
        .add_scope(Scope::new("profile".into()))
        .set_pkce_challenge(challenge)
        .url();
    let pending = Pending {
        state,
        nonce,
        verifier,
        invite,
        account,
    };
    let flow = keep(server, "outside", serde_json::to_value(pending)?).await?;
    Ok((flow, url))
}

#[derive(Deserialize)]
pub struct Back {
    code: String,
    state: String,
}
pub async fn back(
    State(server): Shared,
    headers: HeaderMap,
    Query(q): Query<Back>,
) -> Answer<impl IntoResponse> {
    const REFUSED: Fail = no(
        StatusCode::UNAUTHORIZED,
        "the other service did not confirm who you are",
    );
    let pending: Pending = serde_json::from_value(take(&server, &headers, "outside").await?)?;
    if pending.state.secret() != &q.state {
        return Err(REFUSED);
    }
    let client = &server.outside.client;
    let tokens = client
        .exchange_code(AuthorizationCode::new(q.code))?
        .set_pkce_verifier(pending.verifier)
        .request_async(&server.outside.http)
        .await
        .map_err(|_| REFUSED)?;
    let claims = tokens
        .id_token()
        .ok_or(REFUSED)?
        .claims(&client.id_token_verifier(), &pending.nonce)
        .map_err(|_| REFUSED)?;
    let (issuer, subject) = (claims.issuer().as_str(), claims.subject().as_str());
    let mut tx = server.gate.begin().await?;
    let known: Option<(Uuid,)> =
        sqlx::query_as("select account_id from identity where issuer = $1 and subject = $2")
            .bind(issuer)
            .bind(subject)
            .fetch_optional(&mut *tx)
            .await?;
    let account = match (known, pending.account) {
        (Some((known,)), Some(me)) if known != me => {
            return Err(no(StatusCode::CONFLICT, "it already opens another account"));
        }
        (Some((known,)), _) => known,
        (None, Some(me)) => me,
        (None, None) => {
            // An address nobody checked could be somebody else's.
            let email = claims
                .email()
                .filter(|_| claims.email_verified() == Some(true))
                .ok_or(no(
                    StatusCode::FORBIDDEN,
                    "the other service did not verify this address",
                ))?;
            let name = claims
                .name()
                .and_then(|n| n.get(None))
                .map_or(email.as_str(), |n| n.as_str());
            let id = Uuid::new_v4();
            // An existing account with this address is refused here: it has to add this way of signing in from inside.
            make_account(&mut tx, NewAccount { id, name, email }).await?;
            id
        }
    };
    if known.is_none() {
        sqlx::query("insert into identity (issuer, subject, account_id) values ($1, $2, $3)")
            .bind(issuer)
            .bind(subject)
            .bind(account)
            .execute(&mut *tx)
            .await?;
    }
    if let Some(invite) = &pending.invite {
        spaces::claim(&mut tx, invite, Some(account))
            .await?
            .join(&mut tx, account)
            .await?;
    }
    let session = open_session(&mut tx, &headers, account).await?;
    tx.commit().await?;
    Ok(([session], Redirect::to("/")))
}
