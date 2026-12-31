//! Passkeys: a new one for an invited person or for somebody adding one, and signing in with one.

use super::{
    AGAIN, Ceremony, Client, Fail, ForAccount, GONE, NAME_NEEDED, PASSKEY_REFUSED, TAKEN,
    back_to_app, begin, entering, is_challenge, resume,
};
use crate::App;
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, HeaderName},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use vera_database::Way;
use vera_domain::person;
use vera_protocol::{APP_SCHEME, AccountId};
use webauthn_rs::prelude::{
    CreationChallengeResponse, Passkey, PublicKeyCredential, RegisterPublicKeyCredential, Uuid,
};

type Started = Result<([(HeaderName, String); 1], Json<Value>), Fail>;

#[derive(Deserialize)]
pub struct Create {
    /// An invitation and the name of the new person.
    invite: Option<String>,
    name: Option<String>,
    /// Or the page that a device asked for, to add one to its account.
    page: Option<String>,
}

pub async fn create(State(app): State<App>, client: Client, Json(body): Json<Create>) -> Started {
    entering(&app, &client)?;
    let (options, ceremony) = match (body.page, body.invite) {
        (Some(page), None) => {
            let kept = app.db.look("page", &page).await?.ok_or(GONE)?;
            let ForAccount { account } = serde_json::from_str(&kept).map_err(Fail::fault)?;
            let info = app.db.account(account).await?.ok_or(GONE)?;
            let known = app.db.passkeys(account).await?;
            let known = known.into_iter().map(|(id, _)| id.into()).collect();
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
        (None, Some(invite)) => {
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
    Ok((begin(&app, &ceremony).await?, Json(discoverable(options)?)))
}

/// The library leaves this to the browser, and without it a key may need the address typed first: then it is no passkey.
fn discoverable(options: CreationChallengeResponse) -> Result<Value, Fail> {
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
}

pub async fn created(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Json(answer): Json<RegisterPublicKeyCredential>,
) -> Result<Json<Done>, Fail> {
    entering(&app, &client)?;
    let finish = |registration| {
        let key: Passkey = app
            .webauthn
            .finish_passkey_registration(&answer, &registration)
            .map_err(|_| PASSKEY_REFUSED)?;
        let written = serde_json::to_string(&key).map_err(Fail::fault)?;
        Ok::<_, Fail>((key.cred_id().to_vec(), written))
    };
    let go = match resume(&app, &headers).await? {
        Ceremony::Create {
            account,
            name,
            invite,
            registration,
        } => {
            let (id, key) = finish(registration)?;
            let way = Way::Passkey { id: &id, key: &key };
            app.db
                .accept_new(&invite, account, &name, None, way)
                .await?;
            format!("{APP_SCHEME}://signin")
        }
        Ceremony::Add {
            account,
            page,
            registration,
        } => {
            let (id, key) = finish(registration)?;
            let way = Way::Passkey { id: &id, key: &key };
            app.db.add_way(account, way, &page).await?;
            format!("{APP_SCHEME}://account")
        }
        _ => return Err(AGAIN),
    };
    Ok(Json(Done { go }))
}

#[derive(Deserialize)]
pub struct Enter {
    /// An invitation that somebody with an account takes by signing in.
    invite: Option<String>,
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
        invite: body.invite,
        challenge: body.challenge,
        authentication,
    };
    let mut options = serde_json::to_value(options).map_err(Fail::fault)?;
    // The library asks for the quiet form under an input field. Here a button was pressed.
    if let Some(options) = options.as_object_mut() {
        options.remove("mediation");
    }
    Ok((begin(&app, &ceremony).await?, Json(options)))
}

pub async fn entered(
    State(app): State<App>,
    client: Client,
    headers: HeaderMap,
    Json(answer): Json<PublicKeyCredential>,
) -> Result<Json<Done>, Fail> {
    entering(&app, &client)?;
    let Ceremony::Enter {
        invite,
        challenge,
        authentication,
    } = resume(&app, &headers).await?
    else {
        return Err(AGAIN);
    };
    let (account, credential): (Uuid, &[u8]) = app
        .webauthn
        .identify_discoverable_authentication(&answer)
        .map_err(|_| PASSKEY_REFUSED)?;
    let account = AccountId(account);
    let kept = app.db.passkey(account, credential).await?;
    let mut key: Passkey =
        serde_json::from_str(&kept.ok_or(PASSKEY_REFUSED)?).map_err(Fail::fault)?;
    let result = app
        .webauthn
        .finish_discoverable_authentication_v2(&answer, authentication, &key)
        .map_err(|_| PASSKEY_REFUSED)?;
    if key.update_credential(&result) == Some(true) {
        let key = serde_json::to_string(&key).map_err(Fail::fault)?;
        app.db.update_passkey(credential, &key).await?;
    }
    if let Some(invite) = invite {
        app.db.accept(&invite, account).await?;
    }
    let go = back_to_app(&app, account, challenge).await?;
    Ok(Json(Done { go }))
}
