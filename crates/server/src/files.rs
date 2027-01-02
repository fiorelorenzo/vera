//! Files of conversations, over HTTPS and in parts: a device with its session, a computer with its token. Who may is
//! the database's rule. What comes back is bytes to keep, never something to open: no type of the file is sent with it.

use crate::{
    App,
    accounts::{Fail, Signed},
    computers::computer,
};
use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, LazyLock, Mutex, PoisonError},
    time::Duration,
};
use tokio::{
    sync::{OwnedSemaphorePermit, Semaphore, mpsc},
    time,
};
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

/// A download whose reader takes nothing for this long is given up, or it would keep its turn for ever.
const STALLED: Duration = Duration::from_secs(60);
const PIECE: usize = 64 * 1024;

/// The content a piece at a time, with its turn, which is over when the reader has the last of it or has stopped
/// taking any. Each piece is a copy, so that a reader that stopped does not keep the whole file in memory.
fn going(content: Vec<u8>, turn: Turn) -> Body {
    let (to, mut from) = mpsc::channel(1);
    tokio::spawn(async move {
        let _turn = turn;
        for piece in content.chunks(PIECE) {
            let piece = Bytes::copy_from_slice(piece);
            let sent = time::timeout(STALLED, to.send(Ok::<_, Infallible>(piece))).await;
            if !matches!(sent, Ok(Ok(()))) {
                return;
            }
        }
        drop(content);
        // The last piece has its time to be taken too.
        let _ = time::timeout(STALLED, to.reserve()).await;
    });
    Body::from_stream(futures_util::stream::poll_fn(move |cx| from.poll_recv(cx)))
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

/// With its length said, a download that was given up is seen to be cut.
fn bytes(content: Vec<u8>, turn: Turn) -> Response {
    (
        [
            (header::CONTENT_LENGTH, content.len().to_string()),
            (header::CONTENT_TYPE, "application/octet-stream".to_owned()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_owned()),
            (header::CONTENT_DISPOSITION, "attachment".to_owned()),
            (header::CACHE_CONTROL, "no-store".to_owned()),
        ],
        going(content, turn),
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

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use futures_util::StreamExt;
    use uuid::Uuid;

    async fn waits<T>(future: impl Future<Output = T>) -> bool {
        time::timeout(Duration::from_millis(1), future)
            .await
            .is_err()
    }

    /// A place that should be free: waited for a little, so that one never given back fails and does not hang.
    async fn given(who: Uuid) -> Turn {
        let turn = time::timeout(Duration::from_secs(1), turn(who)).await;
        turn.expect("the place was not given back").unwrap()
    }

    /// One test, since the places in all are the process's: six for one, thirty-two for everybody, and a download
    /// that gives its place back when its reader has it or stops taking it.
    #[tokio::test(start_paused = true)]
    async fn transfers_are_so_many_at_once_and_a_stalled_download_gives_its_place_back() {
        let one = Uuid::from_u128(1);
        let mut held = Vec::new();
        for _ in 0..EACH {
            held.push(turn(one).await.unwrap());
        }
        assert!(waits(turn(one)).await, "a seventh of one person went");
        for other in 0..(32 - EACH) {
            held.push(turn(Uuid::from_u128(10 + other as u128)).await.unwrap());
        }
        let last = Uuid::from_u128(2);
        assert!(waits(turn(last)).await, "a thirty-third went");

        // A reader slower than a piece in fifty seconds keeps its place to the last byte.
        let content: Vec<u8> = (0..3 * PIECE).map(|n| (n % 251) as u8).collect();
        let slow = held.pop().unwrap();
        let mut pieces = going(content.clone(), slow).into_data_stream();
        let mut got = Vec::new();
        for _ in 0..3 {
            time::sleep(STALLED - Duration::from_secs(10)).await;
            assert!(waits(turn(last)).await, "the place went while bytes moved");
            got.extend(pieces.next().await.unwrap().unwrap());
        }
        assert_eq!(got, content);
        assert!(pieces.next().await.is_none());
        held.push(given(last).await);

        // One that takes nothing loses it, and what comes after is cut short.
        let stalled = held.pop().unwrap();
        let mut pieces = going(content.clone(), stalled).into_data_stream();
        time::sleep(STALLED + Duration::from_secs(1)).await;
        held.push(given(last).await);
        let mut got = 0;
        while let Some(piece) = pieces.next().await {
            got += piece.unwrap().len();
        }
        assert!(got < content.len(), "{got}");
    }
}
