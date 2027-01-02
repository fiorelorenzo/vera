//! A server with everything around it, and what a person does with it.

use crate::{
    browser::{Browser, Tab},
    fresh::Fresh,
    kit::{Server, program},
    provider::{CLIENT, Provider, SECRET},
    smtp::Mailboxes,
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use openidconnect::reqwest;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::process::{Command, Output};
use vera_protocol::{AccountId, SpaceId};

pub struct World {
    pub t: Fresh,
    pub server: Server,
    /// "http://localhost:…", as the person types it.
    pub origin: String,
    pub mail: Mailboxes,
    pub provider: Provider,
    pub browser: Browser,
    http: reqwest::Client,
}

/// What a device keeps after signing in.
pub struct SignedIn {
    pub token: String,
    pub account: AccountId,
}

/// The secret an app keeps behind the challenge it asks with.
pub fn secret() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// The session of an answer that let somebody in.
pub fn signed_in(status: u16, said: &Value) -> SignedIn {
    assert_eq!((status, said["is"].as_str()), (200, Some("in")), "{said}");
    SignedIn {
        token: said["token"].as_str().unwrap().into(),
        account: serde_json::from_value(said["account"].clone()).unwrap(),
    }
}

/// The environment of the server and of the commands of its administrator.
fn configure(command: &mut Command, origin: &str, mail: &Mailboxes, provider: &Provider) {
    command
        .env("VERA_URL", origin)
        .env("VERA_SMTP", &mail.url)
        .env("VERA_MAIL_FROM", "Vera <vera@example.com>")
        .env("VERA_OIDC_ISSUER", &provider.issuer)
        .env("VERA_OIDC_CLIENT_ID", CLIENT)
        .env("VERA_OIDC_CLIENT_SECRET", SECRET)
        .env("VERA_OIDC_NAME", "Google");
}

/// The challenge an app puts in the address it opens, from the secret it keeps.
pub fn challenge(verifier: &str) -> String {
    BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

/// What the app's link says after `name=`.
pub fn of_link<'a>(link: &'a str, name: &str) -> &'a str {
    link.strip_prefix("com.letsrebase.vera://")
        .and_then(|rest| rest.split_once('?'))
        .and_then(|(_, query)| query.strip_prefix(name)?.strip_prefix('='))
        .unwrap_or_else(|| panic!("not a link back to the app: {link}"))
}

impl World {
    pub async fn new() -> Self {
        Self::with(&[]).await
    }

    pub async fn with(environment: &[(&str, &str)]) -> Self {
        let t = Fresh::new().await;
        let mail = Mailboxes::start().await;
        let provider = Provider::start().await;
        // The address has to be known before the server starts: a passkey belongs to it. A port found free may be
        // taken by another test before the server has it, and then another is tried.
        let started = (0..5).find_map(|_| {
            let port = std::net::TcpListener::bind("127.0.0.1:0")
                .unwrap()
                .local_addr()
                .unwrap()
                .port();
            let origin = format!("http://localhost:{port}");
            let mut command = program(&t);
            configure(&mut command, &origin, &mail, &provider);
            command.envs(environment.iter().copied()).args([
                "serve",
                "--listen",
                &format!("127.0.0.1:{port}"),
            ]);
            Some((Server::try_spawn(command)?, origin))
        });
        let (server, origin) = started.expect("the server did not start");
        Self {
            t,
            server,
            origin,
            mail,
            provider,
            browser: Browser::open().await,
            // Where it is sent is what a test looks at.
            http: reqwest::ClientBuilder::new()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .unwrap(),
        }
    }

    /// Another process of the same server, beside the first or started since: the same database, nothing in memory.
    pub fn another_server(&self, environment: &[(&str, &str)]) -> Server {
        let mut command = program(&self.t);
        configure(&mut command, &self.origin, &self.mail, &self.provider);
        command
            .envs(environment.iter().copied())
            .args(["serve", "--listen", "127.0.0.1:0"]);
        Server::try_spawn(command).expect("the server did not start")
    }

