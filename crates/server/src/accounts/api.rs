//! What the app asks, with the token of its session in `Authorization` as on `/live`.

use super::{
    Client, Fail, ForAccount, GONE, Happened, MAIL_FAILED, NAME_NEEDED, NO_MAIL, NOT_ALLOWED,
    NOT_AN_ADDRESS, Returning, SIGNED_OUT, UNKNOWN, entering, may, tell,
};
use crate::{App, limit::Doing, mail, words::Language};
use anyhow::Context;
use axum::{
    Json,
    extract::{FromRequestParts, Path, State},
    http::{StatusCode, header, request::Parts},
    response::{IntoResponse, Response},
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use std::net::IpAddr;
use vera_database::{Error, Join, Session};
use vera_domain::person;
use vera_protocol::{
    Account, AccountId, Approve, Approved, AskJoin, AskedBack, ComputerId, DeviceSession, Exchange,
    Invite, InviteId, JoinAsking, JoinCode, JoinSecret, JoinStarted, Missing, NewSession,
    OutsideAccount, Page, PendingInvite, PermissionSettings, Permissions, Refusal, SessionId,
    SignedOut, SpaceId, Unshare,
};

/// Whoever holds the token of a session.
pub struct Signed(pub Session);

impl FromRequestParts<App> for Signed {
    type Rejection = Fail;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self, Fail> {
        let token = parts
            .headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok()?.strip_prefix("Bearer "))
            .ok_or(SIGNED_OUT)?;
        app.db.session(token).await?.map(Signed).ok_or(SIGNED_OUT)
    }
}

pub async fn exchange(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Exchange>,
) -> Result<Json<NewSession>, Fail> {
    entering(&app, &client)?;
    let name = person::name(&body.name).ok_or(NAME_NEEDED)?;
    let kept = app.db.look("return", &body.code).await?.ok_or(GONE)?;
    let Returning { account, challenge } = serde_json::from_str(&kept).map_err(Fail::fault)?;
    // Looked at before it is taken: whoever caught the link and has no secret cannot even spend it.
    if BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(body.verifier.as_bytes())) != challenge {
        return Err(GONE);
    }
    app.db.take("return", &body.code).await?.ok_or(GONE)?;
    let (_, token) = app.db.open_session(account, name, body.kind).await?;
    tell(&app, account, Happened::DeviceSignedIn(name.into()), false);
    Ok(Json(NewSession { token, account }))
}

/// What new conversations of the person take, and the models that can decide in auto.
pub async fn permissions(
    State(app): State<App>,
    Signed(me): Signed,
) -> Result<Json<PermissionSettings>, Fail> {
    let defaults = app.db.permission_defaults(me.account).await?;
    let models = crate::models::offered(&app, &me).await;
    Ok(Json(PermissionSettings { defaults, models }))
}

