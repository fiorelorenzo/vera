//! One conversation in the terminal, through the engine the product uses. It is for developers, to try the engine by
//! hand, and no interface for people: the app is that.
//!
//! A line is said to the agent as written. A line that starts with ":" is for this program.

use std::{
    io::{BufRead, Write},
    path::PathBuf,
    time::Duration,
};
use tokio::sync::mpsc;
use vera_protocol::{AccountId, ConversationId};
use vera_runner::{
    Answer, Approval, Config, Decision, Ending, Engine, Event, HelperState, Job, Paid, Question,
    Walls, Why,
};

#[derive(clap::Args)]
pub struct Chat {
    /// Where this runner keeps its conversations.
    #[arg(long)]
    data: PathBuf,
    /// Where the job works.
    #[arg(long, default_value = ".")]
    folder: PathBuf,
    /// As omp names it, `provider/model`.
    #[arg(long)]
    model: Option<String>,
    /// A file with omp's settings for the run, instead of the ones of the product.
    #[arg(long)]
    settings: Option<PathBuf>,
    /// A `models.yml` of omp written as JSON, each provider with its `baseUrl` and `apiKey`: the runner keeps the key.
    /// For a sign-in of your own, run `omp auth-gateway` and give its address and token.
    #[arg(long)]
    models: Option<PathBuf>,
    /// Work in the folder as it is, also when it is a repository: otherwise a copy, on a branch of its own.
    #[arg(long)]
    in_place: bool,
    /// The branch of the repository the commits come back to.
    #[arg(long)]
    branch: Option<String>,
    /// An address the commands of the job may reach: `host`, `host:port` or `localhost:port`. Repeatable.
    #[arg(long)]
    allow: Vec<String>,
    #[arg(
        long,
        value_delimiter = ',',
        default_value = "read,glob,grep,edit,write,bash,ask,task,wait"
    )]
    tools: Vec<String>,
    /// What the agent does before it asks: `always`, `commands` or `never`.
    #[arg(long, default_value = "always", value_parser = approval)]
    approval: Approval,
    /// Goes on with a conversation started before.
    #[arg(long)]
    conversation: Option<uuid::Uuid>,
    /// Seconds a conversation with nothing to do keeps its process.
    #[arg(long, default_value_t = 300)]
    idle: u64,
}

pub(crate) fn approval(value: &str) -> Result<Approval, String> {
    match value {
        "always" => Ok(Approval::Always),
        "commands" => Ok(Approval::Commands),
        "never" => Ok(Approval::Never),
        other => Err(format!("{other} is not always, commands or never")),
    }
}

/// What waits for the person.
#[derive(Default)]
struct Asked {
    permission: Option<String>,
    question: Option<Question>,
}

