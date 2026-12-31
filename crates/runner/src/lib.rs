//! Runs a person's agents on one computer: a laptop, a server or the cloud.
//!
//! The [`Engine`] owns one omp process for each conversation that has something to do.

mod engine;
mod journal;

pub use engine::{Config, Engine, Error, Happened, Job};
pub use vera_omp::{
    Answer, Approval, Asked, Choice, Decision, Ending, Event, Helper, HelperState, Note, Paid,
    Permission, Question, Running, Step, Turn, Usage,
};
