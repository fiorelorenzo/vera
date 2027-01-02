//! The page of the choices of models: what the person chose, for themselves or for an agent, and what each kind of
//! work gets from it.

use super::{Models, api::known, api::models_of, lists::Known, owned::Owned};
use crate::{App, accounts::Fail, accounts::Signed, accounts::Trusted};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::StatusCode,
};
use futures_util::future::join_all;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;
use vera_domain::models::offered;
use vera_protocol::{
    AccountId, AgentId, ConversationId, GoOnPaid, ModelChoice, ModelChoices, ModelKind, ModelPick,
    ModelRow, PaidGoesOn,
};

#[derive(Deserialize)]
pub struct Whose {
    /// An agent with a choice of its own, or to be given one: the person's own without it.
    agent: Option<Uuid>,
}

async fn shown(
    app: &App,
    models: &Arc<Models>,
    me: AccountId,
    agent: Option<AgentId>,
) -> Result<ModelChoices, Fail> {
    let accounts = app.db.provider_accounts(me).await?;
    let choices = app.db.model_choices(me).await?;
    let of = |agent| {
        choices
            .iter()
            .find(|(whose, _)| *whose == agent)
            .map(|(_, choice)| choice.clone())
    };
    let own = agent.and_then(|agent| of(Some(agent)));
    let has_own = own.is_some();
    let choice = own.or_else(|| of(None)).unwrap_or_default();

    models.lists.again();
    let listed = join_all(
        accounts
            .iter()
            .filter(|a| {
                models
                    .fault(a)
                    .is_none_or(|f| matches!(f, vera_protocol::Fault::Limited { .. }))
            })
            .map(|account| async {
                let catalog = models.catalog(&app.db, me, account).await;
                (account.id, catalog.map_or(Known::Failed, Known::Found))
            }),
    )
    .await;
    let goes_on = app.db.paid_goes_on(me).await?;
    // So that it is known how each is paid, also of those that cannot answer and were not asked for a list.
    if let Err(error) = models.providers().await {
        tracing::warn!("the providers cannot be asked: {error:#}");
    }
    let mine = Owned::new(models, &accounts, |account| {
        listed
            .iter()
            .find(|(id, _)| *id == account.id)
            .map(|(_, known)| known.clone())
    })
    .going_on(goes_on);
    let paid = mine.accounts.iter().any(|a| mine.by_use(a.id));

    let rows = ModelKind::ALL
        .into_iter()
        .map(|kind| {
            // What the person put there is shown as they did, each place with how it stands.
            let chain = choice
                .chains
                .get(&kind)
                .cloned()
                .unwrap_or_else(|| mine.chain(&choice, kind).picks);
            ModelRow {
                kind,
                chain: chain.into_iter().map(|pick| mine.shown(pick)).collect(),
                unseeing: mine.unseeing(&choice, kind),
            }
        })
        .collect();
    let all = mine
        .accounts
        .iter()
        .filter_map(|account| match mine.known.get(&account.id)? {
            Known::Found(models) => Some((account, models)),
            Known::Asking | Known::Late | Known::Failed => None,
        })
        .flat_map(|(account, models)| {
            offered(models).into_iter().map(|model| ModelPick {
                account: account.id.0,
                model: model.id.clone(),
            })
        })
        .map(|pick| mine.shown(pick))
        .collect();
    Ok(ModelChoices {
        own: has_own,
        rows,
        offered: all,
        unlisted: mine.known.values().any(|k| matches!(k, Known::Failed)),
        paid_goes_on: (paid && mine.has_plan()).then_some(goes_on),
        choice,
    })
}

pub async fn show(
    State(app): State<App>,
    Trusted(me): Trusted,
    Query(whose): Query<Whose>,
) -> Result<Json<ModelChoices>, Fail> {
    let models = models_of(&app)?;
    let agent = whose.agent.map(AgentId);
    shown(&app, &models, me.account, agent).await.map(Json)
}

pub async fn choose(
    State(app): State<App>,
    Trusted(me): Trusted,
    Query(whose): Query<Whose>,
    Json(choice): Json<ModelChoice>,
) -> Result<Json<ModelChoices>, Fail> {
    let models = models_of(&app)?;
    let agent = whose.agent.map(AgentId);
    app.db
        .set_model_choice(me.account, agent, &choice)
        .await
        .map_err(known)?;
    shown(&app, &models, me.account, agent).await.map(Json)
}

/// Whether the person's chains go on with what is paid by use when their plans cannot: theirs alone, for every agent.
pub async fn go_on_paid(
    State(app): State<App>,
    Trusted(me): Trusted,
    Json(said): Json<PaidGoesOn>,
) -> Result<Json<ModelChoices>, Fail> {
    let models = models_of(&app)?;
    app.db
        .set_paid_goes_on(me.account, said.on)
        .await
        .map_err(known)?;
    shown(&app, &models, me.account, None).await.map(Json)
}

/// A job that waits for its plan goes on with what is paid by use: this one, or from now on every one.
pub async fn go_on_job(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(conversation): Path<Uuid>,
    Json(said): Json<GoOnPaid>,
) -> Result<StatusCode, Fail> {
    models_of(&app)?;
    app.db
        .go_on_paid(me.account, ConversationId(conversation))
        .await
        .map_err(known)?;
    if said.always {
        app.db.set_paid_goes_on(me.account, true).await?;
    }
    Ok(StatusCode::NO_CONTENT)
}

/// The person takes back the yes of one job.
pub async fn stop_paying(
    State(app): State<App>,
    Signed(me): Signed,
    Path(conversation): Path<Uuid>,
) -> Result<StatusCode, Fail> {
    models_of(&app)?;
    app.db
        .stop_paying(me.account, ConversationId(conversation))
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The agent takes the person's own choice again.
pub async fn forget(
    State(app): State<App>,
    Trusted(me): Trusted,
    Query(whose): Query<Whose>,
) -> Result<StatusCode, Fail> {
    if let Some(agent) = whose.agent {
        app.db
            .remove_model_choice(me.account, AgentId(agent))
            .await?;
    }
    Ok(StatusCode::NO_CONTENT)
}
