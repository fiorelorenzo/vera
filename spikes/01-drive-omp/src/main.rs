//! Drives a real omp over RPC and checks what the product needs from it.
//!
//! `cargo run` uses a scripted model and costs nothing. `cargo run -- --real <model>` adds one turn on a real one.

mod job;

use std::{
    io::{BufRead, BufReader},
    path::{Path, PathBuf},
    process::{Command as Process, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use job::{Fail, Job, Setup, text};
use omp_rpc::*;
use serde_json::{Map, Value, json};

struct World {
    root: PathBuf,
    home: PathBuf,
    bridge: PathBuf,
}

impl World {
    fn project(&self, name: &str) -> Result<PathBuf, Fail> {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir)?;
        if !dir.join(".git").exists() {
            std::fs::write(dir.join("README.md"), format!("# {name}\n"))?;
            sh(
                &dir,
                "git init -q && git add -A && git -c user.name=spike -c user.email=spike@example.com commit -qm start",
            )?;
        }
        Ok(dir)
    }

    fn setup<'a>(&'a self, cwd: &'a Path, settings: Value) -> Setup<'a> {
        Setup {
            cwd,
            home: Some(&self.home),
            sessions: self.root.join("sessions").leak_path(),
            model: "spike/scripted",
            id: None,
            settings,
            bridge: None,
            tools: Vec::new(),
        }
    }
}

trait LeakPath {
    fn leak_path(self) -> &'static Path;
}
impl LeakPath for PathBuf {
    fn leak_path(self) -> &'static Path {
        Box::leak(self.into_boxed_path())
    }
}

fn sh(dir: &Path, line: &str) -> Result<String, Fail> {
    let out = Process::new("sh")
        .arg("-c")
        .arg(line)
        .current_dir(dir)
        .output()?;
    let all = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    if out.status.success() {
        Ok(all)
    } else {
        Err(all.into())
    }
}

fn need(ok: bool, why: impl Into<String>) -> Result<(), Fail> {
    if ok { Ok(()) } else { Err(why.into().into()) }
}

/// Quiet defaults: nothing is sent out, nobody hears other sessions of the computer.
fn quiet() -> Value {
    // A real turn runs on the person's login, and omp takes their settings with it.
    json!({"dev": {"autoqa": false}, "memory": {"backend": "off"}, "advisor": {"enabled": false}, "goal": {"enabled": false}, "task": {"crossInstance": false}, "tools": {"approvalMode": "yolo"}})
}

fn merged(mut base: Value, over: Value) -> Value {
    for (key, value) in over.as_object().cloned().unwrap_or_default() {
        match (&mut base[&key], value) {
            (Value::Object(have), Value::Object(more)) => have.extend(more),
            (slot, value) => *slot = value,
        }
    }
    base
}

// ---- checks ----

fn starts(w: &World) -> Result<String, Fail> {
    let dir = w.project("start")?;
    let at = Instant::now();
    let job = Job::start(w.setup(&dir, quiet()))?;
    let ready = at.elapsed();
    let state = job.client.call(&GetStateCommand {})?;
    need(
        state.session_id == job.id,
        "the session did not take the id we gave it",
    )?;
    let frames = job.run("@@say hello", 30)?;
    need(
        !frames.iter().any(|f| f["type"] == "UNDECODABLE"),
        "a frame the types do not cover",
    )?;
    Ok(format!(
        "ready in {} ms, protocol v{}, our own session id kept",
        ready.as_millis(),
        job.client.protocol_version()
    ))
}

