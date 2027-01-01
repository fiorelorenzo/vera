//! What a computer asks of the server besides its line, with its own token: whether it is still one of its person's,
//! and to be taken away.

use crate::App;
use axum::{
    extract::State,
    http::{HeaderMap, StatusCode, header},
};
use vera_database::Runner;

async fn computer(app: &App, headers: &HeaderMap) -> Result<Runner, StatusCode> {
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok()?.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let found = app.db.runner(token).await.map_err(fault)?;
    found.ok_or(StatusCode::UNAUTHORIZED)
}

fn fault(error: vera_database::Error) -> StatusCode {
    tracing::error!("a request of a computer failed: {error}");
    StatusCode::SERVICE_UNAVAILABLE
}

pub async fn there(State(app): State<App>, headers: HeaderMap) -> Result<StatusCode, StatusCode> {
    computer(&app, &headers).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// A computer that takes itself away: its record goes, and its token opens nothing any more.
pub async fn leave(State(app): State<App>, headers: HeaderMap) -> Result<StatusCode, StatusCode> {
    let me = computer(&app, &headers).await?;
    app.db
        .remove_computer(me.account, me.computer)
        .await
        .map_err(fault)?;
    Ok(StatusCode::NO_CONTENT)
}
