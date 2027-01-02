//! Making an agent, and changing how it looks. Who may is the database's rule, and what a look may be is
//! `vera_domain::look`'s, applied where it is kept.

use crate::{
    App,
    accounts::{Fail, NOT_ALLOWED, Trusted, UNKNOWN},
};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{post, put},
};
use vera_database::Error;
use vera_protocol::{AgentId, Made, NewAgent, NewLook};

/// More than a look weighs with a picture of the person's.
const LARGEST: usize = 16 * 1024;

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/agents", post(make))
        .route("/api/agents/{id}/look", put(look))
        .layer(DefaultBodyLimit::max(LARGEST))
}

fn refused(error: Error) -> Fail {
    match error {
        Error::No(_) | Error::Refused => NOT_ALLOWED,
        error => error.into(),
    }
}

/// An agent of the person's own.
async fn make(
    State(app): State<App>,
    Trusted(me): Trusted,
    Json(new): Json<NewAgent>,
) -> Result<Json<Made>, Fail> {
    let made = app
        .db
        .add_agent(me.account, &new.name, Some(&new.look), None)
        .await;
    Ok(Json(Made {
        id: made.map_err(refused)?,
    }))
}

async fn look(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(agent): Path<AgentId>,
    Json(new): Json<NewLook>,
) -> Result<StatusCode, Fail> {
    let changed = app.db.set_look(me.account, agent, &new.look).await;
    if changed.map_err(refused)? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(UNKNOWN)
    }
}