fn permission(w: &World) -> Result<String, Fail> {
    let dir = w.project("permission")?;
    let job = Job::start(w.setup(
        &dir,
        merged(quiet(), json!({"tools": {"approvalMode": "always-ask"}})),
    ))?;
    let mut asked = String::new();
    for (allow, file) in [(false, "no.txt"), (true, "yes.txt")] {
        let mark = job.mark();
        job.say(format!(
            "@@write {{\"path\":\"{file}\",\"content\":\"x\"}}\n@@say done"
        ))?;
        let q = job.wait(mark, "request for permission", 30, |f| {
            f["type"] == "extension_ui_request" && f["method"] == "select"
        })?;
        let options: Vec<String> = q["options"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|o| o.as_str().or(o["label"].as_str()).unwrap_or("").to_owned())
            .collect();
        let pick = options
            .iter()
            .find(|o| {
                if allow {
                    o.to_lowercase().starts_with("approve")
                        || o.to_lowercase().starts_with("allow")
                        || o.to_lowercase().starts_with("yes")
                } else {
                    o.to_lowercase().starts_with("deny")
                        || o.to_lowercase().starts_with("no")
                        || o.to_lowercase().starts_with("reject")
                }
            })
            .ok_or_else(|| format!("no such answer among {options:?}"))?
            .clone();
        asked = format!(
            "answers offered {options:?}, tool call named: {}",
            q["toolCallId"].is_string()
        );
        job.answer(json!({"type": "extension_ui_response", "id": q["id"], "value": pick}))?;
        job.wait(mark, "end of the turn", 30, |f| {
            f["type"] == "prompt_result"
        })?;
        need(
            dir.join(file).exists() == allow,
            format!("{file}: the answer was not respected"),
        )?;
    }
    Ok(asked)
}

fn question(w: &World) -> Result<String, Fail> {
    let dir = w.project("question")?;
    let job = Job::start(w.setup(&dir, quiet()))?;
    job.client.call(&SetAskDialogCommand { enabled: true })?;
    let mut forms = Vec::new();
    for script in [
        r#"@@ask {"questions":[{"id":"color","question":"Which one?","options":[{"label":"Blue"},{"label":"Green"}],"recommended":0}]}"#,
        r#"@@ask {"html":"<form><p>Which one?</p><label><input type=radio name=color value=blue> Blue</label><label><input type=radio name=color value=green> Green</label></form>"}"#,
    ] {
        let mark = job.mark();
        job.say(format!("{script}\n@@say done"))?;
        // omp also sends requests that want no answer, such as a new title.
        let q = job.wait(mark, "question", 30, |f| {
            f["type"] == "extension_ui_request"
                && matches!(f["method"].as_str(), Some("ask" | "form" | "select"))
        })?;
        let method = q["method"].as_str().unwrap_or("?").to_owned();
        job.answer(match method.as_str() {
			"ask" => json!({"type": "extension_ui_response", "id": q["id"], "answers": [{"id": q["questions"][0]["id"], "selectedOptions": ["Green"]}]}),
			"form" => json!({"type": "extension_ui_response", "id": q["id"], "data": {"color": "green"}}),
			_ => json!({"type": "extension_ui_response", "id": q["id"], "value": "Green"}),
		})?;
        job.wait(mark, "end of the turn", 30, |f| {
            f["type"] == "prompt_result"
        })?;
        forms.push(method);
    }
    let read = job
        .transcript()?
        .into_iter()
        .filter(|(role, t)| role == "toolResult" && t.to_lowercase().contains("green"))
        .count();
    need(read == 2, format!("{read} answers of 2 reached the model"))?;
    Ok(format!(
        "arrives as {forms:?}, the answer reaches the model"
    ))
}

fn stop(w: &World) -> Result<String, Fail> {
    let dir = w.project("stop")?;
    let job = Job::start(w.setup(&dir, quiet()))?;
    let mark = job.mark();
    job.say("@@bash {\"command\":\"sleep 5; echo late > late.txt\"}\n@@say end")?;
    job.wait(mark, "running tool", 20, |f| {
        f["type"] == "tool_execution_start"
    })?;
    std::thread::sleep(Duration::from_millis(500));
    let at = Instant::now();
    job.client.call(&AbortCommand {})?;
    let took = at.elapsed();
    std::thread::sleep(Duration::from_secs(6));
    need(
        !dir.join("late.txt").exists(),
        "the command went on after the stop",
    )?;
    job.run("@@say still here", 30)?;
    Ok(format!(
        "stopped in {} ms, the command really ended, the job still answers",
        took.as_millis()
    ))
}

