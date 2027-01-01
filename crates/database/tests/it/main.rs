//! Against a real Postgres. `pnpm test` starts one; otherwise set `VERA_TEST_DATABASE` to an administrator's address.

#![allow(clippy::unwrap_used)]

mod accounts;
mod conversations;
mod fresh;
mod people;
mod vault;
mod way_back;

pub use fresh::{Fresh, alone_with_roles};
