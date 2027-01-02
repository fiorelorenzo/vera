//! Coming back after losing every way in: with a code kept on paper, or by a mail and a wait of a day. What each does
//! to what was there is written in `vera_database::way_back`. Nothing here tells a stranger whether an address has an
//! account.

use super::{
    AGAIN, Back, Ceremony, Client, Fail, GONE, Happened, NEW_WAY, NOT_PROVEN, OVER, Signed,
    UNKNOWN, WRONG_CODE, back_to_app, cookie, is_challenge, is_token, may, pages,
    passkey::{Started, discoverable, started},
    proved_by, proven, set_cookie, tell,
};
use crate::{App, limit::Doing, mail, words::Language};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderName, StatusCode, header},
    response::IntoResponse,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;
use vera_database::{Database, DueMail, End, Removed};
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
    let codes = app
        .db
        .new_codes(proof.account, proof.token, proved_by(&app, &proof))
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

/// Says what a way of before removed, here and by mail, and lets this browser make a passkey: whoever had made one by
/// mail and found their old key has lost the new one.
pub(super) async fn released(
    app: &App,
    account: AccountId,
    removed: Removed,
    headers: &HeaderMap,
) -> Result<(Vec<String>, (HeaderName, String)), Fail> {
    let lines = mail::removed_lines(pages::language(headers).words(), &removed, str::to_owned);
    tell(app, account, Happened::Released(removed), false);
    let leave = app.db.keep("newway", &account.0.to_string(), None).await?;
    Ok((lines, set_cookie(&app.public, NEW_WAY, None, &leave)))
}

/// With what somebody coming back makes their passkey.
pub(super) struct With {
    pub code: bool,
    pub link: Option<String>,
    pub only: bool,
}

/// Starts the new passkey of somebody coming back.
pub(super) async fn create(
    app: &App,
    headers: &HeaderMap,
    With { code, link, only }: With,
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
            let leave = cookie(headers, &app.public, NEW_WAY, None).ok_or(AGAIN)?;
            let leave = leave.into();
            (account, Back::Code { leave, only })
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
    started(app, &ceremony, discoverable(options)?).await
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
        Back::Code { leave, only } => {
            let (account, end) = app.db.passkey_after_code(&leave, id, key, only).await?;
            if let Some(end) = end {
                let happened = match end {
                    End::Released(removed) => Happened::Released(removed),
                    End::Stripped(removed) => Happened::Stripped(removed),
                };
                tell(app, account, happened, false);
            }
            tell(app, account, Happened::CodeUsed, false);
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
/// is done about it is done on the side, and the mails are sent by `send_links`.
pub async fn ask(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Json(body): Json<Ask>,
) -> Result<StatusCode, Fail> {
    may(&app, Doing::ComingBack(client.network))?;
    let Some(email) = mail::address(&body.email).map(str::to_owned) else {
        return Err(super::NOT_AN_ADDRESS);
    };
    if app.mail.is_none() {
        return Err(super::NO_MAIL);
    }
    let address = client.address.to_string();
    let browser = headers
        .get(header::USER_AGENT)
        .and_then(|agent| browser(agent.to_str().ok()?));
    tokio::spawn(async move {
        let asked = app.db.ask_back(&email, &address, browser.as_deref()).await;
        if let Err(error) = asked {
            tracing::warn!("a way back was not asked: {error}");
        }
    });
    Ok(StatusCode::ACCEPTED)
}

/// The browser and its system, as a person knows them, from what the browser says of itself. Only known names: the
/// rest of what it says is whatever the client wrote.
fn browser(agent: &str) -> Option<String> {
    let first = |names: &[(&str, &'static str)]| {
        names
            .iter()
            .find(|(mark, _)| agent.contains(mark))
            .map(|(_, name)| *name)
    };
    // Each names the ones it grew out of too: the most particular first.
    let browser = first(&[
        ("Edg", "Edge"),
        ("OPR/", "Opera"),
        ("Firefox", "Firefox"),
        ("Chrome", "Chrome"),
        ("Safari", "Safari"),
    ]);
    let system = first(&[
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Windows", "Windows"),
        ("Mac OS X", "macOS"),
        ("Linux", "Linux"),
    ]);
    match (browser, system) {
        (Some(browser), Some(system)) => Some(format!("{browser}, {system}")),
        (one, other) => one.or(other).map(str::to_owned),
    }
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

/// Mails what is due of the requests to come back, for as long as the server runs: the warning, and a day after it
/// has left, the link. What does not leave is tried again, more and more slowly, and then given up.
pub async fn send_links(app: App) {
    let mut round = tokio::time::interval(ROUND);
    round.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        round.tick().await;
        let Some(mail) = &app.mail else { return };
        let due = match app.db.mails_due().await {
            Ok(due) => due,
            Err(error) => {
                tracing::warn!("the ways back could not be read: {error}");
                continue;
            }
        };
        for due in due {
            let language = Language::from_code(&due.language).unwrap_or(Language::English);
            let kept = match due.mail {
                DueMail::Warning { stop } => {
                    let stop = app.public.stop(&stop);
                    match mail.way_back_asked(&due.email, language, &stop).await {
                        Ok(()) => app.db.warned(due.account).await,
                        Err(error) => {
                            tracing::warn!("a way back was not told of: {error:#}");
                            Ok(())
                        }
                    }
                }
                DueMail::GivenUp => {
                    tracing::warn!("a way back was given up: its mails did not leave");
                    Ok(())
                }
                DueMail::Link { link, stop } => {
                    let (link, stop) = (app.public.way_back(&link), app.public.stop(&stop));
                    let sent = mail.way_back_link(&due.email, language, &link, &stop);
                    match sent.await {
                        Ok(()) => Ok(()),
                        Err(error) => {
                            tracing::warn!("a link to come back was not sent: {error:#}");
                            app.db.link_not_sent(due.account).await
                        }
                    }
                }
            };
            if let Err(error) = kept {
                tracing::warn!("what was sent was not kept: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_browser_is_named_as_a_person_knows_it() {
        let cases = [
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131 Safari/537.36",
                Some("Chrome, macOS"),
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1",
                Some("Safari, iPhone"),
            ),
            (
                "Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36 Edg/131",
                Some("Edge, Windows"),
            ),
            ("<b>anything</b>", None),
        ];
        for (agent, named) in cases {
            assert_eq!(browser(agent).as_deref(), named, "{agent}");
        }
    }
}