    pub async fn end(self) {
        drop(self.server);
        self.t.end().await;
    }

    /// A command of the server's administrator. It is waited for off the runtime, where the stand-ins it talks to live.
    pub async fn administrator(&self, arguments: &[&str]) -> Output {
        let mut command = program(&self.t);
        configure(&mut command, &self.origin, &self.mail, &self.provider);
        command.args(arguments);
        let done = tokio::task::spawn_blocking(move || command.output());
        done.await.unwrap().unwrap()
    }

    /// The code of a computer that asks to join, looked at and let in by `token`.
    pub async fn let_in(&self, token: &str, code: &Value) {
        let body = json!({ "code": code });
        let (status, seen) = self
            .api("POST", "/api/join/look", Some(token), Some(body))
            .await;
        assert_eq!(status, 200);
        let body = json!({ "request": seen["request"] });
        let (status, _) = self
            .api("POST", "/api/join/approve", Some(token), Some(body))
            .await;
        assert_eq!(status, 200);
    }

    /// The link that reaches the mailbox of `email` when the administrator invites it.
    pub async fn invitation(&self, email: &str) -> String {
        let done = self.administrator(&["invite", "--email", email]).await;
        assert!(done.status.success(), "{done:?}");
        // Nothing of the link comes back to whoever invites.
        assert!(done.stdout.is_empty(), "{done:?}");
        self.mail.invitation(email).await.link()
    }

    pub async fn visit(&mut self, tab: &Tab, path: &str) {
        let url = if path.starts_with("http") {
            path.to_string()
        } else {
            format!("{}{path}", self.origin)
        };
        self.browser.visit(tab, &url).await;
    }

    /// Asks for the numbers to `email`, as the app that keeps `verifier`.
    pub async fn ask_numbers(&self, email: &str, verifier: &str) -> (u16, Value) {
        let body = json!({ "email": email, "challenge": challenge(verifier), "language": "en" });
        self.api("POST", "/api/entry/numbers", None, Some(body))
            .await
    }

    /// The numbers mailed to `email` for the app that keeps `verifier`.
    pub async fn numbers(&self, email: &str, verifier: &str) -> String {
        let (status, said) = self.ask_numbers(email, verifier).await;
        assert_eq!(status, 202, "{said}");
        let mail = self.mail.with(email, &["code to get into Vera"]).await;
        mail.numbers()
    }

    /// What the app sends with what proved its person. `more` is what only some send: a name, an invitation, the word
    /// of a device that had signed itself out.
    pub async fn enter(
        &self,
        proof: Value,
        verifier: &str,
        device: &str,
        kind: &str,
        more: Value,
    ) -> (u16, Value) {
        let mut body = json!({
            "proof": proof,
            "verifier": verifier,
            "device": device,
            "kind": kind,
            "language": "en",
        });
        if let Value::Object(more) = more {
            body.as_object_mut().unwrap().extend(more);
        }
        self.api("POST", "/api/entry", None, Some(body)).await
    }

    /// A person the server knows, or who is invited, gets in on a new device with the numbers mailed to them.
    pub async fn get_in(&self, email: &str, device: &str, kind: &str, more: Value) -> SignedIn {
        let verifier = secret();
        let code = self.numbers(email, &verifier).await;
        let proof = json!({ "numbers": code });
        let (status, said) = self.enter(proof, &verifier, device, kind, more).await;
        signed_in(status, &said)
    }

    /// A new person is invited and gets in on their first device.
    pub async fn newcomer(&mut self, name: &str) -> SignedIn {
        let email = format!("{}@example.com", name.to_lowercase());
        self.invitation(&email).await;
        self.get_in(&email, "Portatile", "desktop", json!({ "name": name }))
            .await
    }

