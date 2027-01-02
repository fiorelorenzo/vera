//! The page of the choices of models: what the person chose, for themselves or for an agent, and what each kind of
//! work gets from it.

use super::{Models, api::known, api::models_of, lists::Known, owned::Owned};
use crate::{App, accounts::Fail, accounts::Signed};
use axum::{
    Json,
    extract::{Query, State},
    http::StatusCode,
};
use futures_util::future::join_all;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;
use vera_domain::models::offered;
use vera_protocol::{
    AccountId, AgentId, ModelChoice, ModelChoices, ModelKind, ModelPick, ModelRow,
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
                !a.held
                    && models
                        .fault(a)
                        .is_none_or(|f| matches!(f, vera_protocol::Fault::Limited { .. }))
            })
            .map(|account| async {
                let catalog = models.catalog(&app.db, me, account).await;
                (account.id, catalog.map_or(Known::Failed, Known::Found))
            }),
    )
    .await;
    let mine = Owned::new(models, &accounts, |account| {
        listed
            .iter()
            .find(|(id, _)| *id == account.id)
            .map(|(_, known)| known.clone())
    });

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
            }
        })
        .collect();
    let all = mine
        .accounts
        .iter()
        .filter_map(|account| match mine.known.get(&account.id)? {
            Known::Found(catalog) => Some((account, catalog)),
            Known::Asking | Known::Late | Known::Failed => None,
        })
        .flat_map(|(account, catalog)| {
            offered(&catalog.models).into_iter().map(|model| ModelPick {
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
        choice,
    })
}

pub async fn show(
    State(app): State<App>,
    Signed(me): Signed,
    Query(whose): Query<Whose>,
) -> Result<Json<ModelChoices>, Fail> {
    let models = models_of(&app)?;
    let agent = whose.agent.map(AgentId);
    shown(&app, &models, me.account, agent).await.map(Json)
}

pub async fn choose(
    State(app): State<App>,
    Signed(me): Signed,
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

/// The agent takes the person's own choice again.
pub async fn forget(
    State(app): State<App>,
    Signed(me): Signed,
    Query(whose): Query<Whose>,
) -> Result<StatusCode, Fail> {
    if let Some(agent) = whose.agent {
        app.db
            .remove_model_choice(me.account, AgentId(agent))
            .await?;
    }
    Ok(StatusCode::NO_CONTENT)
}
