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
use vera_database::{Error, FilePart};
use vera_protocol::{ConversationId, FILE_PART, FileId, Refusal, Uploaded};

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

fn bytes(content: Vec<u8>) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/octet-stream"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (header::CONTENT_DISPOSITION, "attachment"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        content,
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
    let part = sent.part(file, &body);
    let uploaded = app.db.upload(me.account, conversation, part).await;
    uploaded.map(Json).map_err(status)
}

async fn read(
    State(app): State<App>,
    Signed(me): Signed,
    Path((conversation, file)): Path<(ConversationId, FileId)>,
) -> Result<Response, Fail> {
    match app.db.file(me.account, conversation, file).await {
        Ok((_, content)) => Ok(bytes(content)),
        Err(Error::No(_)) => Err(crate::accounts::UNKNOWN),
        Err(error) => Err(error.into()),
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
    let (_, content) = app
        .db
        .runner_file(me, conversation, file)
        .await
        .map_err(status)?;
    Ok(bytes(content))
}
