//! Passkeys: a new one for an invited person or for somebody adding one, and signing in with one.

use super::{
    AGAIN, Ceremony, Client, Fail, GONE, Happened, NAME_NEEDED, NOT_THIS_ACCOUNT, PASSKEY_REFUSED,
    PASSKEY_UNKNOWN, TAKEN, back_to_app, begin, entering, is_challenge, is_token, owner, pages,
    prove, proven, resume, tell, waiting_app,
};
use crate::App;
use axum::{
    Json,
    extract::State,
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use vera_database::Way;
use vera_domain::person;
use vera_protocol::{APP_SCHEME, AccountId};
use webauthn_rs::prelude::{
    CreationChallengeResponse, Passkey, PublicKeyCredential, RegisterPublicKeyCredential, Uuid,
};

/// The options of a ceremony for the browser, with the name its page answers it under.
pub(super) type Started = Result<Json<Value>, Fail>;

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
    /// An invitation and the name of the new person.
    invite: Option<String>,
    name: Option<String>,
    /// Or the page that a device asked for, to add one to its account.
    page: Option<String>,
    /// Or somebody coming back: with the leave a code gave this browser, or the link of a mail.
    #[serde(default)]
    code: bool,
    link: Option<String>,
    /// With a code: remove every other way in, device and computer.
    #[serde(default)]
    only: bool,
    /// Of the app they come back to.
    challenge: Option<String>,
}

pub async fn create(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Json(body): Json<Create>,
) -> Started {
    entering(&app, &client)?;
    if body.code || body.link.is_some() {
        let with = super::back::With {
            code: body.code,
            link: body.link,
            only: body.only,
        };
        return super::back::create(&app, &headers, with, body.challenge).await;
    }
    let (options, ceremony) = match (body.page, body.invite) {
        (Some(page), None) if is_token(&page) => {
            let account = proven(&app, &headers, &page).await?.account;
            let info = app.db.account(account).await?.ok_or(GONE)?;
            let known = app.db.passkeys(account).await?;
            let known = known.into_iter().map(|(id, _)| id).collect();
            let (options, registration) = app
                .webauthn
                .start_passkey_registration(account.0, &info.email, &info.name, Some(known))
                .map_err(Fail::fault)?;
            let ceremony = Ceremony::Add {
                account,
                page,
                registration,
            };
            (options, ceremony)
        }
        (None, Some(invite)) if is_token(&invite) => {
            let found = app.db.invitation(&invite).await?.ok_or(GONE)?;
            // Said to whoever holds the link, which only the mailbox got. No passkey is made in vain.
            if found.known {
                return Err(TAKEN);
            }
            let name = body
                .name
                .as_deref()
                .and_then(person::name)
                .ok_or(NAME_NEEDED)?;
            let account = AccountId::new();
            let (options, registration) = app
                .webauthn
                .start_passkey_registration(account.0, &found.email, name, None)
                .map_err(Fail::fault)?;
            let ceremony = Ceremony::Create {
                account,
                name: name.into(),
                invite,
                registration,
            };
            (options, ceremony)
        }
        _ => return Err(AGAIN),
    };
    started(&app, &ceremony, discoverable(options)?).await
}

/// The library leaves this to the browser, and without it a key may need the address typed first: then it is no passkey.
pub(super) fn discoverable(options: CreationChallengeResponse) -> Result<Value, Fail> {
    let mut options = serde_json::to_value(options).map_err(Fail::fault)?;
    let selection = &mut options["publicKey"]["authenticatorSelection"];
    selection["residentKey"] = json!("required");
    selection["requireResidentKey"] = json!(true);
    Ok(options)
}

/// Where the page sends its person, and which of its words say that it is done.
#[derive(Serialize)]
pub struct Done {
    go: String,
    /// What a way of before removed, said line by line, when it did.
    #[serde(skip_serializing_if = "Option::is_none")]
    released: Option<Vec<String>>,
}

pub async fn created(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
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
        Ceremony::Create {
            account,
            name,
            invite,
            registration,
        } => {
            let (id, key) = finish(registration)?;
            let way = Way::Passkey { id: &id, key: &key };
            let language = pages::language(&headers).code();
            app.db
                .accept_new(&invite, account, &name, language, None, way)
                .await?;
            // With the app waiting, this was the sign-in too.
            back_to_app(&app, account, waiting_app(&app, &headers)).await?
        }
        Ceremony::Add {
            account,
            page,
            registration,
        } => {
            let proof = proven(&app, &headers, &page).await?;
            if proof.account != account {
                return Err(AGAIN);
            }
            let (id, key) = finish(registration)?;
            let way = Way::Passkey { id: &id, key: &key };
            app.db.add_way(account, way, proof.token).await?;
            tell(&app, account, Happened::PasskeyAdded, proof.outside);
            format!("{APP_SCHEME}://account")
        }
        Ceremony::Back {
            account,
            with,
            challenge,
            registration,
        } => {
            let (id, key) = finish(registration)?;
            super::back::created(&app, account, with, challenge, &id, &key).await?
        }
        _ => return Err(AGAIN),
    };
    Ok(Json(Done { go, released: None }))
}

#[derive(Deserialize)]
pub struct Enter {
    /// An invitation that somebody with an account takes by signing in.
    invite: Option<String>,
    /// Of the app that asked, to get back into it.
    challenge: Option<String>,
    /// The page of an account, to prove that its person is there before changing how they sign in.
    page: Option<String>,
}

pub async fn enter(State(app): State<App>, client: Client, Json(body): Json<Enter>) -> Started {
    entering(&app, &client)?;
    let odd = body.challenge.as_deref().is_some_and(|c| !is_challenge(c))
        || [&body.invite, &body.page]
            .into_iter()
            .flatten()
            .any(|token| !is_token(token));
    if odd {
        return Err(AGAIN);
    }
    if let Some(page) = &body.page {
        owner(&app, page).await?;
    }
    let (options, authentication) = app
        .webauthn
        .start_discoverable_authentication()
        .map_err(Fail::fault)?;
    let ceremony = Ceremony::Enter {
        invite: body.invite,
        challenge: body.challenge,
        page: body.page,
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
    headers: HeaderMap,
    Json(body): Json<Answer<PublicKeyCredential>>,
) -> Result<Response, Fail> {
    entering(&app, &client)?;
    let Ceremony::Enter {
        invite,
        challenge,
        page,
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
    // A way in that was there before: whoever came back by mail has none, so this is the person.
    let removed = app.db.signed_in_with_passkey(account, credential).await?;
    // The page they were on was born since, and is gone with the rest.
    if let Some(page) = page.filter(|_| removed.is_none()) {
        if owner(&app, &page).await? != account {
            return Err(NOT_THIS_ACCOUNT);
        }
        let cookie = prove(&app, account, &page, Some(credential.to_vec())).await?;
        return Ok(([cookie], Json(json!({ "reload": true }))).into_response());
    }
    // On an invitation's page the app that waits opened another tab.
    let challenge = challenge.or_else(|| invite.as_ref().and_then(|_| waiting_app(&app, &headers)));
    if let Some(invite) = invite {
        app.db.accept(&invite, account).await?;
    }
    let go = back_to_app(&app, account, challenge).await?;
    let Some(removed) = removed else {
        return Ok(Json(Done { go, released: None }).into_response());
    };
    let (released, cookie) = super::back::released(&app, account, removed, &headers).await?;
    let done = Done {
        go,
        released: Some(released),
    };
    Ok(([cookie], Json(done)).into_response())
}
