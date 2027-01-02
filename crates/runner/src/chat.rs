//! One conversation in the terminal, through the engine the product uses. It is for developers, to try the engine by
//! hand, and no interface for people: the app is that.
//!
//! A line is said to the agent as written. A line that starts with ":" is for this program.

use std::{
    collections::HashMap,
    io::{BufRead, Write},
    path::PathBuf,
    time::Duration,
};
use tokio::sync::mpsc;
use vera_protocol::{AccountId, Ask, ConversationId};
use vera_runner::{
    Answer, Approval, Chains, Config, Decision, Ending, Engine, Event, HelperState, Job, Mode,
    Paid, Permissions, Question, Walls, Why, consent,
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
    /// What the commands of the job may reach: `*`, the whole internet, `host`, `host:port` or `localhost:port`.
    /// Repeatable: what is given takes the place of `*`.
    #[arg(long, default_value = vera_runner::INTERNET)]
    allow: Vec<String>,
    #[arg(
        long,
        value_delimiter = ',',
        default_value = "read,glob,grep,edit,write,bash,ask,give_file,task,wait,describe_changes,answer_comment,open_pull_request"
    )]
    tools: Vec<String>,
    /// What the agent does before it asks: `always`, `commands` or `never`.
    #[arg(long, default_value = "always", value_parser = approval)]
    approval: Approval,
    /// `ask`, as `--approval` says; `auto`, which decides by itself; or `yolo`, which asks nothing.
    #[arg(long, default_value = "ask", value_parser = mode)]
    mode: Mode,
    /// The model that decides in auto, `provider/model`: a small fast one of `--models` by default.
    #[arg(long)]
    judge: Option<String>,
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

fn mode(value: &str) -> Result<Mode, String> {
    match value {
        "ask" => Ok(Mode::Ask),
        "auto" => Ok(Mode::Auto),
        "yolo" => Ok(Mode::Yolo),
        other => Err(format!("{other} is not ask, auto or yolo")),
    }
}

/// What waits for the person.
#[derive(Default)]
struct Asked {
    permission: Option<String>,
    /// Not all of the permission that waits could be shown: it can only be refused.
    refuse_only: bool,
    /// The input of each step, which is what a permission of it allows.
    inputs: HashMap<String, String>,
    question: Option<Question>,
}

pub async fn run(omp: PathBuf, chat: Chat) -> anyhow::Result<()> {
    let job = Job {
        folder: chat.folder.canonicalize()?,
        settings: chat.settings.map(std::fs::read_to_string).transpose()?,
        models: chat.models.map(std::fs::read_to_string).transpose()?,
        model: chat.model,
        chains: Chains {
            check: chat.judge.into_iter().collect(),
            ..Chains::default()
        },
        tools: chat.tools,
        reach: chat.allow,
        branch: chat.branch,
        in_place: chat.in_place,
        project: None,
        shared: false,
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
    let permissions = Permissions { mode: chat.mode };
    engine.permit(conversation, permissions);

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
                        (":yes", _) if asked.refuse_only && asked.permission.is_some() => {
                            println!("not all of it is shown: :no");
                            Ok(())
                        }
                        (":yes" | ":no", _) => match asked.permission.take() {
                            Some(id) => {
                                let decision = match line.as_str() {
                                    ":yes" => Decision::Allow,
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
                            running.iter().for_each(|r| println!("{} ({} s)", consent::plain(&r.label), r.seconds));
                        }),
                        _ => engine.say(person, conversation, &job, &line).await,
                    };
                    if let Err(error) = done {
                        println!("! {}", consent::plain(&error.to_string()));
                    }
                }
                // The end of what is typed: the work in hand is finished first.
                None => ended = true,
            },
            Some(one) = happened.recv() => {
                // No server to hand a file to: the agent is told at once.
                if let vera_runner::Event::Handing(handing) = &one.event {
                    engine
                        .given(person, conversation, &handing.id, vera_runner::Handed::NotSent)
                        .await?;
                }
                show(&mut std::io::stdout().lock(), one.event, &mut asked)?;
            }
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

/// Writes an event to the terminal. All of it goes through [`consent::plain`] in one place, so that nothing a model
/// or a tool wrote can move the cursor, clear the screen or change the order in which a question is read.
fn show(out: &mut impl Write, event: Event, asked: &mut Asked) -> std::io::Result<()> {
    let mut text = Vec::new();
    describe(&mut text, event, asked)?;
    out.write_all(consent::plain(&String::from_utf8_lossy(&text)).as_bytes())?;
    out.flush()
}

