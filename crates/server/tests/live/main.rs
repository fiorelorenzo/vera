//! Server processes on one real database, and devices that reach them through real WebSockets.

#![allow(clippy::unwrap_used)]

mod agents;
mod chat;
mod delivery;
mod kit;
mod limits;
mod rules;
mod server;

#[path = "../../../database/tests/it/fresh.rs"]
mod fresh;
