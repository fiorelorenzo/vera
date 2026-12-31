//! What is given once and kept only as its hash: 32 random bytes would not gain from a slow one, nobody can guess them.

use sha2::{Digest, Sha256};

pub(crate) fn new() -> String {
    let mut random = [0; 32];
    getrandom::fill(&mut random).expect("the system gives no random numbers");
    random.iter().map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) fn hash(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}
