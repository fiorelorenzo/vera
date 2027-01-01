//! Against a real Postgres. `pnpm test` starts one; otherwise set `VERA_TEST_DATABASE` to an administrator's address.

#![allow(clippy::unwrap_used)]

mod accounts;
mod chat;
mod conversations;
mod fresh;
mod people;
mod vault;

pub use fresh::{Fresh, alone_with_roles};
