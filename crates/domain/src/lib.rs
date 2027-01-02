//! The rules of the product. Nothing here reads a network, a database or a clock, so the server and the app apply the
//! same ones and every case can be tried in a test.

pub mod access;
pub mod conversation;
pub mod files;
pub mod look;
pub mod models;
pub mod person;
