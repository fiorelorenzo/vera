//! Files of conversations, over HTTPS and in parts: a device with its session, a computer with its token. Who may is
//! the database's rule. What comes back is bytes to keep, never something to open: no type of the file is sent with it.

use crate::{
    App,
    accounts::{Fail, Signed},
    computers::computer,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, PoisonError},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use vera_database::{Error, FilePart};
use vera_protocol::{ConversationId, FILE_PART, FileId, Refusal, Uploaded};

/// Each transfer can hold a whole file in memory: so many at once for one person or computer, and so many in all. One
/// more waits its turn.
const EACH: usize = 6;
static ALL: LazyLock<Arc<Semaphore>> = LazyLock::new(|| Arc::new(Semaphore::new(32)));
static OWN: LazyLock<Mutex<HashMap<uuid::Uuid, Arc<Semaphore>>>> = LazyLock::new(Mutex::default);

type Turn = [OwnedSemaphorePermit; 2];

async fn turn(who: uuid::Uuid) -> Result<Turn, StatusCode> {
    let own = OWN
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .entry(who)
        .or_insert_with(|| Arc::new(Semaphore::new(EACH)))
        .clone();
    // Neither is ever closed.
    let closed = |_| StatusCode::SERVICE_UNAVAILABLE;
    let own = own.acquire_owned().await.map_err(closed)?;
    let all = ALL.clone().acquire_owned().await.map_err(closed)?;
    Ok([own, all])
}

/// The content with its turn, which is over when the last of it has gone out, not when it is handed to be sent.
struct Going(Vec<u8>, #[allow(dead_code)] Turn);

impl AsRef<[u8]> for Going {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

#[derive(Deserialize)]
pub struct Sent {
    name: String,
    total: u64,
    from: u64,
    /// Of a computer: under which holding of the conversation it sends.
    #[serde(default)]
    lease: i64,
}

impl Sent {
    fn part<'a>(&'a self, file: FileId, bytes: &'a [u8]) -> FilePart<'a> {
        FilePart {
            file,
            name: &self.name,
            total: self.total,
            from: self.from,
            bytes,
        }
    }
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/files/{conversation}/{file}", get(read).put(send))
        .route(
            "/api/computer/files/{conversation}/{file}",
            get(computer_read).put(computer_send),
        )
        .layer(DefaultBodyLimit::max(FILE_PART))
}

/// What a sender does next is told by the status: try later, give up on this file, or on this account's room.
fn status(error: Error) -> StatusCode {
    match error {
        Error::No(Refusal::Unknown) => StatusCode::NOT_FOUND,
        Error::No(Refusal::TooLong) => StatusCode::PAYLOAD_TOO_LARGE,
        Error::No(Refusal::NoRoom) => StatusCode::INSUFFICIENT_STORAGE,
        Error::No(_) | Error::Refused => StatusCode::FORBIDDEN,
        error => {
            tracing::error!("a file could not be kept or read: {error}");
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

fn bytes(content: Vec<u8>, turn: Turn) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CONTENT_DISPOSITION, "attachment"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Bytes::from_owner(Going(content, turn)),
    )
        .into_response()
}

async fn send(
    State(app): State<App>,
    Signed(me): Signed,
    Path((conversation, file)): Path<(ConversationId, FileId)>,
    Query(sent): Query<Sent>,
    body: Bytes,
) -> Result<Json<Uploaded>, StatusCode> {
    let _turn = turn(me.account.0).await?;
    let part = sent.part(file, &body);
    let uploaded = app.db.upload(me.account, conversation, part).await;
    uploaded.map(Json).map_err(status)
}

async fn read(
    State(app): State<App>,
    Signed(me): Signed,
    Path((conversation, file)): Path<(ConversationId, FileId)>,
) -> Result<Response, Response> {
    let turn = turn(me.account.0)
        .await
        .map_err(IntoResponse::into_response)?;
    match app.db.file(me.account, conversation, file).await {
        Ok((_, content)) => Ok(bytes(content, turn)),
        Err(Error::No(_)) => Err(crate::accounts::UNKNOWN.into_response()),
        Err(error) => Err(Fail::from(error).into_response()),
    }
}

async fn computer_send(
    State(app): State<App>,
    headers: HeaderMap,
    Path((conversation, file)): Path<(ConversationId, FileId)>,
    Query(sent): Query<Sent>,
    body: Bytes,
) -> Result<Json<Uploaded>, StatusCode> {
    let me = computer(&app, &headers).await?;
    let _turn = turn(me.computer.0).await?;
    let part = sent.part(file, &body);
    let uploaded = app
        .db
        .runner_upload(me, conversation, sent.lease, part)
        .await;
    uploaded.map(Json).map_err(status)
}

async fn computer_read(
    State(app): State<App>,
    headers: HeaderMap,
    Path((conversation, file)): Path<(ConversationId, FileId)>,
) -> Result<Response, StatusCode> {
    let me = computer(&app, &headers).await?;
    let turn = turn(me.computer.0).await?;
    let (_, content) = app
        .db
        .runner_file(me, conversation, file)
        .await
        .map_err(status)?;
    Ok(bytes(content, turn))
}
