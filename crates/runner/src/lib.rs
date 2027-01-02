//! Runs a person's agents on one computer: a laptop, a server or the cloud.
//!
//! The [`Engine`] owns one omp process for each conversation that has something to do, and [`link`] runs it for a
//! server.
//!
//! # The wall
//!
//! Each process of omp runs behind a wall, with everything it starts: tools, helpers, shell commands, programs, what
//! they leave running. The rules on the arguments of the tools ([`vera_omp`]) stay in front of it, and the wall does
//! not rest on reading them right.
//!
//! - **Files.** Read: the system's programs and libraries, the programs on the `PATH` and in the usual folders of
//!   toolchains, the folder of the job, the folders its person chose to let it read ([`Walls::System`]), what belongs to
//!   the conversation. Nothing else of the home. Written: the folder of the job, the conversation's own session, caches
//!   and home, and a temporary folder of its own.
//! - **Network.** One proxy of the runner for each process, which lets through what [`Job::reach`] says: by default
//!   [`INTERNET`], the whole internet, unasked; or a list of addresses. Never unasked: this computer, the address the
//!   server sees it at included, the networks it is on or reaches through another interface than the internet, private,
//!   link local, unique local, shared (an overlay as Tailscale too), multicast and cloud metadata addresses, names that
//!   answer with any of them, and the ports of mail (25, 465, 587). With the internet open these are asked of the person
//!   ([`Event::Outside`], tool `network`); with a list they are refused. A yes opens what was shown, at the addresses
//!   shown, while the process lives and the computer stays on the same networks, and where others write in the
//!   conversation only for the turn. An ask is taken back when the last connection waiting for it goes, and when the
//!   turn ends. Only what waits is limited (8 destinations, 16 connections), with 32 asks a turn and 3 for one destination, and a refusal for that is said. What
//!   a yes opened is closed when the yes ends.
//!   Every other port is open, ssh and databases among them: work reaches them, and closing them would not keep a job
//!   from sending, which any port can. Only what goes through the proxy gets out: a program that asks none (`ssh`,
//!   `psql`) is told to with a proxy command, or reaches nothing.
//!   [`Event::Connected`] says where the job connected or tried to, port and bytes each way, never what, after each turn
//!   and every half minute; every name asked for is in it before it is looked up, since a name alone carries what is
//!   written in it to whoever answers for it. A process tries at most 1000 places: what is over is not looked up. Model
//!   services are not in it. The lists of providers omp asks for at start
//!   are switched off for those the job does not use, and its catalogue of models is refused.
//! - **Vera's own.** Never, in any mode and with any yes, and with no ask: Vera itself on this computer. That is the port of the server
//!   the runner is joined to, when its name leads here, and the ports in `VERA_SERVICE_PORTS`, where the install says its
//!   services listen (server, account service, database). Every address of this computer counts, and on macOS the
//!   profile denies those ports for direct connections and for listening, also with `localhost:*`. Not held: a server
//!   here behind another program that forwards to it (the forwarder's own port is closed only if it is the one the runner
//!   was given), services no install told of, and a computer with no wall, where each command is asked.
//! - **What the open internet gives up.** An agent that reads a page with hidden orders can send out whatever it can
//!   read: the folder it works in, its conversation, and on a copy the whole history of the repository, over connections
//!   or inside names. What still holds: the keys of the model accounts are not in its reach, nor are other folders, this
//!   computer or its network, and where it went is on record.
//! - **What is not held near.** Behind a router the computer learns its public address from the server, asked over each
//!   family of addresses: of a family the server is not reached over (a server with one family only), it is not known,
//!   nor of either with a server on the same private network, or one behind a proxy and not told so (`behind_proxy`). A port of this
//!   computer written as `localhost` is refused without asking, as programs connect to it directly: it is written in
//!   [`Job::reach`]. What a command left behind sends in the last half minute is not on record when the runner is stopped.
//! - **Certificates.** On macOS the system cannot be asked about one from inside: what answers (`trustd`, and
//!   `TrustEvaluationAgent` which asks it) fetches the addresses a certificate names, outside any sandbox. The runner
//!   writes the public roots the system comes with, and those of `/etc/ssl` and of Homebrew, in a file a job reads, tells curl, git,
//!   cargo and Python where it is, unless the person told them of another, and Apple's Python, which reads no variable,
//!   by a `sitecustomize` of its own. No keychain is read. Not held: a root an administrator added to the computer is
//!   not in the file; a root the system trusts only partly is trusted whole; Go programs (`gh`) ask the system and
//!   fail. A curl built with SSH, as Homebrew's, opens `~/.ssh/known_hosts` before any transfer and ends with error 100
//!   when it cannot: it is shown an empty one of the runner's through `CURL_HOME`, never the person's.
//! - **Sign-ins.** No key of a model is inside: the session is given an address of the proxy and a token that ends with
//!   the process and asks a model, nothing else of the service. The key goes where a provider takes it, a header or
//!   `key=`, and is taken out of what comes back.
//! - **Processes.** None outside can be signalled, traced or read.
//! - **git.** A job on a repository works on a copy of its own, made from its last commit (what the person had not
//!   committed is not in it): its objects are borrowed from the repository and only read, and its git folder is the
//!   job's. No git runs on the copy outside the wall. Its commits come back as a bundle made inside, checked, into one
//!   branch ([`Job::branch`]), moved only from where the job left it. A job in place ([`Job::in_place`], or a folder
//!   that is no repository) writes nothing of git: see below. Either way [`Returned::run_later`] lists what the job
//!   changed that the person, their editor or their tools may run later (`.envrc`, editor tasks, package scripts,
//!   hooks, what the person's git takes from the folder), for the app to show before the work is accepted.
//! - A job is given the name and the email of the person's global git settings, and nothing else of them.
//!
//! The tools of omp that read and write by themselves are inside the same wall. A `write` or `edit` of a file outside
//! the folder is asked of the person also where writes are not ([`Event::Outside`], answered as a permission is).
//!
//! When a system cannot give this, [`Engine::missing`] says why, in a value an app can show. Then every command and every
//! write of a job is asked first, and so is each path outside the folder and each web address a tool of omp would reach
//! (a helper, whom nobody answers, is refused); a repository is then worked in place. There is no other way of running
//! without the wall, and no silent one. What the runner itself was started with and holds open is not read by another
//! program of the user (on Linux it is not dumpable; macOS shows the environment of a process to its user, so no secret
//! is to be given to the runner that way).
//!
//! | System | Made with | What holds | What does not |
//! |---|---|---|---|
//! | Linux | bubblewrap (user, mount, network, process, IPC namespaces) and seccomp filters for the kernel's keyring, vsock, `io_uring` and the x32 calls. Needs `bubblewrap` installed where only an administrator writes, and namespaces allowed to users: Ubuntu 24.04 and later want an AppArmor profile for it, put there once by an administrator | All of the above. The job has a network of its own, so servers it starts are its own on any port. A port of this computer in [`Job::reach`] that something listens on is at the same address inside (below 1024, through the proxy only). At most 4096 processes, and half the computer's memory where the user's systemd runs | A socket of a program outside in a folder the job reads can be talked to. A job may make namespaces of its own inside, which leaves the kernel more to defend. No memory limit without systemd. No limit on disk |
//! | macOS | a Seatbelt profile given to `sandbox-exec`, which Apple calls deprecated and ships, and which Codex, Claude Code and Bazel use; Chrome uses the same sandbox | All of the above, without administrator rights and with nothing to install | A server a job starts is reached only on a port written in [`Job::reach`] (`localhost:3000`), or on any with `localhost:*`, which opens every server of this computer. "localhost" means every address of the computer to the system, so such a port is also open to the job's network. A process that detaches itself outlives the session, walled as before. No limit on memory, processes or disk. POSIX semaphores and `/psm_` shared memory are shared with the person's programs. Names, sizes and dates of files outside can be asked for. Programs that write in `/tmp` itself are refused: `$TMPDIR` is the job's |
//! | Windows | nothing yet | Nothing: [`Missing::System`] | What it would take: an AppContainer (or Microsoft's MXC process container, whose build sends telemetry) with access granted to the folders above, no network capability but a loopback exemption for the proxy (which wants an administrator once), and a job object for the processes. Not built, because it cannot be tried here |
//!
//! **A folder worked in as it is** ([`Missing::NewGitFolders`], on both systems). The git folders and files that are
//! there, and what the person's git settings include or run from inside the folder, cannot be written. A folder with no
//! `.git` at its root is shown an empty repository there, so that git stops at it (also for one inside a larger
//! repository, whose history neither the job nor the person sees from it meanwhile). What appears anyway, a `.git` or
//! a folder git would take for a repository, is moved out of git's sight after each command and write, its `HEAD`
//! renamed, and listed in [`Returned::run_later`]; when the runner cannot move or look at something, the job stops and
//! the person is told where ([`Event::Unchecked`]); a folder too deep to look through is said before the job does
//! anything. What was there is written down in the conversation, so it is compared also when omp or the
//! runner died. What this does not hold:
//! - A repository a job makes is usable until its command ends, and a command left running can make one that stays
//!   until the next step.
//! - A `.git` or a bare repository the person makes or clones there while the job's process lives, its idle minutes
//!   included, is taken for the job's: renamed, with its `HEAD`, and listed. After the runner was stopped, only what
//!   was made before the job was last known alive is renamed; what is newer, a process a Mac job left running
//!   included, is listed and left as it is.
//! - On Linux a `.git` file, or an included config, replaced from outside while the job runs can be written by it until
//!   its next process: a changed included file is listed.
//! - A hook or program the person's git settings name that is not there yet is listed when the job makes it, not
//!   refused. Settings that reach the folder in other ways (an environment variable, a setting of a tool) are not read.
//! - What a symlinked folder of an editor leads to is not listed, only the link.
//! - A project the person moves in while the runner is stopped keeps the older time of its `.git`, so it is renamed.
//! - A runner that stops in the middle of a look leaves renames that are never listed: their names end in
//!   `-made-by-job`.
//! - A job in a folder below a linked worktree does not read the settings of that repository.
//! - A job that cannot start after taking over an empty repository left behind leaves it until the runner restarts.
//!
//! Without a wall (Windows too) the open internet changes nothing: each command, write and web address is still asked,
//! since nothing there would keep a connection from this computer's network.
//!
//! On every system, an allowed address is trusted whole: what else it serves is reached too, another name behind the
//! same address of a `CONNECT` included. Keys written in the settings of a job ([`Job::settings`]) are inside: only
//! those of the models are kept out. A job on a copy can read every object of the repository, stashes and other
//! branches too. Files a job writes under `node_modules` are not in [`Returned::run_later`].
//!
//! What it cost on 1 January 2027, the same job walled and not, in a folder worked in place: on a Mac a session starts in
//! about 0.31 s against 0.21 s (0.55 against 0.42 with other builds running), and 5,000 small files written, read three
//! times and removed, and 200 short programs, take no longer inside. On Linux, measured under heavy load, one run differs
//! from the next by more than the wall does.
//!
//! Why these two and not the others. Landlock needs nothing installed, and on the kernels of today cannot hide the
//! sockets of docker or an ssh agent, holds TCP by port and not by address, leaves UDP open and, before 6.12, signals
//! too. Microsoft's MXC is a layer over bubblewrap and Seatbelt.

pub mod computer;
mod engine;
mod files;
mod journal;
pub mod link;
pub use link::consent;
mod models;
pub mod permission;
mod review;
mod wall;

pub use engine::{Config, Engine, Error, Happened, Job, Kept};
pub use models::listing as model_listing;
pub use vera_omp::{
    Answer, Approval, Asked, Choice, Decision, Ending, Event, Facts, Grounds, Handed, Handing,
    Helper, HelperState, Judged, Later, Note, Notice, Outside, Paid, Permission, Question,
    Returned, Running, Step, Traffic, Turn, Unchecked, Usage, Why,
};
pub use vera_protocol::{Mode, Permissions, runner::Chains};
#[cfg(target_os = "linux")]
pub use wall::inside;
pub use wall::{INTERNET, Missing, Walls, clear_temporary};
