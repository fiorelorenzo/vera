//! How often something may be done. Each process counts for itself.
//!
//! A limit is on whoever does the thing: an address on the network for who is not signed in, an account for who is.
//! Never on what they name, or anybody could use it up to keep somebody else out. The one exception is what a mailbox
//! is sent, or anybody could fill it with mails and guess at their numbers for ever: that one is counted by the
//! database (`vera_database::SETS_A_DAY`), the same for every process.

use std::{
    collections::HashMap,
    hash::Hash,
    net::IpAddr,
    sync::{Mutex, MutexGuard, PoisonError},
    time::Duration,
};
use tokio::time::Instant;
use vera_protocol::AccountId;

/// Addresses kept at once. Past this all are forgotten: forgetting gives somebody a new burst, while refusing whoever
/// is not kept yet would let one machine shut everybody out.
const KEPT: usize = 100_000;

/// Nothing is done while holding a lock that could leave it half changed.
pub fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

#[derive(Clone, Copy)]
pub struct Rate {
    pub burst: f64,
    pub a_second: f64,
}

pub struct Bucket {
    rate: Rate,
    left: f64,
    at: Instant,
}

impl Bucket {
    pub fn new(rate: Rate, now: Instant) -> Self {
        Self {
            rate,
            left: rate.burst,
            at: now,
        }
    }

    fn left(&self, now: Instant) -> f64 {
        let back = now.duration_since(self.at).as_secs_f64() * self.rate.a_second;
        (self.left + back).min(self.rate.burst)
    }

    /// Takes `much` whether it is there or not, and says how long until what was taken has come back: for whoever
    /// is read more slowly rather than refused.
    pub fn spend(&mut self, now: Instant, much: f64) -> Duration {
        self.left = self.left(now) - much;
        self.at = now;
        Duration::from_secs_f64((-self.left).max(0.0) / self.rate.a_second)
    }

    pub fn take(&mut self, now: Instant) -> bool {
        self.left = self.left(now);
        self.at = now;
        let there = self.left >= 1.0;
        if there {
            self.left -= 1.0;
        }
        there
    }
}

/// What is limited, with who does it.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Doing {
    /// Anything a page or the app does before being signed in.
    Entering(IpAddr),
    /// A computer asking for a code, which stays for ten minutes.
    AskingToJoin(IpAddr),
    /// A computer asking whether its code was typed.
    Waiting(IpAddr),
    /// Typing the code of a computer: the only thing here that can be guessed.
    Approving(AccountId),
    /// Each invitation is a mail to somebody.
    Inviting(AccountId),
    /// The same mailbox from the same account.
    InvitingAgain(AccountId, String),
    AskingForPages(AccountId),
    /// Each sign-in to a model provider is a process of the account service.
    SigningIn(AccountId),
    /// A recovery code typed by somebody who has no mailbox any more.
    ComingBack(IpAddr),
    /// Numbers asked for by mail: each request is a mail to somebody.
    AskingNumbers(IpAddr),
}

impl Doing {
    fn by_address(&self) -> bool {
        matches!(
            self,
            Self::Entering(_)
                | Self::AskingToJoin(_)
                | Self::Waiting(_)
                | Self::ComingBack(_)
                | Self::AskingNumbers(_)
        )
    }

    fn rate(&self) -> Rate {
        let (burst, a_minute) = match self {
            Self::Entering(_) => (60.0, 60.0),
            Self::AskingToJoin(_) => (10.0, 1.0),
            Self::Waiting(_) => (200.0, 60.0),
            Self::Approving(_) => (10.0, 1.0),
            Self::Inviting(_) => (20.0, 1.0),
            Self::InvitingAgain(..) => (3.0, 0.1),
            Self::AskingForPages(_) => (10.0, 2.0),
            Self::SigningIn(_) => (10.0, 2.0),
            Self::ComingBack(_) => (10.0, 1.0),
            Self::AskingNumbers(_) => (10.0, 0.5),
        };
        Rate {
            burst,
            a_second: a_minute / 60.0,
        }
    }
}

/// The address a limit is kept on. An IPv6 machine has as many addresses as it likes in its own network.
pub fn network(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(six) => match six.to_ipv4_mapped() {
            Some(four) => four.into(),
            None => IpAddr::V6((u128::from(six) & (u128::MAX << 64)).into()),
        },
        four => four,
    }
}

/// The network of an address, when two devices on the same one can be told by it. One of a local network, of a
/// tunnel or of a proxy says nothing of where a device is: behind a proxy that does not say who asks, every device
/// would seem to be in the same place.
pub fn telling_network(address: IpAddr) -> Option<IpAddr> {
    let network = network(address);
    let tells = match network {
        IpAddr::V4(four) => {
            let [first, second, ..] = four.octets();
            !(four.is_private()
                || four.is_loopback()
                || four.is_link_local()
                || four.is_unspecified()
                // Carrier networks and overlays give each device an address of its own here.
                || (first == 100 && (64..128).contains(&second)))
        }
        // Only what is routed on the internet.
        IpAddr::V6(six) => six.segments()[0] & 0xe000 == 0x2000,
    };
    tells.then_some(network)
}

