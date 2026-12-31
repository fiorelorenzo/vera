//! What changed, as the database says it to every server process: ids and numbers, never what people wrote.

use crate::{Database, Result, SessionId};
use sqlx::{
    postgres::{PgListener, PgPoolOptions},
    types::Uuid,
};
use std::time::Duration;
use tokio::{task::JoinHandle, time};
use vera_protocol::{AccountId, ConversationId, SpaceId};

/// A connection that was cut without a word looks like one where nothing happens. A ping of our own tells them apart.
const PING_EVERY: Duration = Duration::from_secs(5);
const SILENCE: Duration = Duration::from_secs(20);

/// The triggers of the tables send these.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Note {
    /// It is new, changed or deleted.
    Conversation {
        space: SpaceId,
        conversation: ConversationId,
    },
    /// It has events that were not there.
    Event { conversation: ConversationId },
    /// The answer being written in it has more text, from this byte.
    Piece {
        conversation: ConversationId,
        from: u64,
    },
    /// The spaces of this person, or what they are in one, changed.
    Membership { account: AccountId },
    /// It was closed.
    Session { session: SessionId },
}

impl Note {
    fn read(payload: &str) -> Option<Self> {
        let mut words = payload.split(' ');
        let kind = words.next()?;
        let id: Uuid = words.next()?.parse().ok()?;
        Some(match kind {
            "conversation" => Self::Conversation {
                space: SpaceId(id),
                conversation: ConversationId(words.next()?.parse().ok()?),
            },
            "event" => Self::Event {
                conversation: ConversationId(id),
            },
            "piece" => Self::Piece {
                conversation: ConversationId(id),
                from: words.next()?.parse().ok()?,
            },
            "membership" => Self::Membership {
                account: AccountId(id),
            },
            "session" => Self::Session {
                session: SessionId(id),
            },
            _ => return None,
        })
    }
}

/// Hears every change from the moment it is made until it is lost.
pub struct Listener {
    listener: PgListener,
    pings: JoinHandle<()>,
}

impl Database {
    pub async fn listen(&self) -> Result<Listener> {
        // A connection of its own, which it keeps for as long as it lives.
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .max_lifetime(None)
            .idle_timeout(None)
            .connect_with((*self.gate.connect_options()).clone())
            .await?;
        let mut listener = PgListener::connect_with(&pool).await?;
        // Connecting again by itself would hide that something was missed.
        listener.eager_reconnect(false);
        listener.listen("vera").await?;
        let gate = self.gate.clone();
        let pings = tokio::spawn(async move {
            let mut every = time::interval(PING_EVERY);
            loop {
                every.tick().await;
                // A database that does not answer shows as silence to the listener.
                let _ = sqlx::query("select pg_notify('vera', 'ping')")
                    .execute(&gate)
                    .await;
            }
        });
        Ok(Listener { listener, pings })
    }
}

impl Listener {
    /// The next change. `None` when the connection is lost: changes may have been missed, and this listener is over.
    pub async fn next(&mut self) -> Option<Note> {
        loop {
            let heard = time::timeout(SILENCE, self.listener.try_recv()).await;
            let notification = heard.ok()?.ok()??;
            if let Some(note) = Note::read(notification.payload()) {
                return Some(note);
            }
        }
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.pings.abort();
    }
}