pub async fn set_permissions(
    State(app): State<App>,
    Signed(me): Signed,
    Json(defaults): Json<Permissions>,
) -> Result<StatusCode, Fail> {
    app.db
        .set_permission_defaults(me.account, &defaults)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The address the caller is seen at. A computer asks over each family of addresses it has: behind a router it cannot
/// know them by itself.
pub async fn seen(client: Client) -> Json<IpAddr> {
    Json(client.address)
}

pub async fn account(State(app): State<App>, Signed(me): Signed) -> Result<Json<Account>, Fail> {
    let info = app.db.account(me.account).await?.ok_or(SIGNED_OUT)?;
    let outside = app.outside.as_ref().map(|outside| OutsideAccount {
        provider: outside.name.clone(),
        joined: info.issuers.iter().any(|issuer| issuer == outside.issuer()),
    });
    let standing = app.db.standing(me.account).await?;
    Ok(Json(Account {
        codes_left: standing.codes_left,
        asked_back: standing.asked.map(|asked| AskedBack {
            asked_at: asked.asked_at,
            ready_at: asked.ready_at,
            address: asked.address,
            browser: asked.browser,
        }),
        held_until: standing.held_until,
        code_used_at: standing.code_used_at,
        id: me.account,
        name: info.name,
        email: info.email,
        passkeys: info.passkeys,
        outside,
    }))
}

pub async fn devices(
    State(app): State<App>,
    Signed(me): Signed,
) -> Result<Json<Vec<DeviceSession>>, Fail> {
    Ok(Json(app.db.sessions(me.account, me.id).await?))
}

/// Signing out: the connections of the session are closed by whoever serves them, at once.
pub async fn sign_out_this(State(app): State<App>, Signed(me): Signed) -> Result<StatusCode, Fail> {
    app.db.sign_out(me.account, me.id).await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Signing another device out answers with the computers it had let in, which stay: whoever held it may have let in
/// one of their own.
pub async fn sign_out(
    State(app): State<App>,
    Signed(me): Signed,
    Path(id): Path<SessionId>,
) -> Result<Json<SignedOut>, Fail> {
    let computers = app.db.sign_out(me.account, id).await?.ok_or(UNKNOWN)?;
    Ok(Json(SignedOut { computers }))
}

pub async fn sign_out_others(
    State(app): State<App>,
    Signed(me): Signed,
) -> Result<Json<SignedOut>, Fail> {
    let computers = app.db.sign_out_others(me.account, me.id).await?;
    Ok(Json(SignedOut { computers }))
}

/// Takes one of the person's computers away, at once: as when the device that let it in is signed out.
pub async fn remove_computer(
    State(app): State<App>,
    Signed(me): Signed,
    Path(id): Path<ComputerId>,
) -> Result<StatusCode, Fail> {
    if app.db.remove_computer(me.account, id).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(UNKNOWN)
    }
}

/// Takes a folder back from one of the person's computers.
pub async fn unshare(
    State(app): State<App>,
    Signed(me): Signed,
    Path(id): Path<ComputerId>,
    Json(body): Json<Unshare>,
) -> Result<StatusCode, Fail> {
    let named = !body.folder.is_empty() && body.folder.chars().count() <= 4096;
    if named && app.db.unshare(me.account, id, &body.folder).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(UNKNOWN)
    }
}

/// A page to add a way of signing in, for the browser of this device.
pub async fn page(State(app): State<App>, Signed(me): Signed) -> Result<Json<Page>, Fail> {
    may(&app, Doing::AskingForPages(me.account))?;
    let state = serde_json::to_string(&ForAccount {
        account: me.account,
    })
    .map_err(Fail::fault)?;
    let page = app.db.keep("page", &state, Some(me.id)).await?;
    Ok(Json(Page {
        url: format!("{}/account?page={page}", app.public.origin),
    }))
}

pub async fn ask_to_join(
    State(app): State<App>,
    client: Client,
    Json(body): Json<AskJoin>,
) -> Result<Json<JoinStarted>, Fail> {
    may(&app, Doing::AskingToJoin(client.network))?;
    let name = person::name(&body.name).ok_or(NAME_NEEDED)?;
    // A stranger may write anything here: what does not fit is left out rather than refused.
    let system = body.system.as_deref().and_then(person::name);
    let missing = body.missing.map(shown);
    let address = client.address.to_string();
    let (code, secret) = app
        .db
        .ask_to_join(name, system, missing.as_ref(), &address)
        .await?;
    Ok(Json(JoinStarted {
        code,
        secret,
        seconds: 600,
    }))
}

/// The session of a computer that was let in, or 202 while nobody typed its code.
pub async fn joined(
    State(app): State<App>,
    client: Client,
    Json(body): Json<JoinSecret>,
) -> Result<Response, Fail> {
    may(&app, Doing::Waiting(client.network))?;
    Ok(match app.db.joined(&body.secret).await? {
        Join::Waiting => StatusCode::ACCEPTED.into_response(),
        Join::Gone => return Err(GONE),
        Join::In { account, token } => Json(NewSession { token, account }).into_response(),
    })
}

/// What a computer says it lacks, as it is safe to show: its words are a stranger's until the person says yes. No
/// character that hides text or shows it in another order, and not without end.
fn shown(missing: Missing) -> Missing {
    let clean = |text: String| -> String {
        text.chars()
            .map(|c| if c == '\n' || c == '\t' { ' ' } else { c })
            .filter(|&c| {
                !c.is_control()
                    && !matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
            })
            .take(500)
            .collect()
    };
    match missing {
        Missing::Refused { why } => Missing::Refused { why: clean(why) },
        Missing::System { system } => Missing::System {
            system: clean(system),
        },
        other => other,
    }
}

