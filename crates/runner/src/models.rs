//! The models of a job: its person's connected accounts, reached through the server. omp is told to ask the server
//! for each provider, in its own protocol; the token that opens them is the server's to change while the job works, so
//! it is not part of the job. The runner holds it in memory and puts it in on the way out of the wall.

use serde_json::{Map, json};
use std::sync::{Arc, Mutex, PoisonError};

/// In the listing of a job, the key that is the conversation's token of the moment.
pub(crate) const HELD: &str = "the token of this conversation";

/// The token of one conversation, as it is now.
#[derive(Debug, Clone, Default)]
pub(crate) struct Held(Arc<Mutex<String>>);

impl Held {
    pub(crate) fn set(&self, token: &str) {
        token.clone_into(&mut self.0.lock().unwrap_or_else(PoisonError::into_inner));
    }

    pub(crate) fn now(&self) -> String {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }
}

impl PartialEq for Held {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }
}

/// [`crate::Job::models`] for these providers of the server at `server`, each answered with the token given for the
/// conversation with [`crate::Engine::hold_token`].
pub fn listing(server: &str, providers: &[String]) -> String {
    let server = server.trim_end_matches('/');
    let providers: Map<_, _> = providers
        .iter()
        .map(|provider| {
            let at = format!("{server}/model/{provider}");
            let told = json!({ "baseUrl": at, "apiKey": HELD, "transport": "pi-native" });
            (provider.clone(), told)
        })
        .collect();
    json!({ "providers": providers }).to_string()
}