    /// Keeps a fingerprint of the account of `token` in the browser of `tab`, as the app does: asks for the page, and
    /// saves what it brings back.
    pub async fn finger(&mut self, token: &str, tab: &Tab) {
        let (status, page) = self.api("POST", "/api/finger", Some(token), None).await;
        assert_eq!(status, 200, "{page}");
        self.browser.visit(tab, page["url"].as_str().unwrap()).await;
        let link = self.browser.done(tab).await;
        let body = json!({ "code": of_link(&link, "code") });
        let (status, said) = self
            .api("POST", "/api/finger/save", Some(token), Some(body))
            .await;
        assert_eq!(status, 204, "{said}");
    }

    /// What the app does to sign in with the fingerprint: opens the browser with a challenge, and turns the code it
    /// gets back into a session.
    pub async fn sign_in(&mut self, tab: &Tab, device: &str, kind: &str) -> SignedIn {
        let verifier = secret();
        self.visit(tab, &format!("/signin?challenge={}", challenge(&verifier)))
            .await;
        let link = self.browser.done(tab).await;
        self.exchange(of_link(&link, "code"), &verifier, device, kind)
            .await
            .unwrap_or_else(|status| panic!("the code was refused: {status}"))
    }

    /// The link the provider's journey ends with, for an app that opened `url`: gone through without a browser, which
    /// could not open a link of the app.
    pub async fn through_provider(&self, url: &str) -> String {
        let http = &self.http;
        let away = http.get(url).send().await.unwrap();
        let location =
            |answer: &reqwest::Response| answer.headers()["location"].to_str().unwrap().to_string();
        let there = location(&away);
        // The server did not send us away: what it says is the end.
        if !there.starts_with("http") {
            return there;
        }
        let cookie = away.headers()["set-cookie"].to_str().unwrap();
        let cookie = cookie.split(';').next().unwrap().to_string();
        let back = location(&http.get(there).send().await.unwrap());
        let end = http
            .get(back)
            .header("cookie", cookie)
            .send()
            .await
            .unwrap();
        location(&end)
    }

    pub async fn exchange(
        &self,
        code: &str,
        verifier: &str,
        device: &str,
        kind: &str,
    ) -> Result<SignedIn, u16> {
        let body = json!({ "code": code, "verifier": verifier, "name": device, "kind": kind });
        match self.api("POST", "/api/session", None, Some(body)).await {
            (200, said) => Ok(SignedIn {
                token: said["token"].as_str().unwrap().into(),
                account: serde_json::from_value(said["account"].clone()).unwrap(),
            }),
            (status, _) => Err(status),
        }
    }

    /// A request as the app makes it.
    pub async fn api(
        &self,
        method: &str,
        path: &str,
        token: Option<&str>,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut headers = Vec::new();
        let authorization;
        if let Some(token) = token {
            authorization = format!("Bearer {token}");
            headers.push(("authorization", authorization.as_str()));
        }
        let (status, _, said) = self.request(method, path, &headers, body).await;
        (status, serde_json::from_str(&said).unwrap_or(Value::Null))
    }

    /// Any request, with the headers given: the status, the headers and the body of the answer.
    pub async fn request(
        &self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> (u16, reqwest::header::HeaderMap, String) {
        self.request_at(&self.server.address, method, path, headers, body)
            .await
    }

    /// The same, asked to the process that listens at `server`.
    pub async fn request_at(
        &self,
        server: &str,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: Option<Value>,
    ) -> (u16, reqwest::header::HeaderMap, String) {
        let url = format!("http://{server}{path}");
        let mut request = self.http.request(method.parse().unwrap(), url);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body.to_string());
        }
        let answer = request.send().await.unwrap();
        let (status, headers) = (answer.status().as_u16(), answer.headers().clone());
        (status, headers, answer.text().await.unwrap())
    }

    /// A team of `owner`: making one from the app is not there yet.
    pub async fn team(&self, owner: AccountId, name: &str) -> SpaceId {
        self.t.db.make_team(owner, name).await.unwrap()
    }
}
