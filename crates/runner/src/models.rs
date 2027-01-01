//! The models of a job: its person's connected accounts, as the server gave them to this runner. omp is told to ask
//! the server for each provider, in its own protocol and with the server's token; the wall keeps both from the
//! session, which holds only a token of the runner's proxy.

use serde::Deserialize;
use serde_json::{Map, json};

/// What the server answers at `POST /api/models/token`.
#[derive(Deserialize)]
struct Given {
    token: Option<String>,
    providers: Vec<String>,
}

/// [`crate::Job::models`] for `answer`, the server's answer to `POST /api/models/token`, with `server` the address the
/// runner reaches it at. Nothing when the person has no account connected: omp then has none but its own.
///
/// The listing holds the token, so the same answer gives the same listing: a job goes on in its process until it is
/// given another token.
pub fn listing(server: &str, answer: &str) -> Result<Option<String>, serde_json::Error> {
    let Given { token, providers } = serde_json::from_str(answer)?;
    let Some(token) = token else { return Ok(None) };
    let server = server.trim_end_matches('/');
    let providers: Map<_, _> = providers
        .into_iter()
        .map(|provider| {
            let at = format!("{server}/model/{provider}");
            let told = json!({ "baseUrl": at, "apiKey": token, "transport": "pi-native" });
            (provider, told)
        })
        .collect();
    Ok(Some(json!({ "providers": providers }).to_string()))
}