pub async fn run(omp: PathBuf, chat: Chat) -> anyhow::Result<()> {
    let job = Job {
        folder: chat.folder.canonicalize()?,
        settings: chat.settings.map(std::fs::read_to_string).transpose()?,
        models: chat.models.map(std::fs::read_to_string).transpose()?,
        model: chat.model,
        tools: chat.tools,
        reach: chat.allow,
        branch: chat.branch,
        in_place: chat.in_place,
        approval: chat.approval,
    };
    let (engine, mut happened) = Engine::start(Config {
        omp,
        data: chat.data,
        idle: Duration::from_secs(chat.idle),
        walls: Walls::System {
            helper: std::env::current_exe()?,
            reads: Vec::new(),
        },
    })
    .await?;
    if let Some(missing) = engine.missing() {
        println!("no wall, so each command is asked: {missing}");
    }
    let person = AccountId(uuid::Uuid::nil());
    let conversation = chat
        .conversation
        .map_or_else(ConversationId::new, ConversationId);
    println!("conversation {}", conversation.0);

    // A thread of its own: a read of the terminal cannot be cancelled, and must not hold the program when it ends.
    let (typed, mut lines) = mpsc::channel(16);
    std::thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            if typed.blocking_send(line).is_err() {
                break;
            }
        }
    });

    let mut asked = Asked::default();
    let mut ended = false;
    let interrupted = interrupted();
    tokio::pin!(interrupted);
    loop {
        tokio::select! {
            line = lines.recv(), if !ended => match line {
                Some(line) if line == ":quit" => break,
                Some(line) if line.is_empty() => {}
                Some(line) => {
                    let done = match line.split_once(' ').unwrap_or((&line, "")) {
                        (":steer", text) => engine.steer(person, conversation, &job, text).await,
                        (":queue", text) => engine.queue(person, conversation, &job, text).await,
                        (":back", text) => engine.take_back(person, conversation, text).await.map(|taken| {
                            println!("{}", if taken { "taken back" } else { "the agent has it already" });
                        }),
                        (":stop", _) => engine.stop(person, conversation).await.map(|waiting| {
                            waiting.iter().for_each(|text| println!("not read: {text}"));
                        }),
                        (":yes" | ":always" | ":no", _) => match asked.permission.take() {
                            Some(id) => {
                                let decision = match line.as_str() {
                                    ":yes" => Decision::Allow,
                                    ":always" => Decision::AllowForSession,
                                    _ => Decision::Deny,
                                };
                                engine.decide(person, conversation, &id, decision).await
                            }
                            None => {
                                println!("nothing waits for a yes");
                                Ok(())
                            }
                        },
                        (":answer", text) => match asked.question.take() {
                            Some(question) => {
                                engine.answer(person, conversation, &question.id, answers(&question, text)).await
                            }
                            None => {
                                println!("no question waits");
                                Ok(())
                            }
                        },
                        (":running", _) => engine.running(person, conversation).await.map(|running| {
                            running.iter().for_each(|r| println!("{} ({} s)", r.label, r.seconds));
                        }),
                        _ => engine.say(person, conversation, &job, &line).await,
                    };
                    if let Err(error) = done {
                        println!("! {error}");
                    }
                }
                // The end of what is typed: the work in hand is finished first.
                None => ended = true,
            },
            Some(one) = happened.recv() => show(one.event, &mut asked)?,
            () = &mut interrupted => break,
        }
        if ended {
            // Nobody is there to answer any more.
            if let Some(id) = asked.permission.take() {
                println!("denied: the input is over");
                engine
                    .decide(person, conversation, &id, Decision::Deny)
                    .await?;
            }
            if let Some(question) = asked.question.take() {
                engine.dismiss(person, conversation, &question.id).await?;
            }
            if happened.is_empty() && engine.is_idle(person, conversation).await? {
                break;
            }
        }
    }
    engine.shutdown().await;
    Ok(())
}

