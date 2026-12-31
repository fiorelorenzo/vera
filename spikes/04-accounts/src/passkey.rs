//! Passkeys: a new one for a new account, for an invited person or for somebody already in, and entering with one.

use crate::*;
use serde::{Deserialize, Serialize};
use webauthn_rs::prelude::*;

#[derive(Deserialize)]
pub struct Start {
    /// Without an invite the person must already be in, and adds one more passkey.
    invite: Option<String>,
    name: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct Pending {
    account: uuid::Uuid,
    /// Name and invite of somebody who has no account yet.
    new: Option<(String, String)>,
    registration: PasskeyRegistration,
}

pub async fn start(
    State(server): Shared,
    me: Result<Person, Fail>,
    Json(body): Json<Start>,
) -> Answer<impl IntoResponse> {
    let (account, name, email, new) = match (me, body.invite) {
        (Ok(Person(me)), None) => {
            let (name, email): (String, String) =
                sqlx::query_as("select name, email from account where id = $1")
                    .bind(me.account)
                    .fetch_one(&server.gate)
                    .await?;
            (me.account, name, email, None)
        }
        (_, Some(invite)) => {
            let name = body
                .name
                .filter(|n| !n.trim().is_empty())
                .ok_or(no(StatusCode::BAD_REQUEST, "a name is needed"))?;
            let email: Option<(String,)> = sqlx::query_as("select email from invite where token = $1 and used_at is null and expires_at > now()").bind(hash(&invite)).fetch_optional(&server.gate).await?;
            let (email,) = email.ok_or(no(StatusCode::GONE, "this invite is no longer valid"))?;
            (
                uuid::Uuid::new_v4(),
                name.clone(),
                email,
                Some((name, invite)),
            )
        }
        (Err(fail), None) => return Err(fail),
    };
    let known: Vec<(Vec<u8>,)> = sqlx::query_as("select id from passkey where account_id = $1")
        .bind(account)
        .fetch_all(&server.gate)
        .await?;
    let known = known.into_iter().map(|(id,)| id.into()).collect();
    let (options, registration) =
        server
            .webauthn
            .start_passkey_registration(account, &email, &name, Some(known))?;
    let mut options = serde_json::to_value(options)?;
    // The library leaves this to the browser. Without it a key may need the address typed first, and then it is no passkey.
    options["publicKey"]["authenticatorSelection"]["residentKey"] = json!("required");
    options["publicKey"]["authenticatorSelection"]["requireResidentKey"] = json!(true);
    let flow = keep(
        &server,
        "passkey-new",
        serde_json::to_value(Pending {
            account,
            new,
            registration,
        })?,
    )
    .await?;
    Ok(([flow], Json(options)))
}

pub async fn finish(
    State(server): Shared,
    headers: HeaderMap,
    Json(answer): Json<RegisterPublicKeyCredential>,
) -> Answer<Response> {
    let pending: Pending = serde_json::from_value(take(&server, &headers, "passkey-new").await?)?;
    let key = server
        .webauthn
        .finish_passkey_registration(&answer, &pending.registration)
        .map_err(|_| no(StatusCode::BAD_REQUEST, "this passkey was not accepted"))?;
    let mut tx = server.gate.begin().await?;
    let mut entered = None;
    if let Some((name, invite)) = &pending.new {
        let invite = spaces::claim(&mut tx, invite, None).await?;
        // Whoever opened the link reads that mailbox: the address is proved.
        make_account(
            &mut tx,
            NewAccount {
                id: pending.account,
                name,
                email: &invite.email,
            },
        )
        .await?;
        invite.join(&mut tx, pending.account).await?;
        entered = Some(open_session(&mut tx, &headers, pending.account).await?);
    }
    sqlx::query("insert into passkey (id, account_id, key) values ($1, $2, $3)")
        .bind(key.cred_id().to_vec())
        .bind(pending.account)
        .bind(serde_json::to_value(&key)?)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let body = Json(json!({ "account": pending.account }));
    Ok(match entered {
        Some(session) => ([session], body).into_response(),
        None => body.into_response(),
    })
}

pub async fn enter(State(server): Shared) -> Answer<impl IntoResponse> {
    let (options, state) = server.webauthn.start_discoverable_authentication()?;
    let flow = keep(&server, "passkey-enter", serde_json::to_value(state)?).await?;
    let mut options = serde_json::to_value(options)?;
    // The library asks for the quiet form under an input field. Here a button was pressed.
    options.as_object_mut().map(|o| o.remove("mediation"));
    Ok(([flow], Json(options)))
}

pub async fn entered(
    State(server): Shared,
    headers: HeaderMap,
    Json(answer): Json<PublicKeyCredential>,
) -> Answer<impl IntoResponse> {
    const REFUSED: Fail = no(StatusCode::UNAUTHORIZED, "this passkey is not known here");
    let state: DiscoverableAuthentication =
        serde_json::from_value(take(&server, &headers, "passkey-enter").await?)?;
    let (account, id) = server
        .webauthn
        .identify_discoverable_authentication(&answer)
        .map_err(|_| REFUSED)?;
    let mut tx = server.gate.begin().await?;
    let key: Option<(Value,)> =
        sqlx::query_as("select key from passkey where id = $1 and account_id = $2 for update")
            .bind(id)
            .bind(account)
            .fetch_optional(&mut *tx)
            .await?;
    let mut key: Passkey = serde_json::from_value(key.ok_or(REFUSED)?.0)?;
    let result = server
        .webauthn
        .finish_discoverable_authentication_v2(&answer, state, &key)
        .map_err(|_| REFUSED)?;
    if key.update_credential(&result) == Some(true) {
        sqlx::query("update passkey set key = $1 where id = $2")
            .bind(serde_json::to_value(&key)?)
            .bind(id)
            .execute(&mut *tx)
            .await?;
    }
    let session = open_session(&mut tx, &headers, account).await?;
    tx.commit().await?;
    Ok(([session], Json(json!({ "account": account }))))
}
