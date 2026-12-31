//! The token a runner holds. It is shown once; the server keeps only its hash.

use crate::{Error, Result};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use std::fmt;
use zeroize::Zeroizing;

pub struct Token(Zeroizing<String>);

impl Token {
    /// 32 random bytes, behind a prefix that says what it is to whoever finds one where it should not be.
    pub fn new() -> Result<Self> {
        let mut bytes = Zeroizing::new([0; 32]);
        getrandom::fill(bytes.as_mut_slice()).map_err(|_| Error::Random)?;
        // Room for all of it from the start, so that growing leaves no copy behind.
        let mut text = Zeroizing::new(String::with_capacity(52));
        text.push_str("vera_run_");
        BASE64_URL_SAFE_NO_PAD.encode_string(bytes.as_slice(), &mut text);
        Ok(Self(text))
    }

    /// To hand it to the runner, the one time.
    pub fn expose(&self) -> &str {
        &self.0
    }

    /// What is kept of a token. A plain hash is enough for one that nobody can guess.
    pub fn hash(token: &str) -> [u8; 32] {
        Sha256::digest(token.as_bytes()).into()
    }
}

impl fmt::Debug for Token {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Token")
    }
}
