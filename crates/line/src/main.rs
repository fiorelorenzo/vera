//! `vera-line`: a device of Vera on the command line, for whoever develops Vera and sees no screen, such as a coding
//! agent working over SSH. It is not given to people. It stands on `vera-device` as the app does, and asks the server
//! nothing that the app cannot.

mod home;
mod live;
mod talk;

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::{ExitCode, Stdio};
use std::sync::Arc;
use std::time::Duration;

use clap::{Parser, Subcommand, ValueEnum};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::time::{Instant, timeout};
use uuid::Uuid;
use vera_device::{Access, AccessNote, Connection, Failure, Gate, Owner};
use vera_domain::conversation::{Did, State, Work};
use vera_protocol::{
    ActionId, Ask, Asked, Computer, ComputerId, ConversationId, Decision, FromDevice, JobFolder,
    MessageId, Mode, Permissions, Query, Reach, Refusal, Reply, RequestId, SpaceKind,
};

use crate::home::{Home, Settings};
use crate::live::{Live, NO_LINE, gate, gate_by, not_in};
use crate::talk::{Cut, Standing, line, open_requests, standing, timeline};

/// Why a command did not end well, and the code it exits with.
#[derive(Debug)]
pub struct Stop {
    code: u8,
    why: String,
}

const DONE: u8 = 0;
const FAILED: u8 = 1;
// 2 is clap's, for a command that is not understood.
const WAITS: u8 = 3;
const NO_LINE_CODE: u8 = 4;
const SIGNED_OUT: u8 = 5;

impl Stop {
    fn new(code: u8, why: impl Into<String>) -> Self {
        Self {
            code,
            why: why.into(),
        }
    }
    pub fn failed(why: impl Into<String>) -> Self {
        Self::new(FAILED, why)
    }
    pub fn no_line(why: impl Into<String>) -> Self {
        Self::new(NO_LINE_CODE, why)
    }
    pub fn signed_out(why: impl Into<String>) -> Self {
        Self::new(SIGNED_OUT, why)
    }
}

impl From<std::io::Error> for Stop {
    fn from(error: std::io::Error) -> Self {
        Self::failed(error.to_string())
    }
}

impl From<serde_json::Error> for Stop {
    fn from(error: serde_json::Error) -> Self {
        Self::failed(error.to_string())
    }
}

impl From<vera_device::Error> for Stop {
    fn from(error: vera_device::Error) -> Self {
        Self::failed(error.to_string())
    }
}

impl From<Failure> for Stop {
    fn from(failure: Failure) -> Self {
        match failure {
            Failure::Offline => Self::no_line(failure.to_string()),
            Failure::SignedOut => Self::signed_out(failure.to_string()),
            failure => Self::failed(failure.to_string()),
        }
    }
}

#[derive(Parser)]
#[command(
    name = "vera-line",
    version,
    about = "A device of Vera on the command line, for development",
    after_help = "Exit: 0 ended, 1 failed, 2 wrong command, 3 waits for an answer, 4 no line, 5 signed out."
)]
struct Cli {
    /// Answer with JSON.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    does: Does,
}

#[derive(Clone, Copy, ValueEnum)]
enum ModeArg {
    Auto,
    Yolo,
    Ask,
}

impl From<ModeArg> for Mode {
    fn from(mode: ModeArg) -> Self {
        match mode {
            ModeArg::Auto => Self::Auto,
            ModeArg::Yolo => Self::Yolo,
            ModeArg::Ask => Self::Ask,
        }
    }
}

#[derive(Clone, Copy, ValueEnum)]
enum Verdict {
    Allow,
    Deny,
    /// Leaves a question without an answer.
    Dismiss,
}

#[derive(Subcommand)]
enum Does {
    /// Signs in as one more device of the person: by the door of an install on this machine, or through the browser
    /// to a server.
    SignIn {
        #[arg(required_unless_present = "install")]
        server: Option<String>,
        /// Vera is installed on this machine, with its data in this folder, or in the usual one.
        #[arg(long, conflicts_with_all = ["server", "link"], num_args = 0..=1)]
        install: Option<Option<PathBuf>>,
        /// How the person's devices list this one.
        #[arg(long)]
        name: Option<String>,
        /// Put before the title of every conversation started here.
        #[arg(long)]
        mark: Option<String>,
        /// The `com.letsrebase.vera://signin?code=...` link the sign-in page ends on.
        #[arg(long)]
        link: Option<String>,
    },
    /// Signs this device out and erases its copy.
    SignOut,
    /// The agents, and the computers with the folders they share.
    Agents,
    /// The conversations, with what waits for an answer.
    List,
    /// Starts a conversation with an agent.
    New {
        agent: String,
        title: String,
        /// A folder a computer shares to work in.
        #[arg(long)]
        folder: Option<String>,
        /// The computer of the folder, when several share one of that path.
        #[arg(long, requires = "folder")]
        computer: Option<String>,
        #[arg(long)]
        mode: Option<ModeArg>,
    },
    /// Writes a message. To an agent at work it corrects the work at once.
    Say {
        conversation: Uuid,
        text: String,
        /// It waits until the work in hand is done.
        #[arg(long)]
        after: bool,
    },
    /// The chat with an agent, which is started when there is none yet. Prints its id.
    Chat { agent: String },
    /// Reads a conversation: its last turn, unless told otherwise.
    Read {
        conversation: Uuid,
        #[arg(long, conflicts_with = "since")]
        whole: bool,
        /// What came after the thing with this number.
        #[arg(long)]
        since: Option<i64>,
    },
    /// Tells what happens, a line for each thing, until the turn ends or something waits for an answer.
    Follow {
        conversation: Uuid,
        /// From after the thing with this number, instead of the start of the last turn.
        #[arg(long)]
        since: Option<i64>,
    },
    /// Shows a permission or a question whole, and answers it when told how.
    Answer {
        conversation: Uuid,
        request: Uuid,
        /// `allow` or `deny` a permission, `dismiss` a question.
        verdict: Option<Verdict>,
        /// An option of a question, as `label`, or `question=label` when it asks several.
        #[arg(long, conflicts_with = "verdict")]
        choose: Vec<String>,
        /// An answer in words of your own, as `words` or `question=words`.
        #[arg(long, conflicts_with = "verdict")]
        write: Vec<String>,
    },
    /// Stops the agent's work.
    Stop { conversation: Uuid },
    /// Changes the mode of a conversation.
    Mode { conversation: Uuid, mode: ModeArg },
    /// What new conversations take, and the mark of the ones started here.
    Settings {
        #[arg(long)]
        mark: Option<String>,
        #[arg(long)]
        mode: Option<ModeArg>,
    },
}

