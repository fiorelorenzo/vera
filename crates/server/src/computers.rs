//! What a computer asks of the server besides its line, with its own token: whether it is still one of its person's,
//! and to be taken away.

use crate::App;
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode, header},
};
use vera_database::Runner;
use vera_protocol::Machine;

pub async fn computer(app: &App, headers: &HeaderMap) -> Result<Runner, StatusCode> {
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

/// What a computer says of itself while it has no line to say it on, as one that still lacks what it runs jobs with.
pub async fn describe(
    State(app): State<App>,
    headers: HeaderMap,
    Json(machine): Json<Machine>,
) -> Result<StatusCode, StatusCode> {
    let me = computer(&app, &headers).await?;
    app.db
        .described(me, &bounded(machine))
        .await
        .map_err(fault)?;
    Ok(StatusCode::NO_CONTENT)
}

/// What a computer says of itself, cut to what a page can show: the rest of it is not kept.
pub fn bounded(mut machine: Machine) -> Machine {
    const LONGEST_NAME: usize = 100;
    const LONGEST_PATH: usize = 1024;
    const LONGEST_WHY: usize = 500;
    const MOST_FOLDERS: usize = 32;
    let short = |text: &mut String, longest: usize| {
        let end = (0..=longest.min(text.len())).rfind(|&end| text.is_char_boundary(end));
        text.truncate(end.unwrap_or_default());
    };
    short(&mut machine.version, LONGEST_NAME);
    short(&mut machine.system, LONGEST_NAME);
    if let Some(version) = &mut machine.update_failed {
        short(version, LONGEST_NAME);
    }
    if let Some(why) = &mut machine.engine_missing {
        why.retain(|c| !c.is_control());
        short(why, LONGEST_WHY);
    }
    machine.folders.retain(|folder| {
        folder.path.len() <= LONGEST_PATH && !folder.path.chars().any(char::is_control)
    });
    machine.folders.truncate(MOST_FOLDERS);
    machine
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
