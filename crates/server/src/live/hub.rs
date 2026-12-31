//! What the database says changed, passed on to every connection of this process.

use std::{
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::{
    sync::broadcast::{self, Receiver, Sender},
    time,
};
use vera_database::{Database, Note};

/// A connection this far behind is let go. The changes are kept once for all connections, so this bounds them all.
const WAITING: usize = 8192;
/// After this many changes in a row the connections get their turn to take them: a burst from the database is read
/// faster than they are scheduled.
const IN_A_ROW: u32 = 64;

/// Empty while changes are not heard.
#[derive(Clone)]
pub struct Hub(Arc<Mutex<Option<Sender<Note>>>>);

impl Hub {
    pub async fn start(db: Database) -> vera_database::Result<Self> {
        let mut listener = db.listen().await?;
        let hub = Self(Arc::default());
        hub.open();
        let heard = hub.clone();
        tokio::spawn(async move {
            let mut passed = 0;
            loop {
                while let Some(note) = listener.next().await {
                    if let Some(all) = heard.sender().as_ref() {
                        // Nobody may be connected.
                        let _ = all.send(note);
                    }
                    passed = (passed + 1) % IN_A_ROW;
                    if passed == 0 {
                        tokio::task::yield_now().await;
                    }
                }
                // Something may have been missed. Every connection is closed, so that its device asks again, and none
                // is taken until changes are heard again.
                heard.sender().take();
                tracing::warn!("lost the database's changes: connections are closed");
                listener = loop {
                    match db.listen().await {
                        Ok(listener) => break listener,
                        Err(error) => {
                            tracing::warn!("cannot hear the database's changes: {error}");
                            time::sleep(Duration::from_secs(1)).await;
                        }
                    }
                };
                heard.open();
                tracing::info!("the database's changes are heard again");
            }
        });
        Ok(hub)
    }

    /// Every change from now on. The end of the stream means that some were lost.
    pub fn subscribe(&self) -> Option<Receiver<Note>> {
        self.sender().as_ref().map(Sender::subscribe)
    }

    fn open(&self) {
        *self.sender() = Some(broadcast::channel(WAITING).0);
    }

    fn sender(&self) -> MutexGuard<'_, Option<Sender<Note>>> {
        // Nothing is done while holding it that could leave it half changed.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}