/// A line of output. Whoever stopped reading, as `head` does, is not an error to report.
fn put(line: impl std::fmt::Display) {
    let mut out = std::io::stdout().lock();
    if writeln!(out, "{line}").and_then(|()| out.flush()).is_err() {
        std::process::exit(i32::from(FAILED));
    }
}

struct Out {
    json: bool,
}

impl Out {
    fn say(&self, json: &Value, text: impl std::fmt::Display) {
        match self.json {
            true => put(json),
            false => put(text),
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_max_level(tracing_subscriber::filter::LevelFilter::ERROR)
        .init();
    let cli = Cli::parse();
    let out = Out { json: cli.json };
    match run(cli.does, &out).await {
        Ok(code) => ExitCode::from(code),
        Err(stop) => {
            match out.json {
                true => put(json!({ "error": stop.why, "exit": stop.code })),
                false => eprintln!("vera-line: {}", stop.why),
            }
            ExitCode::from(stop.code)
        }
    }
}

async fn run(does: Does, out: &Out) -> Result<u8, Stop> {
    let home = Home::open()?;
    match does {
        Does::SignIn {
            server,
            install,
            name,
            mark,
            link,
        } => match server {
            Some(server) => sign_in(&home, out, server, name, mark, link).await,
            None => sign_in_here(&home, out, install.flatten(), name, mark).await,
        },
        Does::SignOut => sign_out(&home, out).await,
        Does::Agents => agents(&home, out).await,
        Does::List => list(&home, out).await,
        Does::New {
            agent,
            title,
            folder,
            computer,
            mode,
        } => {
            let folder = folder.map(|folder| (folder, computer));
            new(&home, out, &agent, title, folder, mode.map(Mode::from)).await
        }
        Does::Say {
            conversation,
            text,
            after,
        } => say(&home, out, ConversationId(conversation), text, after).await,
        Does::Chat { agent } => chat(&home, out, &agent).await,
        Does::Read {
            conversation,
            whole,
            since,
        } => read(&home, out, ConversationId(conversation), whole, since).await,
        Does::Follow {
            conversation,
            since,
        } => follow(&home, out, ConversationId(conversation), since).await,
        Does::Answer {
            conversation,
            request,
            verdict,
            choose,
            write,
        } => {
            let given = Given {
                verdict,
                choose,
                write,
            };
            let (conversation, request) = (ConversationId(conversation), RequestId(request));
            answer(&home, out, conversation, request, given).await
        }
        Does::Stop { conversation } => stop(&home, out, ConversationId(conversation)).await,
        Does::Mode { conversation, mode } => {
            let mut live = open_talk(&home, ConversationId(conversation)).await?;
            set_mode(&mut live, ConversationId(conversation), mode.into()).await?;
            out.say(
                &json!({ "conversation": conversation, "mode": Mode::from(mode) }),
                "mode changed",
            );
            Ok(DONE)
        }
        Does::Settings { mark, mode } => settings(&home, out, mark, mode.map(Mode::from)).await,
    }
}

/// Opens the system's browser at `address`, or the program `VERA_BROWSER` names, as a development build of the app.
/// Over SSH it may open nothing, and the address is printed in any case.
fn browse(address: &str) {
    let mut command = match std::env::var_os("VERA_BROWSER") {
        Some(program) => std::process::Command::new(program),
        None if cfg!(target_os = "macos") => std::process::Command::new("open"),
        None if cfg!(windows) => {
            let mut command = std::process::Command::new("rundll32");
            command.arg("url.dll,FileProtocolHandler");
            command
        }
        None => std::process::Command::new("xdg-open"),
    };
    let silent = command
        .arg(address)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // Nothing depends on it.
    let _ = silent.spawn();
}

fn remove(folder: &std::path::Path) -> Result<(), Stop> {
    match std::fs::remove_dir_all(folder) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// Takes the turn to sign in and keeps what the command was told, when nobody is signed in here yet.
async fn to_sign_in(
    home: &Home,
    server: &str,
    name: Option<String>,
    mark: Option<String>,
) -> Result<(File, Settings), Stop> {
    let turn = home.turn().await?;
    let before = gate(home, false).await?;
    if *before.access().borrow() == Access::SignedIn {
        return Err(Stop::failed(
            "signed in already: `vera-line sign-out` first",
        ));
    }
    drop(before);
    let mut settings = home.settings()?;
    settings.server = Some(server.into());
    if let Some(name) = name {
        settings.name = name;
    }
    if let Some(mark) = mark {
        settings.mark = mark;
    }
    home.keep(&settings)?;
    Ok((turn, settings))
}

/// Once there is a session: the copy is caught up, and the command says as whom.
async fn signed_in(
    home: &Home,
    out: &Out,
    gate: Arc<Gate>,
    turn: File,
    settings: &Settings,
) -> Result<u8, Stop> {
    // A copy of an earlier session has nothing to say to this one.
    remove(&home.copy(true))?;
    let mut live = Live::over(gate.clone(), turn).await?;
    live.settle().await?;
    let account = gate.account().await?;
    out.say(
        &json!({
            "signed_in": account.name,
            "email": account.email,
            "name": settings.name,
            "server": settings.server,
        }),
        format!("signed in as {}, listed as {}", account.name, settings.name),
    );
    Ok(DONE)
}

/// Gets in by the door an install opens to whoever runs as its person, into the account they made.
async fn sign_in_here(
    home: &Home,
    out: &Out,
    folder: Option<PathBuf>,
    name: Option<String>,
    mark: Option<String>,
) -> Result<u8, Stop> {
    #[derive(Deserialize)]
    struct Install {
        port: u16,
    }
    let folder = folder
        .or_else(home::install)
        .ok_or_else(|| Stop::failed("say where Vera is installed: --install <folder>"))?;
    let file = folder.join("install.json");
    let install: Install = std::fs::read(&file)
        .map_err(Stop::from)
        .and_then(|bytes| Ok(serde_json::from_slice(&bytes)?))
        .map_err(|stop| {
            Stop::failed(format!(
                "no install of Vera here: {}: {}",
                file.display(),
                stop.why
            ))
        })?;
    let server = format!("http://localhost:{}", install.port);
    let (turn, settings) = to_sign_in(home, &server, name, mark).await?;
    let gate = gate_by(home, false, Some(folder.join("owner/sock"))).await?;
    match gate.owner(String::new).await {
        Owner::Known { .. } => gate.enter_as_owner(None, "en").await?,
        Owner::New { .. } => {
            return Err(Stop::failed(
                "nobody has an account there yet: its person opens Vera first",
            ));
        }
        Owner::Starting => {
            return Err(Stop::no_line(
                "the server of that install does not answer at its door: is Vera running?",
            ));
        }
        Owner::Absent => {
            return Err(Stop::failed("this system has no such door"));
        }
    }
    signed_in(home, out, gate, turn, &settings).await
}

async fn sign_in(
    home: &Home,
    out: &Out,
    server: String,
    name: Option<String>,
    mark: Option<String>,
    link: Option<String>,
) -> Result<u8, Stop> {
    let server = server.trim_end_matches('/').to_owned();
    let (turn, settings) = to_sign_in(home, &server, name, mark).await?;
    let gate = gate(home, false).await?;
    let Some(link) = link else {
        let address = gate.sign_in("en", "light").await?;
        browse(&address);
        let next = format!("vera-line sign-in {server} --link '<link>'");
        out.say(
            &json!({ "open": address, "then": next }),
            format!(
                "Open this address and sign in:\n{address}\n\n\
                 Then copy the address of the button that opens Vera, and within five minutes run:\n{next}"
            ),
        );
        return Ok(DONE);
    };
    entered(&gate, &link).await?;
    signed_in(home, out, gate, turn, &settings).await
}

/// Turns the link of a sign-in into a session.
async fn entered(gate: &Arc<Gate>, link: &str) -> Result<(), Stop> {
    let mut access = gate.access();
    if !matches!(*access.borrow_and_update(), Access::Waiting { .. }) {
        return Err(Stop::failed(
            "no sign-in was asked for, or too long ago: run `sign-in` without --link first",
        ));
    }
    gate.link(link).await;
    let now = *access.borrow();
    match now {
        Access::SignedIn => Ok(()),
        Access::Waiting { note } => Err(match note {
            None => Stop::failed("that is not the link of a sign-in"),
            Some(AccessNote::Offline) => Stop::no_line("the server cannot be reached"),
            Some(AccessNote::Expired) => Stop::failed(
                "that link is used, over, or of another sign-in: run `sign-in` without --link again",
            ),
            Some(note) => Stop::failed(format!("the sign-in did not finish: {note:?}")),
        }),
        other => Err(not_in(other)),
    }
}

async fn sign_out(home: &Home, out: &Out) -> Result<u8, Stop> {
    let _turn = home.turn().await?;
    let gate = gate(home, false).await?;
    let access = *gate.access().borrow();
    match access {
        Access::SignedIn => gate.sign_out().await,
        Access::Waiting { .. } => gate.cancel().await,
        access => return Err(not_in(access)),
    }
    remove(&home.copy(true))?;
    out.say(&json!({ "signed_out": true }), "signed out");
    Ok(DONE)
}

/// Everything the server has, in the copy.
async fn caught_up(home: &Home) -> Result<Live, Stop> {
    let mut live = Live::open(home, false).await?;
    live.settle().await?;
    Ok(live)
}

/// The same, looking at one conversation.
async fn open_talk(home: &Home, id: ConversationId) -> Result<Live, Stop> {
    let mut live = caught_up(home).await?;
    look(&mut live, id).await?;
    Ok(live)
}

async fn look(live: &mut Live, id: ConversationId) -> Result<(), Stop> {
    if live.listed(id).is_none() {
        return Err(Stop::failed(
            "there is no such conversation: `vera-line list`",
        ));
    }
    live.watch(id).await?;
    live.settle().await?;
    // What an earlier command was refused has been told to nobody who still waits for it.
    let stale: Vec<ActionId> = live
        .state
        .refused
        .iter()
        .filter_map(|refused| action_of(&refused.send))
        .collect();
    for action in stale {
        let asked = Asked::Action {
            conversation: id,
            action,
        };
        live.device().await?.dismiss(asked).await?;
    }
    Ok(())
}

fn agent_name(live: &Live, listed: &vera_device::Listed) -> Option<String> {
    let agent = listed.summary.agent?;
    let known = live.team.agents.iter().find(|known| known.id == agent);
    known.map(|agent| agent.name.clone())
}

fn computer_json(computer: &Computer) -> Value {
    let folders = computer.machine.as_ref().map(|machine| &machine.folders);
    json!({
        "id": computer.id,
        "name": computer.name,
        "on": computer.on,
        "folders": folders.cloned().unwrap_or_default(),
    })
}

async fn agents(home: &Home, out: &Out) -> Result<u8, Stop> {
    let live = caught_up(home).await?;
    let computers: Vec<Value> = live.team.computers.iter().map(computer_json).collect();
    let mut text = Vec::new();
    for agent in &live.team.agents {
        text.push(format!("agent {}  {}", agent.id.0, agent.name));
    }
    for computer in &live.team.computers {
        let on = if computer.on { "on" } else { "off" };
        text.push(format!(
            "computer {}  {} ({on})",
            computer.id.0, computer.name
        ));
        let folders = computer.machine.iter().flat_map(|machine| &machine.folders);
        for folder in folders {
            let how = match (folder.missing, folder.work) {
                (true, _) => "missing",
                (false, true) => "work",
                (false, false) => "read",
            };
            text.push(format!("  {how}  {}", folder.path));
        }
    }
    out.say(
        &json!({ "agents": live.team.agents, "computers": computers }),
        text.join("\n"),
    );
    Ok(DONE)
}

fn waiting_json(work: &[Work]) -> Vec<Value> {
    open_requests(work)
        .map(|(request, ask)| json!({ "request": request, "ask": ask }))
        .collect()
}

async fn list(home: &Home, out: &Out) -> Result<u8, Stop> {
    let mut live = caught_up(home).await?;
    let conversations = live.list.conversations.clone();
    let mut all = Vec::new();
    let mut text = Vec::new();
    for listed in conversations {
        let id = listed.summary.id;
        let agent = agent_name(&live, &listed);
        let mut waiting = Vec::new();
        let mut asks = Vec::new();
        if listed.stands == Some(vera_device::Stands::Asks) {
            look(&mut live, id).await?;
            waiting = waiting_json(&live.work);
            for (request, ask) in open_requests(&live.work) {
                asks.push(match ask {
                    Ask::Permission { call, .. } => format!("  permission {}: {call}", request.0),
                    Ask::Folder { name, .. } => format!("  folder {}: {name}", request.0),
                    _ => format!("  question {}", request.0),
                });
            }
        }
        let stands = match listed.stands {
            Some(stands) => serde_json::to_value(stands)?,
            None => Value::Null,
        };
        text.push(format!(
            "{}  {}  [{}]{}",
            id.0,
            listed.summary.title,
            stands.as_str().unwrap_or("-"),
            agent.as_ref().map(|a| format!("  {a}")).unwrap_or_default(),
        ));
        text.append(&mut asks);
        all.push(json!({
            "id": id,
            "title": listed.summary.title,
            "agent": agent,
            "chat": listed.summary.chat,
            "stands": stands,
            "mode": listed.summary.mode,
            "at": listed.summary.at,
            "folder": listed.summary.folder,
            "waiting": waiting,
        }));
    }
    out.say(&json!({ "conversations": all }), text.join("\n"));
    Ok(DONE)
}

/// The one thing called `wanted`, by name or id.
fn one<'a, T>(
    all: &'a [T],
    wanted: &str,
    kind: &str,
    of: fn(&T) -> (Uuid, &str),
) -> Result<&'a T, Stop> {
    let found: Vec<&T> = all
        .iter()
        .filter(|one| {
            let (id, name) = of(one);
            name.eq_ignore_ascii_case(wanted) || id.to_string() == wanted
        })
        .collect();
    match found[..] {
        [one] => Ok(one),
        [] => Err(Stop::failed(format!(
            "there is no {kind} `{wanted}`: `vera-line agents`"
        ))),
        _ => Err(Stop::failed(format!(
            "several {kind}s are called `{wanted}`: give the id"
        ))),
    }
}

/// The folder at `path` of a computer that shares it to work in.
fn job_folder(
    computers: &[Computer],
    path: &str,
    computer: Option<&str>,
) -> Result<JobFolder, Stop> {
    let computer: Option<ComputerId> = computer
        .map(|wanted| one(computers, wanted, "computer", |c| (c.id.0, &c.name)).map(|c| c.id))
        .transpose()?;
    let trimmed = path.trim_end_matches('/');
    let mut sharing: Vec<&Computer> = computers
        .iter()
        .filter(|c| computer.is_none_or(|id| id == c.id))
        .filter(|c| {
            c.machine.iter().flat_map(|m| &m.folders).any(|folder| {
                folder.work && !folder.missing && folder.path.trim_end_matches('/') == trimmed
            })
        })
        .collect();
    if sharing.len() > 1 && sharing.iter().filter(|c| c.on).count() == 1 {
        sharing.retain(|c| c.on);
    }
    match sharing[..] {
        [one] => {
            let folders = one.machine.iter().flat_map(|m| &m.folders);
            // As the computer writes it.
            let path = folders
                .map(|folder| &folder.path)
                .find(|shared| shared.trim_end_matches('/') == trimmed);
            Ok(JobFolder {
                computer: one.id,
                path: path.cloned().unwrap_or_default(),
            })
        }
        [] => Err(Stop::failed(
            "no computer shares that folder to work in: `vera-line agents` lists those shared",
        )),
        _ => Err(Stop::failed(
            "several computers share that folder: name one with --computer",
        )),
    }
}

async fn new(
    home: &Home,
    out: &Out,
    agent: &str,
    title: String,
    folder: Option<(String, Option<String>)>,
    mode: Option<Mode>,
) -> Result<u8, Stop> {
    let mark = home.settings()?.mark;
    let mut live = caught_up(home).await?;
    let agent = one(&live.team.agents, agent, "agent", |a| (a.id.0, &a.name))?.clone();
    let own = live
        .list
        .spaces
        .iter()
        .find(|s| s.kind == SpaceKind::Personal);
    let space = agent
        .space
        .or_else(|| own.map(|space| space.id))
        .ok_or_else(|| Stop::failed("the server gave no space to start it in"))?;
    let folder = folder
        .map(|(path, computer)| job_folder(&live.team.computers, &path, computer.as_deref()))
        .transpose()?;
    let title = match mark.is_empty() {
        true => title,
        false => format!("{mark} {title}"),
    };
    let id = live
        .device()
        .await?
        .start_job(space, title.clone(), Reach::Private, agent.id, None, folder)
        .await?;
    let refused = Asked::Conversation { conversation: id };
    live.until(|live| {
        live.listed(id).is_some_and(|l| !l.waiting)
            || live.list.returned.iter().any(|r| r.asked == refused)
    })
    .await?;
    returned(&live, refused).await?;
    if let Some(mode) = mode {
        live.watch(id).await?;
        live.settle().await?;
        set_mode(&mut live, id, mode).await?;
    }
    out.say(
        &json!({ "conversation": id, "title": title }),
        format!("{}  {title}", id.0),
    );
    Ok(DONE)
}

/// Fails when the server gave `asked` back, and lets go of it: it was said here.
async fn returned(live: &Live, asked: Asked) -> Result<(), Stop> {
    let Some(back) = live.list.returned.iter().find(|r| r.asked == asked) else {
        return Ok(());
    };
    live.device().await?.dismiss(asked).await?;
    Err(Stop::failed(format!(
        "the server refused it: {:?}",
        back.why
    )))
}

/// The person's chat with an agent: a chat carries no title, and so no mark.
async fn chat(home: &Home, out: &Out, agent: &str) -> Result<u8, Stop> {
    let mut live = caught_up(home).await?;
    let agent = one(&live.team.agents, agent, "agent", |a| (a.id.0, &a.name))?.id;
    let id = live.device().await?.chat(agent).await?;
    let refused = Asked::Conversation { conversation: id };
    live.until(|live| {
        live.listed(id).is_some_and(|l| !l.waiting)
            || live.list.returned.iter().any(|r| r.asked == refused)
    })
    .await?;
    returned(&live, refused).await?;
    out.say(&json!({ "conversation": id }), id.0);
    Ok(DONE)
}

async fn say(
    home: &Home,
    out: &Out,
    id: ConversationId,
    text: String,
    after: bool,
) -> Result<u8, Stop> {
    let mut live = open_talk(home, id).await?;
    let device = live.device().await?;
    let message: MessageId = match after {
        true => device.queue(id, text, None).await?,
        false => device.say(id, text, None).await?,
    };
    drop(device);
    let asked = Asked::Message {
        conversation: id,
        message,
    };
    live.until(|live| {
        live.messages
            .iter()
            .any(|m| m.id == message && m.state != State::Waiting)
            || live.list.returned.iter().any(|r| r.asked == asked)
    })
    .await?;
    returned(&live, asked).await?;
    out.say(&json!({ "message": message }), "said");
    Ok(DONE)
}

fn action_of(send: &FromDevice) -> Option<ActionId> {
    match *send {
        FromDevice::SendNow { action, .. }
        | FromDevice::TakeBack { action, .. }
        | FromDevice::Stop { action, .. }
        | FromDevice::Decide { action, .. }
        | FromDevice::Answer { action, .. }
        | FromDevice::Dismiss { action, .. }
        | FromDevice::StopRunning { action, .. }
        | FromDevice::SetMode { action, .. }
        | FromDevice::SetFolder { action, .. }
        | FromDevice::Seen { action, .. } => Some(action),
        _ => None,
    }
}

/// Waits until the server has the action that `is` picks, and what it changes is `done` here.
async fn confirmed(
    live: &mut Live,
    conversation: ConversationId,
    is: impl Fn(&FromDevice) -> bool,
    done: impl Fn(&Live) -> bool,
) -> Result<(), Stop> {
    // The device shows what it is sending a moment after it is asked.
    live.pump(Duration::from_millis(300)).await;
    live.until(|live| {
        !live.state.sending.iter().any(&is)
            && (live.state.refused.iter().any(|r| is(&r.send)) || done(live))
    })
    .await?;
    let Some(refused) = live.state.refused.iter().find(|r| is(&r.send)) else {
        return Ok(());
    };
    if let Some(action) = action_of(&refused.send) {
        let asked = Asked::Action {
            conversation,
            action,
        };
        live.device().await?.dismiss(asked).await?;
    }
    Err(Stop::failed(match refused.why {
        Refusal::Answered => "it was answered already, from somewhere else".into(),
        Refusal::Held => "this device is new: say yes to it from another one first".into(),
        why => format!("the server refused it: {why:?}"),
    }))
}

async fn set_mode(live: &mut Live, id: ConversationId, mode: Mode) -> Result<(), Stop> {
    live.device().await?.set_mode(id, mode).await?;
    confirmed(
        live,
        id,
        |send| matches!(send, FromDevice::SetMode { .. }),
        |live| live.listed(id).is_some_and(|l| l.summary.mode == mode),
    )
    .await
}

async fn stop(home: &Home, out: &Out, id: ConversationId) -> Result<u8, Stop> {
    let mut live = open_talk(home, id).await?;
    live.device().await?.stop(id).await?;
    confirmed(
        &mut live,
        id,
        |send| matches!(send, FromDevice::Stop { .. }),
        |_| true,
    )
    .await?;
    out.say(&json!({ "stopped": id }), "asked to stop");
    Ok(DONE)
}

fn code(standing: &Standing) -> u8 {
    match standing {
        Standing::Waits => WAITS,
        Standing::Failed(_) => FAILED,
        Standing::NoComputer => NO_LINE_CODE,
        Standing::Working | Standing::Done | Standing::Stopped => DONE,
    }
}

fn word(standing: &Standing) -> &'static str {
    match standing {
        Standing::Working => "working",
        Standing::NoComputer => "no_line",
        Standing::Waits => "waits",
        Standing::Done => "done",
        Standing::Stopped => "stopped",
        Standing::Failed(_) => "failed",
    }
}

