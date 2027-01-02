//! A file on its way to the server, a part at a time: a line that was cut goes on from what the server holds.

use reqwest::StatusCode;
use tokio::sync::mpsc;
use vera_protocol::{ConversationId, FILE_PART, FileId, Refusal, Uploaded};

use crate::account::Api;

/// How the upload of a file goes. `key` is the item of the queue it is for.
pub(crate) struct News {
    pub key: (ConversationId, uuid::Uuid),
    pub file: FileId,
    pub went: Went,
}

pub(crate) enum Went {
    /// The server holds this many bytes of it.
    Held(u64),
    /// All of it.
    Done,
    /// Not now: it is tried again.
    Later,
    /// It will not take it, ever.
    No(Refusal),
}

/// The server and who asks it.
#[derive(Clone)]
pub(crate) struct Server {
    pub api: Api,
    pub token: String,
}

pub(crate) async fn send(
    server: Server,
    key: (ConversationId, uuid::Uuid),
    file: FileId,
    name: String,
    content: Vec<u8>,
    to: mpsc::UnboundedSender<News>,
) {
    let tell = |went| drop(to.send(News { key, file, went }));
    let went = parts(&server, key.0, file, &name, &content, &tell).await;
    tell(went.err().unwrap_or(Went::Done));
}

async fn parts(
    server: &Server,
    conversation: ConversationId,
    file: FileId,
    name: &str,
    content: &[u8],
    tell: &impl Fn(Went),
) -> Result<(), Went> {
    let total = content.len() as u64;
    // Asked first how far it got: a file sent before a cut is not sent again.
    let mut from = 0;
    let mut part: &[u8] = &[];
    loop {
        let (status, body) = server
            .api
            .send_part(
                &server.token,
                (conversation, file),
                (name, total, from),
                part,
            )
            .await
            .map_err(|_| Went::Later)?;
        if !status.is_success() {
            return Err(match status {
                StatusCode::NOT_FOUND => Went::No(Refusal::Unknown),
                StatusCode::FORBIDDEN => Went::No(Refusal::NotAllowed),
                StatusCode::PAYLOAD_TOO_LARGE => Went::No(Refusal::TooLong),
                StatusCode::INSUFFICIENT_STORAGE => Went::No(Refusal::NoRoom),
                // A server that is restarting, a proxy, a session that ended: the line says what is so.
                _ => Went::Later,
            });
        }
        let uploaded: Uploaded = serde_json::from_slice(&body).map_err(|_| Went::Later)?;
        if uploaded.file.is_some() {
            return Ok(());
        }
        // It did not move: asking again at once would go round.
        if !part.is_empty() && uploaded.held <= from {
            return Err(Went::Later);
        }
        from = uploaded.held.min(total);
        tell(Went::Held(from));
        let start = usize::try_from(from)
            .unwrap_or(usize::MAX)
            .min(content.len());
        part = &content[start..content.len().min(start + FILE_PART)];
        if part.is_empty() {
            return Err(Went::Later);
        }
    }
}
