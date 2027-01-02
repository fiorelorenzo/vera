//! What the connections of one process share: the places of each account and what it may ask, and the parts of an
//! answer that one connection has read for all who watch it.

use crate::limit::{Bucket, Rate, lock};
use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{OnceCell, Semaphore, watch},
    time::Instant,
};
use uuid::Uuid;
use vera_database::Session;
use vera_protocol::{AccountId, ComputerId, ConversationId, MessageId, Piece};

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
/// What all the computers of an account may say: how many messages, and how many bytes. A runner under a fast model
/// says far less, and past this it is read more slowly.
const SAYS: Rate = Rate {
    burst: 4000.0,
    a_second: 500.0,
};
const SAYS_BYTES: Rate = Rate {
    burst: 64.0 * 1024.0 * 1024.0,
    a_second: 8.0 * 1024.0 * 1024.0,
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
    /// Messages and bytes of its computers.
    said: Mutex<(Bucket, Bucket)>,
}

impl Account {
    fn new() -> Self {
        let now = Instant::now();
        Self {
            turns: Semaphore::new(TURNS),
            spent: Mutex::new((Bucket::new(REQUESTS, now), Bucket::new(STARTS, now))),
            said: Mutex::new((Bucket::new(SAYS, now), Bucket::new(SAYS_BYTES, now))),
        }
    }

    /// How long to wait before reading on, after a computer of the account said a message of `bytes`.
    pub fn heard(&self, now: Instant, bytes: usize) -> Duration {
        let mut said = lock(&self.said);
        said.0.spend(now, 1.0).max(said.1.spend(now, bytes as f64))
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
    /// The devices connected, the oldest first, each by its session.
    open: Open,
    /// The computers connected, the oldest first. Counted apart: neither kind pushes out the other.
    computers: Open,
}

type Open = Vec<(u64, Uuid, watch::Sender<Option<Closing>>)>;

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
        self.enter(session.account, session.id.0, false, too_many)
    }

    /// The same for the line of a computer.
    pub fn line(
        self: &Arc<Self>,
        of: AccountId,
        computer: ComputerId,
        too_many: Closing,
    ) -> Option<Seat> {
        self.enter(of, computer.0, true, too_many)
    }

    fn enter(
        self: &Arc<Self>,
        of: AccountId,
        who: Uuid,
        computer: bool,
        too_many: Closing,
    ) -> Option<Seat> {
        let closing = watch::channel(None).0;
        let mut places = lock(&self.places);
        if places.taken >= IN_ALL {
            return None;
        }
        places.taken += 1;
        places.made += 1;
        let number = places.made;
        let entry = places.entry(of);
        let open = match computer {
            true => &mut entry.computers,
            false => &mut entry.open,
        };
        // Its own old place first: coming back pushes out nobody else.
        let own = open.iter().position(|(_, of, _)| *of == who);
        let out = own.or((open.len() >= PER_ACCOUNT).then_some(0));
        if let Some(out) = out {
            let (_, _, out) = open.remove(out);
            close(&out, too_many);
        }
        open.push((number, who, closing.clone()));
        Some(Seat {
            shared: self.clone(),
            of,
            number,
            account: entry.account.clone(),
            closing,
        })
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

impl Places {
    fn entry(&mut self, of: AccountId) -> &mut Entry {
        self.accounts.entry(of).or_insert_with(|| Entry {
            account: Arc::new(Account::new()),
            open: Vec::new(),
            computers: Vec::new(),
        })
    }
}

impl Drop for Seat {
    fn drop(&mut self) {
        let mut places = lock(&self.shared.places);
        places.taken -= 1;
        if let Some(entry) = places.accounts.get_mut(&self.of) {
            entry.open.retain(|(number, ..)| *number != self.number);
            entry
                .computers
                .retain(|(number, ..)| *number != self.number);
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use vera_protocol::{DeviceKind, SessionId};

    #[test]
    fn a_computer_under_a_fast_model_is_never_held_back_and_a_flood_is() {
        let account = Account::new();
        let mut now = Instant::now();
        // Eight conversations at once for ten minutes, each a model of a thousand tokens a second: every 150 ms a
        // piece and what is going on, ten reports a second, and a long output of 1 MiB in parts every ten seconds.
        for tick in 0..4000 {
            now += Duration::from_millis(150);
            for conversation in 0..8 {
                for bytes in [700, 2000, 4096] {
                    assert_eq!(account.heard(now, bytes), Duration::ZERO);
                }
                if (tick + conversation * 8) % 66 == 0 {
                    for _ in 0..32 {
                        assert_eq!(account.heard(now, 40 * 1024), Duration::ZERO);
                    }
                }
            }
        }
        // As fast as a line takes them, in no time at all.
        let small = (0..10_000).map(|_| account.heard(now, 10)).last().unwrap();
        assert!(small > Duration::from_secs(5), "{small:?}");
        let large = (0..100)
            .map(|_| account.heard(now, 4 * 1024 * 1024))
            .last()
            .unwrap();
        assert!(large > Duration::from_secs(30), "{large:?}");
    }

    #[test]
    fn a_process_has_only_so_many_places() {
        let shared = Arc::new(Shared::default());
        let somebody = || Session {
            id: SessionId(Default::default()),
            account: AccountId::new(),
            kind: DeviceKind::Desktop,
            lasts: Duration::ZERO,
            held_until: None,
        };
        let seats: Vec<_> = (0..IN_ALL)
            .map(|_| shared.seat(somebody(), (1, "more")).unwrap())
            .collect();
        assert!(shared.seat(somebody(), (1, "more")).is_none());
        drop(seats);
        assert!(shared.seat(somebody(), (1, "more")).is_some());
    }
}