fn why(standing: &Standing) -> Option<&str> {
    match standing {
        Standing::Failed(why) => Some(why),
        Standing::NoComputer => Some("no computer that is on can take the words"),
        _ => None,
    }
}

async fn read(
    home: &Home,
    out: &Out,
    id: ConversationId,
    whole: bool,
    since: Option<i64>,
) -> Result<u8, Stop> {
    let live = open_talk(home, id).await?;
    let listed = live.listed(id).ok_or_else(|| Stop::failed("it is gone"))?;
    let stands = standing(&live, listed);
    let items = timeline(&live.messages, &live.work);
    let cut = match since {
        _ if whole => Cut::default(),
        Some(n) => Cut::since(&items, n),
        None => Cut::last_turn(&items),
    };
    let (json, mut text): (Vec<Value>, Vec<String>) = items
        .iter()
        .filter(|item| cut.takes(**item))
        .map(|item| line(&live, *item))
        .unzip();
    text.push(format!("-- {}", word(&stands)));
    out.say(
        &json!({
            "conversation": id,
            "title": listed.summary.title,
            "stands": word(&stands),
            "why": why(&stands),
            "items": json,
            "waiting": waiting_json(&live.work),
        }),
        text.join("\n"),
    );
    Ok(code(&stands))
}

/// How long a turn has to stand ended, or waiting, before it is believed.
const SURE: Duration = Duration::from_millis(700);
/// How long the words may wait for a computer, and the line for the server, before `follow` gives up.
const PATIENCE: Duration = Duration::from_secs(30);

