//! What the app asks, with the token of its session in `Authorization` as on `/live`.

use super::{
    Client, Fail, ForDevice, GONE, HELD, Happened, LATER, MAIL_FAILED, NAME_NEEDED, NO_MAIL,
    NOT_ALLOWED, NOT_AN_ADDRESS, NUMBERS_OVER, Returning, SIGNED_OUT, UNKNOWN, WRONG_NUMBERS,
    entering, may, passkey::Made, tell,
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
use vera_database::{Error, Join, Session, Typed};
use vera_domain::person;
use vera_protocol::{
    Account, AccountId, Approve, Approved, AskJoin, Code, Codes, ComputerId, DeviceKind,
    DeviceSession, Exchange, Invite, InviteId, JoinAsking, JoinCode, JoinSecret, JoinStarted, Left,
    Missing, NewSession, Page, Passkey, PendingInvite, Permissions, Refusal, Rule, RuleId,
    SessionId, SignedOut, SpaceId, Unshare,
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

/// Whoever is signed in on a device that is not held: what changes who gets in, what computers and agents may reach,
/// and what uses passwords or connected accounts asks for one.
pub struct Trusted(pub Session);

impl FromRequestParts<App> for Trusted {
    type Rejection = Fail;

    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self, Fail> {
        let Signed(session) = Signed::from_request_parts(parts, app).await?;
        match session.held_until {
            Some(_) => Err(HELD),
            None => Ok(Self(session)),
        }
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
    // A passkey or a code brought them here, and not the mailbox: nothing is held.
    let (_, token) = app.db.open_session(account, name, body.kind).await?;
    tell(&app, account, Happened::DeviceSignedIn(name.into()));
    Ok(Json(NewSession { token, account }))
}

/// What new conversations of the person take.
pub async fn permissions(
    State(app): State<App>,
    Signed(me): Signed,
) -> Result<Json<Permissions>, Fail> {
    Ok(Json(app.db.permission_defaults(me.account).await?))
}

pub async fn set_permissions(
    State(app): State<App>,
    Trusted(me): Trusted,
    Json(defaults): Json<Permissions>,
) -> Result<StatusCode, Fail> {
    app.db
        .set_permission_defaults(me.account, &defaults)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// The rules of the person, as their settings list them.
pub async fn rules(State(app): State<App>, Signed(me): Signed) -> Result<Json<Vec<Rule>>, Fail> {
    Ok(Json(app.db.rules(me.account).await?))
}

/// Takes a rule back.
pub async fn forget_rule(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<RuleId>,
) -> Result<StatusCode, Fail> {
    if app.db.forget_rule(me.account, id).await? {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(UNKNOWN)
    }
}

/// The address the caller is seen at. A computer asks over each family of addresses it has: behind a router it cannot
/// know them by itself.
pub async fn seen(client: Client) -> Json<IpAddr> {
    Json(client.address)
}

pub async fn account(
    State(app): State<App>,
    Signed(me): Signed,
    client: Client,
) -> Result<Json<Account>, Fail> {
    let info = app.db.account(me.account).await?.ok_or(SIGNED_OUT)?;
    let standing = app.db.standing(me.account).await?;
    let sessions = devices_of(&app, &me, &client).await?;
    let outside = app.outside.as_ref().map(|outside| outside.issuer());
    let joined = info.issuers.iter().any(|issuer| Some(&**issuer) == outside);
    // From elsewhere one gets in with the mail, an outside account or a passkey.
    let reached = !info.email.is_empty() && (app.mail.is_some() || app.outside.is_some());
    let another = me.held_until.is_some()
        && sessions.iter().any(|other| {
            !other.current && other.held_until.is_none() && other.kind != DeviceKind::Program
        });
    let waiting = match me.held_until {
        Some(_) => Vec::new(),
        None => sessions
            .into_iter()
            .filter(|other| other.held_until.is_some())
            .collect(),
    };
    Ok(Json(Account {
        id: me.account,
        name: info.name,
        email: info.email,
        passkeys: info.passkeys,
        local: info.passkeys == 0 && !joined && !reached,
        codes_left: standing.codes_left,
        code_used_at: standing.code_used_at,
        held_until: me.held_until,
        another,
        waiting,
        finger_added_at: app.db.finger_added_elsewhere(me.account, me.id).await?,
    }))
}

pub async fn devices(
    State(app): State<App>,
    Signed(me): Signed,
    client: Client,
) -> Result<Json<Vec<DeviceSession>>, Fail> {
    Ok(Json(devices_of(&app, &me, &client).await?))
}

/// The devices of whoever asks, with what is said of a held one as seen from where they ask.
async fn devices_of(app: &App, me: &Session, client: &Client) -> Result<Vec<DeviceSession>, Fail> {
    let network = crate::limit::telling_network(client.address).map(|network| network.to_string());
    let listed = app.db.sessions(me.account, me.id, network.as_deref());
    Ok(listed.await?)
}

/// Signing out: the connections of the session are closed by whoever serves them, at once. The device keeps a word to
/// come back with, as it leaves: held or not.
pub async fn sign_out_this(State(app): State<App>, Signed(me): Signed) -> Result<Json<Left>, Fail> {
    let device = app.db.leave(me.account, me.id).await?;
    Ok(Json(Left { device }))
}

/// Signing another device out answers with the computers it had let in, which stay: whoever held it may have let in
/// one of their own.
pub async fn sign_out(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<SessionId>,
) -> Result<Json<SignedOut>, Fail> {
    let computers = app.db.sign_out(me.account, id).await?.ok_or(UNKNOWN)?;
    Ok(Json(SignedOut { computers }))
}

pub async fn sign_out_others(
    State(app): State<App>,
    Trusted(me): Trusted,
) -> Result<Json<SignedOut>, Fail> {
    let computers = app.db.sign_out_others(me.account, me.id).await?;
    Ok(Json(SignedOut { computers }))
}

/// A yes from a device of before: the new one may use passwords and connected accounts.
pub async fn admit(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<SessionId>,
) -> Result<StatusCode, Fail> {
    let name = app.db.admit(me.account, me.id, id).await?.ok_or(UNKNOWN)?;
    tell(&app, me.account, Happened::Admitted(name));
    Ok(StatusCode::NO_CONTENT)
}

/// A page for the browser of this device that keeps its fingerprint.
pub async fn finger_page(State(app): State<App>, Trusted(me): Trusted) -> Result<Json<Page>, Fail> {
    may(&app, Doing::AskingForPages(me.account))?;
    let state = serde_json::to_string(&ForDevice {
        account: me.account,
        session: me.id,
    })
    .map_err(Fail::fault)?;
    let page = app.db.keep("finger-page", &state, Some(me.id)).await?;
    Ok(Json(Page {
        url: format!("{}/finger?page={page}", app.public.origin),
    }))
}

/// The app that asked for the page takes what was made on it, from its own device.
pub async fn save_finger(
    State(app): State<App>,
    Trusted(me): Trusted,
    Json(body): Json<Code>,
) -> Result<StatusCode, Fail> {
    let kept = app.db.look("finger", &body.code).await?.ok_or(GONE)?;
    let made: Made = serde_json::from_str(&kept).map_err(Fail::fault)?;
    if made.account != me.account || made.session != me.id {
        return Err(GONE);
    }
    app.db.take("finger", &body.code).await?.ok_or(GONE)?;
    if !app
        .db
        .add_passkey(me.account, me.id, &made.id, &made.key)
        .await?
    {
        return Err(GONE);
    }
    tell(&app, me.account, Happened::PasskeyAdded);
    Ok(StatusCode::NO_CONTENT)
}

pub async fn passkeys(
    State(app): State<App>,
    Signed(me): Signed,
) -> Result<Json<Vec<Passkey>>, Fail> {
    let list = app.db.passkey_list(me.account).await?;
    Ok(Json(
        list.into_iter()
            .map(|passkey| Passkey {
                id: BASE64_URL_SAFE_NO_PAD.encode(passkey.id),
                made_at: passkey.made_at,
                used_at: passkey.used_at,
            })
            .collect(),
    ))
}

pub async fn remove_passkey(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(id): Path<String>,
) -> Result<StatusCode, Fail> {
    let id = BASE64_URL_SAFE_NO_PAD.decode(id).map_err(|_| UNKNOWN)?;
    app.db
        .remove_passkey(me.account, me.id, &id)
        .await
        .map_err(|error| match error {
            Error::No(_) => UNKNOWN,
            error => error.into(),
        })?;
    tell(&app, me.account, Happened::PasskeyRemoved);
    Ok(StatusCode::NO_CONTENT)
}

/// Who alone may type the numbers that prove a person again: the device that asked for them.
fn codes_asked_by(session: SessionId) -> String {
    format!("codes {}", session.0)
}

/// Six numbers to the account's mailbox, before new codes: a device left open is not enough to make them.
pub async fn ask_codes(State(app): State<App>, Trusted(me): Trusted) -> Result<StatusCode, Fail> {
    let mail = app.mail.as_ref().ok_or(NO_MAIL)?;
    let info = app.db.account(me.account).await?.ok_or(SIGNED_OUT)?;
    if info.email.is_empty() {
        return Err(NO_MAIL);
    }
    let numbers = app
        .db
        .new_numbers(
            &codes_asked_by(me.id),
            &info.email,
            Some((me.account, me.id)),
        )
        .await?
        .ok_or(LATER)?;
    let language = Language::from_code(&info.language).unwrap_or(Language::English);
    if let Err(error) = mail.numbers(&info.email, language, &numbers.code).await {
        tracing::warn!("the numbers for new codes were not sent: {error:#}");
        app.db.not_sent(numbers).await?;
        return Err(MAIL_FAILED);
    }
    Ok(StatusCode::ACCEPTED)
}

/// New recovery codes, which cancel the ones before, once the numbers prove that the person is there.
pub async fn make_codes(
    State(app): State<App>,
    Trusted(me): Trusted,
    Json(body): Json<Code>,
) -> Result<Json<Codes>, Fail> {
    may(&app, Doing::AskingForPages(me.account))?;
    let asked = codes_asked_by(me.id);
    match app.db.type_numbers(&asked, &body.code).await? {
        Typed::Right(_) => {}
        Typed::Wrong => return Err(WRONG_NUMBERS),
        Typed::Over => return Err(NUMBERS_OVER),
    }
    // Spent first: two requests at once would otherwise both make codes, the second cancelling the first's.
    if !app.db.spend_numbers(&asked).await? {
        return Err(NUMBERS_OVER);
    }
    let codes = app.db.new_codes(me.account).await?;
    tell(&app, me.account, Happened::CodesMade);
    Ok(Json(Codes { codes }))
}

/// Takes one of the person's computers away, at once: as when the device that let it in is signed out.
pub async fn remove_computer(
    State(app): State<App>,
    Trusted(me): Trusted,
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
    Trusted(me): Trusted,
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
    Trusted(me): Trusted,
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
    Trusted(me): Trusted,
    Json(body): Json<Approve>,
) -> Result<Json<Approved>, Fail> {
    let name = app.db.approve(me.id, body.request).await?.ok_or(GONE)?;
    let happened = Happened::ComputerLetIn(name.clone());
    tell(&app, me.account, happened);
    Ok(Json(Approved { name }))
}

/// The no to the computer that was looked at: its code lets nothing in any more.
pub async fn refuse(
    State(app): State<App>,
    Trusted(_): Trusted,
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
    Trusted(me): Trusted,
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
    Trusted(me): Trusted,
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