/// Ctrl+C, or the signal that asks a program to end.
pub(crate) async fn interrupted() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let Ok(mut terminate) = signal(SignalKind::terminate()) else {
            let _ = tokio::signal::ctrl_c().await;
            return;
        };
        tokio::select! {
            _ = terminate.recv() => {}
            _ = tokio::signal::ctrl_c() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

/// One part for each question, apart by ";". A part that names options chooses them, anything else is the person's own.
fn answers(question: &Question, typed: &str) -> Vec<Answer> {
    let mut parts = typed.split(';').map(str::trim);
    question
        .questions
        .iter()
        .map(|asked| {
            let part = parts.next().unwrap_or_default();
            let chosen: Vec<String> = part
                .split(',')
                .filter_map(|p| {
                    asked
                        .options
                        .iter()
                        .find(|o| o.label.eq_ignore_ascii_case(p.trim()))
                })
                .map(|o| o.label.clone())
                .collect();
            let other = (chosen.is_empty() && !part.is_empty()).then(|| part.to_owned());
            Answer {
                id: asked.id.clone(),
                chosen,
                other,
            }
        })
        .collect()
}

fn show(event: Event, asked: &mut Asked) -> std::io::Result<()> {
    let mut out = std::io::stdout().lock();
    match event {
        Event::Text(text) => {
            write!(out, "{text}")?;
            out.flush()
        }
        Event::Said(_) => writeln!(out),
        Event::Step(step) => {
            let doing = step.intent.unwrap_or_else(|| step.input.to_string());
            writeln!(out, "· {} {doing}", step.tool)
        }
        Event::Stepped {
            ok: false, output, ..
        } => {
            writeln!(
                out,
                "· failed: {}",
                output.lines().next().unwrap_or_default()
            )
        }
        Event::Helper(helper) => {
            let state = match helper.state {
                HelperState::Working => helper.doing.unwrap_or_else(|| "working".into()),
                HelperState::Done => "done".into(),
                HelperState::Failed => "failed".into(),
                HelperState::Stopped => "stopped".into(),
            };
            writeln!(out, "· helper {}: {state}", helper.id)
        }
        Event::Permission(permission) => {
            asked.permission = Some(permission.id);
            let always = if permission.for_session {
                ", :always"
            } else {
                ""
            };
            writeln!(out, "? {}\n  :yes{always} or :no", permission.call)
        }
        Event::Outside(outside) => {
            asked.permission = Some(outside.id);
            let reaches = outside.reaches.join(", ");
            writeln!(
                out,
                "? {} wants to reach outside the job: {reaches}\n  :yes or :no",
                outside.tool
            )
        }
        Event::Unchecked(places) => places.iter().try_for_each(|place| {
            let why = match &place.why {
                Why::Replaced => "another folder is there, nothing in it was touched",
                Why::TooDeep => "too deep to look through",
                Why::Failed(error) => error,
            };
            writeln!(
                out,
                "! look here before you use git: {} ({why})",
                place.path
            )
        }),
        Event::Question(question) => {
            for one in &question.questions {
                writeln!(out, "? {}", one.text)?;
                for option in &one.options {
                    writeln!(out, "  - {}", option.label)?;
                }
            }
            asked.question = Some(question);
            writeln!(out, "  :answer <an option, or words of yours>")
        }
        Event::Withdrawn(_) => {
            *asked = Asked::default();
            Ok(())
        }
        Event::Behind(running) => running
            .iter()
            .try_for_each(|r| writeln!(out, "still running: {}", r.label)),
        Event::Notice(notice) => writeln!(out, "! {notice:?}"),
        Event::Returned(returned) => {
            if let (Some(branch), Some(commit)) = (returned.branch, returned.commit) {
                writeln!(out, "commits are on the branch {branch}, up to {commit}")?;
            }
            for later in returned.run_later {
                let aside = later.aside.map(|to| format!(", moved aside as {to}"));
                writeln!(
                    out,
                    "look at this before you take the work, it may run later: {}{}",
                    later.path,
                    aside.unwrap_or_default()
                )?;
            }
            Ok(())
        }
        Event::Settled(turn) => {
            let ending = match turn.ending {
                Ending::Done => "done",
                Ending::Stopped => "stopped",
                Ending::Failed => "failed",
            };
            let paid = match turn.paid {
                Some(Paid::Account) => ", on your account",
                Some(Paid::Key) => ", on your key",
                None => "",
            };
            writeln!(
                out,
                "— {ending}: {} tokens in, {} out, {} of helpers, ${:.4} at list price{paid}",
                turn.usage.input, turn.usage.output, turn.usage.helpers, turn.usage.cost_usd
            )?;
            turn.error
                .map_or(Ok(()), |error| writeln!(out, "! {error}"))
        }
        Event::Closed(Some(why)) => writeln!(out, "! omp ended: {why}"),
        Event::Heard(_)
        | Event::Working
        | Event::Stepped { .. }
        | Event::Waiting { .. }
        | Event::Closed(None) => Ok(()),
    }
}