/// What `follow` has told already.
#[derive(Default)]
struct Told {
    messages: HashSet<MessageId>,
    work: HashMap<i64, Work>,
}

impl Told {
    /// A line for each thing that is new or changed. A message is told once it is whole.
    fn tell(&mut self, live: &Live, cut: &Cut, out: &Out) {
        for item in timeline(&live.messages, &live.work) {
            if !cut.takes(item) {
                continue;
            }
            let new = match item {
                talk::Item::Message(message) => {
                    !matches!(message.state, State::Writing | State::Waiting)
                        && self.messages.insert(message.id)
                }
                talk::Item::Work(work) => {
                    let new = self.work.get(&work.n) != Some(work);
                    if new {
                        self.work.insert(work.n, work.clone());
                    }
                    new
                }
            };
            if new {
                let (json, text) = line(live, item);
                out.say(&json, text);
            }
        }
    }
}

async fn follow(
    home: &Home,
    out: &Out,
    id: ConversationId,
    since: Option<i64>,
) -> Result<u8, Stop> {
    let _one = home.following()?;
    let mut live = Live::open(home, true).await?;
    live.settle().await?;
    look(&mut live, id).await?;
    // Other commands may speak now. Each puts this line out for as long as it takes, and it comes back after.
    live.turn = None;
    let cut = {
        let items = timeline(&live.messages, &live.work);
        match since {
            Some(n) => Cut::since(&items, n),
            None => Cut::last_turn(&items),
        }
    };
    let mut told = Told::default();
    let mut stood: Option<(Standing, Instant)> = None;
    let mut heard = Instant::now();
    let end = loop {
        live.signed_in()?;
        if *live.connection.borrow() == Connection::TooManyDevices {
            come_back(&mut live, home).await?;
        }
        told.tell(&live, &cut, out);
        if live.online() {
            heard = Instant::now();
            let listed = live
                .listed(id)
                .ok_or_else(|| Stop::failed("the conversation is gone"))?;
            let now = standing(&live, listed);
            if stood.as_ref().is_none_or(|(before, _)| *before != now) {
                stood = Some((now, Instant::now()));
            }
        } else {
            // What was true before the line was lost proves nothing.
            stood = None;
            if heard.elapsed() >= PATIENCE {
                return Err(Stop::no_line("the server cannot be reached"));
            }
        }
        if let Some((now, since)) = &stood {
            let wait = match now {
                Standing::Working => None,
                Standing::NoComputer => Some(PATIENCE),
                _ => Some(SURE),
            };
            if wait.is_some_and(|wait| since.elapsed() >= wait) {
                break now.clone();
            }
        }
        let _ = timeout(Duration::from_millis(200), live.step()).await;
    };
    let waiting = waiting_json(&live.work);
    let text = match why(&end) {
        Some(why) => format!("-- {}: {why}", word(&end)),
        None => format!("-- {}", word(&end)),
    };
    out.say(
        &json!({ "end": word(&end), "why": why(&end), "waiting": waiting }),
        text,
    );
    Ok(code(&end))
}

