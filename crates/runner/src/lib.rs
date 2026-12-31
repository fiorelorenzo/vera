//! Runs a person's agents on one computer: a laptop, a server or the cloud.
//!
//! The [`Engine`] owns one omp process for each conversation that has something to do.
//!
//! # The wall
//!
//! Each process of omp runs behind a wall, with everything it starts: tools, helpers, shell commands, programs, what
//! they leave running. The rules on the arguments of the tools ([`vera_omp`]) stay in front of it, and the wall does
//! not rest on reading them right.
//!
//! - **Files.** Read: the system, the programs on the `PATH` and in the usual folders of toolchains, the folder of the
//!   job, what belongs to the conversation. Nothing else of the home: no keys, cloud logins, browsers, password
//!   managers, shell history or other projects. Written: the folder of the job, the git folder of its repository
//!   without hooks and config, the conversation's own session, caches and home, and a temporary folder of its own.
//! - **Network.** One proxy of the runner for each process, which lets through the addresses of [`Job::reach`]. Names
//!   reach the public network only: this computer and private networks are closed unless written.
//! - **Sign-ins.** No key of a model is inside: the session is given an address of the proxy and a token that opens
//!   nothing else and ends with the process.
//! - **Processes.** None outside can be signalled, traced or read.
//!
//! When a system cannot give this, [`Engine::missing`] says why, in a value an app can show, and every command of a job
//! is asked before it runs. There is no other way of running without the wall, and no silent one.
//!
//! | System | Made with | What holds | What does not |
//! |---|---|---|---|
//! | Linux | bubblewrap (user, mount, network, process, IPC namespaces) and a seccomp filter for the kernel's keyring and vsock. Needs `bubblewrap` installed and namespaces allowed to users: Ubuntu 24.04 and later want an AppArmor profile for it, put there once by an administrator | All of the above. The job has a network of its own, so servers it starts are its own on any port. A port of this computer in [`Job::reach`] that something listens on when the process starts is at the same address inside; `localhost:*` is reached through the proxy only | A socket of a program outside that sits in a folder the job may read can be talked to. Addresses that are not HTTP or `CONNECT` cannot be reached, but for ports of this computer. A job may make namespaces of its own inside, which leaves the kernel more to defend |
//! | macOS | a Seatbelt profile given to `sandbox-exec`, which Apple calls deprecated and ships, and which Codex, Claude Code and Bazel use; Chrome uses the same sandbox | All of the above, without administrator rights and with nothing to install | A server a job starts is reached only on a port written in [`Job::reach`] (`localhost:3000`), or on any with `localhost:*`, which opens every server of this computer. "localhost" means every address of the computer to the system, so such a port is also open to the job's network. The names, sizes and dates of files outside can be asked for, not their content. Programs that write in `/tmp` itself are refused: `$TMPDIR` is the job's |
//! | Windows | nothing yet | Nothing: [`Missing::System`], every command is asked | What it would take: an AppContainer (or Microsoft's MXC process container, whose build sends telemetry) with access granted to the folders above, no network capability but a loopback exemption for the proxy (which wants an administrator once), and a job object for the processes. Not built, because it cannot be tried here |
//!
//! What it cost on 31 December 2026, the same job walled and not: on a Mac a session starts in 0.30 s against 0.18 s,
//! and 5,000 small files written, read three times and removed take no longer inside (0.7 s against 1.0 s). On Linux
//! neither differs by more than one run from the next (a start between 1.1 and 1.5 s on a busy server either way).
//!
//! On every system, an allowed address is trusted whole: what else it serves is reached too, another name behind the
//! same address of a `CONNECT` included. Git's folder of a submodule, or of a repository the job makes itself, keeps no
//! part of it closed. Keys written in the settings of a job ([`Job::settings`]) are inside: only those of the models
//! are kept out.
//!
//! Why these two and not the others. Landlock needs nothing installed, and on the kernels of today cannot hide the
//! sockets of docker or an ssh agent, holds TCP by port and not by address, leaves UDP open and, before 6.12, signals
//! too. Microsoft's MXC is a layer over bubblewrap and Seatbelt.

mod engine;
mod journal;
mod wall;

pub use engine::{Config, Engine, Error, Happened, Job};
pub use vera_omp::{
    Answer, Approval, Asked, Choice, Decision, Ending, Event, Helper, HelperState, Note, Paid,
    Permission, Question, Running, Step, Turn, Usage,
};
#[cfg(target_os = "linux")]
pub use wall::inside;
pub use wall::{Missing, Walls};
