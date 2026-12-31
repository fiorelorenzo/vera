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
//! - **Files.** Read: the system's programs and libraries, the programs on the `PATH` and in the usual folders of
//!   toolchains, the folder of the job, what belongs to the conversation. Nothing else of the home. Written: the folder
//!   of the job, the conversation's own session, caches and home, and a temporary folder of its own.
//! - **Network.** One proxy of the runner for each process, which lets through the addresses of [`Job::reach`]. Names
//!   reach the public network only: this computer, its public address included, and private networks are closed unless
//!   written.
//! - **Sign-ins.** No key of a model is inside: the session is given an address of the proxy and a token that ends with
//!   the process and asks a model, nothing else of the service. The key goes where a provider takes it, a header or
//!   `key=`, and is taken out of what comes back.
//! - **Processes.** None outside can be signalled, traced or read.
//! - **git.** A job on a repository works on a copy of its own, made from its last commit (what the person had not
//!   committed is not in it): its objects are borrowed from the repository and only read, and its git folder is the
//!   job's. No git runs on the copy outside the wall. Its commits come back as a bundle made inside, checked, into one
//!   branch ([`Job::branch`]), moved only from where the job left it. A job in place ([`Job::in_place`], or a folder
//!   that is no repository) writes nothing of git. Either way [`Returned::run_later`] lists the files the job changed
//!   that the person, their editor or their tools may run later (`.envrc`, editor tasks, package scripts, hooks of
//!   husky), for the app to show before the work is accepted.
//! - A job is given the name and the email of the person's global git settings, and nothing else of them.
//!
//! When a system cannot give this, [`Engine::missing`] says why, in a value an app can show, and every command and every
//! write of a job is asked first; a repository is then worked in place. There is no other way of running without the
//! wall, and no silent one.
//!
//! | System | Made with | What holds | What does not |
//! |---|---|---|---|
//! | Linux | bubblewrap (user, mount, network, process, IPC namespaces) and seccomp filters for the kernel's keyring, vsock, `io_uring` and the x32 calls. Needs `bubblewrap` installed where only an administrator writes, and namespaces allowed to users: Ubuntu 24.04 and later want an AppArmor profile for it, put there once by an administrator | All of the above. The job has a network of its own, so servers it starts are its own on any port. A port of this computer in [`Job::reach`] that something listens on is at the same address inside (below 1024, through the proxy only). At most 4096 processes, and half the computer's memory where the user's systemd runs | **A job in place** ([`Missing::NewGitFolders`]): a new `.git` below the root of the folder can be made, and is moved aside after each command and write and listed in [`Returned::run_later`] with when it was made, not refused; a command left running can make one that stays until the next step. A `.git` file, or a git config the folder includes, replaced from outside while the job runs can be written by it until its next process: a changed included file is in [`Returned::run_later`]. A socket of a program outside in a folder the job reads can be talked to. A job may make namespaces of its own inside, which leaves the kernel more to defend. No memory limit without systemd. No limit on disk |
//! | macOS | a Seatbelt profile given to `sandbox-exec`, which Apple calls deprecated and ships, and which Codex, Claude Code and Bazel use; Chrome uses the same sandbox | All of the above, without administrator rights and with nothing to install | A server a job starts is reached only on a port written in [`Job::reach`] (`localhost:3000`), or on any with `localhost:*`, which opens every server of this computer. "localhost" means every address of the computer to the system, so such a port is also open to the job's network. **Certificates are not checked by the system's service**, which fetches addresses outside the sandbox: Go programs (`gh`) fail on TLS; curl, git, cargo, node, python and npm work. A process that detaches itself outlives the session, walled as before. No limit on memory, processes or disk. POSIX semaphores and `/psm_` shared memory are shared with the person's programs. Names, sizes and dates of files outside can be asked for. Programs that write in `/tmp` itself are refused: `$TMPDIR` is the job's |
//! | Windows | nothing yet | Nothing: [`Missing::System`] | What it would take: an AppContainer (or Microsoft's MXC process container, whose build sends telemetry) with access granted to the folders above, no network capability but a loopback exemption for the proxy (which wants an administrator once), and a job object for the processes. Not built, because it cannot be tried here |
//!
//! On every system, an allowed address is trusted whole: what else it serves is reached too, another name behind the
//! same address of a `CONNECT` included. Keys written in the settings of a job ([`Job::settings`]) are inside: only
//! those of the models are kept out. Files a job writes in `node_modules` and the like are not in
//! [`Returned::run_later`], and in place a repository without the name `.git` that the job makes is listed there, not
//! refused.
//!
//! What it cost on 1 January 2027, the same job walled and not, on a Mac busy with other work: a session starts in about
//! 0.55 s against 0.42 s, 5,000 small files written, read three times and removed take 2.2 s against 1.5 to 1.9 s, and
//! 200 short programs 1.1 s against 0.3 s. On Linux, measured under heavy load, one run differs from the next by more
//! than the wall does.
//!
//! Why these two and not the others. Landlock needs nothing installed, and on the kernels of today cannot hide the
//! sockets of docker or an ssh agent, holds TCP by port and not by address, leaves UDP open and, before 6.12, signals
//! too. Microsoft's MXC is a layer over bubblewrap and Seatbelt.

mod engine;
mod journal;
mod wall;

pub use engine::{Config, Engine, Error, Happened, Job};
pub use vera_omp::{
    Answer, Approval, Asked, Choice, Decision, Ending, Event, Helper, HelperState, Later, Note,
    Paid, Permission, Question, Returned, Running, Step, Turn, Usage,
};
#[cfg(target_os = "linux")]
pub use wall::inside;
pub use wall::{Missing, Walls};