/// Takes the line again once the command that took it is over.
async fn come_back(live: &mut Live, home: &Home) -> Result<(), Stop> {
    let _turn = home.turn().await?;
    live.device().await?.network_back();
    let end = Instant::now() + NO_LINE;
    while !live.online() && Instant::now() < end {
        live.signed_in()?;
        let _ = timeout(Duration::from_millis(200), live.step()).await;
    }
    Ok(())
}

struct Given {
    verdict: Option<Verdict>,
    choose: Vec<String>,
    write: Vec<String>,
}

/// `question=value`, or `value` when there is one question.
fn aimed<'a>(queries: &'a [Query], given: &'a str) -> Result<(&'a str, &'a str), Stop> {
    let named = given
        .split_once('=')
        .filter(|(name, _)| queries.iter().any(|query| query.id == *name));
    match (named, queries) {
        (Some(named), _) => Ok(named),
        (None, [only]) => Ok((&only.id, given)),
        _ => Err(Stop::failed(format!(
            "it asks several questions: say which, as `question={given}`"
        ))),
    }
}

fn replies(queries: &[Query], given: &Given) -> Result<Vec<Reply>, Stop> {
    let mut replies: Vec<Reply> = queries
        .iter()
        .map(|query| Reply {
            id: query.id.clone(),
            chosen: Vec::new(),
            other: None,
        })
        .collect();
    for choice in &given.choose {
        let (id, label) = aimed(queries, choice)?;
        for (query, reply) in queries.iter().zip(&mut replies) {
            if query.id != id {
                continue;
            }
            if !query.options.iter().any(|option| option.label == label) {
                return Err(Stop::failed(format!("`{label}` is not one of the options")));
            }
            if !query.multi && !reply.chosen.is_empty() {
                return Err(Stop::failed("only one option may be chosen"));
            }
            reply.chosen.push(label.into());
        }
    }
    for words in &given.write {
        let (id, words) = aimed(queries, words)?;
        for reply in replies.iter_mut().filter(|reply| reply.id == id) {
            reply.other = Some(words.into());
        }
    }
    if replies
        .iter()
        .any(|reply| reply.chosen.is_empty() && reply.other.is_none())
    {
        return Err(Stop::failed(
            "every question needs an answer, with --choose or --write",
        ));
    }
    Ok(replies)
}

