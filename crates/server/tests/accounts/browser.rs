//! A real Chrome, driven by its own protocol. Every person has a browser context and an authenticator of their own,
//! which makes and keeps passkeys as a phone or a computer does.

use base64::{Engine, prelude::BASE64_STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    process::{Child, Command, Stdio},
    time::Duration,
};
use tokio::{net::TcpStream, time};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async, tungstenite::Message};

/// Long enough for a busy machine; a wait that reaches it has failed.
pub const PATIENCE: Duration = Duration::from_secs(20);

/// Chrome sends no answer and no error to a question that waits for a promise on a page which has only just arrived
/// and is then left for another site: seen with Chrome 156 and 159, on one question in three when the page is a few
/// milliseconds old. The news that the tab has a new page does come, so a question still unanswered this long after
/// that news is over.
const AFTER_LEAVING: Duration = Duration::from_secs(2);

/// What such a question ends with.
const LEFT: &str = "the page was left before it answered";

/// Where Chrome is, unless CHROME_BIN says it.
fn chrome() -> String {
    std::env::var("CHROME_BIN").unwrap_or_else(|_| {
        if cfg!(target_os = "macos") {
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome".into()
        } else if cfg!(windows) {
            "C:/Program Files/Google/Chrome/Application/chrome.exe".into()
        } else {
            "google-chrome".into()
        }
    })
}

pub struct Browser {
    process: Child,
    folder: PathBuf,
    socket: WebSocketStream<MaybeTlsStream<TcpStream>>,
    sent: u64,
    /// What it says it is, kept when the language it asks for is changed.
    agent: String,
}

/// One tab of one person.
#[derive(Clone)]
pub struct Tab {
    context: String,
    session: String,
    authenticator: String,
}

