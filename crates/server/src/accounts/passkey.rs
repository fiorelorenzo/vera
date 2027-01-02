//! Passkeys, which the app calls the fingerprint: one kept from a device of the person, and signing in with it. The
//! window of the system that asks for the finger is the browser's: an app reaches it only with a domain of its own.

use super::{
    AGAIN, Back, Ceremony, Client, Fail, ForDevice, GONE, PASSKEY_REFUSED, PASSKEY_UNKNOWN,
    back_to_app, begin, entering, is_challenge, is_token, resume,
};
use crate::App;
use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use vera_protocol::{APP_SCHEME, AccountId, SessionId};
use webauthn_rs::prelude::{
    CreationChallengeResponse, Passkey, PublicKeyCredential, RegisterPublicKeyCredential, Uuid,
};

/// The options of a ceremony for the browser, with the name its page answers it under.
pub(super) type Started = Result<Json<Value>, Fail>;

/// A passkey made and not yet kept: it is kept once the app that asked for the page takes it, with its session. A page
/// somebody else made, opened in another browser, leaves a passkey that nobody takes.
#[derive(Serialize, Deserialize)]
pub struct Made {
    pub account: AccountId,
    pub session: SessionId,
    pub id: Vec<u8>,
    pub key: String,
}

/// Keeps what was asked and hands it to the page that asked.
pub(super) async fn started(app: &App, ceremony: &Ceremony, mut options: Value) -> Started {
    options["ceremony"] = begin(app, ceremony).await?.into();
    Ok(Json(options))
}

/// What a page answers a ceremony with.
#[derive(Deserialize)]
pub struct Answer<T> {
    ceremony: String,
    answer: T,
}

#[derive(Deserialize)]
pub struct Create {
    /// The page that a device asked for, to keep a fingerprint.
    page: Option<String>,
    /// Or somebody with a code, whose leave this browser holds.
    #[serde(default)]
    code: bool,
    /// With a code: remove every other way in, device and computer.
    #[serde(default)]
    only: bool,
    /// Of the app they come back to.
    challenge: Option<String>,
}

pub async fn create(
    State(app): State<App>,
    client: Client,
    headers: axum::http::HeaderMap,
    Json(body): Json<Create>,
) -> Started {
    entering(&app, &client)?;
    if body.code {
        return super::back::create(&app, &headers, body.only, body.challenge).await;
    }
    let page = body.page.filter(|page| is_token(page)).ok_or(AGAIN)?;
    let kept = app.db.look("finger-page", &page).await?.ok_or(GONE)?;
    let ForDevice { account, .. } = serde_json::from_str(&kept).map_err(Fail::fault)?;
    let info = app.db.account(account).await?.ok_or(GONE)?;
    let known = app.db.passkeys(account).await?;
    let known = known.into_iter().map(|(id, _)| id).collect();
    let (options, registration) = app
        .webauthn
        .start_passkey_registration(account.0, &info.email, &info.name, Some(known))
        .map_err(Fail::fault)?;
    let mut options = discoverable(options)?;
    // Of this device alone: not of a phone brought near the screen, which may be somebody else's.
    options["publicKey"]["authenticatorSelection"]["authenticatorAttachment"] = json!("platform");
    started(&app, &Ceremony::Finger { page, registration }, options).await
}

/// The library leaves this to the browser, and without it a key may need the address typed first: then it is no passkey.
pub(super) fn discoverable(options: CreationChallengeResponse) -> Result<Value, Fail> {
    let mut options = serde_json::to_value(options).map_err(Fail::fault)?;
    let selection = &mut options["publicKey"]["authenticatorSelection"];
    selection["residentKey"] = json!("required");
    selection["requireResidentKey"] = json!(true);
    Ok(options)
}

/// Where the page sends its person.
#[derive(Serialize)]
pub struct Done {
    go: String,
}

pub async fn created(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Answer<RegisterPublicKeyCredential>>,
) -> Result<Json<Done>, Fail> {
    entering(&app, &client)?;
    let finish = |registration| {
        let key: Passkey = app
            .webauthn
            .finish_passkey_registration(&body.answer, &registration)
            .map_err(|error| PASSKEY_REFUSED.because(error))?;
        let written = serde_json::to_string(&key).map_err(Fail::fault)?;
        Ok::<_, Fail>((key.cred_id().to_vec(), written))
    };
    let go = match resume(&app, &body.ceremony).await? {
        Ceremony::Finger { page, registration } => {
            // One page keeps one fingerprint.
            let kept = app.db.take("finger-page", &page).await?.ok_or(GONE)?;
            let ForDevice { account, session } =
                serde_json::from_str(&kept).map_err(Fail::fault)?;
            let (id, key) = finish(registration)?;
            let made = serde_json::to_string(&Made {
                account,
                session,
                id,
                key,
            })
            .map_err(Fail::fault)?;
            // Goes with the device: signed out meanwhile, nothing is kept.
            let code = app.db.keep("finger", &made, Some(session)).await?;
            format!("{APP_SCHEME}://finger?code={code}")
        }
        Ceremony::Back {
            account,
            leave,
            only,
            challenge,
            registration,
        } => {
            let (id, key) = finish(registration)?;
            let back = Back { leave, only };
            super::back::created(&app, account, back, challenge, &id, &key).await?
        }
        _ => return Err(AGAIN),
    };
    Ok(Json(Done { go }))
}

#[derive(Deserialize)]
pub struct Enter {
    /// Of the app that asked, to get back into it.
    challenge: Option<String>,
}

pub async fn enter(State(app): State<App>, client: Client, Json(body): Json<Enter>) -> Started {
    entering(&app, &client)?;
    if body.challenge.as_deref().is_some_and(|c| !is_challenge(c)) {
        return Err(AGAIN);
    }
    let (options, authentication) = app
        .webauthn
        .start_discoverable_authentication()
        .map_err(Fail::fault)?;
    let ceremony = Ceremony::Enter {
        challenge: body.challenge,
        authentication,
    };
    let mut options = serde_json::to_value(options).map_err(Fail::fault)?;
    // The library asks for the quiet form under an input field. Here a button was pressed.
    if let Some(options) = options.as_object_mut() {
        options.remove("mediation");
    }
    started(&app, &ceremony, options).await
}

pub async fn entered(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Answer<PublicKeyCredential>>,
) -> Result<Json<Done>, Fail> {
    entering(&app, &client)?;
    let Ceremony::Enter {
        challenge,
        authentication,
    } = resume(&app, &body.ceremony).await?
    else {
        return Err(AGAIN);
    };
    let answer = body.answer;
    let (account, credential): (Uuid, &[u8]) = app
        .webauthn
        .identify_discoverable_authentication(&answer)
        .map_err(|error| PASSKEY_REFUSED.because(error))?;
    let account = AccountId(account);
    let kept = app.db.passkey(account, credential).await?;
    let kept = kept.ok_or_else(|| PASSKEY_UNKNOWN.because("no account has this passkey"))?;
    let mut key: Passkey = serde_json::from_str(&kept).map_err(Fail::fault)?;
    let result = app
        .webauthn
        .finish_discoverable_authentication_v2(&answer, authentication, &key)
        .map_err(|error| PASSKEY_REFUSED.because(error))?;
    if key.update_credential(&result) == Some(true) {
        let key = serde_json::to_string(&key).map_err(Fail::fault)?;
        app.db.update_passkey(credential, &key).await?;
    }
    let go = back_to_app(&app, account, challenge).await?;
    Ok(Json(Done { go }))
}