/// The computer that shows a code, so that its person sees what they let in before they do. Codes are the only thing
/// here that can be guessed, and each look counts.
pub async fn look(
    State(app): State<App>,
    Signed(me): Signed,
    Json(body): Json<JoinCode>,
) -> Result<Json<JoinAsking>, Fail> {
    may(&app, Doing::Approving(me.account))?;
    let asking = app.db.look_join(&body.code).await?.ok_or(GONE)?;
    Ok(Json(JoinAsking {
        request: asking.request,
        name: asking.name,
        system: asking.system,
        missing: asking.missing,
        address: asking.address,
        asked_at: asking.asked_at,
    }))
}

pub async fn approve(
    State(app): State<App>,
    Signed(me): Signed,
    Json(body): Json<Approve>,
) -> Result<Json<Approved>, Fail> {
    let name = app.db.approve(me.id, body.request).await?.ok_or(GONE)?;
    let happened = Happened::ComputerLetIn(name.clone());
    tell(&app, me.account, happened, false);
    Ok(Json(Approved { name }))
}

/// The no to the computer that was looked at: its code lets nothing in any more.
pub async fn refuse(
    State(app): State<App>,
    Signed(_): Signed,
    Json(body): Json<Approve>,
) -> Result<StatusCode, Fail> {
    if app.db.refuse_join(body.request).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(GONE)
    }
}

/// What a person who runs a team is told when a team's request cannot be done.
fn refused(error: Error) -> Fail {
    match error {
        Error::No(Refusal::Unknown) => UNKNOWN,
        Error::No(_) | Error::Refused => NOT_ALLOWED,
        error => error.into(),
    }
}

/// The link goes to the invited mailbox and never back to whoever invites, and the answer is the same whether or not
/// that address has an account.
pub async fn invite(
    State(app): State<App>,
    Signed(me): Signed,
    Path(space): Path<SpaceId>,
    Json(body): Json<Invite>,
) -> Result<StatusCode, Fail> {
    let email = mail::address(&body.email).ok_or(NOT_AN_ADDRESS)?;
    may(&app, Doing::Inviting(me.account))?;
    may(&app, Doing::InvitingAgain(me.account, email.to_lowercase()))?;
    let mail = app.mail.as_ref().ok_or(NO_MAIL)?;
    let language = Language::from_code(&body.language).unwrap_or(Language::English);
    let (id, token) = app
        .db
        .invite(me.account, space, email, body.role)
        .await
        .map_err(refused)?;
    if let Err(error) = send(&app, mail, me.account, space, email, language, &token).await {
        tracing::warn!("an invitation was not sent: {error:#}");
        // Nobody has its link, so it does not wait.
        app.db.take_back(me.account, id).await.map_err(refused)?;
        return Err(MAIL_FAILED);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn send(
    app: &App,
    mail: &mail::Mail,
    by: AccountId,
    space: SpaceId,
    email: &str,
    language: Language,
    token: &str,
) -> anyhow::Result<()> {
    let info = app
        .db
        .account(by)
        .await?
        .context("whoever invites is gone")?;
    let spaces = app.db.spaces(by).await?;
    let team = spaces
        .iter()
        .find(|s| s.id == space)
        .context("the space is gone")?;
    let team = mail::Team {
        name: &team.name,
        by: &info.name,
    };
    let link = app.public.invitation(token);
    mail.invite(email, language, Some(team), &link).await
}

pub async fn invites(
    State(app): State<App>,
    Signed(me): Signed,
    Path(space): Path<SpaceId>,
) -> Result<Json<Vec<PendingInvite>>, Fail> {
    Ok(Json(
        app.db.invites(me.account, space).await.map_err(refused)?,
    ))
}

pub async fn take_back(
    State(app): State<App>,
    Signed(me): Signed,
    Path(id): Path<InviteId>,
) -> Result<StatusCode, Fail> {
    app.db.take_back(me.account, id).await.map_err(refused)?;
    Ok(StatusCode::NO_CONTENT)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_stranger_says_is_shown_with_nothing_hidden_and_not_too_long() {
        let why = format!("no\u{202e}xe.txt\n\u{1b}[2J{}", "a".repeat(2000));
        let Missing::Refused { why } = shown(Missing::Refused { why }) else {
            panic!("another thing lacks");
        };
        assert!(why.starts_with("noxe.txt [2Ja"), "{why:?}");
        assert!(why.chars().count() <= 500);
        let system = "a\u{200b}b".into();
        assert_eq!(
            shown(Missing::System { system }),
            Missing::System {
                system: "ab".into()
            }
        );
    }
}
