//! A scripted model, so the tests cost nothing and give the same result every time, and keep what a model receives.
//!
//! It follows the last message that is not the agent's or a tool's: one step for each line that starts with `@@`.
//! `@@tool {json}` calls a tool, `@@say text` ends the turn, `@@hang` never answers the first time and ends the turn
//! when asked again. A message without a script gets "ok".

use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

#[derive(Clone)]
pub struct Model {
    port: u16,
    asked: Arc<Mutex<Vec<Value>>>,
    /// The `authorization` of every request for an answer.
    proofs: Arc<Mutex<Vec<String>>>,
    /// The key the service asks for.
    pub key: String,
    /// The messages already left without an answer once.
    hung: Arc<Mutex<Vec<String>>>,
    /// After a notice of the runner it goes on with the script, making again the call that was cut.
    again: Arc<std::sync::atomic::AtomicBool>,
}

impl Model {
    pub async fn start() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let model = Self {
            port: listener.local_addr().unwrap().port(),
            asked: Arc::default(),
            proofs: Arc::default(),
            key: format!("sk-real-{}", uuid::Uuid::new_v4().simple()),
            hung: Arc::default(),
            again: Arc::default(),
        };
        let serving = model.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serving.clone().serve(stream));
            }
        });
        model
    }

    /// The `models.yml` that makes this model `scripted/scripted`, written as JSON.
    pub fn listing(&self) -> String {
        json!({ "providers": { "scripted": {
            "baseUrl": format!("http://127.0.0.1:{}/v1", self.port),
            "apiKey": self.key,
            "api": "openai-completions",
            "models": [{ "id": "scripted", "name": "Scripted", "reasoning": false,
                "cost": { "input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0 } }],
        } } })
        .to_string()
    }

    /// The listing with one provider more, which only Vera's look at a call asks, as it asks the gateway of the
    /// person's accounts. It answers that nothing leaves, unless the call says that money moves.
    #[allow(dead_code)]
    pub fn judged(&self) -> String {
        let mut listing: Value = serde_json::from_str(&self.listing()).unwrap();
        listing["providers"]["looks"] = json!({
            "baseUrl": format!("http://127.0.0.1:{}", self.port),
            "apiKey": self.key,
            "transport": "pi-native",
            "api": "openai-completions",
            "models": [{ "id": "claude-haiku-9", "name": "Looks", "reasoning": false,
                "cost": { "input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0 } }],
        });
        listing.to_string()
    }

    /// The same, as a model that sees pictures.
    #[allow(dead_code)]
    pub fn seeing(&self) -> String {
        let mut listing: Value = serde_json::from_str(&self.listing()).unwrap();
        listing["providers"]["scripted"]["models"][0]["input"] = json!(["text", "image"]);
        listing.to_string()
    }

    /// What opened each request for an answer.
    pub fn proofs(&self) -> Vec<String> {
        self.proofs.lock().unwrap().clone()
    }

    /// From now on a notice of the runner is not a script: the one before it goes on from the first call without a
    /// result.
    #[allow(dead_code)]
    pub fn again(&self) {
        self.again.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    /// Every request for an answer, as it arrived.
    pub fn asked(&self) -> Vec<Value> {
        self.asked.lock().unwrap().clone()
    }

    async fn serve(self, stream: TcpStream) {
        let mut stream = BufReader::new(stream);
        let mut head = String::new();
        let mut length = 0;
        let mut line = String::new();
        loop {
            line.clear();
            if stream.read_line(&mut line).await.unwrap_or(0) == 0 {
                return;
            }
            if line == "\r\n" {
                break;
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse().unwrap();
            }
            head.push_str(&line);
        }
        let mut body = vec![0; length];
        if stream.read_exact(&mut body).await.is_err() {
            return;
        }
        let (kind, answer) = if head.contains("/v1/pi/stream") {
            let body: Value = serde_json::from_slice(&body).unwrap();
            let call = body["context"]["messages"][0]["content"].as_str().unwrap();
            let call = &call[call.rfind("<call ").unwrap_or_default()..];
            let kind = if call.contains("sends-money") {
                "payment"
            } else {
                "none"
            };
            let said = json!({ "kind": kind, "why": "resta qui" }).to_string();
            let message = json!({ "message": {
                "content": [{ "type": "text", "text": said }],
                "stopReason": "stop",
                "usage": { "cost": { "total": 0.00001 } },
            } });
            ("application/json", message.to_string())
        } else if head.contains("/v1/pi/models") {
            let list = json!({ "models": [{ "id": "claude-haiku-9", "provider": "looks" }] });
            ("application/json", list.to_string())
        } else if head.starts_with("POST") && head.contains("/chat/completions") {
            let body: Value = serde_json::from_slice(&body).unwrap();
            let proof = head.lines().find_map(|l| {
                let (name, value) = l.split_once(':')?;
                name.eq_ignore_ascii_case("authorization")
                    .then(|| value.trim().to_owned())
            });
            self.proofs.lock().unwrap().push(proof.unwrap_or_default());
            let again = self.again.load(std::sync::atomic::Ordering::Relaxed);
            let mut reply = reply(body["messages"].as_array().unwrap(), again);
            self.asked.lock().unwrap().push(body);
            if let Reply::Hang(said) = &reply {
                let first = {
                    let mut hung = self.hung.lock().unwrap();
                    let first = !hung.contains(said);
                    hung.push(said.clone());
                    first
                };
                if first {
                    // Held open until the test is over.
                    std::future::pending::<()>().await;
                }
                reply = Reply::Say("ok".into());
            }
            let answer = events(&reply);
            ("text/event-stream", answer)
        } else {
            let list =
                json!({ "object": "list", "data": [{ "id": "scripted", "object": "model" }] });
            ("application/json", list.to_string())
        };
        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
            answer.len()
        );
        // omp may give up on a request, when it is stopped.
        let _ = stream.get_mut().write_all(response.as_bytes()).await;
        let _ = stream.get_mut().shutdown().await;
    }
}

pub fn text(content: &Value) -> String {
    match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

enum Reply {
    Say(String),
    Call(String, String),
    Hang(String),
}

fn reply(messages: &[Value], again: bool) -> Reply {
    let nothing = Reply::Say("ok".into());
    // What omp says by itself, as that the folder it works in is another, is not a script either.
    let note = |said: &str| {
        said.contains("<vera-notice>")
            || said.starts_with("<system-reminder>")
                && !said.lines().any(|line| line.starts_with("@@"))
    };
    let Some(at) = messages.iter().rposition(|m| {
        !["assistant", "tool", "system"]
            .iter()
            .any(|r| m["role"] == *r)
            && !(again && note(&text(&m["content"])))
    }) else {
        return nothing;
    };
    let done = messages[at + 1..]
        .iter()
        .filter(|m| match again {
            // The notice that the work moved to a folder is a step too: the script goes on past what it was at.
            true => {
                m["role"] == "tool" || text(&m["content"]).contains("you now work in the folder")
            }
            false => m["tool_calls"].as_array().is_some_and(|c| !c.is_empty()),
        })
        .count();
    let said = text(&messages[at]["content"]);
    let Some(step) = said.lines().filter(|l| l.starts_with("@@")).nth(done) else {
        return nothing;
    };
    match step[2..].split_once(' ').unwrap_or((&step[2..], "{}")) {
        ("say", words) => Reply::Say(words.into()),
        ("hang", _) => Reply::Hang(said.clone()),
        (tool, arguments) => Reply::Call(tool.into(), arguments.into()),
    }
}

fn events(reply: &Reply) -> String {
    static CALLS: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
    let (delta, finish) = match reply {
        Reply::Say(words) => (json!({ "role": "assistant", "content": words }), "stop"),
        Reply::Hang(_) => unreachable!("answered above"),
        Reply::Call(tool, arguments) => {
            let call = CALLS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            // `@@tool#id` calls it with that id, as a model that gives one again does.
            let (tool, id) = match tool.split_once('#') {
                Some((tool, id)) => (tool, id.to_owned()),
                None => (tool.as_str(), format!("call_{call}")),
            };
            let call = json!({ "index": 0, "id": id, "type": "function",
                "function": { "name": tool, "arguments": arguments } });
            (
                json!({ "role": "assistant", "tool_calls": [call] }),
                "tool_calls",
            )
        }
    };
    let chunks = [
        json!([{ "index": 0, "delta": delta, "finish_reason": null }]),
        json!([{ "index": 0, "delta": {}, "finish_reason": finish }]),
        json!([]),
    ];
    let usage = json!({ "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 });
    let mut events = String::new();
    for (at, choices) in chunks.into_iter().enumerate() {
        let mut chunk = json!({ "id": "chatcmpl", "object": "chat.completion.chunk", "created": 0,
            "model": "scripted", "choices": choices });
        if at == 2 {
            chunk["usage"] = usage.clone();
        }
        events.push_str(&format!("data: {chunk}\n\n"));
    }
    events.push_str("data: [DONE]\n\n");
    events
}