/// All that a yes or an answer would cover.
fn shown(request: RequestId, ask: &Ask, whole: Option<&str>) -> Result<String, Stop> {
    let mut text = Vec::new();
    match ask {
        Ask::Permission {
            call,
            input,
            reaches,
            lasts,
            why,
            cut,
            renews,
            ..
        } => {
            text.push(format!("permission {}\ncall: {call}", request.0));
            if *renews {
                text.push("the code changed: a yes renews the rule".to_owned());
            }
            match (cut, whole) {
                (None, _) => text.push(format!("input: {input}")),
                (Some(_), Some(whole)) => text.push(format!("input: {whole}")),
                (Some(_), None) => text.push(format!("input, not whole: {input}")),
            }
            for reach in reaches {
                text.push(format!("reaches: {reach}"));
            }
            if let Some(lasts) = lasts {
                text.push(format!("a yes lasts: {lasts:?}"));
            }
            if let Some(why) = why {
                text.push(format!("asked because: {why:?}"));
            }
        }
        Ask::Question { questions } => {
            text.push(format!("question {}", request.0));
            for query in questions {
                let many = if query.multi { " (several)" } else { "" };
                text.push(format!("[{}] {}{many}", query.id, query.text));
                for (at, option) in query.options.iter().enumerate() {
                    let suggested = query.recommended.is_some_and(|r| r as usize == at);
                    let suggested = if suggested { " (suggested)" } else { "" };
                    let about = option.description.as_ref();
                    let about = about.map(|d| format!(": {d}")).unwrap_or_default();
                    text.push(format!("  - {}{suggested}{about}", option.label));
                }
            }
        }
        Ask::Folder { name, path, copy } => {
            text.push(format!("folder {}: {name}", request.0));
            match path {
                Some(path) => text.push(format!("path: {path}")),
                None => text.push("not shared by the computer".to_owned()),
            }
            if *copy {
                text.push("the work is on a copy that comes back as commits".to_owned());
            }
        }
        Ask::Unknown => {
            return Err(Stop::failed(
                "it asks something this program is too old to show",
            ));
        }
    }
    Ok(text.join("\n"))
}

