//! The files of conversations, fetched from the server and handed to it with the computer's token, besides its line.

use reqwest::{Client, StatusCode, redirect};
use std::{sync::Arc, time::Duration};
use uuid::Uuid;
use vera_protocol::{ConversationId, FILE_PART, FileId, FileRef, Uploaded};

/// A part of a file, or a whole one coming down, on a slow line.
const PATIENCE: Duration = Duration::from_secs(180);
/// The waits between the tries of a part that did not get there.
const AGAIN: [Duration; 5] = [
    Duration::from_millis(500),
    Duration::from_secs(2),
    Duration::from_secs(5),
    Duration::from_secs(15),
    Duration::from_secs(45),
];

#[derive(Clone)]
pub(super) struct Remote {
    client: Client,
    /// With no path and no slash at its end.
    server: String,
    token: String,
}

impl Remote {
    pub(super) fn new(server: &str, token: &str) -> Self {
        let client = Client::builder()
            // A redirect would send the token to wherever it says.
            .redirect(redirect::Policy::none())
            .timeout(PATIENCE)
            .build()
            .expect("a client with the built-in certificates can always be made");
        Self {
            client,
            server: server.trim_end_matches('/').to_owned(),
            token: token.to_owned(),
        }
    }

    fn address(&self, conversation: ConversationId, file: FileId) -> String {
        format!(
            "{}/api/computer/files/{}/{}",
            self.server, conversation.0, file.0
        )
    }

    /// The content of a file of a conversation of this computer.
    pub(super) async fn fetch(
        &self,
        conversation: ConversationId,
        file: Uuid,
    ) -> Result<Vec<u8>, String> {
        let address = self.address(conversation, FileId(file));
        let request = self.client.get(address).bearer_auth(&self.token);
        let answer = request.send().await.map_err(said)?;
        if !answer.status().is_success() {
            return Err(format!("the server answered {}", answer.status()));
        }
        Ok(answer.bytes().await.map_err(said)?.into())
    }

    /// Hands the server a file an agent made, part by part, and gives what the server says of it.
    pub(super) async fn give(
        &self,
        conversation: ConversationId,
        lease: i64,
        name: &str,
        content: Arc<Vec<u8>>,
    ) -> Result<FileRef, String> {
        let file = FileId::new();
        let address = self.address(conversation, file);
        let total = content.len();
        let (mut from, mut tries) = (0, 0);
        loop {
            let part = content[from..total.min(from + FILE_PART)].to_vec();
            let sent = self
                .client
                .put(&address)
                .query(&[("name", name)])
                .query(&[("total", total), ("from", from)])
                .query(&[("lease", lease)])
                .bearer_auth(&self.token)
                .body(part)
                .send()
                .await;
            let why = match sent {
                Ok(answer) if answer.status().is_success() => {
                    let body = answer.bytes().await.map_err(said)?;
                    let uploaded: Uploaded =
                        serde_json::from_slice(&body).map_err(|e| e.to_string())?;
                    if let Some(file) = uploaded.file {
                        return Ok(file);
                    }
                    let held = usize::try_from(uploaded.held).unwrap_or(total).min(total);
                    if held != from {
                        (from, tries) = (held, 0);
                        continue;
                    }
                    "the server did not take the file further".to_owned()
                }
                // Not a thing that passes: the file, the room or the conversation.
                Ok(answer)
                    if answer.status().is_client_error()
                        || answer.status() == StatusCode::INSUFFICIENT_STORAGE =>
                {
                    return Err(format!("the server answered {}", answer.status()));
                }
                Ok(answer) => format!("the server answered {}", answer.status()),
                Err(error) => said(error),
            };
            let Some(wait) = AGAIN.get(tries) else {
                return Err(why);
            };
            tries += 1;
            tokio::time::sleep(*wait).await;
        }
    }
}

/// Never the address: it holds the ids of what is sent.
fn said(error: reqwest::Error) -> String {
    error.without_url().to_string()
}
