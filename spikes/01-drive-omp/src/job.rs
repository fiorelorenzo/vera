//! One running omp session, seen from the program that drives it.

use std::{
    path::Path,
    sync::{Arc, Condvar, Mutex},
    thread,
    time::{Duration, Instant},
};

use omp_rpc::*;
use serde_json::{Value, json};

pub type Fail = Box<dyn std::error::Error + Send + Sync>;

/// Every frame omp sent, in order, with a way to wait for the next one.
#[derive(Default)]
struct Log {
    frames: Mutex<Vec<Value>>,
    news: Condvar,
}

pub struct Job {
    pub client: Arc<Client>,
    pub id: String,
    log: Arc<Log>,
}

pub struct Setup<'a> {
    pub cwd: &'a Path,
    pub home: Option<&'a Path>,
    pub sessions: &'a Path,
    pub model: &'a str,
    pub id: Option<String>,
    /// Settings of this run, laid over the person's and never written to their files.
    pub settings: Value,
    pub bridge: Option<&'a Path>,
    pub tools: Vec<HostTool>,
}

impl Job {
    pub fn start(setup: Setup) -> Result<Self, Fail> {
        let id = setup.id.unwrap_or_else(uuid);
        std::fs::create_dir_all(setup.sessions)?;
        let overlay = setup.sessions.join(format!("{id}.yml"));
        // JSON is valid YAML.
        std::fs::write(&overlay, setup.settings.to_string())?;
        let mut extra: Vec<std::ffi::OsString> = vec![
            "--mode".into(),
            "rpc-ui".into(),
            "--config".into(),
            overlay.into(),
            "--no-extensions".into(),
            "--no-context-files".into(),
            "--only-mcp".into(),
            "none".into(),
        ];
        if let Some(bridge) = setup.bridge {
            extra.extend(["-e".into(), bridge.into()]);
        }
        let options = LaunchOptions {
            // A version manager's shim depends on the person's home, which the checks replace.
            executable: std::env::var_os("OMP_BIN").map(Into::into),
            model: Some(setup.model.into()),
            session_dir: Some(setup.sessions.into()),
            session_id: Some(id.clone()),
            no_skills: true,
            no_rules: true,
            extra_args: extra,
            ..LaunchOptions::default()
        };
        let mut process = options.process();
        process.current_dir(setup.cwd);
        if let Some(home) = setup.home {
            process
                .env("HOME", home)
                .env("PI_CODING_AGENT_DIR", home.join("agent"));
        }
        let (client, events) = Client::spawn(
            process,
            ClientOptions {
                tools: setup.tools,
                ..ClientOptions::default()
            },
        )?;
        let log = Arc::new(Log::default());
        let sink = log.clone();
        thread::spawn(move || {
            for event in events {
                let frame = match event {
                    Event::Notification(n) => serde_json::to_value(n).unwrap_or(Value::Null),
                    Event::Undecodable { raw, error } => {
                        json!({"type": "UNDECODABLE", "raw": raw, "error": error})
                    }
                    Event::UnmatchedResponse(r) => {
                        json!({"type": "UNMATCHED", "raw": format!("{r:?}")})
                    }
                };
                sink.frames.lock().unwrap().push(frame);
                sink.news.notify_all();
            }
        });
        Ok(Self {
            client: Arc::new(client),
            id,
            log,
        })
    }

    pub fn mark(&self) -> usize {
        self.log.frames.lock().unwrap().len()
    }

    pub fn since(&self, mark: usize) -> Vec<Value> {
        self.log.frames.lock().unwrap()[mark..].to_vec()
    }

    /// The first frame after `mark` that `wanted` accepts.
    pub fn wait(
        &self,
        mark: usize,
        what: &str,
        seconds: u64,
        wanted: impl Fn(&Value) -> bool,
    ) -> Result<Value, Fail> {
        let end = Instant::now() + Duration::from_secs(seconds);
        let mut at = mark;
        let mut frames = self.log.frames.lock().unwrap();
        loop {
            if let Some(found) = frames[at..].iter().find(|f| wanted(f)) {
                return Ok(found.clone());
            }
            at = frames.len();
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                let kinds: Vec<_> = frames[mark..]
                    .iter()
                    .filter_map(|f| f["type"].as_str())
                    .collect();
                return Err(format!("no {what} in {seconds}s, saw {kinds:?}").into());
            }
            frames = self.log.news.wait_timeout(frames, left).unwrap().0;
        }
    }

    pub fn say(&self, text: impl Into<String>) -> Result<Option<bool>, Fail> {
        let ack = self.client.call(&PromptCommand {
            message: text.into(),
            images: None,
            streaming_behavior: None,
        })?;
        Ok(ack.agent_invoked)
    }

    /// Says something and waits until nothing can wake the session any more.
    pub fn run(&self, text: impl Into<String>, seconds: u64) -> Result<Vec<Value>, Fail> {
        let mark = self.mark();
        self.say(text)?;
        self.wait(mark, "end of the work", seconds, |f| {
            f["type"] == "session_settled"
                || (f["type"] == "prompt_result" && f["sessionSettled"] == true)
        })?;
        Ok(self.since(mark))
    }

    pub fn answer(&self, body: Value) -> Result<(), Fail> {
        Ok(self.client.send(&RpcInbound::from_value(body)?)?)
    }

    /// Messages with their role and text, as the model will read them.
    pub fn transcript(&self) -> Result<Vec<(String, String)>, Fail> {
        Ok(self
            .client
            .get_messages()?
            .into_iter()
            .map(|m| {
                let v = serde_json::to_value(m).unwrap_or(Value::Null);
                let role = v["customType"]
                    .as_str()
                    .or(v["role"].as_str())
                    .unwrap_or("?")
                    .to_owned();
                (role, text(&v["content"]))
            })
            .collect())
    }
}

pub fn text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => parts
            .iter()
            .map(|p| p["text"].as_str().unwrap_or(""))
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

pub fn uuid() -> String {
    std::fs::read_to_string("/proc/sys/kernel/random/uuid")
        .expect("a uuid from the kernel")
        .trim()
        .to_owned()
}
