//! Against a real Postgres. `pnpm test` starts one; otherwise set `VERA_TEST_DATABASE` to an administrator's address.

#![allow(clippy::unwrap_used)]

mod accounts;
mod chat;
mod conversations;
mod entry;
mod files;
mod fresh;
mod people;
mod vault;
mod way_back;

pub use fresh::{Fresh, alone_with_roles};

use std::time::Duration;
use vera_database::{Database, Error, Thing, TokenId};
use vera_protocol::{AccountId, DeviceKind};
use vera_vault::Token;

/// A token asked with a session of its own, as a device that is signed in asks.
async fn give_token(
    db: &Database,
    who: AccountId,
    things: &[Thing],
    lasts: Duration,
) -> Result<(TokenId, Token), Error> {
    let (session, _) = db
        .open_session(who, "Portatile", DeviceKind::Desktop)
        .await?;
    let given = db.give_token(who, session, things, lasts).await?;
    Ok(given.expect("the session is there"))
}
