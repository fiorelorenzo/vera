//! A computer joins with a short code that the person approves, then proves who it is with its own key.

use crate::*;
use axum::extract::Path;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::Deserialize;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Deserialize)]
pub struct Start {
    name: String,
    /// Its public key. The private one never leaves the computer.
    key: String,
}
pub async fn start(State(server): Shared, Json(body): Json<Start>) -> Answer {
    const BAD: Fail = no(StatusCode::BAD_REQUEST, "not a key");
    let key: [u8; 32] = B64
        .decode(body.key)
        .map_err(|_| BAD)?
        .try_into()
        .map_err(|_| BAD)?;
    VerifyingKey::from_bytes(&key).map_err(|_| BAD)?;
    // No letters or digits that look alike.
    const SIGNS: &[u8] = b"ABCDEFGHJKMNPQRSTVWXYZ23456789";
    let code: String = (0..8)
        .map(|_| SIGNS[rand::random_range(0..SIGNS.len())] as char)
        .collect();
    let id = Uuid::new_v4();
    sqlx::query("insert into device (id, name, key, code) values ($1, $2, $3, $4)")
        .bind(id)
        .bind(body.name)
        .bind(key.as_slice())
        .bind(&code)
        .execute(&server.gate)
        .await?;
    Ok(Json(json!({ "device": id, "code": code })))
}

#[derive(Deserialize)]
pub struct Approve {
    code: String,
}
pub async fn approve(
    State(server): Shared,
    Person(me): Person,
    Json(body): Json<Approve>,
) -> Answer {
    let name: Option<(String,)> = sqlx::query_as("update device set account_id = $1, code = null where code = $2 and code_expires_at > now() returning name").bind(me.account).bind(body.code.to_uppercase()).fetch_optional(&server.gate).await?;
    let (name,) = name.ok_or(no(StatusCode::GONE, "this code is no longer valid"))?;
    Ok(Json(json!({ "name": name })))
}

#[derive(Deserialize)]
pub struct Signed {
    device: Uuid,
    /// Milliseconds since 1970.
    at: i64,
    signature: String,
}
pub async fn token(State(server): Shared, Json(body): Json<Signed>) -> Answer {
    const REFUSED: Fail = no(StatusCode::UNAUTHORIZED, "this computer is not known here");
    let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_millis() as i64;
    if (now - body.at).abs() > 60_000 {
        return Err(no(
            StatusCode::UNAUTHORIZED,
            "the clock of this computer is wrong",
        ));
    }
    let row: Option<(Vec<u8>, Uuid)> = sqlx::query_as(
        "select key, account_id from device where id = $1 and account_id is not null",
    )
    .bind(body.device)
    .fetch_optional(&server.gate)
    .await?;
    let (key, account) = row.ok_or(REFUSED)?;
    let key = VerifyingKey::from_bytes(&key.try_into().map_err(|_| REFUSED)?)?;
    let signature = Signature::from_slice(&B64.decode(body.signature).map_err(|_| REFUSED)?)
        .map_err(|_| REFUSED)?;
    key.verify_strict(
        format!("vera-next device\n{}\n{}", body.device, body.at).as_bytes(),
        &signature,
    )
    .map_err(|_| REFUSED)?;
    let mut tx = server.gate.begin().await?;
    let fresh =
        sqlx::query("update device set last_signed = $1 where id = $2 and last_signed < $1")
            .bind(body.at)
            .bind(body.device)
            .execute(&mut *tx)
            .await?;
    if fresh.rows_affected() == 0 {
        return Err(REFUSED);
    }
    let (token, hash) = secret();
    sqlx::query("insert into session (id, token, account_id, device_id, agent, expires_at) values ($1, $2, $3, $4, 'device', now() + interval '15 minutes')").bind(Uuid::new_v4()).bind(hash).bind(account).bind(body.device).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(Json(json!({ "token": token, "seconds": 900 })))
}
/// Its sessions go with it.
pub async fn remove(State(server): Shared, Person(me): Person, Path(id): Path<Uuid>) -> Answer {
    let done = sqlx::query("delete from device where id = $1 and account_id = $2")
        .bind(id)
        .bind(me.account)
        .execute(&server.gate)
        .await?;
    Ok(Json(json!({ "removed": done.rows_affected() })))
}
