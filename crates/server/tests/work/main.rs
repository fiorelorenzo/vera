//! The whole path of an agent's work: real server processes on a real Postgres, the real runner, the real omp with a
//! scripted model, and the cores of two devices.
//!
//! `VERA_OMP` names the omp of the pinned version: without it these tests do nothing, except in `ci`, where they fail.
//! They run the `vera-runner` built beside `vera-server`: `cargo test --workspace` builds both.

#![allow(clippy::unwrap_used, dead_code)]

#[path = "../live/kit.rs"]
mod kit;

#[path = "../../../database/tests/it/fresh.rs"]
mod fresh;

#[path = "../../../runner/tests/omp/model.rs"]
mod model;

mod changes;
mod ends;
mod faults;
mod files;
mod flow;
mod join;
#[cfg(unix)]
mod killed;
mod line;
mod proposed;
mod refused;
mod rules;
#[cfg(unix)]
mod service;
mod stage;
mod stolen;
