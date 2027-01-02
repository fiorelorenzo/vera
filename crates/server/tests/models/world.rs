//! A server with the account service and stand-ins for every provider, and what a person and a runner do with it.

use crate::{
    fresh::Fresh,
    kit::{Server, person, program},
};
use openidconnect::reqwest;
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use vera_protocol::{AccountId, SpaceKind};

/// Long enough for a busy machine; a test that waits it out has failed.
const PATIENCE: Duration = Duration::from_secs(60);
const MASTER: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

/// The account service with stand-ins behind it, in a process of its own, and what the server needs beside it.
pub struct Service {
    process: Child,
    pub url: String,
    pub stand_in: String,
    pub secret: String,
    /// What it wrote in its log.
    pub log: Arc<Mutex<Vec<String>>>,
    /// The master keys and the switched off providers.
    pub folder: PathBuf,
}

fn bun() -> PathBuf {
    let bun = std::env::var_os("VERA_BUN").map_or_else(
        || {
            PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../services/accounts/node_modules/.bin/bun")
        },
        PathBuf::from,
    );
    assert!(
        bun.is_file(),
        "no bun at {}: run `pnpm install`, which brings the one of the account service",
        bun.display()
    );
    bun
}

impl Service {
    pub fn start() -> Self {
        let script =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../services/accounts/test/world.ts");
        let mut process = Command::new(bun())
            .arg(script)
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let log: Arc<Mutex<Vec<String>>> = Arc::default();
        let kept = log.clone();
        let errors = BufReader::new(process.stderr.take().unwrap());
        std::thread::spawn(move || {
            for line in errors.lines().map_while(Result::ok) {
                eprintln!("{line}");
                kept.lock().unwrap().push(line);
            }
        });
        let mut line = String::new();
        BufReader::new(process.stdout.take().unwrap())
            .read_line(&mut line)
            .unwrap();
        let said: Value = serde_json::from_str(&line).expect("the account service did not start");
        let text = |name: &str| said[name].as_str().unwrap().to_owned();
        let folder = std::env::temp_dir().join(format!("vera-models-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("master"), MASTER).unwrap();
        std::fs::write(folder.join("off"), "").unwrap();
        Self {
            url: text("service"),
            stand_in: text("standIn"),
            secret: text("secret"),
            process,
            log,
            folder,
        }
    }

    /// A server process that uses this service.
    pub fn server(&self, t: &Fresh) -> Server {
        self.server_with(t, &[])
    }

    pub fn server_with(&self, t: &Fresh, set: &[(&str, &str)]) -> Server {
        self.server_at(t, set, "127.0.0.1:0")
    }

    /// The same, listening at `address`: one started again where another was.
    pub fn server_at(&self, t: &Fresh, set: &[(&str, &str)], address: &str) -> Server {
        let mut command = program(t);
        command.envs(set.iter().copied());
        command
            // All that the server and what it calls say, less the connections themselves, which drown a failure.
            .env("RUST_LOG", "debug,hyper=info,hyper_util=info,h2=info")
            .env("VERA_ACCOUNTS_URL", &self.url)
            .env("VERA_ACCOUNTS_SECRET", &self.secret)
            .env("VERA_MASTER_KEYS", self.folder.join("master"))
            .env("VERA_PROVIDERS_OFF", self.folder.join("off"))
            .args(["serve", "--listen", address]);
        Server::spawn(command)
    }
}

impl Service {
    /// Ends the account service, as when it crashes.
    pub fn stop(&mut self) {
        drop(self.process.stdin.take());
        let _ = self.process.wait();
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        // Closing its input ends it, and it takes its home with it.
        drop(self.process.stdin.take());
        let _ = self.process.wait();
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

pub struct World {
    pub t: Fresh,
    pub service: Service,
    pub server: Server,
    pub http: reqwest::Client,
}

/// A person signed in on a device.
pub struct Person {
    pub account: AccountId,
    pub session: String,
}

/// What a sensible person types at a question of omp.
fn reply(question: &Value, account: &str) -> String {
    let words = question["message"].as_str().unwrap().to_lowercase();
    let placeholder = question["placeholder"].as_str().unwrap_or_default();
    if question["allowEmpty"] == true {
        String::new()
    } else if words.contains("email address") {
        format!("{account}@example.com")
    } else if words.contains("sent to your email") || words.contains("authenticator") {
        "123456".into()
    } else if words.contains("enter 1, 2") {
        "1".into()
    } else if words.contains("start url") {
        "https://studio-nord.awsapps.com/start".into()
    } else if words == "enter region" {
        "us-east-1".into()
    } else if words.contains("account id") {
        "0".repeat(32)
    } else if words.contains("gateway id") {
        "default".into()
    } else if placeholder.starts_with("ksk_") {
        format!("ksk_{account}")
    } else {
        format!("key-{account}")
    }
}

impl World {
    pub async fn new() -> Self {
        Self::with(&[]).await
    }

    /// With these variables for the server besides the usual ones.
    pub async fn with(set: &[(&str, &str)]) -> Self {
        let t = Fresh::new().await;
        let service = Service::start();
        let server = service.server_with(&t, set);
        Self {
            t,
            service,
            server,
            http: reqwest::Client::new(),
        }
    }

    pub async fn end(self) {
        drop((self.server, self.service));
        self.t.end().await;
    }

    pub async fn person(&self, name: &str) -> Person {
        let (account, session) = person(&self.t, name).await;
        Person { account, session }
    }

    /// One request of a device to `server`: the status and what was said.
    pub async fn on(
        &self,
        server: &Server,
        session: &str,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let url = format!("http://{}{path}", server.address);
        let mut request = self
            .http
            .request(method.parse().unwrap(), url)
            .bearer_auth(session);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let answer = request.send().await.unwrap();
        let status = answer.status().as_u16();
        let text = answer.text().await.unwrap();
        (status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    pub async fn api(
        &self,
        session: &str,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        self.on(&self.server, session, method, path, body).await
    }

    /// Says something to the stand-ins and reads what they saw.
    pub async fn stand_in(&self, said: Value) -> Value {
        let url = format!("{}/__control", self.service.stand_in);
        let answer = self.http.post(url).json(&said).send().await.unwrap();
        answer.json().await.unwrap()
    }

    pub async fn set(&self, settings: Value) {
        self.stand_in(json!({ "settings": settings })).await;
    }

    /// The person's browser opens a sign-in page, signs in as `account`, and is sent back: the address it is sent to.
    pub async fn browse(&self, url: &str, account: &str) -> String {
        let said = self
            .stand_in(json!({ "browse": { "url": url, "account": account } }))
            .await;
        said["back"].as_str().unwrap().to_owned()
    }

    pub async fn start_sign_in(&self, person: &Person, body: Value) -> Value {
        let (status, view) = self
            .api(&person.session, "POST", "/api/models/sign-ins", Some(body))
            .await;
        assert_eq!(status, 201, "{view}");
        view
    }

    pub async fn type_in(&self, person: &Person, id: &Value, typed: Value) {
        let path = format!("/api/models/sign-ins/{}", id.as_str().unwrap());
        let (status, said) = self.api(&person.session, "POST", &path, Some(typed)).await;
        assert_eq!(status, 204, "{said}");
    }

    /// The sign-in once `wanted` holds of it.
    pub async fn until(
        &self,
        server: &Server,
        person: &Person,
        mut view: Value,
        wanted: impl Fn(&Value) -> bool,
    ) -> Value {
        let end = Instant::now() + PATIENCE;
        while !wanted(&view) {
            assert!(Instant::now() < end, "still {view}");
            assert_eq!(view["status"], "working", "{view}");
            let path = format!(
                "/api/models/sign-ins/{}?seen={}",
                view["id"].as_str().unwrap(),
                view["version"]
            );
            let (status, next) = self.on(server, &person.session, "GET", &path, None).await;
            assert_eq!(status, 200, "{next}");
            view = next;
        }
        view
    }

    /// Goes through a sign-in to its end as a person does, on whatever it shows and asks.
    pub async fn walk(
        &self,
        person: &Person,
        account: &str,
        way: &str,
        answers: &[&str],
        mut body: Value,
    ) -> Value {
        body["way"] = way.into();
        let mut view = self.start_sign_in(person, body).await;
        let mut answers = answers.iter();
        let (mut shown, mut asked) = (String::new(), 0);
        let mut back = None;
        while view["status"] == "working" {
            let url = view["show"]["url"].as_str().unwrap_or_default().to_owned();
            if !url.is_empty() && url != shown {
                shown = url.clone();
                if url.contains("redirect_uri=") || url.contains("callback_url=") {
                    back = Some(self.browse(&url, account).await);
                } else {
                    let words = format!(
                        "{url} {}",
                        view["show"]["instructions"].as_str().unwrap_or_default()
                    );
                    self.stand_in(json!({ "approve": { "shown": words, "account": account } }))
                        .await;
                }
            }
            let version = view["version"].as_i64().unwrap();
            if !view["ask"].is_null() && version > asked {
                let typed = answers
                    .next()
                    .map_or_else(|| reply(&view["ask"], account), |a| (*a).to_owned());
                self.type_in(person, &view["id"], json!({ "answer": typed }))
                    .await;
                asked = version;
            } else if view["paste"] == true && !shown.is_empty() && version > asked {
                // The return address, or the code the provider's page shows.
                let pasted = back.clone().unwrap_or_else(|| format!("code-{account}"));
                self.type_in(person, &view["id"], json!({ "paste": pasted }))
                    .await;
                asked = version;
            }
            let path = format!(
                "/api/models/sign-ins/{}?seen={version}",
                view["id"].as_str().unwrap()
            );
            let (status, next) = self.api(&person.session, "GET", &path, None).await;
            assert_eq!(status, 200, "{next}");
            view = next;
        }
        view
    }

    /// A sign-in that ends connected: the account's id.
    pub async fn connect(&self, person: &Person, account: &str, way: &str) -> String {
        let view = self.walk(person, account, way, &[], json!({})).await;
        assert_eq!(view["status"], "connected", "{way}: {view}");
        view["account"].as_str().unwrap().to_owned()
    }

    pub async fn accounts(&self, person: &Person) -> Vec<Value> {
        let (status, listed) = self
            .api(&person.session, "GET", "/api/models/accounts", None)
            .await;
        assert_eq!(status, 200, "{listed}");
        listed.as_array().unwrap().clone()
    }

    /// The token a runner of the person gets for a job of their own.
    pub async fn token(&self, person: &Person) -> Value {
        let spaces = self.t.db.spaces(person.account).await.unwrap();
        let own = spaces
            .iter()
            .find(|s| s.kind == SpaceKind::Personal)
            .unwrap();
        let (status, token) = self
            .api(
                &person.session,
                "POST",
                "/api/models/token",
                Some(json!({ "space": own.id })),
            )
            .await;
        assert_eq!(status, 200, "{token}");
        token
    }

    /// The first model the account lists, as a request names it.
    pub async fn model(&self, person: &Person, account: &str, containing: &str) -> String {
        let path = format!("/api/models/accounts/{account}/models");
        let (status, models) = self.api(&person.session, "GET", &path, None).await;
        assert_eq!(status, 200, "{models}");
        let id = models
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|m| m["id"].as_str())
            .find(|id| id.contains(containing))
            .unwrap();
        id.to_owned()
    }

    /// One model call of a runner, in the wire form of the provider.
    pub async fn ask(&self, server: &Server, token: &str, model: &str) -> reqwest::Response {
        let (provider, _) = model.split_once('/').unwrap();
        let path = if provider.split('~').next() == Some("anthropic") {
            "v1/messages"
        } else {
            "v1/chat/completions"
        };
        let url = format!("http://{}/model/{provider}/{path}", server.address);
        let body = json!({ "model": model, "max_tokens": 50, "stream": true,
            "messages": [{ "role": "user", "content": "the-words-of-the-job" }] });
        self.http
            .post(url)
            .bearer_auth(token)
            .json(&body)
            .send()
            .await
            .unwrap()
    }

    pub async fn answered(&self, token: &str, model: &str) -> (u16, String) {
        let answer = self.ask(&self.server, token, model).await;
        let status = answer.status().as_u16();
        (status, answer.text().await.unwrap())
    }

    /// The bearers the stand-ins got with model calls.
    pub async fn bearers(&self) -> Vec<String> {
        let seen = self.stand_in(json!({})).await;
        seen["calls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["bearer"].as_str().unwrap().to_owned())
            .collect()
    }
}

/// An answer under way: what came of it, and when it ended.
pub fn drain(answer: reqwest::Response) -> tokio::task::JoinHandle<(String, Instant)> {
    tokio::spawn(async move {
        let mut answer = answer;
        let mut text = Vec::new();
        // Cut, the body ends or breaks off: either way it is over.
        while let Ok(Some(chunk)) = answer.chunk().await {
            text.extend_from_slice(&chunk);
        }
        (String::from_utf8_lossy(&text).into_owned(), Instant::now())
    })
}
