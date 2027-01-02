//! One conversation in one omp process, with the home, the settings and the extension of the product.

use crate::{
    Answer, Approval, Asked, Choice, Decision, Delivery, Ending, Error, Event, Facts, Gate, Give,
    Handed, Helper, HelperState, Note, Notice, Paid, Permission, Picture, Proposal, Proposed,
    Question, Running, Step, Turn, Usage, process, project,
    rpc::{Inbox, Limits, Rpc, Said},
    words::{joined, unjoined},
};
use omp_rpc::wire::{
    AbortAndRestoreQueueCommand, AgentMessage, AnswersUiResponse, AskAnswer, AssistantContent,
    AssistantMessage, AssistantMessageEvent, CancelUiResponse, ExtensionUiRequest,
    ExtensionUiResponse, GetAvailableCommandsCommand, GetLogoutAccountsCommand, GetStateCommand,
    LitTrue, LogoutAccountType, MessageContent, QueuedMessageQueue, RemoveQueuedMessageCommand,
    RpcAgentEvent, RpcNotification, SelectUiRequest, SetAskDialogCommand,
    SetSubagentSubscriptionCommand, StopReason, SubagentLifecycleStatus, SubagentSubscriptionLevel,
    UserContent, ValueUiResponse,
};
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    ffi::OsString,
    io,
    path::PathBuf,
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tokio::{process::Command, sync::mpsc, time::timeout};
use uuid::Uuid;
use vera_protocol::Fault;

/// Our side of every session, written into the home of the product and loaded by omp.
const EXTENSION: &str = include_str!("extension.ts");
/// What the extension lets no tool reach.
const REACH: &str = include_str!("reach.ts");

/// The settings of the product, for a run that is given no others: see [`Setup::settings`]. YAML, written as JSON.
pub const SETTINGS: &str = r#"{
  "advisor": { "enabled": false },
  "autolearn": { "enabled": false },
  "bash": { "direnv": "off" },
  "collab": { "autoStart": "off" },
  "composer": { "predictions": false },
  "dev": { "perfSampling": false },
  "goal": { "enabled": false },
  "lsp": { "enabled": false },
  "marketplace": { "autoUpdate": "off" },
  "mcp": { "enableProjectConfig": false },
  "memory": { "backend": "off" },
  "providers": { "cacheWarming": "streaming" },
  "recap": { "enabled": false },
  "skills": { "enabled": false },
  "startup": { "checkUpdate": false, "setupWizard": false },
  "telemetry": { "otlpExportEnabled": false },
  "update": { "auto": false }
}"#;

/// A model as omp names it, without how much it thinks: `provider/model:medium` is `provider/model`. A `:` of the
/// model's own name stays.
fn bare(mut selector: String) -> String {
    const LEVELS: &[&str] = &[
        "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto", "inherit",
    ];
    if let Some((model, level)) = selector.rsplit_once(':')
        && LEVELS.contains(&level)
    {
        selector.truncate(model.len());
    }
    selector
}

/// Why omp left a model, as far as the status in its error says: the server knows more of the account.
fn heard(why: &str) -> Fault {
    let status = why
        .split(|c: char| !c.is_ascii_digit())
        .find(|n| n.len() == 3);
    match status {
        Some("401") => Fault::Ended,
        Some("403") => Fault::Off,
        Some("404") => Fault::Gone,
        Some("429") => Fault::Limited { back_at: None },
        _ => Fault::Unreachable,
    }
}

/// What a session relies on, over whatever the settings of the run say: the rule of the data reads the paths of an edit
/// right in one of omp's ways of editing only, a tool outside the list would escape the check
/// of the tools, a magic word would add words of omp to the person's, and a daemon or a neighbour would outlive the
/// session or let it see another.
const NEEDED: &str = r#"{
  "dev": { "autoqa": false },
  "edit": { "mode": "sloppy", "modelVariants": null },
  "extensionHandlers": { "toolCallTimeoutMs": 2147000000 },
  "launch": { "enabled": false },
  "gitlab": { "enabled": false },
  "lsp": { "enabled": false, "shared": false },
  "magicKeywords": { "enabled": false },
  "mcp": { "shared": false },
  "task": { "crossInstance": false },
  "tools": { "commands": false }
}"#;

/// The providers whose list of models omp asks for at each start with no sign-in: a session of a job that uses none of
/// them would tell each that it started.
const ASKED_BY_ANYBODY: &[&str] = &[
    "alibaba-coding-plan",
    "charm-hyper",
    "commandcode",
    "kilo",
    "venice",
    "zenmux",
];