async fn answer(
    home: &Home,
    out: &Out,
    id: ConversationId,
    request: RequestId,
    given: Given,
) -> Result<u8, Stop> {
    let mut live = open_talk(home, id).await?;
    let (ask, closed) = live
        .work
        .iter()
        .find_map(|work| match &work.did {
            Did::Request {
                request: of,
                ask,
                closed,
            } if *of == request => Some((ask.clone(), closed.is_some())),
            _ => None,
        })
        .ok_or_else(|| Stop::failed("there is no such request in that conversation"))?;
    if closed {
        return Err(Stop::failed(
            "it waits no more: it was answered or withdrawn",
        ));
    }
    // Too long for its event: the whole is asked for, which the server wants to have given before a yes.
    let whole = match &ask {
        Ask::Permission {
            step: Some(step),
            cut: Some(_),
            ..
        } => {
            let detail = live.device().await?.open_step(id, step.clone()).await?;
            detail.and_then(|detail| detail.input)
        }
        _ => None,
    };
    let text = shown(request, &ask, whole.as_deref())?;
    out.say(
        &json!({ "request": request, "ask": ask, "whole": whole }),
        text,
    );
    let none = given.verdict.is_none() && given.choose.is_empty() && given.write.is_empty();
    if none {
        return Ok(WAITS);
    }
    let device = live.device().await?;
    match (&ask, given.verdict) {
        (Ask::Permission { cut, .. }, Some(Verdict::Allow)) => {
            if cut.is_some() && whole.is_none() {
                return Err(Stop::failed(
                    "the whole of the call cannot be shown: it cannot be allowed, only denied",
                ));
            }
            device.decide(id, request, Decision::Allow).await?;
        }
        (Ask::Permission { .. }, Some(Verdict::Deny)) => {
            device.decide(id, request, Decision::Deny).await?;
        }
        (Ask::Permission { .. }, _) => {
            return Err(Stop::failed("a permission takes `allow` or `deny`"));
        }
        (Ask::Folder { path, .. }, Some(Verdict::Allow)) => {
            let computer = live
                .state
                .now
                .as_ref()
                .and_then(|now| now.computer.as_ref());
            // The card says where by the last folders alone: the whole path is one the computer shares.
            let shared = computer.and_then(|computer| {
                let (machine, path) = (computer.machine.as_ref()?, path.as_ref()?);
                let path = machine
                    .folders
                    .iter()
                    .find(|folder| folder.work && Path::new(&folder.path).ends_with(path))?
                    .path
                    .clone();
                Some(JobFolder {
                    computer: computer.id,
                    path,
                })
            });
            let Some(folder) = shared else {
                return Err(Stop::failed(
                    "the folder is not shared: it can only be denied here",
                ));
            };
            device.work_in(id, request, folder).await?;
        }
        (Ask::Folder { .. }, Some(Verdict::Deny)) => {
            device.decide(id, request, Decision::Deny).await?;
        }
        (Ask::Folder { .. }, _) => {
            return Err(Stop::failed("a folder takes `allow` or `deny`"));
        }
        (Ask::Question { .. }, Some(Verdict::Dismiss)) => {
            device.dismiss_question(id, request).await?;
        }
        (Ask::Question { questions }, None) => {
            let replies = replies(questions, &given)?;
            device.answer(id, request, replies).await?;
        }
        _ => {
            return Err(Stop::failed(
                "a question takes --choose, --write or `dismiss`",
            ));
        }
    }
    drop(device);
    confirmed(
        &mut live,
        id,
        |send| {
            matches!(send,
                FromDevice::Decide { request: of, .. }
                | FromDevice::Answer { request: of, .. }
                | FromDevice::Dismiss { request: of, .. } if *of == request)
        },
        |live| !open_requests(&live.work).any(|(open, _)| open == request),
    )
    .await?;
    out.say(&json!({ "answered": request }), "answered");
    Ok(DONE)
}