/// Words that look like commands stay words.
fn literal(w: &World) -> Result<String, Fail> {
    let dir = w.project("literal")?;
    std::fs::write(dir.join("secret.txt"), "INSIDE-THE-FILE")?;
    let job = Job::start(Setup {
        bridge: Some(&w.bridge),
        ..w.setup(&dir, quiet())
    })?;
    let words = [
        "/compact now",
        "!touch ran-1",
        "$ print(open('ran-2','w'))",
        "read @secret.txt please",
        "/say hello",
    ];
    for said in words {
        let mark = job.mark();
        job.say(format!("/say {}", json!({"text": said})))?;
        // Not "agent_end": the settling of this turn would come later and look like the end of the next one.
        job.wait(mark, "end of the work", 30, |f| {
            f["type"] == "session_settled"
        })?;
    }
    let users: Vec<String> = job
        .transcript()?
        .into_iter()
        .filter(|(r, _)| r == "user")
        .map(|(_, t)| t)
        .collect();
    need(
        users.iter().map(|t| t.replace('\u{2060}', "")).eq(words),
        format!("the record says {users:?}"),
    )?;
    let asked = std::fs::read_to_string(w.home.join("agent/asked.jsonl"))?;
    let seen: Vec<Value> = asked
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    need(
        words.iter().all(|word| {
            seen.iter()
                .filter_map(Value::as_str)
                .any(|t| t == *word || t.ends_with(&format!("\n{word}")))
        }),
        "the model did not read the words as written",
    )?;
    need(
        !dir.join("ran-1").exists() && !dir.join("ran-2").exists(),
        "something was run",
    )?;
    let opened = asked.contains("INSIDE-THE-FILE")
        || job
            .client
            .get_messages()?
            .into_iter()
            .any(|m| serde_json::to_string(&m).is_ok_and(|t| t.contains("INSIDE-THE-FILE")));
    need(!opened, "a named file was opened by itself")?;
    // The same while it works. omp queues the text with the joiner, so a waiting message is taken back in that form.
    let mark = job.mark();
    job.say("@@bash {\"command\":\"sleep 2\"}\n@@say end")?;
    job.wait(mark, "running tool", 20, |f| {
        f["type"] == "tool_execution_start"
    })?;
    let waiting = "then open @secret.txt";
    job.say(format!(
        "/say {}",
        json!({"text": waiting, "deliverAs": "followUp"})
    ))?;
    let take = |message: String| {
        job.client.call(&RemoveQueuedMessageCommand {
            message,
            queue: QueuedMessageQueue::FollowUp,
        })
    };
    need(
        !take(waiting.into())?.removed,
        "the queue holds the plain words, the joiner is not needed here",
    )?;
    need(
        take(waiting.replace('@', "\u{2060}@"))?.removed,
        "a waiting message with a file name could not be taken back",
    )?;
    job.say(format!(
        "/say {}",
        json!({"text": "look at @secret.txt now", "deliverAs": "steer"})
    ))?;
    job.wait(mark, "end of the work", 40, |f| {
        f["type"] == "session_settled" || f["sessionSettled"] == true
    })?;
    let asked = std::fs::read_to_string(w.home.join("agent/asked.jsonl"))?;
    need(
        asked.contains("look at @secret.txt now\"")
            && !asked.contains("INSIDE-THE-FILE")
            && !asked.contains(waiting),
        "words written during the work were changed or opened",
    )?;
    // The same words sent as a plain prompt, to know what the bridge protects from.
    let plain = job.say("/session")?;
    Ok(format!(
        "five phrases reach the model as written and no file is opened by itself; without the bridge \"/session\" is taken as a command: {}",
        plain == Some(false)
    ))
}

fn queue(w: &World) -> Result<String, Fail> {
    let dir = w.project("queue")?;
    let job = Job::start(w.setup(&dir, quiet()))?;
    let mark = job.mark();
    job.say("@@bash {\"command\":\"sleep 2; echo slow\"}\n@@say end")?;
    job.wait(mark, "running tool", 20, |f| {
        f["type"] == "tool_execution_start"
    })?;
    job.client.call(&FollowUpCommand {
        message: "take this back".into(),
        images: None,
    })?;
    job.client.call(&FollowUpCommand {
        message: "@@say afterwards".into(),
        images: None,
    })?;
    let gone = job.client.call(&RemoveQueuedMessageCommand {
        message: "take this back".into(),
        queue: QueuedMessageQueue::FollowUp,
    })?;
    need(gone.removed, "a waiting message could not be taken back")?;
    // Last, because a message that enters the work puts the running command behind and the queue moves on at once.
    job.client.call(&SteerCommand {
        message: "@@say heard you".into(),
        images: None,
    })?;
    job.wait(mark, "end of the work", 40, |f| {
        f["type"] == "session_settled" || f["sessionSettled"] == true
    })?;
    let said: Vec<String> = job
        .transcript()?
        .into_iter()
        .filter(|(r, _)| r == "assistant")
        .map(|(_, t)| t)
        .filter(|t| !t.is_empty())
        .collect();
    need(
        said.iter().any(|t| t.contains("heard you"))
            && said.iter().any(|t| t.contains("afterwards")),
        format!("answers were {said:?}"),
    )?;
    Ok("a message enters mid-work, one waits its turn, one is taken back".into())
}