/// [`NEEDED`], with the providers this run has no use for switched off, beside those its settings switch off.
fn needed(setup: &Setup) -> Result<String, Error> {
    let read = |text: &str| serde_json::from_str::<Value>(text).ok();
    let listed = setup.models.as_deref().and_then(read);
    let used = |provider: &str| {
        let chosen = setup.model.as_deref().and_then(|m| m.split_once('/'));
        chosen.is_some_and(|(chosen, _)| chosen == provider)
            || listed
                .as_ref()
                .is_some_and(|l| l["providers"].get(provider).is_some())
    };
    let theirs = read(&setup.settings)
        .and_then(|s| s["disabledProviders"].as_array().cloned())
        .unwrap_or_default();
    let off: Vec<Value> = theirs
        .into_iter()
        .chain(
            ASKED_BY_ANYBODY
                .iter()
                .filter(|p| !used(p))
                .map(|p| Value::from(*p)),
        )
        .collect();
    let mut needed: Value = serde_json::from_str(NEEDED)
        .map_err(|e| Error::Protocol(format!("the settings a run needs: {e}")))?;
    needed["disabledProviders"] = off.into();
    if !setup.roles.is_empty() {
        let (mut firsts, mut reserves) = (Map::new(), Map::new());
        for (role, chain) in &setup.roles {
            let Some((first, then)) = chain.split_first() else {
                continue;
            };
            firsts.insert(role.clone(), first.as_str().into());
            // None is said too: omp is to pass to no model the person did not put there.
            reserves.insert(role.clone(), then.into());
        }
        needed["modelRoles"] = firsts.into();
        // A limit passes to the next model at once, not after the same one was tried again and again.
        needed["retry"] = json!({
            "fallbackChains": reserves,
            "modelFallback": true,
            "rateLimitWalksChain": true,
        });
    }
    Ok(needed.to_string())
}

/// The only variables of the runner a session gets: what a program needs to run, and the way to the network. Nothing
/// of omp's, no key, nothing that points at the person's own folders.
const KEPT: &[&str] = &[
    "PATH",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "all_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NODE_EXTRA_CA_CERTS",
    "SystemRoot",
    "SystemDrive",
    "windir",
    "ComSpec",
    "PATHEXT",
    "TEMP",
    "TMP",
];

/// Tools that only look, and the ones that change files.
pub const LOOKING: &[&str] = &["read", "glob", "grep", "ast_grep", "web_search", "wait"];
pub const EDITING: &[&str] = &["edit", "write", "ast_edit"];
/// No job has these: their arguments cannot be tried on a real session, and what cannot be tried is not let near the
/// data of the product. The extension says so to a job that asks for one.
const WITHHELD: &[&str] = &["gitlab", "lsp", "memory_edit"];
/// omp adds these to close what `ast_edit` previews.
const PREVIEWS: &[&str] = &["resolve", "reject"];

/// Starting can fail for reasons that pass, such as a computer short of memory.
const PAUSES: [Duration; 2] = [Duration::from_secs(1), Duration::from_secs(3)];

