//! Taking a way of signing in away, on the page of an account. Adding one is in `passkey` and `outside`.

use super::{
    Client, Fail, Happened, LAST_WAY, NOT_PROVEN, entering, is_token, proved_by, proven, tell,
};
use crate::App;
use axum::{Json, extract::State, http::HeaderMap};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use vera_database::{Error, Which};
use vera_protocol::{APP_SCHEME, Refusal};

#[derive(Deserialize)]
pub struct Remove {
    page: String,
    /// The id of a passkey, in URL-safe base64.
    passkey: Option<String>,
    /// Or the provider of an outside account.
    issuer: Option<String>,
}

pub async fn remove(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Json(body): Json<Remove>,
) -> Result<Json<Value>, Fail> {
    entering(&app, &client)?;
    if !is_token(&body.page) {
        return Err(NOT_PROVEN);
    }
    let proof = proven(&app, &headers, &body.page).await?;
    let account = proof.account;
    let id;
    let (way, happened) = match (&body.passkey, body.issuer) {
        (Some(passkey), None) => {
            id = BASE64_URL_SAFE_NO_PAD
                .decode(passkey)
                .map_err(|_| NOT_PROVEN)?;
            (Which::Passkey(&id), Happened::PasskeyRemoved)
        }
        (None, Some(issuer)) => {
            // As the person knows it, when it is the one of this server.
            let name = app
                .outside
                .as_ref()
                .filter(|outside| outside.issuer() == issuer)
                .map_or_else(|| issuer.clone(), |outside| outside.name.clone());
            id = issuer.into_bytes();
            let issuer = std::str::from_utf8(&id).map_err(Fail::fault)?;
            (Which::Outside(issuer), Happened::OutsideRemoved(name))
        }
        _ => return Err(NOT_PROVEN),
    };
    let issuer = app.outside.as_ref().map(|outside| outside.issuer());
    app.db
        .remove_way(account, way, issuer, proof.token, proved_by(&app, &proof))
        .await
        .map_err(|error| match error {
            Error::No(Refusal::NotAllowed) => LAST_WAY,
            // Spent already, or removed already: the page, read again, says what is so.
            Error::No(_) => NOT_PROVEN,
            error => error.into(),
        })?;
    tell(&app, account, happened, proof.outside);
    Ok(Json(json!({ "go": format!("{APP_SCHEME}://account") })))
}
