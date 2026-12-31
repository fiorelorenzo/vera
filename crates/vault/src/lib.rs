//! Sealed values. Each space has a data key, and each person one for their own things. A data key is kept only wrapped
//! by a master key, which is never in the database, and each value is sealed with its place bound in, so that it opens
//! nowhere else. Nothing here reads a database or a network.

mod token;

use base64::{Engine, prelude::BASE64_STANDARD};
use chacha20poly1305::{
    XChaCha20Poly1305, XNonce,
    aead::{Aead, KeyInit, Payload},
};
use sha2::{Digest, Sha256};
use std::{fmt, path::Path};
use uuid::Uuid;
use vera_protocol::{AccountId, SpaceId};
use zeroize::Zeroizing;

pub use token::Token;

/// No message of these holds a key or a value.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("the file of the master keys cannot be read: {0}")]
    Read(#[from] std::io::Error),
    #[error("no master key is given")]
    NoMaster,
    #[error("line {0} of the master keys is not a key of 32 bytes in base64")]
    BadMaster(usize),
    #[error("sealed under the master key {0}, which is not open")]
    MasterNotOpen(MasterId),
    /// Another key, another place or changed bytes.
    #[error("it does not open")]
    Damaged,
    #[error("the system gives no random numbers")]
    Random,
}

pub type Result<T, E = Error> = std::result::Result<T, E>;

/// Whose key seals something.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Owner {
    /// Their own things, which follow them and no space.
    Person(AccountId),
    Space(SpaceId),
}

impl Owner {
    fn bytes(self) -> [u8; 17] {
        let (tag, id) = match self {
            Self::Person(account) => (1, account.0),
            Self::Space(space) => (2, space.0),
        };
        let mut bytes = [tag; 17];
        bytes[1..].copy_from_slice(id.as_bytes());
        bytes
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// An API key that a person or a team pasted.
    Key,
    /// An access token that a service issued.
    Token,
    /// What the account service keeps of a sign-in to a model provider. A person's own, never shared.
    ProviderAccount,
}

impl Kind {
    /// How it is written, in the seal and in the database.
    pub const fn word(self) -> &'static str {
        match self {
            Self::Key => "key",
            Self::Token => "token",
            Self::ProviderAccount => "provider_account",
        }
    }
}

/// Where a value is. It is sealed with this: moved to another owner, kind or row, it does not open. Whatever decides
/// where a value may be sent, like the host a key is for, belongs inside the value.
///
/// It says nothing of when: an earlier value of the same row, put back by whoever can write the database, opens. A key
/// that has leaked is revoked where it was issued, not only replaced here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Place {
    pub owner: Owner,
    pub kind: Kind,
    pub id: Uuid,
}

impl Place {
    fn about(self) -> Vec<u8> {
        [
            b"vera value\0".as_slice(),
            &self.owner.bytes(),
            self.kind.word().as_bytes(),
            &[0],
            self.id.as_bytes(),
        ]
        .concat()
    }
}

/// Tells one master key from another without telling anything of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MasterId(pub [u8; 8]);

impl fmt::Display for MasterId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.iter().try_for_each(|byte| write!(f, "{byte:02x}"))
    }
}

/// A data key as it is kept.
#[derive(Debug, Clone)]
pub struct Wrapped {
    pub master: MasterId,
    pub key: Vec<u8>,
}

struct Master {
    id: MasterId,
    key: Zeroizing<[u8; 32]>,
}

/// The master keys that are open. The first one seals; the others only open what they sealed, so that one can take
/// the place of another while the product runs.
pub struct Keyring(Vec<Master>);

impl Keyring {
    /// Where the master keys come from, and the one place that a key service takes over: a file with one key on each
    /// line, 32 random bytes in base64 (`openssl rand -base64 32`), the one that seals first.
    pub fn read(file: &Path) -> Result<Self> {
        Self::parse(&Zeroizing::new(std::fs::read_to_string(file)?))
    }

