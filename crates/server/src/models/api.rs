//! What the app asks about model accounts, and what a runner asks for a job: with the token of a session, and always
//! about its own person. No request names whose account it is.

use super::{Models, Unusable};
use crate::{
    App,
    accounts::{Fail, LATER, SIGNED_OUT, Signed, Trusted, UNKNOWN},
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{sync::Arc, time::Duration};
use vera_database::{Connected, Error, ProviderAccount, SecretId, Thing, TokenId};
use vera_domain::access;
use vera_protocol::{
    AccountLabel, LONGEST_ACCOUNT_LABEL, ModelAccount, ModelAccountState, ModelConnection,
    ModelProvider, ModelUsage, Refusal, SpaceId,
};
use vera_vault::Plain;

/// The sign-in has ended: it is connected again.
pub const EXPIRED: Fail = Fail::new(StatusCode::CONFLICT, "expired");
pub const SWITCHED_OFF: Fail = Fail::new(StatusCode::FORBIDDEN, "switched_off");
/// A team's work is paid by the team: no person's account is used for it.
pub const TEAM_PAYS: Fail = Fail::new(StatusCode::FORBIDDEN, "team_pays");
/// The server connects no account, or its account service does not answer.
pub const NO_SERVICE: Fail = Fail::new(StatusCode::BAD_GATEWAY, "no_account_service");
pub const TOO_LONG: Fail = Fail::new(StatusCode::BAD_REQUEST, "too_long");

/// How long a runner's token for a job holds. It is written on the runner's disk with the job, so not longer than a
/// turn takes: a runner asks again before it ends.
const TOKEN_LASTS: Duration = Duration::from_secs(3600);

pub fn models_of(app: &App) -> Result<Arc<Models>, Fail> {
    app.models.clone().ok_or(NO_SERVICE)
}

pub fn no_service(error: anyhow::Error) -> Fail {
    tracing::error!("{error:#}");
    NO_SERVICE
}

/// What is not there, or is somebody else's, is unknown.
pub fn known(error: Error) -> Fail {
    match error {
        Error::No(Refusal::Unknown) => UNKNOWN,
        error => error.into(),
    }
}

pub async fn providers(
    State(app): State<App>,
    Signed(_): Signed,
) -> Result<Json<Vec<ModelProvider>>, Fail> {
    let models = models_of(&app)?;
    let mut providers = models.service.providers().await.map_err(no_service)?;
    for provider in &mut providers {
        provider.off = models.off(&provider.provider);
        for way in &mut provider.ways {
            way.off = provider.off || models.off(&way.id);
        }
    }
    Ok(Json(providers))
}

fn listed(models: &Models, providers: &[ModelProvider], account: ProviderAccount) -> ModelAccount {
    let known = providers.iter().find(|p| p.provider == account.provider);
    let state = if models.off(&account.provider) || models.off(&account.way) {
        ModelAccountState::Off
    } else if account.lost.is_some() || account.ended {
        ModelAccountState::Expired
    } else if account.limited_until.is_some() {
        ModelAccountState::Limited
    } else {
        ModelAccountState::Ok
    };
    ModelAccount {
        id: account.id.0,
        name: known.map_or_else(|| account.provider.clone(), |p| p.name.clone()),
        label: account.label,
        plan: known.is_some_and(|p| p.plan),
        connection: match account.connected {
            Connected::SignIn => ModelConnection::SignIn,
            Connected::Key => ModelConnection::Key,
        },
        provider: account.provider,
        way: account.way,
        who: account.who,
        state,
        why: account.lost,
        ends_at: account.ends_at,
        limited_until: account.limited_until,
        connected_at: account.made_at,
    }
}

pub async fn accounts(
    State(app): State<App>,
    Trusted(me): Trusted,
) -> Result<Json<Vec<ModelAccount>>, Fail> {
    let models = models_of(&app)?;
    let accounts = app.db.provider_accounts(me.account).await?;
    // Without the service an account is still listed, by its id.
    let providers = match models.service.providers().await {
        Ok(providers) => providers,
        Err(error) => {
            tracing::warn!("{error:#}");
            Vec::new()
        }
    };
    let listed = accounts
        .into_iter()
        .map(|account| listed(&models, &providers, account));
    Ok(Json(listed.collect()))
}

/// The name the person gives an account of theirs; an empty one takes it away.
pub async fn name(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<uuid::Uuid>,
    Json(body): Json<AccountLabel>,
) -> Result<StatusCode, Fail> {
    models_of(&app)?;
    let label = body
        .label
        .as_deref()
        .map(str::trim)
        .filter(|l| !l.is_empty());
    if label.is_some_and(|l| l.chars().count() > LONGEST_ACCOUNT_LABEL) {
        return Err(TOO_LONG);
    }
    app.db
        .name_provider_account(me.account, SecretId(id), label)
        .await
        .map_err(known)?;
    Ok(StatusCode::NO_CONTENT)
}

pub async fn remove(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<uuid::Uuid>,
) -> Result<StatusCode, Fail> {
    models_of(&app)?;
    app.db
        .remove_provider_account(me.account, SecretId(id))
        .await
        .map_err(known)?;
    Ok(StatusCode::NO_CONTENT)
}

/// The teams where the person said yes to their own plan.
pub async fn plans(
    State(app): State<App>,
    Trusted(me): Trusted,
) -> Result<Json<Vec<SpaceId>>, Fail> {
    models_of(&app)?;
    Ok(Json(app.db.plan_spaces(me.account).await?))
}

/// The person's yes to their own plan serving their words in the conversations of a team.
pub async fn accept_plan(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(space): Path<uuid::Uuid>,
) -> Result<StatusCode, Fail> {
    models_of(&app)?;
    app.db
        .accept_plan(me.account, SpaceId(space))
        .await
        .map_err(known)?;
    Ok(StatusCode::NO_CONTENT)
}

/// The yes taken back.
pub async fn withdraw_plan(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(space): Path<uuid::Uuid>,
) -> Result<StatusCode, Fail> {
    models_of(&app)?;
    app.db
        .withdraw_plan(me.account, SpaceId(space))
        .await
        .map_err(known)?;
    Ok(StatusCode::NO_CONTENT)
}

/// An account of the person, ready to be used: renewed first when due.
async fn ready(
    app: &App,
    models: &Arc<Models>,
    me: &vera_database::Session,
    id: uuid::Uuid,
) -> Result<(ProviderAccount, Plain), Fail> {
    let account = app
        .db
        .provider_account(me.account, SecretId(id))
        .await?
        .ok_or(UNKNOWN)?;
    if models.off(&account.provider) || models.off(&account.way) {
        return Err(SWITCHED_OFF);
    }
    models
        .credential(&app.db, me.account, account, None)
        .await
        .map_err(|why| match why {
            Unusable::Expired(_) => EXPIRED,
            Unusable::Later(why) => {
                tracing::warn!("a sign-in cannot be used now: {why}");
                LATER
            }
            Unusable::Database(error) => known(error),
        })
}

/// What the plan has left and when it starts again, where the provider says so: no limits where it does not.
pub async fn usage(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<uuid::Uuid>,
) -> Result<Json<ModelUsage>, Fail> {
    let models = models_of(&app)?;
    let (account, credential) = ready(&app, &models, &me, id).await?;
    let usage = models
        .service
        .usage(
            me.account,
            account.id,
            &account.provider,
            credential.expose(),
        )
        .await;
    Ok(Json(usage.map_err(no_service)?))
}

/// Every model of the person's accounts that can be used now, as `provider/model`. An account that cannot say is left
/// out.
pub(crate) async fn offered(app: &App, me: &vera_database::Session) -> Vec<String> {
    let Ok(models) = models_of(app) else {
        return Vec::new();
    };
    let accounts = app
        .db
        .provider_accounts(me.account)
        .await
        .unwrap_or_default();
    let mut all = Vec::new();
    for account in accounts {
        let Ok((account, credential)) = ready(app, &models, me, account.id.0).await else {
            continue;
        };
        let listed = models
            .service
            .models(
                me.account,
                account.id,
                &account.provider,
                credential.expose(),
            )
            .await;
        let Ok(listed) = listed.inspect_err(|error| tracing::warn!("{error:#}")) else {
            continue;
        };
        for model in listed.as_array().into_iter().flatten() {
            if let Some(id) = model["id"].as_str() {
                all.push(format!("{}/{id}", account.provider));
            }
        }
    }
    all.sort_unstable();
    all.dedup();
    all
}

/// The models of one connected account, for the pages that choose them.
pub async fn models(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<uuid::Uuid>,
) -> Result<Json<Value>, Fail> {
    let models = models_of(&app)?;
    let (account, credential) = ready(&app, &models, &me, id).await?;
    let listed = models
        .service
        .models(
            me.account,
            account.id,
            &account.provider,
            credential.expose(),
        )
        .await;
    Ok(Json(listed.map_err(no_service)?))
}

#[derive(Deserialize)]
pub struct ForJob {
    /// The space the job is in.
    space: SpaceId,
}

#[derive(Serialize)]
pub struct Token {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<uuid::Uuid>,
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    /// How long it holds.
    seconds: u64,
    providers: Vec<String>,
}

/// A token for a runner, naming the providers the person can be billed at for a job of this space.
pub async fn token(
    State(app): State<App>,
    Trusted(me): Trusted,
    Json(job): Json<ForJob>,
) -> Result<Json<Token>, Fail> {
    let models = models_of(&app)?;
    let spaces = app.db.spaces(me.account).await?;
    let space = spaces.iter().find(|s| s.id == job.space).ok_or(UNKNOWN)?;
    if !access::pays_with_own_account(space.kind) {
        return Err(TEAM_PAYS);
    }
    let mut providers: Vec<String> = app
        .db
        .provider_accounts(me.account)
        .await?
        .into_iter()
        .filter(|a| a.lost.is_none() && !a.ended)
        .filter(|a| !models.off(&a.provider) && !models.off(&a.way))
        .map(|a| a.provider)
        .collect();
    providers.sort_unstable();
    providers.dedup();
    let seconds = TOKEN_LASTS.as_secs();
    if providers.is_empty() {
        return Ok(Json(Token {
            id: None,
            token: None,
            seconds,
            providers,
        }));
    }
    let things: Vec<_> = providers.iter().cloned().map(Thing::Provider).collect();
    // Signed out since the request came in: as a request without a session.
    let (id, token) = app
        .db
        .give_token(me.account, me.id, &things, TOKEN_LASTS)
        .await?
        .ok_or(SIGNED_OUT)?;
    Ok(Json(Token {
        id: Some(id.0),
        token: Some(token.expose().to_owned()),
        seconds,
        providers,
    }))
}

pub async fn take_back(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<uuid::Uuid>,
) -> Result<StatusCode, Fail> {
    app.db
        .revoke_token(me.account, TokenId(id))
        .await
        .map_err(known)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Every token of the person's runners, as after a lost computer.
pub async fn take_back_all(
    State(app): State<App>,
    Trusted(me): Trusted,
) -> Result<StatusCode, Fail> {
    app.db.revoke_tokens(me.account).await?;
    Ok(StatusCode::NO_CONTENT)
}
