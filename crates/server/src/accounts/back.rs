//! Coming back after losing every way in: with a code kept on paper, or by a mail and a wait of a day. What each does
//! to what was there is written in `vera_database::way_back`. Nothing here tells a stranger whether an address has an
//! account.

use super::{
    AGAIN, Back, Ceremony, Client, Fail, GONE, Happened, NEW_WAY, NOT_PROVEN, OVER, Signed,
    UNKNOWN, WRONG_CODE, back_to_app, begin, cookie, is_challenge, is_token, may,
    passkey::{Started, discoverable},
    proven, set_cookie, tell,
};
use crate::{App, limit::Doing, mail, words::Language};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use vera_protocol::{APP_SCHEME, AccountId};

/// How often the requests whose wait is over are looked for.
const ROUND: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
pub struct Codes {
    page: String,
}

/// New codes, which cancel the ones before: on the page of an account, once its person proved they are there.
pub async fn codes(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Json(body): Json<Codes>,
) -> Result<Json<Value>, Fail> {
    super::entering(&app, &client)?;
    if !is_token(&body.page) {
        return Err(NOT_PROVEN);
    }
    let proof = proven(&app, &headers, &body.page).await?;
    let codes =
        app.db
            .new_codes(proof.account, proof.token)
            .await
            .map_err(|error| match error {
                vera_database::Error::No(_) => NOT_PROVEN,
                error => error.into(),
            })?;
    tell(&app, proof.account, Happened::CodesMade, proof.outside);
    Ok(Json(json!({ "codes": codes })))
}

#[derive(Deserialize)]
pub struct Code {
    email: String,
    code: String,
}

/// A code, used once, gives this browser leave to make a passkey for a few minutes.
pub async fn use_code(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Code>,
) -> Result<impl IntoResponse, Fail> {
    may(&app, Doing::ComingBack(client.network))?;
    let email = mail::address(&body.email).ok_or(WRONG_CODE)?;
    may(&app, Doing::TryingCode(email.to_lowercase()))?;
    let account = app
        .db
        .use_code(email, &body.code)
        .await?
        .ok_or(WRONG_CODE)?;
    tell(&app, account, Happened::CodeUsed, false);
    let leave = app.db.keep("newway", &account.0.to_string(), None).await?;
    Ok((
        [set_cookie(NEW_WAY, &leave)],
        Json(json!({ "reload": true })),
    ))
}

/// The account that the leave in this browser is for, while it lasts.
pub(super) async fn left_to(app: &App, headers: &HeaderMap) -> Result<Option<AccountId>, Fail> {
    let Some(leave) = cookie(headers, NEW_WAY) else {
        return Ok(None);
    };
    let kept = app.db.look("newway", leave).await?;
    Ok(kept.and_then(|account| account.parse().ok().map(AccountId)))
}

/// Starts the new passkey of somebody coming back.
pub(super) async fn create(
    app: &App,
    headers: &HeaderMap,
    code: bool,
    link: Option<String>,
    challenge: Option<String>,
) -> Started {
    if challenge.as_deref().is_some_and(|c| !is_challenge(c)) {
        return Err(AGAIN);
    }
    let (account, with) = match link {
        Some(link) if !code && is_token(&link) => {
            let account = app.db.link_account(&link).await?.ok_or(GONE)?;
            (account, Back::Link(link))
        }
        None if code => {
            let account = left_to(app, headers).await?.ok_or(AGAIN)?;
            let leave = cookie(headers, NEW_WAY).ok_or(AGAIN)?;
            (account, Back::Code(leave.into()))
        }
        _ => return Err(AGAIN),
    };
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
        with,
        challenge,
        registration,
    };
    Ok((begin(app, &ceremony).await?, Json(discoverable(options)?)))
}

/// Keeps the new passkey, and says where the person goes with it.
pub(super) async fn created(
    app: &App,
    account: AccountId,
    with: Back,
    challenge: Option<String>,
    id: &[u8],
    key: &str,
) -> Result<String, Fail> {
    match with {
        Back::Code(leave) => {
            app.db.passkey_after_code(&leave, id, key).await?;
            tell(app, account, Happened::PasskeyAdded, false);
            back_to_app(app, account, challenge).await
        }
        Back::Link(link) => {
            app.db.come_back(&link, id, key).await?;
            tell(app, account, Happened::CameBack, false);
            // Every device of theirs was signed out: they sign in again from the app.
            Ok(format!("{APP_SCHEME}://signin"))
        }
    }
}

#[derive(Deserialize)]
pub struct Ask {
    email: String,
}

/// Asks to come back by mail. The answer is the same, and as quick, whether or not the address has an account: what
/// is done about it is done on the side.
pub async fn ask(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Ask>,
) -> Result<StatusCode, Fail> {
    may(&app, Doing::ComingBack(client.network))?;
    let Some(email) = mail::address(&body.email).map(str::to_owned) else {
        return Err(super::NOT_AN_ADDRESS);
    };
    if app.mail.is_none() {
        return Err(super::NO_MAIL);
    }
    tokio::spawn(async move {
        let asked = match app.db.ask_back(&email).await {
            Ok(Some(asked)) => asked,
            Ok(None) => return,
            Err(error) => return tracing::warn!("a way back was not asked: {error}"),
        };
        let Some(mail) = &app.mail else { return };
        let language = Language::from_code(&asked.language).unwrap_or(Language::English);
        let stop = app.public.stop(&asked.stop);
        if let Err(error) = mail.way_back_asked(&asked.email, language, &stop).await {
            tracing::warn!("a way back was not told of: {error:#}");
        }
    });
    Ok(StatusCode::ACCEPTED)
}

#[derive(Deserialize)]
pub struct Stop {
    stop: String,
}

/// "It was not me", on the page of the link in a mail: a person presses, so that a program that only opens links does
/// not.
pub async fn stop_by_mail(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Stop>,
) -> Result<StatusCode, Fail> {
    super::entering(&app, &client)?;
    if !is_token(&body.stop) {
        return Err(OVER);
    }
    // Never "stopped" for a request that is over: it may have let somebody in.
    let account = app.db.stop_by_mail(&body.stop).await?.ok_or(OVER)?;
    tell(&app, account, Happened::Stopped, false);
    Ok(StatusCode::NO_CONTENT)
}

/// "It was not me", from a device of the person.
pub async fn stop_from_device(
    State(app): State<App>,
    Signed(me): Signed,
) -> Result<StatusCode, Fail> {
    if !app.db.stop_from_device(me.account).await? {
        return Err(UNKNOWN);
    }
    tell(&app, me.account, Happened::Stopped, false);
    Ok(StatusCode::NO_CONTENT)
}

/// Mails the link of every request whose day is over, for as long as the server runs.
pub async fn send_links(app: App) {
    let mut round = tokio::time::interval(ROUND);
    round.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        round.tick().await;
        let Some(mail) = &app.mail else { return };
        let due = match app.db.links_due().await {
            Ok(due) => due,
            Err(error) => {
                tracing::warn!("the ways back could not be read: {error}");
                continue;
            }
        };
        for due in due {
            let language = Language::from_code(&due.language).unwrap_or(Language::English);
            let (link, stop) = (app.public.way_back(&due.link), app.public.stop(&due.stop));
            if let Err(error) = mail.way_back_link(&due.email, language, &link, &stop).await {
                tracing::warn!("a link to come back was not sent: {error:#}");
                if let Err(error) = app.db.link_not_sent(due.account).await {
                    tracing::warn!("a link to come back is lost: {error}");
                }
            }
        }
    }
}