    /// The content of such a file.
    pub fn parse(text: &str) -> Result<Self> {
        let mut keys = Vec::new();
        for (n, line) in text.lines().enumerate() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let bad = Error::BadMaster(n + 1);
            let mut bytes = Zeroizing::new([0; 48]);
            let Ok(32) = BASE64_STANDARD.decode_slice(line, bytes.as_mut_slice()) else {
                return Err(bad);
            };
            let mut key = Zeroizing::new([0; 32]);
            key.copy_from_slice(&bytes[..32]);
            let hash = Sha256::new()
                .chain_update(b"vera master key\0")
                .chain_update(key.as_slice())
                .finalize();
            let mut id = MasterId([0; 8]);
            id.0.copy_from_slice(&hash[..8]);
            keys.push(Master { id, key });
        }
        if keys.is_empty() {
            return Err(Error::NoMaster);
        }
        Ok(Self(keys))
    }

    /// The master key that seals.
    pub fn current(&self) -> MasterId {
        self.0[0].id
    }

    pub fn open_ids(&self) -> impl Iterator<Item = MasterId> {
        self.0.iter().map(|master| master.id)
    }

    /// A new data key for `owner`, and how it is kept. `version` counts the keys the owner has had.
    pub fn new_key(&self, owner: Owner, version: i32) -> Result<(DataKey, Wrapped)> {
        let mut key = Zeroizing::new([0; 32]);
        getrandom::fill(key.as_mut_slice()).map_err(|_| Error::Random)?;
        let key = DataKey(key);
        let wrapped = self.wrap(owner, version, &key)?;
        Ok((key, wrapped))
    }

    /// Opens a data key, which only the owner and the version it was made for do.
    pub fn unwrap(&self, owner: Owner, version: i32, wrapped: &Wrapped) -> Result<DataKey> {
        let master = self
            .0
            .iter()
            .find(|master| master.id == wrapped.master)
            .ok_or(Error::MasterNotOpen(wrapped.master))?;
        let plain = open(&master.key, &about_key(owner, version), &wrapped.key)?;
        let mut key = Zeroizing::new([0; 32]);
        if plain.len() != key.len() {
            return Err(Error::Damaged);
        }
        key.copy_from_slice(&plain);
        Ok(DataKey(key))
    }

    /// The same data key, wrapped by the master key that seals now.
    pub fn rewrap(&self, owner: Owner, version: i32, wrapped: &Wrapped) -> Result<Wrapped> {
        let key = self.unwrap(owner, version, wrapped)?;
        self.wrap(owner, version, &key)
    }

    fn wrap(&self, owner: Owner, version: i32, key: &DataKey) -> Result<Wrapped> {
        let master = &self.0[0];
        Ok(Wrapped {
            master: master.id,
            key: seal(&master.key, &about_key(owner, version), key.0.as_slice())?,
        })
    }
}

impl fmt::Debug for Keyring {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_list().entries(self.open_ids()).finish()
    }
}

/// The key of one owner, open.
pub struct DataKey(Zeroizing<[u8; 32]>);

impl DataKey {
    pub fn seal(&self, place: Place, value: &[u8]) -> Result<Vec<u8>> {
        seal(&self.0, &place.about(), value)
    }

    pub fn open(&self, place: Place, sealed: &[u8]) -> Result<Plain> {
        open(&self.0, &place.about(), sealed).map(Plain)
    }
}

impl fmt::Debug for DataKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DataKey")
    }
}

/// An opened value, wiped when dropped. It prints as nothing.
pub struct Plain(Zeroizing<Vec<u8>>);

impl Plain {
    pub fn expose(&self) -> &[u8] {
        &self.0
    }
}

impl fmt::Debug for Plain {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Plain")
    }
}

fn about_key(owner: Owner, version: i32) -> Vec<u8> {
    [
        b"vera data key\0".as_slice(),
        &owner.bytes(),
        &version.to_be_bytes(),
    ]
    .concat()
}

/// XChaCha20-Poly1305 with a random nonce before the text: 24 bytes are enough never to draw the same one twice.
fn seal(key: &[u8; 32], about: &[u8], plain: &[u8]) -> Result<Vec<u8>> {
    let mut nonce = [0; 24];
    getrandom::fill(&mut nonce).map_err(|_| Error::Random)?;
    let sealed = XChaCha20Poly1305::new(key.into())
        .encrypt(
            &XNonce::from(nonce),
            Payload {
                msg: plain,
                aad: about,
            },
        )
        .map_err(|_| Error::Damaged)?;
    Ok([nonce.as_slice(), &sealed].concat())
}

