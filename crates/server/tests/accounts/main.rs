//! Sign-in, invitations and devices: real server processes on a real database, a real Chrome with authenticators of
//! its own, and stand-ins for the mail server and the outside provider. Chrome is found where it is installed, or
//! where CHROME_BIN says.

// The helpers of the live tests are here in part only, and a helper fails the test like the test itself.
#![allow(clippy::unwrap_used, dead_code)]

mod app;
mod back;
mod browser;
mod devices;
mod invitations;
mod line;
mod outside;
#[cfg(unix)]
mod owner;
mod pictures;
mod provider;
mod smtp;
mod tabs;
mod ways;
mod world;

#[path = "../live/kit.rs"]
mod kit;

#[path = "../../../database/tests/it/fresh.rs"]
mod fresh;