impl Browser {
    pub async fn open() -> Self {
        let folder =
            std::env::temp_dir().join(format!("vera-chrome-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&folder).unwrap();
        let process = Command::new(chrome())
            .args([
                "--headless=new",
                "--remote-debugging-port=0",
                "--no-first-run",
                "--no-default-browser-check",
                // A hosted runner has no user namespaces for its sandbox.
                "--no-sandbox",
                "--use-mock-keychain",
                "--password-store=basic",
            ])
            .arg(format!("--user-data-dir={}", folder.display()))
            .arg("about:blank")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("Chrome did not start: set CHROME_BIN");
        let file = folder.join("DevToolsActivePort");
        // Chrome makes the file first and fills it a moment later.
        let address = time::timeout(PATIENCE, async {
            loop {
                if let Ok(written) = std::fs::read_to_string(&file)
                    && let Some((port, path)) = written.split_once('\n')
                    && path.starts_with('/')
                {
                    return format!("ws://127.0.0.1:{port}{path}");
                }
                time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("Chrome did not say where it listens");
        let (socket, _) = connect_async(address).await.unwrap();
        let mut browser = Self {
            process,
            folder,
            socket,
            sent: 0,
            agent: String::new(),
        };
        let version = browser.call("Browser.getVersion", json!({}), None).await;
        browser.agent = version["userAgent"].as_str().unwrap().to_string();
        browser
    }

    async fn call(&mut self, method: &str, params: Value, session: Option<&str>) -> Value {
        let answer = self.ask(method, params, session).await;
        answer.unwrap_or_else(|error| panic!("{method}: {error}"))
    }

    /// What Chrome answers, or its error.
    async fn ask(
        &mut self,
        method: &str,
        params: Value,
        session: Option<&str>,
    ) -> Result<Value, Value> {
        self.sent += 1;
        let id = self.sent;
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        self.socket
            .send(Message::text(message.to_string()))
            .await
            .unwrap();
        let mut end = time::Instant::now() + PATIENCE;
        let mut left = false;
        loop {
            let Ok(frame) = time::timeout_at(end, self.socket.next()).await else {
                if left {
                    return Err(json!(LEFT));
                }
                panic!("{method} was not answered: {params}");
            };
            let Message::Text(text) = frame.expect("Chrome closed").unwrap() else {
                continue;
            };
            let mut said: Value = serde_json::from_str(&text).unwrap();
            if said["id"] == id {
                return match said.get_mut("error") {
                    Some(error) => Err(error.take()),
                    None => Ok(said["result"].take()),
                };
            }
            // A new page in the tab that was asked: the frames inside a page have a parent.
            if method == "Runtime.evaluate"
                && said["method"] == "Page.frameNavigated"
                && said["sessionId"].as_str() == session
                && said["params"]["frame"].get("parentId").is_none()
            {
                left = true;
                end = end.min(time::Instant::now() + AFTER_LEAVING);
            }
        }
    }

    /// A person with a browser and an authenticator of their own.
    pub async fn person(&mut self) -> Tab {
        let context = self
            .call("Target.createBrowserContext", json!({}), None)
            .await;
        let context = context["browserContextId"].as_str().unwrap().to_string();
        self.open_tab(context).await
    }

    async fn open_tab(&mut self, context: String) -> Tab {
        let target = self
            .call(
                "Target.createTarget",
                json!({ "url": "about:blank", "browserContextId": context }),
                None,
            )
            .await;
        let attached = self
            .call(
                "Target.attachToTarget",
                json!({ "targetId": target["targetId"], "flatten": true }),
                None,
            )
            .await;
        let session = attached["sessionId"].as_str().unwrap().to_string();
        self.call("Page.enable", json!({}), Some(&session)).await;
        self.call("WebAuthn.enable", json!({}), Some(&session))
            .await;
        let authenticator = self.authenticator(&session).await;
        let tab = Tab {
            context,
            session,
            authenticator,
        };
        // Whatever the machine speaks: a test that means Italian says so.
        self.look(&tab, "en", false, 1280).await;
        tab
    }

    /// Another tab of the same browser as `tab`, with the same cookies, and an authenticator of its own: Chrome keeps
    /// them to a tab.
    pub async fn another(&mut self, tab: &Tab) -> Tab {
        self.open_tab(tab.context.clone()).await
    }

    /// The person looks at this tab: a passkey is asked only of the page in front of them.
    pub async fn front(&mut self, tab: &Tab) {
        self.call("Page.bringToFront", json!({}), Some(&tab.session))
            .await;
    }

    async fn authenticator(&mut self, session: &str) -> String {
        let options = json!({
            "protocol": "ctap2",
            "transport": "internal",
            "hasResidentKey": true,
            "hasUserVerification": true,
            "isUserVerified": true,
            "automaticPresenceSimulation": true,
        });
        let added = self
            .call(
                "WebAuthn.addVirtualAuthenticator",
                json!({ "options": options }),
                Some(session),
            )
            .await;
        added["authenticatorId"].as_str().unwrap().to_string()
    }

    /// The person puts away what kept their passkeys and takes up a new, empty one.
    pub async fn replace_authenticator(&mut self, tab: &mut Tab) {
        self.call(
            "WebAuthn.removeVirtualAuthenticator",
            json!({ "authenticatorId": tab.authenticator }),
            Some(&tab.session),
        )
        .await;
        tab.authenticator = self.authenticator(&tab.session).await;
    }

    /// The passkeys of one person arrive on another device of theirs, as a synced passkey does.
    pub async fn sync(&mut self, from: &Tab, to: &Tab) {
        let kept = self
            .call(
                "WebAuthn.getCredentials",
                json!({ "authenticatorId": from.authenticator }),
                Some(&from.session),
            )
            .await;
        for credential in kept["credentials"].as_array().unwrap() {
            self.call(
                "WebAuthn.addCredential",
                json!({ "authenticatorId": to.authenticator, "credential": credential }),
                Some(&to.session),
            )
            .await;
        }
    }

    pub async fn passkeys(&mut self, tab: &Tab) -> usize {
        let kept = self
            .call(
                "WebAuthn.getCredentials",
                json!({ "authenticatorId": tab.authenticator }),
                Some(&tab.session),
            )
            .await;
        kept["credentials"].as_array().unwrap().len()
    }

    /// Has the tab's requests come from `address`, as a server behind a proxy is told.
    pub async fn from(&mut self, tab: &Tab, address: &str) {
        let session = Some(tab.session.as_str());
        self.call("Network.enable", json!({}), session).await;
        let headers = json!({ "headers": { "x-forwarded-for": address } });
        self.call("Network.setExtraHTTPHeaders", headers, session)
            .await;
    }

    /// The languages the browser asks for, its theme and the width of its window.
    pub async fn look(&mut self, tab: &Tab, language: &str, dark: bool, width: u32) {
        let identity = json!({ "userAgent": self.agent, "acceptLanguage": language });
        self.call(
            "Emulation.setUserAgentOverride",
            identity,
            Some(&tab.session),
        )
        .await;
        let theme = if dark { "dark" } else { "light" };
        self.call(
            "Emulation.setEmulatedMedia",
            json!({ "features": [
                { "name": "prefers-color-scheme", "value": theme },
                // A page is looked at as it stands, not on its way in.
                { "name": "prefers-reduced-motion", "value": "reduce" },
            ] }),
            Some(&tab.session),
        )
        .await;
        self.call(
            "Emulation.setDeviceMetricsOverride",
            json!({ "width": width, "height": 844, "deviceScaleFactor": 1, "mobile": false }),
            Some(&tab.session),
        )
        .await;
    }

    /// On the pages `tab` goes to from now on, the browser's own ceremony, `create` or `get`, waits until
    /// `window.letGo()`, as while its person looks for their finger. `window.begun` says that it was asked.
    pub async fn hold(&mut self, tab: &Tab, ceremony: &str) {
        let source = format!(
            "const real = navigator.credentials.{ceremony}.bind(navigator.credentials); \
             const held = new Promise((resolve) => {{ window.letGo = resolve; }}); \
             navigator.credentials.{ceremony} = async (options) => {{ window.begun = true; await held; return real(options); }};"
        );
        self.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({ "source": source }),
            Some(&tab.session),
        )
        .await;
    }

    pub async fn visit(&mut self, tab: &Tab, url: &str) {
        // The page that is there is complete too: it is marked, so that it is not taken for the one asked.
        self.run(tab, "window.leaving = true;").await;
        self.call("Page.navigate", json!({ "url": url }), Some(&tab.session))
            .await;
        self.until(tab, "!window.leaving && document.readyState === 'complete'")
            .await;
    }

    /// Runs the body of an async function in the page and gives what it returns. A page that was left before it
    /// answered does not answer any more: the one that took its place is asked.
    pub async fn run(&mut self, tab: &Tab, body: &str) -> Value {
        for _ in 0..3 {
            if let Some(value) = self.run_once(tab, body).await {
                return value;
            }
        }
        panic!("{body}: {LEFT}, three times");
    }

    /// Nothing when the page was left first, and what it did there is not known.
    async fn run_once(&mut self, tab: &Tab, body: &str) -> Option<Value> {
        let asked = json!({
            "expression": format!("(async () => {{ {body} }})()"),
            "awaitPromise": true,
            "returnByValue": true,
        });
        let answer = self
            .ask("Runtime.evaluate", asked, Some(&tab.session))
            .await;
        let mut answer = match answer {
            Ok(answer) => answer,
            // Chrome says the same itself of a page that had been there for a while.
            Err(error)
                if error == LEFT || error["message"] == "Inspected target navigated or closed" =>
            {
                return None;
            }
            Err(error) => panic!("{body}: {error}"),
        };
        assert!(
            answer.get("exceptionDetails").is_none(),
            "{body}: {}",
            answer["exceptionDetails"]["exception"]["description"]
        );
        Some(answer["result"]["value"].take())
    }

    /// Waits until `condition` holds in the page. The page may be on its way to another one meanwhile.
    pub async fn until(&mut self, tab: &Tab, condition: &str) {
        let asked = json!({ "expression": format!("Boolean({condition})"), "returnByValue": true });
        let start = time::Instant::now();
        while start.elapsed() < PATIENCE {
            let answer = self
                .ask("Runtime.evaluate", asked.clone(), Some(&tab.session))
                .await;
            if answer.is_ok_and(|answer| answer["result"]["value"] == json!(true)) {
                return;
            }
            time::sleep(Duration::from_millis(50)).await;
        }
        let page = self.text(tab).await;
        panic!("never true: {condition}\nthe page says:\n{page}");
    }

    /// What the person reads.
    pub async fn text(&mut self, tab: &Tab) -> String {
        let text = self
            .run(tab, "return document.body?.innerText ?? '';")
            .await;
        text.as_str().unwrap().to_string()
    }

    pub async fn press(&mut self, tab: &Tab, does: &str) {
        let body = format!("document.querySelector('button[data-do=\"{does}\"]').click();");
        // A click that leaves the page has done what it does: it is not pressed again on the next.
        self.run_once(tab, &body).await;
    }

    pub async fn write(&mut self, tab: &Tab, name: &str) {
        let body = format!("document.getElementById('name').value = {};", json!(name));
        self.run(tab, &body).await;
    }

    /// Waits for the page to be done, and gives the link that opens the app.
    pub async fn done(&mut self, tab: &Tab) -> String {
        let link = "(document.getElementById('done') ? !document.getElementById('done').hidden \
                    : document.querySelector('main[data-go]') !== null)";
        self.until(tab, link).await;
        let link = self
            .run(
                tab,
                "return document.querySelector('a.button').getAttribute('href');",
            )
            .await;
        link.as_str().unwrap().to_string()
    }

    /// Waits for the page to say what went wrong.
    pub async fn problem(&mut self, tab: &Tab) -> String {
        self.until(tab, "!document.getElementById('problem').hidden")
            .await;
        let said = self
            .run(
                tab,
                "return document.getElementById('problem').textContent;",
            )
            .await;
        said.as_str().unwrap().to_string()
    }

    /// The whole page as a picture.
    pub async fn picture(&mut self, tab: &Tab) -> Vec<u8> {
        self.run(tab, "await document.fonts.ready;").await;
        // A tab behind the others draws no frame of what moves.
        self.call("Page.bringToFront", json!({}), Some(&tab.session))
            .await;
        let shot = self
            .call(
                "Page.captureScreenshot",
                json!({ "captureBeyondViewport": true }),
                Some(&tab.session),
            )
            .await;
        BASE64_STANDARD
            .decode(shot["data"].as_str().unwrap())
            .unwrap()
    }

    /// Forgets the cookies of a person, as if they came back another day.
    pub async fn forget(&mut self, tab: &Tab) {
        self.call(
            "Storage.clearCookies",
            json!({ "browserContextId": tab.context }),
            None,
        )
        .await;
    }
}

impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self.process.kill();
        let _ = self.process.wait();
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}
