//! Coming back with no mailbox left, on a code kept on paper: the browser makes a new passkey, and the app signs in.
//! What a code does to what was there is written in `vera_database::way_back`. Nothing here tells a stranger whether an
//! address has an account.

use super::{
    AGAIN, Back, Ceremony, Client, Fail, GONE, Happened, NEW_WAY, WRONG_CODE, back_to_app, cookie,
    is_challenge, may,
    passkey::{Started, discoverable, started},
    set_cookie, tell,
};
use crate::{App, limit::Doing, mail};
use axum::{Json, extract::State, http::HeaderMap, response::IntoResponse};
use serde::Deserialize;
use serde_json::json;
use vera_database::Database;
use vera_protocol::AccountId;

#[derive(Deserialize)]
pub struct Code {
    email: String,
    code: String,
}

/// A code gives this browser leave to make a passkey for a few minutes, and is spent when the passkey is made.
pub async fn use_code(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Code>,
) -> Result<impl IntoResponse, Fail> {
    may(&app, Doing::ComingBack(client.network))?;
    let email = mail::address(&body.email).ok_or(WRONG_CODE)?;
    let (_, leave) = app
        .db
        .check_code(email, &body.code)
        .await?
        .ok_or(WRONG_CODE)?;
    let leave = app.db.keep("newway", &leave, None).await?;
    Ok((
        [set_cookie(&app.public, NEW_WAY, None, &leave)],
        Json(json!({ "reload": true })),
    ))
}

/// The account that the leave in this browser is for, while it lasts.
pub(super) async fn left_to(app: &App, headers: &HeaderMap) -> Result<Option<AccountId>, Fail> {
    let Some(leave) = cookie(headers, &app.public, NEW_WAY, None) else {
        return Ok(None);
    };
    let kept = app.db.look("newway", leave).await?;
    Ok(kept.and_then(|leave| Database::leave_account(&leave)))
}

/// Starts the new passkey of somebody with a code.
pub(super) async fn create(
    app: &App,
    headers: &HeaderMap,
    only: bool,
    challenge: Option<String>,
) -> Started {
    if challenge.as_deref().is_some_and(|c| !is_challenge(c)) {
        return Err(AGAIN);
    }
    let account = left_to(app, headers).await?.ok_or(AGAIN)?;
    let leave = cookie(headers, &app.public, NEW_WAY, None).ok_or(AGAIN)?;
    let leave = leave.into();
    let info = app.db.account(account).await?.ok_or(GONE)?;
    // A passkey this device holds already signs in: there is nothing to make.
    let known = app.db.passkeys(account).await?;
    let known = known.into_iter().map(|(id, _)| id).collect();
    let (options, registration) = app
        .webauthn
        .start_passkey_registration(account.0, &info.email, &info.name, Some(known))
        .map_err(Fail::fault)?;
    let ceremony = Ceremony::Back {
        account,
        leave,
        only,
        challenge,
        registration,
    };
    started(app, &ceremony, discoverable(options)?).await
}

/// Keeps the new passkey, and says where the person goes with it.
pub(super) async fn created(
    app: &App,
    account: AccountId,
    back: Back,
    challenge: Option<String>,
    id: &[u8],
    key: &str,
) -> Result<String, Fail> {
    let (kept, removed) = app
        .db
        .passkey_after_code(&back.leave, id, key, back.only)
        .await?;
    // The leave and the ceremony are of one account.
    if kept != account {
        return Err(AGAIN);
    }
    if let Some(removed) = removed {
        tell(app, account, Happened::Stripped(removed));
    }
    tell(app, account, Happened::CodeUsed);
    tell(app, account, Happened::PasskeyAdded);
    back_to_app(app, account, challenge).await
}
