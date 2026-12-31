//! What the connections of one process share: the places of each account and what it may ask, and the parts of an
//! answer that one connection has read for all who watch it.

use crate::limit::{Bucket, Rate, lock};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, Mutex},
};
use tokio::{
    sync::{OnceCell, Semaphore, watch},
    time::Instant,
};
use vera_database::Session;
use vera_protocol::{AccountId, ConversationId, MessageId, Piece, SessionId};

/// Connections of one account. A new one of a session takes the place of its old one, which a device that lost its
/// line leaves behind. Past this many sessions the oldest connection is closed, and that device stays away.
const PER_ACCOUNT: usize = 8;
/// Connections of the process. Past this it refuses new ones, and another process takes them.
const IN_ALL: usize = 4096;
/// What one account has under way in the database at once. The connections to the database are everybody's.
const TURNS: usize = 4;
/// Requests of an account. The burst is a device that comes back after a long time.
const REQUESTS: Rate = Rate {
    burst: 1000.0,
    a_second: 20.0,
};
/// New conversations, which stay, and are in the `Welcome` of everybody who sees them.
const STARTS: Rate = Rate {
    burst: 60.0,
    a_second: 1.0,
};
/// Parts of answers kept after they were read, for connections that are a little behind the first.
const PIECES: usize = 256;

/// The code and the words a connection is closed with.
pub type Closing = (u16, &'static str);

/// Says why a connection has to end. The first reason stays.
pub fn close(closing: &watch::Sender<Option<Closing>>, why: Closing) {
    closing.send_if_modified(|now| {
        let first = now.is_none();
        if first {
            *now = Some(why);
        }
        first
    });
}

pub struct Account {
    /// One is taken for the time of each piece of work in the database.
    pub turns: Semaphore,
    /// Requests, and new conversations.
    spent: Mutex<(Bucket, Bucket)>,
}

impl Account {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            turns: Semaphore::new(TURNS),
            spent: Mutex::new((Bucket::new(REQUESTS, now), Bucket::new(STARTS, now))),
        }
    }

    /// Whether the account may ask this now.
    pub fn may_ask(&self, start: bool) -> bool {
        let now = Instant::now();
        let mut spent = lock(&self.spent);
        spent.0.take(now) && (!start || spent.1.take(now))
    }
}

struct Entry {
    account: Arc<Account>,
    /// The oldest first.
    open: Vec<(u64, SessionId, watch::Sender<Option<Closing>>)>,
}

#[derive(Default)]
struct Places {
    /// An account stays once it was here, with what it has spent: reconnecting gives nothing back.
    accounts: HashMap<AccountId, Entry>,
    taken: usize,
    made: u64,
}

type Key = (ConversationId, MessageId, u64, u64);
/// A part once it was read.
type Part = Arc<OnceCell<Option<Piece>>>;

#[derive(Default)]
pub struct Shared {
    places: Mutex<Places>,
    pieces: Mutex<VecDeque<(Key, Part)>>,
}

/// The place of one connection, given up when it is dropped.
pub struct Seat {
    shared: Arc<Shared>,
    of: AccountId,
    number: u64,
    pub account: Arc<Account>,
    pub closing: watch::Sender<Option<Closing>>,
}

impl Shared {
    /// `None` when the process has no room.
    pub fn seat(self: &Arc<Self>, session: Session, too_many: Closing) -> Option<Seat> {
        let of = session.account;
        let closing = watch::channel(None).0;
        let mut places = lock(&self.places);
        if places.taken >= IN_ALL {
            return None;
        }
        places.taken += 1;
        places.made += 1;
        let number = places.made;
        let entry = places.accounts.entry(of).or_insert_with(|| Entry {
            account: Arc::new(Account::new()),
            open: Vec::new(),
        });
        // Its own old place first: coming back pushes out nobody else.
        let own = entry.open.iter().position(|(_, of, _)| *of == session.id);
        let out = own.or((entry.open.len() >= PER_ACCOUNT).then_some(0));
        if let Some(out) = out {
            let (_, _, out) = entry.open.remove(out);
            close(&out, too_many);
        }
        entry.open.push((number, session.id, closing.clone()));
        Some(Seat {
            shared: self.clone(),
            of,
            number,
            account: entry.account.clone(),
            closing,
        })
    }

    /// What is counted for an account, whichever way it connects.
    pub fn account(&self, of: AccountId) -> Arc<Account> {
        let mut places = lock(&self.places);
        let entry = places.accounts.entry(of).or_insert_with(|| Entry {
            account: Arc::new(Account::new()),
            open: Vec::new(),
        });
        entry.account.clone()
    }

    /// The part that `read` gives, read once for all who ask for it together or soon after. What is given to one was
    /// read as somebody who may see the conversation: the caller gives it only to whom it knows to see it too. A read
    /// that fails is not kept, and the next one reads for itself.
    pub async fn piece<E>(
        &self,
        key: Key,
        read: impl Future<Output = Result<Option<Piece>, E>>,
    ) -> Result<Option<Piece>, E> {
        let cell = {
            let mut pieces = lock(&self.pieces);
            match pieces.iter().find(|(known, _)| *known == key) {
                Some((_, cell)) => cell.clone(),
                None => {
                    if pieces.len() == PIECES {
                        pieces.pop_front();
                    }
                    let cell = Arc::default();
                    pieces.push_back((key, Arc::clone(&cell)));
                    cell
                }
            }
        };
        cell.get_or_try_init(|| read).await.cloned()
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        let mut places = lock(&self.shared.places);
        places.taken -= 1;
        if let Some(entry) = places.accounts.get_mut(&self.of) {
            entry.open.retain(|(number, ..)| *number != self.number);
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use std::time::Duration;
    use vera_protocol::DeviceKind;

    #[test]
    fn a_process_has_only_so_many_places() {
        let shared = Arc::new(Shared::default());
        let somebody = || Session {
            id: SessionId(Default::default()),
            account: AccountId::new(),
            kind: DeviceKind::Desktop,
            lasts: Duration::ZERO,
        };
        let seats: Vec<_> = (0..IN_ALL)
            .map(|_| shared.seat(somebody(), (1, "more")).unwrap())
            .collect();
        assert!(shared.seat(somebody(), (1, "more")).is_none());
        drop(seats);
        assert!(shared.seat(somebody(), (1, "more")).is_some());
    }
}
