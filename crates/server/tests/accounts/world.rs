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
    let start = format!("com.letsrebase.vera://signin?{name}=");
    link.strip_prefix(&start)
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
            http: reqwest::Client::new(),
        }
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

    /// A page to change how the account of this device signs in, as the app asks for it.
    pub async fn page(&self, token: &str) -> String {
        let (status, page) = self.api("POST", "/api/pages", Some(token), None).await;
        assert_eq!(status, 200);
        page["url"].as_str().unwrap().to_string()
    }

    /// Opens the page and proves there, with a passkey, that the person of its account is at it.
    pub async fn confirmed(&mut self, tab: &Tab, url: &str) {
        self.browser.visit(tab, url).await;
        self.browser.press(tab, "prove").await;
        self.browser
            .until(tab, "document.querySelector('button[data-do=\"create\"]')")
            .await;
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

    /// A new person takes an invitation with a passkey, in a browser of their own.
    pub async fn newcomer(&mut self, name: &str) -> Tab {
        let link = self
            .invitation(&format!("{}@example.com", name.to_lowercase()))
            .await;
        let tab = self.browser.person().await;
        self.browser.visit(&tab, &link).await;
        self.browser.write(&tab, name).await;
        self.browser.press(&tab, "create").await;
        assert_eq!(
            self.browser.done(&tab).await,
            "com.letsrebase.vera://signin"
        );
        tab
    }

    /// What the app does: opens the browser with a challenge, and turns the code it gets back into a session.
    pub async fn sign_in(&mut self, tab: &Tab, device: &str, kind: &str) -> SignedIn {
        let verifier = uuid::Uuid::new_v4().simple().to_string();
        self.visit(tab, &format!("/signin?challenge={}", challenge(&verifier)))
            .await;
        self.browser.press(tab, "enter").await;
        let link = self.browser.done(tab).await;
        self.exchange(of_link(&link, "code"), &verifier, device, kind)
            .await
            .unwrap_or_else(|status| panic!("the code was refused: {status}"))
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
        let url = format!("http://{}{path}", self.server.address);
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