/// Kept apart, so that a flood of addresses never gives an account its tries back: there are only as many accounts
/// as were invited, and their counters are forgotten only once full again.
pub struct Limits {
    addresses: Mutex<HashMap<Doing, Bucket>>,
    accounts: Mutex<HashMap<Doing, Bucket>>,
    /// Addresses kept at once, and accounts past which the full ones are forgotten.
    kept: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self::keeping(KEPT)
    }
}

impl Limits {
    fn keeping(kept: usize) -> Self {
        Self {
            addresses: Mutex::default(),
            accounts: Mutex::default(),
            kept,
        }
    }

    /// Whether this may be done now, and counts it.
    pub fn may(&self, doing: Doing) -> bool {
        let now = Instant::now();
        let by_address = doing.by_address();
        let mut kept = lock(if by_address {
            &self.addresses
        } else {
            &self.accounts
        });
        if kept.len() >= self.kept && !kept.contains_key(&doing) {
            if by_address {
                // No search through them all at every new address: each of those gets a new burst.
                kept.clear();
            } else {
                kept.retain(|_, bucket| bucket.left(now) < bucket.rate.burst);
            }
        }
        let rate = doing.rate();
        kept.entry(doing)
            .or_insert_with(|| Bucket::new(rate, now))
            .take(now)
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use std::time::Duration;

    #[test]
    fn requests_come_back_with_time() {
        let start = Instant::now();
        let rate = Rate {
            burst: 3.0,
            a_second: 2.0,
        };
        let mut bucket = Bucket::new(rate, start);
        let asked = [(); 4].map(|()| bucket.take(start));
        assert_eq!(asked, [true, true, true, false]);
        let later = start + Duration::from_millis(500);
        assert_eq!([bucket.take(later), bucket.take(later)], [true, false]);
        // Never more than the burst, however long it waited.
        let much_later = start + Duration::from_secs(3600);
        let asked = [(); 4].map(|()| bucket.take(much_later));
        assert_eq!(asked, [true, true, true, false]);
    }

    #[test]
    fn whoever_tries_too_much_stops_only_themselves() {
        let limits = Limits::default();
        let one: IpAddr = "203.0.113.5".parse().unwrap();
        let other: IpAddr = "203.0.113.6".parse().unwrap();
        while limits.may(Doing::Entering(one)) {}
        assert!(limits.may(Doing::Entering(other)));
        let (luca, sara) = (AccountId::new(), AccountId::new());
        let mail = || "giulia@example.com".to_string();
        while limits.may(Doing::InvitingAgain(luca, mail())) {}
        // Nobody else is kept from inviting that address.
        assert!(limits.may(Doing::InvitingAgain(sara, mail())));
    }

    #[test]
    fn a_flood_of_addresses_gives_no_account_its_tries_back() {
        let limits = Limits::keeping(4);
        let luca = AccountId::new();
        while limits.may(Doing::Approving(luca)) {}
        for last in 0..20 {
            let address = IpAddr::from([203, 0, 113, last]);
            assert!(limits.may(Doing::Entering(address)));
        }
        assert!(!limits.may(Doing::Approving(luca)));
    }

    #[test]
    fn only_an_address_of_the_internet_tells_where_a_device_is() {
        let told = |text: &str| telling_network(text.parse().unwrap()).map(|a| a.to_string());
        assert_eq!(told("203.0.113.5").as_deref(), Some("203.0.113.5"));
        assert_eq!(told("::ffff:203.0.113.5").as_deref(), Some("203.0.113.5"));
        assert_eq!(
            told("2001:db8:1:2:aaaa::1").as_deref(),
            Some("2001:db8:1:2::")
        );
        for local in [
            "127.0.0.1",
            "::1",
            "192.168.1.4",
            "10.0.0.2",
            "172.18.0.2",
            "100.101.102.103",
            "169.254.3.4",
            "fd00::1",
            "fe80::1",
        ] {
            assert_eq!(told(local), None, "{local}");
        }
    }

    #[test]
    fn one_network_of_ipv6_counts_as_one() {
        let of = |text: &str| network(text.parse().unwrap());
        assert_eq!(of("2001:db8:1:2:aaaa::1"), of("2001:db8:1:2::2"));
        assert_ne!(of("2001:db8:1:2::1"), of("2001:db8:1:3::1"));
        assert_eq!(of("::ffff:203.0.113.5"), of("203.0.113.5"));
    }
}