async fn settings(
    home: &Home,
    out: &Out,
    mark: Option<String>,
    mode: Option<Mode>,
) -> Result<u8, Stop> {
    if let Some(mark) = mark {
        let mut settings = home.settings()?;
        settings.mark = mark;
        home.keep(&settings)?;
    }
    let _turn = home.turn().await?;
    let gate = gate(home, false).await?;
    let access = *gate.access().borrow();
    if access != Access::SignedIn {
        return Err(not_in(access));
    }
    let mut permissions = gate.permissions().await?;
    if let Some(mode) = mode {
        permissions = Permissions { mode };
        gate.set_permissions(&permissions).await?;
    }
    let kept = home.settings()?;
    let account = gate.account().await?;
    let json = json!({
        "server": kept.server,
        "account": account.email,
        "name": kept.name,
        "mark": kept.mark,
        "mode": permissions.mode,
    });
    let text = format!(
        "server: {}\naccount: {}\nname: {}\nmark: {}\nmode: {:?}",
        kept.server.unwrap_or_default(),
        account.email,
        kept.name,
        kept.mark,
        permissions.mode,
    );
    out.say(&json, text);
    Ok(DONE)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn computer(name: &str, on: bool, folders: &[(&str, bool)]) -> Computer {
        let folders: Vec<Value> = folders
            .iter()
            .map(|(path, work)| json!({ "path": path, "work": work, "missing": false }))
            .collect();
        serde_json::from_value(json!({
            "id": ComputerId::new(), "name": name, "on": on, "since": 0, "missing": null,
            "machine": { "version": "1", "system": "x", "power": null, "sleeps_after": null,
                "free": null, "folders": folders, "update_failed": null, "engine_missing": null },
        }))
        .unwrap()
    }

    /// A job goes only where a computer lets jobs work, and never to a computer picked by chance.
    #[test]
    fn a_folder_is_one_a_computer_shares_to_work_in() {
        let desk = computer(
            "Studio",
            true,
            &[("/work/catalogo", true), ("/work/listino", false)],
        );
        let laptop = computer("Portatile", false, &[("/work/catalogo", true)]);
        let both = [desk.clone(), laptop.clone()];
        let chosen = |path, name| job_folder(&both, path, name).map(|f| f.computer);
        // The one that is on, unless another is named.
        assert_eq!(chosen("/work/catalogo/", None).unwrap(), desk.id);
        assert_eq!(
            chosen("/work/catalogo", Some("portatile")).unwrap(),
            laptop.id
        );
        assert!(chosen("/work/listino", None).is_err(), "it is only read");
        assert!(chosen("/work", None).is_err(), "it is not shared");
        let twice = [desk, computer("Ufficio", true, &[("/work/catalogo", true)])];
        assert!(job_folder(&twice, "/work/catalogo", None).is_err());
    }
}