/// What a session is made of.
#[derive(Debug, Clone)]
pub struct Setup {
    /// The omp program itself, checked with [`crate::check`].
    pub program: PathBuf,
    /// omp's home for this process: empty when it starts, so that nothing of an earlier one is read as settings.
    pub home: PathBuf,
    /// Where the files of this start are written, which omp only reads.
    pub work: PathBuf,
    /// Where this conversation is saved.
    pub saved: PathBuf,
    pub conversation: Uuid,
    /// Where the job works.
    pub folder: PathBuf,
    /// The settings of this run, the content of a file omp reads with `--config`. Written again at each start.
    pub settings: String,
    /// The models and providers of this run, the content of omp's `models.yml`: none but omp's own when absent.
    pub models: Option<String>,
    /// The next three are flags of omp, which win over the settings: derive them from the same effective values.
    ///
    /// As omp names it, `provider/model`. The one of the settings when absent.
    pub model: Option<String>,
    /// The models of each of omp's roles, first choice first, over what the settings say: none keeps omp's own.
    pub roles: Vec<(String, Vec<String>)>,
    /// The tools of the job: exactly these, or the session does not start.
    pub tools: Vec<String>,
    pub approval: Approval,
    /// The folder of the product that holds homes and conversations. No tool reads, searches or writes in it, except
    /// to read [`Setup::saved`]. The folder of the job can be neither in it nor around it.
    pub data: PathBuf,
    /// Marks every process, so that whoever runs the sessions finds them again after a crash.
    pub owner: String,
    /// What holds omp in: a program and its arguments, with omp and its own after them. Empty runs omp itself.
    pub wall: Vec<OsString>,
    /// Variables besides the product's own, and over them: the way to the network, the folders of caches.
    pub env: Vec<(&'static str, OsString)>,
    /// What the agent is told of where it works, or nothing.
    pub told: String,
    /// Commands cannot reach past their wall. Without one, each command is asked, every time.
    pub walled: bool,
    /// The names of the folders the agent may propose the work for, with the tool that proposes: none where nobody
    /// is asked for a folder.
    pub folders: Option<Vec<String>>,
}

/// The name of the question by which the extension asks for a call to be decided.
const GATE: &str = "vera:gate";
/// And the one by which it publishes the work of a copy, once that was allowed.
const PUBLISH: &str = "vera:publish";
/// And of the one by which the agent proposes a folder.
const FOLDER: &str = "vera:folder";
/// The tool that asks it.
const PROPOSING: &str = "propose_folder";
/// And the one that says the agent hands the person a file.
const GIVE: &str = "vera:give";

/// A running omp with one conversation open. Dropping it ends the process.
pub struct Session {
    rpc: Arc<Rpc>,
    shared: Arc<Shared>,
}

#[derive(Default)]
struct Shared {
    /// The person stopped the turn that runs.
    stopped: AtomicBool,
    /// Jobs left behind on purpose: their end wakes nobody, and stopping the work leaves them.
    left: Mutex<HashSet<String>>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Session {
    /// Starts omp for one conversation, or opens it again with its past, and gives what it says from then on.
    pub async fn start(setup: &Setup) -> Result<(Self, mpsc::Receiver<Event>), Error> {
        let files = prepare(setup).await?;
        let mut pauses = PAUSES.iter();
        loop {
            match Self::start_once(setup, &files).await {
                Ok(started) => return Ok(started),
                Err(error) => match pauses.next() {
                    Some(pause) if error.passes() => tokio::time::sleep(*pause).await,
                    _ => return Err(error),
                },
            }
        }
    }

    async fn start_once(
        setup: &Setup,
        files: &Files,
    ) -> Result<(Self, mpsc::Receiver<Event>), Error> {
        let mark = Uuid::new_v4().to_string();
        let (rpc, inbox) = Rpc::start(command(setup, files), mark, Limits::default()).await?;
        if let Err(error) = open(&rpc, setup).await {
            rpc.close().await;
            return Err(error);
        }
        let rpc = Arc::new(rpc);
        let shared = Arc::new(Shared {
            ..Shared::default()
        });
        let (events, received) = mpsc::channel(64);
        tokio::spawn(
            Listener {
                rpc: rpc.clone(),
                shared: shared.clone(),
                events,
                turn: None,
                helpers: HashMap::new(),
            }
            .run(inbox),
        );
        Ok((Self { rpc, shared }, received))
    }

    /// The process of omp.
    pub fn pid(&self) -> u32 {
        self.rpc.pid()
    }

    /// Says something: it starts a turn, or enters the one that runs.
    pub async fn say(&self, text: &str) -> Result<(), Error> {
        self.words(text, &[], Delivery::Say).await
    }

    /// Says something that enters the work at its next step.
    pub async fn steer(&self, text: &str) -> Result<(), Error> {
        self.words(text, &[], Delivery::Steer).await
    }

    /// Says something that waits until the work in hand is done.
    pub async fn queue(&self, text: &str) -> Result<(), Error> {
        self.words(text, &[], Delivery::Queue).await
    }

    /// Any of the three, with pictures for the model to see, as omp gives them to one that can: to one that cannot it
    /// gives what another of the models it has says of each.
    pub async fn words(
        &self,
        text: &str,
        pictures: &[Picture],
        delivery: Delivery,
    ) -> Result<(), Error> {
        self.shared.stopped.store(false, Ordering::Relaxed);
        let delivery = match delivery {
            Delivery::Say => None,
            Delivery::Steer => Some("steer"),
            Delivery::Queue => Some("followUp"),
        };
        let words = json!({ "text": text, "deliverAs": delivery, "pictures": pictures });
        self.rpc.run(format!("/vera-say {words}")).await
    }

    /// The answer to an [`Event::Give`]: what became of the file.
    pub fn given(&self, id: &str, handed: Handed) -> Result<(), Error> {
        self.rpc
            .send(&ExtensionUiResponse::ValueUiResponse(ValueUiResponse {
                id: id.to_owned(),
                value: handed.word().to_owned(),
            }))
    }

    /// Takes back a message that still waits. False when the agent has it already.
    pub async fn take_back(&self, text: &str) -> Result<bool, Error> {
        // As the queue of omp holds it.
        let held = joined(text);
        for queue in [QueuedMessageQueue::FollowUp, QueuedMessageQueue::Steering] {
            let command = RemoveQueuedMessageCommand {
                message: held.clone(),
                queue,
            };
            if self.rpc.call(command).await?.removed {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Delivers a message of another job: it is never taken for the person's words.
    pub async fn note(&self, note: &Note) -> Result<(), Error> {
        self.shared.stopped.store(false, Ordering::Relaxed);
        self.rpc.run(format!("/vera-note {}", json!(note))).await
    }

    /// Tells the agent something of the runner's own, and lets it act on it.
    pub async fn tell(&self, text: &str) -> Result<(), Error> {
        self.shared.stopped.store(false, Ordering::Relaxed);
        let told = json!({ "text": text });
        self.rpc.run(format!("/vera-tell {told}")).await
    }

    /// Stops the work: the turn, the commands it waits for and its helpers. Gives back the messages that were still
    /// waiting, which are not read. What was left behind on purpose goes on.
    pub async fn stop(&self) -> Result<Vec<String>, Error> {
        self.shared.stopped.store(true, Ordering::Relaxed);
        let waiting = self.rpc.call(AbortAndRestoreQueueCommand {}).await?;
        let left = json!({ "keep": *locked(&self.shared.left) });
        self.rpc.run(format!("/vera-stop {left}")).await?;
        Ok(waiting
            .steering
            .into_iter()
            .chain(waiting.follow_up)
            .map(|m| unjoined(&m.text))
            .collect())
    }

    /// Lets a call of a [`Gate`] run, or not.
    pub fn pass(&self, id: &str, allowed: bool) -> Result<(), Error> {
        self.tell_asked(id, if allowed { "Allow" } else { "Deny" })
    }

    /// The answer to what the extension asked of the runner.
    pub fn tell_asked(&self, id: &str, value: &str) -> Result<(), Error> {
        self.rpc
            .send(&ExtensionUiResponse::ValueUiResponse(ValueUiResponse {
                id: id.to_owned(),
                value: value.to_owned(),
            }))
    }

    /// Answers a proposal of a folder, see [`Event::Propose`].
    pub fn proposed(&self, id: &str, answer: Proposed) -> Result<(), Error> {
        let value = match answer {
            Proposed::Yes => "yes",
            Proposed::No => "no",
            Proposed::Here => "here",
            Proposed::Unknown => "unknown",
        };
        self.rpc
            .send(&ExtensionUiResponse::ValueUiResponse(ValueUiResponse {
                id: id.to_owned(),
                value: value.to_owned(),
            }))
    }

    pub fn decide(&self, id: &str, decision: Decision) -> Result<(), Error> {
        // Never omp's "for this session": a yes is for the one call.
        let value = match decision {
            Decision::Allow => "Approve".to_owned(),
            Decision::Deny => "Deny".to_owned(),
        };
        self.rpc
            .send(&ExtensionUiResponse::ValueUiResponse(ValueUiResponse {
                id: id.to_owned(),
                value,
            }))
    }

    pub fn answer(&self, id: &str, answers: Vec<Answer>) -> Result<(), Error> {
        let answers = answers
            .into_iter()
            .map(|a| AskAnswer {
                id: a.id,
                selected_options: a.chosen,
                custom_input: a.other,
            })
            .collect();
        self.rpc
            .send(&ExtensionUiResponse::AnswersUiResponse(AnswersUiResponse {
                id: id.to_owned(),
                answers,
            }))
    }

    /// Leaves a question without an answer.
    pub fn dismiss(&self, id: &str) -> Result<(), Error> {
        dismiss(&self.rpc, id.to_owned())
    }

    /// Stops one thing that runs behind the job.
    pub async fn cancel(&self, id: &str) -> Result<(), Error> {
        locked(&self.shared.left).remove(id);
        let named = json!({ "id": id });
        self.rpc.run(format!("/vera-cancel {named}")).await
    }

    /// What runs behind the job now.
    pub async fn running(&self) -> Result<Vec<Running>, Error> {
        running(&self.rpc, &self.shared).await
    }

    /// Whether nothing is going on and nothing will start by itself. Commands left behind do not count.
    pub async fn is_idle(&self) -> Result<bool, Error> {
        let state = self.rpc.call(GetStateCommand {}).await?;
        Ok(state.is_settled && state.queued_message_count == 0)
    }

    /// Ends the process and everything it started, and returns when they are gone.
    pub async fn close(&self) {
        self.rpc.close().await;
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // The listener holds the transport too, so it has to be told.
        self.rpc.end();
    }
}

struct Files {
    extension: PathBuf,
    settings: PathBuf,
    needed: PathBuf,
    /// What the extension is told of the run.
    run: PathBuf,
}

async fn prepare(setup: &Setup) -> Result<Files, Error> {
    let work = &setup.work;
    let files = Files {
        extension: work.join("extension.ts"),
        settings: work.join("settings.yml"),
        needed: work.join("needed.yml"),
        run: work.join("run.json"),
    };
    // Sign-ins live in the home: nobody else of the computer reads it.
    let mut private = tokio::fs::DirBuilder::new();
    private.recursive(true);
    #[cfg(unix)]
    private.mode(0o700);
    private.create(&setup.home).await?;
    private.create(setup.home.join("agent")).await?;
    private.create(work).await?;
    private.create(&setup.saved).await?;
    let data = tokio::fs::canonicalize(&setup.data).await?;
    let folder = match tokio::fs::canonicalize(&setup.folder).await {
        Ok(folder) if folder.is_dir() => folder,
        _ => {
            return Err(Error::Start(io::Error::new(
                io::ErrorKind::NotFound,
                format!("there is no folder {}", setup.folder.display()),
            )));
        }
    };
    // Among the data a job works only beside its own saved conversation: in its copy of a repository, or in a folder
    // of that copy.
    let own = setup.saved.parent().map(tokio::fs::canonicalize);
    let own = match own {
        Some(own) => own.await.ok(),
        None => None,
    };
    let copy = own
        .map(|own| own.join("copy"))
        .filter(|copy| folder.starts_with(copy));
    if (folder.starts_with(&data) && copy.is_none()) || data.starts_with(&folder) {
        return Err(Error::Start(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!(
                "a job cannot work in {}, which holds or is held by the data of Vera",
                folder.display()
            ),
        )));
    }
    tokio::fs::write(&files.extension, EXTENSION).await?;
    tokio::fs::write(work.join("reach.ts"), REACH).await?;
    tokio::fs::write(work.join("arguments.json"), crate::ARGUMENTS).await?;
    tokio::fs::write(&files.needed, needed(setup)?).await?;
    tokio::fs::write(&files.settings, &setup.settings).await?;
    if let Some(models) = &setup.models {
        tokio::fs::write(setup.home.join("agent/models.yml"), models).await?;
    }
    let (saved, works) = (setup.saved.clone(), setup.folder.clone());
    tokio::task::spawn_blocking(move || crate::saved::moved(&saved, &works))
        .await
        .map_err(io::Error::other)??;
    let project: Vec<_> = project::instructions(&folder, &data)
        .await?
        .into_iter()
        .map(|(file, text)| json!({ "file": file, "text": text }))
        .collect();
    let (tools, helpers) = tools(setup);
    let asked: Vec<_> = setup
        .tools
        .iter()
        .filter(|t| WITHHELD.contains(&t.as_str()))
        .collect();
    let run = json!({
        "withheld": WITHHELD,
        "asked": asked,
        "settings": files.settings,
        "tools": tools,
        "helpers": helpers,
        "approval": mode(setup.approval),
        "data": data,
        "saved": tokio::fs::canonicalize(&setup.saved).await?,
        "project": project,
        "walled": setup.walled,
        "told": setup.told,
        "folders": setup.folders,
        // A folder of the job among the data of the product: the one copy this conversation works on.
        "copy": copy,
    });
    tokio::fs::write(&files.run, run.to_string()).await?;
    Ok(files)
}

/// omp's name of the approval of a job.
fn mode(approval: Approval) -> &'static str {
    match approval {
        Approval::Always => "always-ask",
        Approval::Commands => "write",
        Approval::Never => "yolo",
    }
}

/// The tools of the job that it gets.
fn given(setup: &Setup) -> Vec<String> {
    setup
        .tools
        .iter()
        .filter(|t| !WITHHELD.contains(&t.as_str()))
        .cloned()
        .chain(setup.folders.iter().map(|_| PROPOSING.to_owned()))
        .collect()
}

/// The tools of the job, and the ones its helpers have.
fn tools(setup: &Setup) -> (Vec<String>, Vec<String>) {
    let mut tools = given(setup);
    if tools.iter().any(|t| t == "ast_edit") {
        tools.extend(PREVIEWS.iter().map(|t| (*t).to_owned()));
    }
    // Each call of a helper is decided, see the extension. Questions are the job's, as is what its person is told of
    // the changes, and so is starting helpers unless it asks nothing.
    let mut helpers: Vec<String> = tools
        .iter()
        // Questions and files for the person are the job's: its helpers answer to the job.
        .filter(|t| {
            !["ask", PROPOSING, "give_file"].contains(&t.as_str())
                && (*t != "task" || setup.approval == Approval::Never)
        })
        .filter(|t| !crate::OWN_TOOLS.contains(&t.as_str()))
        .cloned()
        .collect();
    helpers.push("yield".into());
    (tools, helpers)
}

fn command(setup: &Setup, files: &Files) -> Command {
    let mut command = match setup.wall.split_first() {
        Some((wall, arguments)) => {
            let mut command = Command::new(wall);
            command.args(arguments).arg(&setup.program);
            command
        }
        None => Command::new(&setup.program),
    };
    command.env_clear();
    command.envs(
        KEPT.iter()
            .filter_map(|name| Some((*name, std::env::var_os(name)?))),
    );
    command
        .env("HOME", &setup.home)
        .env("USERPROFILE", &setup.home)
        .env("PI_CODING_AGENT_DIR", setup.home.join("agent"))
        // omp lets this variable choose the way of editing over the settings, see NEEDED.
        .env("PI_EDIT_VARIANT", "sloppy")
        .env(process::OWNER, &setup.owner)
        .env("VERA_SESSION", &files.run)
        .envs(setup.env.iter().map(|(name, value)| (name, value)))
        .current_dir(&setup.work);
    let conversation = setup.conversation.to_string();
    let listed = given(setup).join(",");
    // No flag says what the settings can say: a flag would win over them.
    let arguments: [OsString; 20] = [
        "--mode".into(),
        "rpc-ui".into(),
        // The folder of the job may hold settings, prompts and code for omp: none of them is ours.
        "--untrusted-project".into(),
        "--cwd".into(),
        setup.folder.clone().into(),
        "--config".into(),
        files.settings.clone().into(),
        // The later file wins.
        "--config".into(),
        files.needed.clone().into(),
        "--no-extensions".into(),
        "--extension".into(),
        files.extension.clone().into(),
        "--session-dir".into(),
        setup.saved.clone().into(),
        "--session-id".into(),
        conversation.into(),
        "--tools".into(),
        listed.into(),
        "--approval-mode".into(),
        mode(setup.approval).into(),
    ];
    command.args(arguments);
    if let Some(model) = &setup.model {
        command.args(["--model", model]);
    }
    command
}

/// What has to hold before the first message.
async fn open(rpc: &Rpc, setup: &Setup) -> Result<(), Error> {
    let mut filter = Map::new();
    filter.insert("events".into(), Value::Null);
    // Without this every piece of text comes with the whole message so far.
    filter.insert("messageUpdates".into(), "delta".into());
    rpc.ask("set_event_filter", filter).await?;
    rpc.call(SetAskDialogCommand { enabled: true }).await?;
    rpc.call(SetSubagentSubscriptionCommand {
        level: SubagentSubscriptionLevel::Progress,
    })
    .await?;
    let commands = rpc.call(GetAvailableCommandsCommand {}).await?;
    if !commands.iter().any(|c| c.name == "vera-say") {
        return Err(Error::Extension);
    }
    let state = rpc.call(GetStateCommand {}).await?;
    let previews = setup.tools.iter().any(|t| t == "ast_edit");
    let mut has: Vec<String> = state
        .dump_tools
        .into_iter()
        .map(|t| t.name)
        .filter(|t| !(previews && PREVIEWS.contains(&t.as_str())))
        .collect();
    let mut asked = given(setup);
    has.sort_unstable();
    asked.sort_unstable();
    asked.dedup();
    if has != asked {
        return Err(Error::Tools { asked, has });
    }
    Ok(())
}

async fn running(rpc: &Rpc, shared: &Shared) -> Result<Vec<Running>, Error> {
    #[derive(serde::Deserialize)]
    struct Job {
        id: String,
        kind: String,
        label: String,
        seconds: u64,
    }
    let told = rpc.status("vera-report");
    rpc.run("/vera-report".into()).await?;
    let report = timeout(Duration::from_secs(10), told)
        .await
        .map_err(|_| Error::Timeout("the report".into()))?
        .map_err(|_| Error::Ended("it closed before its report".into()))?;
    let jobs: Vec<Job> = serde_json::from_str(&report)
        .map_err(|e| Error::Protocol(format!("the report of what runs: {e}")))?;
    let left = locked(&shared.left);
    Ok(jobs
        .into_iter()
        .map(|j| Running {
            wakes: !left.contains(&j.id),
            id: j.id,
            kind: j.kind,
            label: j.label,
            seconds: j.seconds,
        })
        .collect())
}

fn dismiss(rpc: &Rpc, id: String) -> Result<(), Error> {
    rpc.send(&ExtensionUiResponse::CancelUiResponse(CancelUiResponse {
        id,
        cancelled: LitTrue,
        timed_out: None,
    }))
}

fn unjoin_all(value: &mut Value) {
    match value {
        Value::String(text) if text.contains('\u{2060}') => *text = unjoined(text),
        Value::Array(all) => all.iter_mut().for_each(unjoin_all),
        Value::Object(all) => all.values_mut().for_each(unjoin_all),
        _ => {}
    }
}

/// Turns what omp says into our events, one after the other.
struct Listener {
    rpc: Arc<Rpc>,
    shared: Arc<Shared>,
    events: mpsc::Sender<Event>,
    /// The turn that runs.
    turn: Option<Turn>,
    /// Tokens and cost of each helper as last told, to count only what is new.
    helpers: HashMap<String, (u64, f64)>,
}

impl Listener {
    async fn run(mut self, mut inbox: Inbox) {
        while let Some((said, permit)) = inbox.recv().await {
            drop(permit);
            match said {
                Said::Frame(frame) => self.frame(*frame).await,
                Said::Retry(why) => {
                    self.notice(Notice::Retrying { why }).await;
                }
                Said::Unreadable(what) => {
                    let why = format!("omp said what we cannot read, {what}");
                    self.notice(Notice::Failed { why }).await;
                }
                Said::Ended(why) => {
                    self.tell(Event::Closed(why)).await;
                    break;
                }
            }
        }
    }

    async fn tell(&self, event: Event) {
        // Nobody may be listening any more.
        let _ = self.events.send(event).await;
    }

    async fn notice(&self, notice: Notice) {
        self.tell(Event::Notice(notice)).await;
    }

    async fn frame(&mut self, frame: RpcNotification) {
        match frame {
            RpcNotification::RpcAgentEvent(event) => self.agent(event).await,
            RpcNotification::SessionSettled(_) => self.settled().await,
            RpcNotification::ExtensionUiRequest(request) => self.request(request).await,
            RpcNotification::SubagentLifecycle(event) => {
                let payload = event.payload;
                let state = match payload.status {
                    SubagentLifecycleStatus::Started => HelperState::Working,
                    SubagentLifecycleStatus::Completed => HelperState::Done,
                    SubagentLifecycleStatus::Failed => HelperState::Failed,
                    SubagentLifecycleStatus::Aborted => HelperState::Stopped,
                };
                self.tell(Event::Helper(Helper {
                    id: payload.id,
                    kind: payload.agent,
                    about: payload.description,
                    state,
                    steps: 0,
                    doing: None,
                }))
                .await;
            }
            RpcNotification::SubagentProgress(event) => {
                let payload = event.payload;
                let progress = Value::Object(payload.progress);
                let Some(id) = progress["id"].as_str() else {
                    return;
                };
                let tokens = progress["tokens"].as_u64().unwrap_or_default();
                let cost = progress["cost"].as_f64().unwrap_or_default();
                let before = self
                    .helpers
                    .insert(id.to_owned(), (tokens, cost))
                    .unwrap_or_default();
                if let Some(turn) = &mut self.turn {
                    turn.usage.helpers += tokens.saturating_sub(before.0);
                    turn.usage.cost_usd += (cost - before.1).max(0.0);
                }
                // Its end is told by its lifecycle, with how it ended.
                if progress["status"] == "running" {
                    self.tell(Event::Helper(Helper {
                        id: id.to_owned(),
                        kind: payload.agent,
                        about: progress["description"].as_str().map(str::to_owned),
                        state: HelperState::Working,
                        steps: progress["toolCount"].as_u64().unwrap_or_default(),
                        doing: progress["currentTool"].as_str().map(str::to_owned),
                    }))
                    .await;
                }
            }
            RpcNotification::ExtensionError(error) => {
                let why = error.error;
                self.notice(Notice::Failed { why }).await;
            }
            RpcNotification::RpcFrameError(_) => {
                self.notice(Notice::TooLarge).await;
            }
            _ => {}
        }
    }

    async fn agent(&mut self, event: RpcAgentEvent) {
        match event {
            RpcAgentEvent::AgentStart(_) => {
                if self.turn.is_none() {
                    self.turn = Some(new_turn());
                    self.tell(Event::Working).await;
                }
            }
            RpcAgentEvent::MessageUpdate(update) => {
                if let AssistantMessageEvent::TextDelta(delta) = update.assistant_message_event
                    && let Some(text) = delta.delta
                {
                    self.tell(Event::Text(text)).await;
                }
            }
            RpcAgentEvent::MessageEnd(end) => match end.message {
                AgentMessage::User(user) => {
                    let text = match user.content {
                        Some(MessageContent::String(text)) => text,
                        Some(MessageContent::UserContentList(parts)) => parts
                            .into_iter()
                            .filter_map(|part| match part {
                                UserContent::Text(text) => text.text,
                                _ => None,
                            })
                            .collect(),
                        None => return,
                    };
                    self.tell(Event::Heard(unjoined(&text))).await;
                }
                AgentMessage::Assistant(message) => self.answered(message).await,
                _ => {}
            },
            RpcAgentEvent::ToolExecutionStart(start) => {
                let mut input = start.args.unwrap_or(Value::Null);
                // The extension joins what the agent writes to a helper.
                unjoin_all(&mut input);
                self.tell(Event::Step(Step {
                    id: start.tool_call_id,
                    tool: start.tool_name,
                    intent: start.intent,
                    input,
                }))
                .await;
            }
            RpcAgentEvent::ToolExecutionEnd(end) => {
                let result = end.result.unwrap_or(Value::Null);
                if let Some(jobs) = result["details"]["backgroundJobs"].as_array() {
                    let mut left = locked(&self.shared.left);
                    left.extend(
                        jobs.iter()
                            .filter(|j| j["observeOnly"] == true)
                            .filter_map(|j| j["id"].as_str().map(str::to_owned)),
                    );
                }
                let output = result["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|part| part["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                self.tell(Event::Stepped {
                    id: end.tool_call_id,
                    ok: end.is_error != Some(true),
                    output,
                })
                .await;
            }
            RpcAgentEvent::QueueUpdate(queue) => {
                let unjoin = |all: Vec<String>| all.iter().map(|m| unjoined(m)).collect();
                self.tell(Event::Waiting {
                    steering: unjoin(queue.steering),
                    queued: unjoin(queue.follow_up),
                })
                .await;
            }
            RpcAgentEvent::Notice(notice) => {
                let error = notice.level.as_str() == "error";
                let text = notice.message;
                self.notice(Notice::Said { error, text }).await;
            }
            RpcAgentEvent::RetryFallbackApplied(fallback) => {
                let notice = Notice::FellBack {
                    why: fallback.reason.as_deref().map(heard),
                    from: bare(fallback.from),
                    to: bare(fallback.to),
                    paid: false,
                };
                self.notice(notice).await;
            }
            _ => {}
        }
    }

    async fn answered(&mut self, message: AssistantMessage) {
        let turn = self.turn.get_or_insert_with(new_turn);
        if let Some(usage) = message.usage {
            let count = |n: Option<i64>| n.and_then(|n| u64::try_from(n).ok()).unwrap_or_default();
            turn.usage.input += count(usage.input);
            turn.usage.output += count(usage.output);
            turn.usage.cache_read += count(usage.cache_read);
            turn.usage.cache_write += count(usage.cache_write);
            turn.usage.cost_usd += usage.cost.and_then(|c| c.total).unwrap_or_default();
            turn.usage.premium_requests += usage.premium_requests.unwrap_or_default();
        }
        if let (Some(provider), Some(model)) = (message.provider, message.model) {
            turn.model = Some(format!("{provider}/{model}"));
        }
        // The last message of the turn says how it ended.
        (turn.ending, turn.error) = match message.stop_reason {
            Some(StopReason::Error) => (Ending::Failed, message.error_message),
            Some(StopReason::Aborted) => (Ending::Stopped, None),
            _ => (Ending::Done, None),
        };
        let text: String = message
            .content
            .into_iter()
            .flatten()
            .filter_map(|block| match block {
                AssistantContent::Text(text) => text.text,
                _ => None,
            })
            .collect();
        if !text.is_empty() {
            self.tell(Event::Said(text)).await;
        }
    }

    async fn settled(&mut self) {
        let stopped = self.shared.stopped.swap(false, Ordering::Relaxed);
        let mut turn = match self.turn.take() {
            Some(turn) => turn,
            // Stopped before the agent began.
            None if stopped => new_turn(),
            None => return,
        };
        if stopped {
            turn.ending = Ending::Stopped;
            turn.error = None;
        }
        match running(&self.rpc, &self.shared).await {
            Ok(behind) => self.tell(Event::Behind(behind)).await,
            Err(error) => {
                let why = error.to_string();
                self.notice(Notice::Failed { why }).await;
            }
        }
        // The answer names the provider that served it. Which of the job's models that was, one of two accounts of a
        // provider included, only the session knows.
        if turn.model.is_some()
            && let Ok(state) = self.rpc.call(GetStateCommand {}).await
            && let Some(model) = state.model
        {
            turn.model = Some(format!("{}/{}", model.provider, model.id));
        }
        if let Some((provider, _)) = turn.model.as_deref().and_then(|m| m.split_once('/')) {
            let command = GetLogoutAccountsCommand {
                provider_id: provider.to_owned(),
            };
            turn.paid = self.rpc.call(command).await.ok().and_then(|accounts| {
                let used = accounts.into_iter().find(|a| a.active)?;
                Some(match used.r#type {
                    LogoutAccountType::Oauth => Paid::Account,
                    LogoutAccountType::ApiKey => Paid::Key,
                })
            });
        }
        self.tell(Event::Settled(turn)).await;
    }

    async fn request(&mut self, request: ExtensionUiRequest) {
        let answered = match request {
            ExtensionUiRequest::Select(SelectUiRequest {
                id,
                title,
                approval: Some(true),
                tool_call_id,
                ..
            }) => {
                let permission = Permission {
                    id,
                    step: tool_call_id,
                    call: unjoined(&title),
                    why: None,
                    same: None,
                };
                self.tell(Event::Permission(permission)).await;
                Ok(())
            }
            // Ours: the extension asks whether a call may run.
            ExtensionUiRequest::Select(SelectUiRequest {
                id,
                title,
                approval: None,
                ..
            }) if title.starts_with(GATE) => {
                match serde_json::from_str::<Facts>(&title[GATE.len()..]) {
                    Ok(mut facts) => {
                        // The extension joins what the agent writes to a helper, after this.
                        unjoin_all(&mut facts.input);
                        self.tell(Event::Gate(Gate { id, facts })).await;
                        Ok(())
                    }
                    // A call that cannot be read is not run.
                    Err(_) => dismiss(&self.rpc, id),
                }
            }
            ExtensionUiRequest::Input(input) if input.title.starts_with(PUBLISH) => {
                #[derive(serde::Deserialize)]
                struct Asked {
                    title: String,
                    body: String,
                }
                match serde_json::from_str::<Asked>(&input.title[PUBLISH.len()..]) {
                    Ok(asked) => {
                        let (title, body) = (unjoined(&asked.title), unjoined(&asked.body));
                        let id = input.id;
                        self.tell(Event::Publish { id, title, body }).await;
                        Ok(())
                    }
                    Err(_) => dismiss(&self.rpc, input.id),
                }
            }
            ExtensionUiRequest::Select(SelectUiRequest {
                id,
                title,
                approval: None,
                ..
            }) if title.starts_with(FOLDER) => {
                #[derive(serde::Deserialize)]
                struct Named {
                    name: String,
                }
                match serde_json::from_str::<Named>(&title[FOLDER.len()..]) {
                    Ok(named) => {
                        let proposal = Proposal {
                            id,
                            name: unjoined(&named.name),
                        };
                        self.tell(Event::Propose(proposal)).await;
                        Ok(())
                    }
                    Err(_) => dismiss(&self.rpc, id),
                }
            }
            // Ours: the agent hands the person a file.
            ExtensionUiRequest::Select(SelectUiRequest {
                id,
                title,
                approval: None,
                ..
            }) if title.starts_with(GIVE) => {
                #[derive(serde::Deserialize)]
                struct Asked {
                    path: String,
                }
                match serde_json::from_str::<Asked>(&title[GIVE.len()..]) {
                    Ok(asked) => {
                        let give = Give {
                            id,
                            path: asked.path,
                        };
                        self.tell(Event::Give(give)).await;
                        Ok(())
                    }
                    Err(_) => dismiss(&self.rpc, id),
                }
            }
            ExtensionUiRequest::Ask(ask) => {
                let questions = ask
                    .questions
                    .into_iter()
                    .map(|q| Asked {
                        id: q.id,
                        text: q.question,
                        header: q.header,
                        options: q
                            .options
                            .into_iter()
                            .map(|o| Choice {
                                label: o.label,
                                description: o.description,
                            })
                            .collect(),
                        multi: q.multi,
                        recommended: q.recommended.and_then(|r| usize::try_from(r).ok()),
                    })
                    .collect();
                self.tell(Event::Question(Question {
                    id: ask.id,
                    questions,
                }))
                .await;
                Ok(())
            }
            ExtensionUiRequest::Cancel(cancel) => {
                self.tell(Event::Withdrawn(cancel.target_id)).await;
                Ok(())
            }
            ExtensionUiRequest::Notify(notify) => {
                let error = notify.notify_type.is_some_and(|t| t.as_str() == "error");
                // Vera's extension names a kind of notice; anything else is the program's own words.
                let notice = serde_json::from_str(&notify.message).unwrap_or(Notice::Said {
                    error,
                    text: notify.message,
                });
                self.notice(notice).await;
                Ok(())
            }
            // A dialog we do not show would wait for ever.
            ExtensionUiRequest::Select(SelectUiRequest { id, .. }) => dismiss(&self.rpc, id),
            ExtensionUiRequest::Confirm(r) => dismiss(&self.rpc, r.id),
            ExtensionUiRequest::Input(r) => dismiss(&self.rpc, r.id),
            ExtensionUiRequest::Editor(r) => dismiss(&self.rpc, r.id),
            ExtensionUiRequest::Form(r) => dismiss(&self.rpc, r.id),
            _ => Ok(()),
        };
        if let Err(error) = answered {
            let why = error.to_string();
            self.notice(Notice::Failed { why }).await;
        }
    }
}

fn new_turn() -> Turn {
    Turn {
        ending: Ending::Done,
        error: None,
        model: None,
        usage: Usage::default(),
        paid: None,
    }
}