fn open(key: &[u8; 32], about: &[u8], sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    let (nonce, text) = sealed.split_first_chunk::<24>().ok_or(Error::Damaged)?;
    XChaCha20Poly1305::new(key.into())
        .decrypt(
            &XNonce::from(*nonce),
            Payload {
                msg: text,
                aad: about,
            },
        )
        .map(Zeroizing::new)
        .map_err(|_| Error::Damaged)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    const FIRST: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
    const SECOND: &str = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";

    fn person() -> Owner {
        Owner::Person(AccountId::new())
    }

    fn place(owner: Owner) -> Place {
        Place {
            owner,
            kind: Kind::Key,
            id: Uuid::new_v4(),
        }
    }

    #[test]
    fn a_value_opens_only_in_its_own_place() {
        let keys = Keyring::parse(FIRST).unwrap();
        let id = Uuid::new_v4();
        let luca = Owner::Person(AccountId(id));
        let (key, _) = keys.new_key(luca, 1).unwrap();
        let home = place(luca);
        let sealed = key.seal(home, b"la-password-di-luca").unwrap();
        assert_eq!(
            key.open(home, &sealed).unwrap().expose(),
            b"la-password-di-luca"
        );
        let elsewhere = [
            Place {
                id: Uuid::new_v4(),
                ..home
            },
            Place {
                kind: Kind::ProviderAccount,
                ..home
            },
            Place {
                owner: person(),
                ..home
            },
            // A space that happens to have the same id is still another owner.
            Place {
                owner: Owner::Space(SpaceId(id)),
                ..home
            },
        ];
        for place in elsewhere {
            assert!(
                matches!(key.open(place, &sealed), Err(Error::Damaged)),
                "{place:?}"
            );
        }
    }

    #[test]
    fn a_changed_byte_does_not_open() {
        let keys = Keyring::parse(FIRST).unwrap();
        let owner = person();
        let (key, wrapped) = keys.new_key(owner, 1).unwrap();
        let home = place(owner);
        let sealed = key.seal(home, b"la-password-di-luca").unwrap();
        for i in 0..sealed.len() {
            let mut changed = sealed.clone();
            changed[i] ^= 1;
            assert!(key.open(home, &changed).is_err(), "byte {i}");
        }
        for cut in [0, 10, 24, sealed.len() - 1] {
            assert!(key.open(home, &sealed[..cut]).is_err(), "cut at {cut}");
        }
        for i in 0..wrapped.key.len() {
            let mut changed = wrapped.clone();
            changed.key[i] ^= 1;
            assert!(keys.unwrap(owner, 1, &changed).is_err(), "byte {i}");
        }
    }

    #[test]
    fn a_data_key_opens_only_for_its_owner_and_version() {
        let keys = Keyring::parse(FIRST).unwrap();
        let owner = person();
        let (_, wrapped) = keys.new_key(owner, 1).unwrap();
        assert!(keys.unwrap(owner, 1, &wrapped).is_ok());
        assert!(keys.unwrap(person(), 1, &wrapped).is_err());
        assert!(keys.unwrap(owner, 2, &wrapped).is_err());
        // As kept, it is not the key.
        let key = keys.unwrap(owner, 1, &wrapped).unwrap();
        assert!(!wrapped.key.windows(32).any(|part| part == key.0.as_slice()));
    }

    #[test]
    fn one_master_key_takes_the_place_of_another() {
        let owner = person();
        let home = place(owner);
        let old = Keyring::parse(FIRST).unwrap();
        let (key, wrapped) = old.new_key(owner, 1).unwrap();
        let sealed = key.seal(home, b"una-password").unwrap();

        // Both open: what the old one wrapped is read, and wrapped again by the new one.
        let both = Keyring::parse(&format!("{SECOND}\n\n{FIRST}\n")).unwrap();
        assert!(both.unwrap(owner, 1, &wrapped).is_ok());
        let moved = both.rewrap(owner, 1, &wrapped).unwrap();
        assert_eq!(moved.master, both.current());
        assert_ne!(moved.master, old.current());

        let new = Keyring::parse(SECOND).unwrap();
        let key = new.unwrap(owner, 1, &moved).unwrap();
        assert_eq!(key.open(home, &sealed).unwrap().expose(), b"una-password");
        let gone = new.unwrap(owner, 1, &wrapped);
        assert!(matches!(gone, Err(Error::MasterNotOpen(id)) if id == old.current()));
        // And the old one alone knows nothing of what the new one wrapped.
        assert!(old.unwrap(owner, 1, &moved).is_err());
    }

    #[test]
    fn nothing_prints_a_key_or_a_value() {
        let keys = Keyring::parse(FIRST).unwrap();
        let owner = person();
        let (key, _) = keys.new_key(owner, 1).unwrap();
        let home = place(owner);
        let plain = key.open(home, &key.seal(home, b"segreta").unwrap());
        let token = Token::new().unwrap();
        let printed = format!("{keys:?} {key:?} {plain:?} {token:?}");
        assert_eq!(
            printed,
            format!("[{:?}] DataKey Ok(Plain) Token", keys.current())
        );
    }

    #[test]
    fn a_line_that_is_no_key_is_refused_without_being_repeated() {
        // Too short, too long, not base64.
        for line in ["c2hvcnQ=", &format!("{FIRST}{FIRST}"), "not a key at all"] {
            let error = Keyring::parse(&format!("{FIRST}\n{line}")).unwrap_err();
            assert!(matches!(error, Error::BadMaster(2)), "{error:?}");
            assert!(!format!("{error} {error:?}").contains(line));
        }
        assert!(matches!(Keyring::parse("\n \n"), Err(Error::NoMaster)));
    }
}