/// A permission as [`consent`] shows it.
fn permission(out: &mut impl Write, ask: Ask, asked: &mut Asked) -> std::io::Result<()> {
    let Ask::Permission {
        call,
        input,
        reaches,
        lasts: None,
        cut,
        ..
    } = ask
    else {
        return Ok(());
    };
    asked.refuse_only = cut.is_some();
    writeln!(out, "? {call}")?;
    if !input.is_empty() {
        writeln!(out, "{input}")?;
    }
    if !reaches.is_empty() {
        writeln!(out, "  outside the job: {}", reaches.join(", "))?;
    }
    match cut {
        Some(_) => writeln!(out, "  part of it is not shown here: :no"),
        None => writeln!(out, "  :yes or :no"),
    }
}

fn describe(mut out: &mut impl Write, event: Event, asked: &mut Asked) -> std::io::Result<()> {
    match event {
        Event::Text(text) => write!(out, "{text}"),
        Event::Said(_) => writeln!(out),
        Event::Step(step) => {
            asked.inputs.insert(step.id, step.input.to_string());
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
        Event::Judged(judged) => {
            let what = if judged.asked { "asks" } else { "allows" };
            writeln!(
                out,
                "~ {what} {} {}: {:?} ({} ms)",
                judged.tool, judged.input, judged.grounds, judged.ms
            )
        }
        Event::Permission(one) => {
            let input = one.step.as_ref().and_then(|step| asked.inputs.get(step));
            let ask = consent::call(
                one.step.clone(),
                &one.call,
                input.map(String::as_str),
                one.why,
                one.same,
            );
            asked.permission = Some(one.id);
            permission(&mut out, ask, asked)
        }
        Event::Outside(outside) => {
            let ask = consent::outside(&outside.tool, &outside.reaches, false);
            asked.permission = Some(outside.id);
            permission(&mut out, ask, asked)
        }
        Event::Connected(to) => to.iter().try_for_each(|c| {
            writeln!(
                out,
                "· connected to {}:{}, {} bytes sent, {} received",
                c.host, c.port, c.sent, c.received
            )
        }),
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
        Event::Review(review) => writeln!(out, "· {} files changed", review.files.len()),
        Event::Published { branch, url } => {
            writeln!(out, "published the branch {branch} {}", url.unwrap_or_default())
        }
        // The engine's own to answer.
        Event::Publish { .. } => Ok(()),
        Event::Returned(returned) => {
            if let (Some(branch), Some(commit)) = (returned.branch, returned.commit) {
                writeln!(out, "commits are on the branch {branch}, up to {commit}")?;
            }
            if returned.more > 0 {
                writeln!(out, "and {} more files that may run later", returned.more)?;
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
        Event::Handing(handing) => writeln!(out, "· made {}", handing.name),
        Event::Heard(_)
        | Event::Give(_)
        // The engine's own.
        | Event::Gate(_)
        | Event::Working
        | Event::Stepped { .. }
        | Event::Waiting { .. }
        // Never offered here: this trial has no shared folders.
        | Event::Propose(_)
        | Event::Closed(None) => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn the_terminal_shows_what_is_allowed_and_no_control_character() {
        let mut asked = Asked::default();
        let mut out = Vec::new();
        let hidden = "rm -r .\u{1b}[2J\u{202e}\r";
        let step = vera_runner::Step {
            id: "1".into(),
            tool: "bash".into(),
            intent: Some(hidden.into()),
            input: serde_json::json!({ "command": "rm -r ." }),
        };
        let permission = vera_runner::Permission {
            id: "p".into(),
            step: Some("1".into()),
            call: hidden.into(),
            why: None,
            same: None,
        };
        for event in [
            Event::Text(hidden.into()),
            Event::Step(step),
            Event::Permission(permission),
        ] {
            show(&mut out, event, &mut asked).unwrap();
        }
        let shown = String::from_utf8(out).unwrap();
        assert!(!shown.contains(['\u{1b}', '\u{202e}', '\r']), "{shown:?}");
        assert!(shown.contains(r#"{"command":"rm -r ."}"#), "{shown}");
        assert!(!asked.refuse_only);
        // Too long to show whole: it says so, and takes no yes.
        let reaches = vec!["x".repeat(20_000), "~/.ssh".into()];
        let outside = vera_runner::Outside {
            id: "o".into(),
            tool: "read".into(),
            reaches,
        };
        let mut out = Vec::new();
        show(&mut out, Event::Outside(outside), &mut asked).unwrap();
        assert!(asked.refuse_only);
        assert!(String::from_utf8(out).unwrap().contains("not shown"));
    }
}