fn subagents(w: &World) -> Result<String, Fail> {
    let dir = w.project("subagents")?;
    let job = Job::start(w.setup(&dir, quiet()))?;
    job.client.call(&SetSubagentSubscriptionCommand {
        level: SubagentSubscriptionLevel::Progress,
    })?;
    let mark = job.mark();
    let item = |name: &str, task: &str| json!({"name": name, "agent": "task", "task": task, "solutionSpace": "given"});
    let call = json!({"context": "Test.", "i": "Trying", "tasks": [
        item("Quick", "@@bash {\"command\":\"echo quick\"}\n@@say quick result"),
        item("Slow", "@@bash {\"command\":\"sleep 60\"}\n@@say slow result"),
        item("Guided", "@@bash {\"command\":\"sleep 3\"}\n@@say not guided"),
    ]});
    job.say(format!("@@task {call}\n@@say started"))?;
    job.wait(mark, "three helpers", 40, |f| {
        f["type"] == "subagent_lifecycle" && f["payload"]["id"] == "Guided"
    })?;
    std::thread::sleep(Duration::from_millis(1500));
    let list = serde_json::to_value(job.client.call(&GetSubagentsCommand {})?)?;
    let names: Vec<_> = list
        .as_array()
        .or(list["subagents"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|s| s["id"].as_str())
        .collect();
    need(
        names.contains(&"Slow") && names.contains(&"Guided"),
        format!("listed {names:?}"),
    )?;
    job.client.call(&SteerSubagentCommand {
        subagent_id: "Guided".into(),
        message: "@@say guided by the person".into(),
    })?;
    let stop = job.client.call(&CancelSubagentCommand {
        subagent_id: "Slow".into(),
    })?;
    need(
        serde_json::to_value(stop)?.to_string().contains("true"),
        "a helper could not be stopped",
    )?;
    job.wait(mark, "end of the work", 60, |f| {
        f["type"] == "session_settled"
    })?;
    let frames = job.since(mark);
    let ends: Vec<String> = frames
        .iter()
        .filter(|f| f["type"] == "subagent_lifecycle" && f["payload"]["status"] != "started")
        .map(|f| {
            format!(
                "{} {}",
                f["payload"]["id"].as_str().unwrap_or("?"),
                f["payload"]["status"].as_str().unwrap_or("?")
            )
        })
        .collect();
    let all = job
        .transcript()?
        .into_iter()
        .map(|(r, t)| format!("[{r}] {t}"))
        .collect::<Vec<_>>()
        .join("\n");
    need(
        all.contains("quick result"),
        "the result did not come back to the job",
    )?;
    need(
        all.contains("guided by the person"),
        format!("steering had no effect: {ends:?}"),
    )?;
    let inside = job.client.call(&GetSubagentMessagesCommand {
        subagent_id: Some("Quick".into()),
        session_file: None,
        from_byte: None,
    })?;
    Ok(format!(
        "{ends:?}, a finished one leaves omp's list, progress frames {}, transcript of one: {} entries",
        frames
            .iter()
            .filter(|f| f["type"] == "subagent_progress")
            .count(),
        serde_json::to_value(inside)?["entries"]
            .as_array()
            .map_or(0, Vec::len)
    ))
}

/// What `/job-report` lists right now.
fn report(job: &Job) -> Result<Vec<Value>, Fail> {
    let mark = job.mark();
    job.say("/job-report")?;
    let f = job.wait(mark, "report", 10, |f| {
        f["method"] == "setStatus" && f["statusKey"] == "job-report"
    })?;
    Ok(serde_json::from_str(
        f["statusText"].as_str().unwrap_or("[]"),
    )?)
}

fn background(w: &World) -> Result<String, Fail> {
    let dir = w.project("background")?;
    let job = Job::start(Setup {
        bridge: Some(&w.bridge),
        ..w.setup(&dir, quiet())
    })?;
    // A command the agent waits for goes behind when somebody writes.
    let mark = job.mark();
    job.say("@@bash {\"command\":\"sleep 4; echo AWAITED\"}\n@@say end")?;
    job.wait(mark, "running tool", 20, |f| {
        f["type"] == "tool_execution_start"
    })?;
    job.client.call(&SteerCommand {
        message: "@@say heard you".into(),
        images: None,
    })?;
    let first = job.wait(mark, "end of the turn", 30, |f| {
        f["type"] == "prompt_result"
    })?;
    let waiting = report(&job)?;
    need(
        first["sessionSettled"] == false && waiting.len() == 1,
        format!("the turn hid the awaited command: {first} {waiting:?}"),
    )?;
    job.wait(mark, "end of the work", 40, |f| {
        f["type"] == "session_settled"
    })?;
    need(
        job.transcript()?
            .iter()
            .any(|(r, t)| r == "async-result" && t.contains("AWAITED")),
        "the result did not wake the job",
    )?;
    // A command left behind on purpose is not work in progress for omp.
    let mark = job.mark();
    job.say("@@bash {\"command\":\"(sleep 5; echo LEFT-BEHIND) &\"}\n@@say it runs behind")?;
    let left = job.wait(mark, "end of the turn", 30, |f| {
        f["type"] == "prompt_result"
    })?;
    let seen = report(&job)?;
    std::thread::sleep(Duration::from_secs(7));
    let told = job
        .transcript()?
        .iter()
        .any(|(r, t)| r != "user" && r != "toolResult" && t.contains("LEFT-BEHIND"));
    Ok(format!(
        "an awaited command wakes the job when it ends; one left with & is called finished by omp: {}, seen by our report: {}, its end wakes the job: {told}",
        left["sessionSettled"] == true,
        !seen.is_empty()
    ))
}

fn service(w: &World) -> Result<String, Fail> {
    let dir = w.project("service")?;
    let job = Job::start(w.setup(&dir, quiet()))?;
    job.run("@@bash {\"command\":\"echo READY-NOW; sleep 300\",\"name\":\"web\",\"ready\":{\"log\":\"READY-NOW\"}}\n@@read {\"path\":\"proc://\"}\n@@say up", 60)?;
    let listed = job
        .transcript()?
        .into_iter()
        .any(|(r, t)| r == "toolResult" && t.contains("web [service]"));
    job.run(
        "@@write {\"path\":\"proc://web/kill\",\"content\":\"\"}\n@@say stopped",
        60,
    )?;
    need(listed, "the service was not listed")?;
    Ok("a server stays up between turns, is listed and is stopped".into())
}

/// Two sessions of the same computer, with omp's own messages.
fn native_messages(w: &World) -> Result<String, Fail> {
    let (a_dir, b_dir) = (w.project("native-a")?, w.project("native-b")?);
    let open = merged(quiet(), json!({"task": {"crossInstance": true}}));
    let a = Job::start(w.setup(&a_dir, open.clone()))?;
    let b = Job::start(w.setup(&b_dir, open.clone()))?;
    std::thread::sleep(Duration::from_secs(3));
    let pid = b.client.pid().ok_or("no pid")?;
    let mark = b.mark();
    a.run(
        format!(
            "@@write {{\"path\":\"agent://{pid}\",\"content\":\"from the first job\"}}\n@@say sent"
        ),
        60,
    )?;
    let got = b.wait(mark, "message", 30, |f| f["type"] == "irc_message")?;
    need(
        got.to_string().contains("from the first job"),
        "the message arrived empty",
    )?;
    // Anybody on the computer is visible, whatever the project. The list can be late by a few seconds.
    let mut sees = false;
    for _ in 0..5 {
        a.run("@@read {\"path\":\"agent://peers?all\"}\n@@say listed", 60)?;
        sees = a
            .transcript()?
            .into_iter()
            .any(|(r, t)| r == "toolResult" && t.contains("native-b"));
        if sees {
            break;
        }
        std::thread::sleep(Duration::from_secs(1));
    }
    need(sees, "the other project was not visible")?;
    // A session that is closed cannot be reached.
    drop(b);
    std::thread::sleep(Duration::from_secs(1));
    a.run(
        format!("@@write {{\"path\":\"agent://{pid}\",\"content\":\"are you there\"}}\n@@say sent"),
        60,
    )?;
    let refused = a
        .transcript()?
        .into_iter()
        .rev()
        .find(|(r, _)| r == "toolResult")
        .map(|(_, t)| t)
        .unwrap_or_default();
    need(
        refused.contains("No live omp instance") || refused.contains("Failed"),
        format!("unexpected: {refused}"),
    )?;
    // With the switch off nobody is seen.
    let c = Job::start(w.setup(&a_dir, quiet()))?;
    c.run("@@read {\"path\":\"agent://peers?all\"}\n@@say listed", 60)?;
    let hidden = !c
        .transcript()?
        .into_iter()
        .any(|(r, t)| r == "toolResult" && t.contains("native-a"));
    need(hidden, "the switch does not isolate")?;
    Ok(format!(
        "works between live sessions; one project sees another; a closed session answers \"{}\"; the switch isolates",
        refused.lines().next().unwrap_or("")
    ))
}

type Post = Arc<Mutex<Vec<(String, String, String, bool)>>>;

/// The product's own tool: the sender is known by the server, never declared by the model.
fn message_tool(from: &str, post: Post) -> HostTool {
    let from = from.to_owned();
    let schema: Map<String, Value> =
        json!({"type": "object", "required": ["to", "text"], "properties": {
		"to": {"type": "string", "description": "Name of the job"}, "text": {"type": "string"},
		"asks": {"type": "boolean", "description": "An answer is needed"}}})
        .as_object()
        .cloned()
        .unwrap_or_default();
    HostTool::new("message_job", "Writes to another job of the same project. Use it to ask, to hand something over or to warn.", schema, move |args, _| {
		let get = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
		if get("to") == "Accounts" {
			return Err("That job belongs to another project. Messages stay inside the project.".into());
		}
		post.lock().unwrap().push((from.clone(), get("to"), get("text"), args.get("asks") == Some(&Value::Bool(true))));
		Ok(format!("Delivered to {}.", get("to")).into())
	})
	.load_mode(ToolLoadMode::Essential)
}

fn deliver(job: &Job, from: &str, body: &str, asks: bool) -> Result<Option<bool>, Fail> {
    job.say(format!(
        "/job-message {}",
        json!({"id": "m1", "from": from, "title": from, "text": body, "asks": asks})
    ))
}

/// The same exchange through the product: another computer, a closed session, a wall between projects.
fn our_messages(w: &World) -> Result<String, Fail> {
    let (a_dir, b_dir) = (w.project("ours-a")?, w.project("ours-b")?);
    let post: Post = Arc::default();
    let start = |dir, name: &str, id: Option<String>, home| {
        Job::start(Setup {
            id,
            home: Some(home),
            bridge: Some(&w.bridge),
            tools: vec![message_tool(name, post.clone())],
            ..w.setup(dir, quiet())
        })
    };
    // Two homes stand for two computers: they share nothing but the server.
    let other = w.root.join("home-2");
    std::fs::create_dir_all(other.join("agent"))?;
    std::fs::copy(
        w.home.join("agent/models.yml"),
        other.join("agent/models.yml"),
    )?;
    let a = start(&a_dir, "Catalogue", None, &w.home)?;
    let b = start(&b_dir, "Website", None, &other)?;
    let b_id = b.id.clone();
    b.run("@@say the page is ready on the test address", 30)?;
    // The second one is closed: no process, no cost.
    Arc::into_inner(b.client)
        .ok_or("client still shared")?
        .close()?;
    a.run("@@message_job {\"to\":\"Website\",\"text\":\"Which address has the page?\",\"asks\":true}\n@@say asked", 30)?;
    let (from, _, body, asks) = post.lock().unwrap().pop().ok_or("nothing was sent")?;
    let at = Instant::now();
    let b = start(&b_dir, "Website", Some(b_id), &other)?;
    let mark = b.mark();
    deliver(
        &b,
        &from,
        &format!(
            "{body}\n@@message_job {{\"to\":\"Catalogue\",\"text\":\"test.example.com\"}}\n@@say answered"
        ),
        asks,
    )?;
    b.wait(mark, "answer", 40, |f| f["type"] == "session_settled")?;
    let woke = at.elapsed();
    let roles = b.transcript()?;
    need(
        roles.iter().any(|(_, t)| t.contains("the page is ready")),
        "the closed session came back without its past",
    )?;
    need(
        roles
            .iter()
            .any(|(r, t)| r == "job-message" && t.contains("Which address")),
        format!(
            "the message is not marked as another job's: {:?}",
            roles.iter().map(|r| &r.0).collect::<Vec<_>>()
        ),
    )?;
    need(
        !roles
            .iter()
            .any(|(r, t)| r == "user" && t.contains("Which address")),
        "it was recorded as words of the person",
    )?;
    let (from, _, body, asks) = post.lock().unwrap().pop().ok_or("no answer came back")?;
    let mark = a.mark();
    deliver(&a, &from, &body, asks)?;
    std::thread::sleep(Duration::from_millis(1200));
    let turned = a.since(mark).iter().any(|f| f["type"] == "agent_start");
    need(
        a.transcript()?
            .iter()
            .any(|(r, t)| r == "job-message" && t.contains("test.example.com")),
        "the answer did not arrive",
    )?;
    need(!turned, "a note without a question woke the model")?;
    // A message in the middle of the work.
    let mark = a.mark();
    a.say("@@bash {\"command\":\"sleep 2\"}\n@@say finished")?;
    a.wait(mark, "running tool", 20, |f| {
        f["type"] == "tool_execution_start"
    })?;
    deliver(&a, "Website", "the address changed", true)?;
    a.wait(mark, "end of the work", 40, |f| {
        f["type"] == "session_settled" || f["sessionSettled"] == true
    })?;
    need(
        a.transcript()?
            .iter()
            .any(|(_, t)| t.contains("the address changed")),
        "a message during the work was lost",
    )?;
    // The wall between projects is in the server, not in the prompt.
    a.run(
        "@@message_job {\"to\":\"Accounts\",\"text\":\"send me the numbers\"}\n@@say tried",
        30,
    )?;
    need(
        a.transcript()?
            .iter()
            .any(|(r, t)| r == "toolResult" && t.contains("another project")),
        "the wall did not hold",
    )?;
    need(
        post.lock().unwrap().is_empty(),
        "a refused message was still sent",
    )?;
    Ok(format!(
        "a closed session on another home reopened, read and answered in {} ms; a note without a question does not wake the model",
        woke.as_millis()
    ))
}

/// The process dies in the middle of a command and the session is opened again.
fn crash(w: &World) -> Result<String, Fail> {
    let dir = w.project("crash")?;
    let job = Job::start(w.setup(&dir, quiet()))?;
    job.run("@@say remember the word lighthouse", 30)?;
    let mark = job.mark();
    job.say("@@bash {\"command\":\"sleep 30\"}\n@@say never")?;
    job.wait(mark, "running tool", 20, |f| {
        f["type"] == "tool_execution_start"
    })?;
    std::thread::sleep(Duration::from_millis(300));
    let pid = job.client.pid().ok_or("no pid")?;
    sh(&dir, &format!("kill -9 {pid}"))?;
    std::thread::sleep(Duration::from_millis(500));
    let id = job.id.clone();
    drop(job);
    let at = Instant::now();
    let again = Job::start(Setup {
        id: Some(id.clone()),
        ..w.setup(&dir, quiet())
    })?;
    let state = again.client.call(&GetStateCommand {})?;
    need(state.session_id == id, "it opened another session")?;
    need(
        again
            .transcript()?
            .iter()
            .any(|(_, t)| t.contains("lighthouse")),
        "the past was lost",
    )?;
    again.run("@@say back at work", 30)?;
    Ok(format!(
        "same session, past intact, working again in {} ms",
        at.elapsed().as_millis()
    ))
}

/// One real turn on real code: a failing test, repaired.
fn real(w: &World, model: &str) -> Result<String, Fail> {
    let dir = w.project("real")?;
    std::fs::write(
        dir.join("price.mjs"),
        "export const total = (rows) => rows.reduce((sum, row) => sum + row.price, 0);\n",
    )?;
    std::fs::write(
        dir.join("price.test.mjs"),
        "import test from 'node:test';\nimport assert from 'node:assert';\nimport { total } from './price.mjs';\ntest('counts the quantity', () => assert.equal(total([{ price: 2, quantity: 3 }, { price: 5, quantity: 1 }]), 11));\n",
    )?;
    need(
        sh(&dir, "node --test").is_err(),
        "the test should fail at first",
    )?;
    let at = Instant::now();
    let job = Job::start(Setup {
        home: None,
        model,
        ..w.setup(&dir, quiet())
    })?;
    let mark = job.mark();
    job.run(
        "The test in price.test.mjs fails. Fix price.mjs, not the test, and run `node --test`.",
        240,
    )?;
    let frames = job.since(mark);
    sh(&dir, "node --test")?;
    let stats = serde_json::to_value(job.client.call(&GetSessionStatsCommand {})?)?;
    let tools: Vec<_> = frames
        .iter()
        .filter(|f| f["type"] == "tool_execution_start")
        .filter_map(|f| f["toolName"].as_str())
        .collect();
    let said = frames
        .iter()
        .rev()
        .find(|f| f["type"] == "message_end" && f["message"]["role"] == "assistant")
        .map(|f| text(&f["message"]["content"]))
        .unwrap_or_default();
    Ok(format!(
        "{model}: repaired in {} s with {tools:?}, list price {}, last words \"{}\"",
        at.elapsed().as_secs(),
        stats["cost"],
        said.lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(90)
            .collect::<String>()
    ))
}

fn main() -> Result<(), Fail> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let real_model = args
        .iter()
        .position(|a| a == "--real")
        .and_then(|i| args.get(i + 1))
        .cloned();
    let only = args
        .iter()
        .position(|a| a == "--only")
        .and_then(|i| args.get(i + 1))
        .cloned();
    let here = Path::new(env!("CARGO_MANIFEST_DIR"));
    let root = std::env::temp_dir().join(format!("drive-omp-{}", std::process::id()));
    let home = root.join("home");
    std::fs::create_dir_all(home.join("agent"))?;
    let mut model = Process::new("bun")
        .arg(here.join("model.ts"))
        .arg(home.join("agent"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut line = String::new();
    BufReader::new(model.stdout.take().ok_or("no output")?).read_line(&mut line)?;
    need(line.trim() == "READY", "the scripted model did not start")?;
    let world = World {
        root: root.clone(),
        home,
        bridge: here.join("bridge.ts"),
    };

    type Check = fn(&World) -> Result<String, Fail>;
    let checks: [(&str, Check); 12] = [
        ("starts and speaks the protocol", starts),
        ("asks permission before a change", permission),
        ("asks the person a question", question),
        ("takes messages while it works", queue),
        ("stops when told", stop),
        ("keeps the person's words as words", literal),
        (
            "starts helpers that can be followed, guided and stopped",
            subagents,
        ),
        ("leaves work behind and comes back to it", background),
        ("keeps a server running", service),
        ("omp's own messages between sessions", native_messages),
        ("our messages between jobs", our_messages),
        ("survives a crash", crash),
    ];
    let mut failed = 0;
    let mut report = Vec::new();
    let mut tell = |name: &str, result: Result<String, Fail>, took: Duration| {
        let (ok, note) = match result {
            Ok(note) => (true, note),
            Err(error) => (false, error.to_string()),
        };
        failed += usize::from(!ok);
        println!(
            "{} {name} ({:.1} s)\n     {note}",
            if ok { "ok  " } else { "FAIL" },
            took.as_secs_f32()
        );
        report.push(json!({"check": name, "ok": ok, "note": note, "seconds": (took.as_secs_f32() * 10.0).round() / 10.0}));
    };
    for (name, check) in checks {
        if only.as_ref().is_some_and(|o| !name.contains(o.as_str())) {
            continue;
        }
        let at = Instant::now();
        tell(name, check(&world), at.elapsed());
    }
    if let Some(m) = &real_model {
        let at = Instant::now();
        tell("a real turn on real code", real(&world, m), at.elapsed());
    }
    drop(tell);
    std::fs::write(
        root.join("report.json"),
        serde_json::to_string_pretty(&report)?,
    )?;
    println!("\n{}", root.join("report.json").display());
    drop(model.stdin.take());
    model.wait()?;
    if failed > 0 {
        return Err(format!("{failed} checks failed").into());
    }
    Ok(())
}
