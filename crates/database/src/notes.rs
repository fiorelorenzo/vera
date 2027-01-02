//! What changed, as the database says it to every server process: ids and numbers, never what people wrote.

use crate::{Database, Result};
use sqlx::{
    postgres::{PgListener, PgPoolOptions},
    types::Uuid,
};
use std::time::Duration;
use tokio::{task::JoinHandle, time};
use vera_protocol::{AccountId, ComputerId, ConversationId, MessageId, SessionId, SpaceId};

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
    /// It was shown to a guest, or taken back.
    Opening {
        conversation: ConversationId,
        account: AccountId,
    },
    /// A device of this person showed more of it.
    Seen {
        account: AccountId,
        conversation: ConversationId,
    },
    /// It has events that were not there.
    Event {
        space: SpaceId,
        conversation: ConversationId,
    },
    /// Work ended in it.
    Ended {
        space: SpaceId,
        conversation: ConversationId,
    },
    /// The answer being written in it has more text, from this byte.
    Piece {
        space: SpaceId,
        conversation: ConversationId,
        message: MessageId,
        from: u64,
    },
    /// The spaces of this person, or what they are in one, changed.
    Membership { account: AccountId },
    /// It was closed.
    Session { session: SessionId },
    /// A program of this person was let in, or is no longer.
    Program { account: AccountId },
    /// The mode of a conversation the computer has changed.
    Mode {
        computer: ComputerId,
        conversation: ConversationId,
    },
    /// Which models do each kind of work changed for this person.
    Models { account: AccountId },
    /// The rules that hold on a computer changed.
    Rules { computer: ComputerId },
    /// The folder chosen for a conversation the computer has changed.
    Folder {
        computer: ComputerId,
        conversation: ConversationId,
    },
    /// A device of this person is new and held, or no longer is.
    Held { account: AccountId },
    /// Somebody looks at a file of the changes of a conversation this computer has. A nil id: none has it.
    Look {
        computer: ComputerId,
        conversation: ConversationId,
    },
    /// The difference this person asked for is here.
    Looked {
        account: AccountId,
        conversation: ConversationId,
    },
    /// A person asked something of the computer that has the conversation. A nil id: none has it.
    Command {
        computer: ComputerId,
        conversation: ConversationId,
    },
    /// The conversation passed from one computer to another, or got a new lease. A nil id stands for none.
    Given {
        from: ComputerId,
        to: ComputerId,
        conversation: ConversationId,
    },
    /// What is happening in it changed.
    Now {
        space: SpaceId,
        conversation: ConversationId,
    },
    /// A computer is new, on, off, renamed or gone.
    Computer {
        account: AccountId,
        computer: ComputerId,
    },
    /// An agent of this person, or of this space, is new, changed or gone. A nil id stands for none.
    Agent { account: AccountId, space: SpaceId },
}

impl Note {
    fn read(payload: &str) -> Option<Self> {
        let mut words = payload.split(' ');
        let kind = words.next()?;
        let mut id = || words.next()?.parse::<Uuid>().ok();
        Some(match kind {
            "conversation" => Self::Conversation {
                space: SpaceId(id()?),
                conversation: ConversationId(id()?),
            },
            "opening" => Self::Opening {
                conversation: ConversationId(id()?),
                account: AccountId(id()?),
            },
            "seen" => Self::Seen {
                account: AccountId(id()?),
                conversation: ConversationId(id()?),
            },
            "event" => Self::Event {
                space: SpaceId(id()?),
                conversation: ConversationId(id()?),
            },
            "ended" => Self::Ended {
                space: SpaceId(id()?),
                conversation: ConversationId(id()?),
            },
            "piece" => Self::Piece {
                space: SpaceId(id()?),
                conversation: ConversationId(id()?),
                message: MessageId(id()?),
                from: words.next()?.parse().ok()?,
            },
            "membership" => Self::Membership {
                account: AccountId(id()?),
            },
            "look" => Self::Look {
                computer: ComputerId(id()?),
                conversation: ConversationId(id()?),
            },
            "looked" => Self::Looked {
                account: AccountId(id()?),
                conversation: ConversationId(id()?),
            },
            "program" => Self::Program {
                account: AccountId(id()?),
            },
            "session" => Self::Session {
                session: SessionId(id()?),
            },
            "rules" => Self::Rules {
                computer: ComputerId(id()?),
            },
            "mode" => Self::Mode {
                computer: ComputerId(id()?),
                conversation: ConversationId(id()?),
            },
            "folder" => Self::Folder {
                computer: ComputerId(id()?),
                conversation: ConversationId(id()?),
            },
            "models" => Self::Models {
                account: AccountId(id()?),
            },
            "held" => Self::Held {
                account: AccountId(id()?),
            },
            "command" => Self::Command {
                computer: ComputerId(id()?),
                conversation: ConversationId(id()?),
            },
            "given" => Self::Given {
                from: ComputerId(id()?),
                to: ComputerId(id()?),
                conversation: ConversationId(id()?),
            },
            "now" => Self::Now {
                space: SpaceId(id()?),
                conversation: ConversationId(id()?),
            },
            "computer" => Self::Computer {
                account: AccountId(id()?),
                computer: ComputerId(id()?),
            },
            "agent" => Self::Agent {
                account: AccountId(id()?),
                space: SpaceId(id()?),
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
        self.listen_on("vera").await
    }

    pub(crate) async fn listen_on(&self, channel: &'static str) -> Result<Listener> {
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
        listener.listen(channel).await?;
        // Its own connection too: the others may all be busy for longer than a silence is bearable.
        let own = PgPoolOptions::new()
            .max_connections(1)
            .connect_with((*self.gate.connect_options()).clone())
            .await?;
        let pings = tokio::spawn(async move {
            let mut every = time::interval(PING_EVERY);
            loop {
                every.tick().await;
                // A database that does not answer shows as silence to the listener.
                let _ = sqlx::query("select pg_notify($1, 'ping')")
                    .bind(channel)
                    .execute(&own)
                    .await;
            }
        });
        Ok(Listener { listener, pings })
    }
}

impl Listener {
    /// The next change. `None` when the connection is lost: changes may have been missed, and this listener is over.
    pub async fn next(&mut self) -> Option<Note> {
        self.next_as(Note::read).await
    }

    /// The next payload that `read` takes, as [`Listener::next`] does.
    pub(crate) async fn next_as<T>(&mut self, read: impl Fn(&str) -> Option<T>) -> Option<T> {
        loop {
            let heard = time::timeout(SILENCE, self.listener.try_recv()).await;
            let notification = heard.ok()?.ok()??;
            if let Some(found) = read(notification.payload()) {
                return Some(found);
            }
        }
    }
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.pings.abort();
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::fresh::Fresh;

    /// Whoever asks to sign in takes connections of the gate: the listener's sign of life must not wait for one.
    #[tokio::test]
    async fn a_busy_gate_does_not_look_like_a_lost_listener() {
        let t = Fresh::new().await;
        let mut listener = t.db.listen().await.unwrap();
        let mut busy = Vec::new();
        for _ in 0..t.db.gate.options().get_max_connections() {
            busy.push(t.db.gate.acquire().await.unwrap());
        }
        let heard = time::timeout(SILENCE + PING_EVERY, listener.next()).await;
        assert!(heard.is_err(), "the listener gave up: {heard:?}");
        drop((busy, listener));
        t.end().await;
    }
}
