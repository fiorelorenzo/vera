//! Runs a person's agents on one computer: a laptop, a server or the cloud.
//!
//! The [`Engine`] owns one omp process for each conversation that has something to do, and [`link`] runs it for a
//! server.

mod engine;
mod journal;
pub mod link;

pub use engine::{Config, Engine, Error, Happened, Job};
pub use vera_omp::{
    Answer, Approval, Asked, Choice, Decision, Ending, Event, Helper, HelperState, Note, Notice,
    Paid, Permission, Question, Running, Step, Turn, Usage,
};
