//! The address on this device where a provider sends the browser back after a sign-in, and the page the browser ends
//! on: in the look of the app, with the one who greets, what happened and what to do now.

use std::collections::HashMap;
use std::io;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::{Method, Url};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::{JoinHandle, JoinSet};
use tokio::time::{self, Instant, sleep, sleep_until};
use uuid::Uuid;
use vera_protocol::{ModelSignIn, SignInPage, SignInStatus, SignInTyped};

use crate::account::Api;
use crate::gate::{Gate, Session, lock};
use crate::models::SigningIn;

/// A request of a browser is smaller than this.
const LARGEST_REQUEST: usize = 16 * 1024;
/// How many requests are answered at once: a connection that says nothing holds none of the others back.
const AT_ONCE: usize = 16;
const REQUEST_PATIENCE: Duration = Duration::from_secs(10);
/// How long the browser is kept waiting to be told how the sign-in ended.
const OUTCOME_PATIENCE: Duration = Duration::from_secs(20);
/// A sign-in lasts ten minutes: a return after that, or after it failed, is still told so.
const LINGER: Duration = Duration::from_secs(5 * 60);
const LONGEST: Duration = Duration::from_secs(15 * 60);
/// Long enough for the last page to ask for what it is drawn with.
const GRACE: Duration = Duration::from_secs(10);

/// Who listens on each port of this device. One sign-in of a provider goes on at a time, and a new one takes the port
/// from the one before, which may still be there to tell a late browser what happened.
pub(crate) type Listening = Mutex<HashMap<u16, JoinHandle<()>>>;

/// Listens for the browser coming back from `page` to `back`, and answers it until the sign-in is long over. False
/// for an address that is not on this device, or whose port another program holds, and on a phone, which puts the app
/// to sleep while its browser is in front: the sign-in then goes another way, or the person pastes the address.
pub(crate) async fn listen(
    gate: &Arc<Gate>,
    session: &Session,
    id: Uuid,
    page: &SignInPage,
    back: &str,
) -> bool {
    if cfg!(any(target_os = "ios", target_os = "android")) {
        return false;
    }
    let Some(address) = Url::parse(back).ok().filter(|address| {
        address.scheme() == "http" && matches!(address.host_str(), Some("localhost" | "127.0.0.1"))
    }) else {
        return false;
    };
    let (Some(port), Ok(api)) = (address.port(), Api::new(&session.server)) else {
        return false;
    };
    let before = lock(&gate.following.returns).remove(&port);
    if let Some(before) = before {
        before.abort();
        // Gone, so that the port is free.
        let _ = before.await;
    }
    let Some(listeners) = bind(port).await else {
        return false;
    };
    let returns = Return {
        listeners,
        page: Arc::new(Answering {
            address,
            state: Url::parse(&page.url).ok().and_then(|page| state_of(&page)),
            api,
            token: session.token.clone(),
            id,
            gate: gate.clone(),
        }),
    };
    let task = tokio::spawn(returns.answer_all());
    lock(&gate.following.returns).insert(port, task);
    true
}

async fn bind(port: u16) -> Option<Vec<TcpListener>> {
    // A browser takes `localhost` for either: a program holding one of the two would get the return.
    let mut listeners = vec![TcpListener::bind((Ipv4Addr::LOCALHOST, port)).await.ok()?];
    match TcpListener::bind((Ipv6Addr::LOCALHOST, port)).await {
        Ok(listener) => listeners.push(listener),
        Err(error) if error.kind() == io::ErrorKind::AddrInUse => return None,
        // A device with no IPv6.
        Err(_) => {}
    }
    Some(listeners)
}

struct Return {
    listeners: Vec<TcpListener>,
    page: Arc<Answering>,
}

/// What answers one request, apart from the others.
struct Answering {
    address: Url,
    /// What the page was sent with, and a return of this sign-in comes back with. A provider that keeps none is bound
    /// to its sign-in by the code alone.
    state: Option<String>,
    api: Api,
    token: String,
    id: Uuid,
    gate: Arc<Gate>,
}

/// What the browser is told.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Connected,
    /// Still being finished when the browser had waited long enough.
    Pending,
    Refused,
    Expired,
    OtherAccount,
    Failed,
    Cancelled,
    /// A return that is not of the sign-in Vera waits for.
    Stranger,
    /// Vera did not reach its server: the address is pasted by hand.
    Unreached,
}

impl Outcome {
    fn of(sign_in: &ModelSignIn, refused: bool) -> Self {
        match sign_in.status {
            SignInStatus::Connected => Self::Connected,
            SignInStatus::Cancelled => Self::Cancelled,
            SignInStatus::Expired => Self::Expired,
            SignInStatus::Failed if sign_in.error.as_deref() == Some("other_account") => {
                Self::OtherAccount
            }
            SignInStatus::Failed if refused => Self::Refused,
            SignInStatus::Failed => Self::Failed,
            SignInStatus::Working if sign_in.rejected => Self::Stranger,
            SignInStatus::Working => Self::Pending,
        }
    }

    /// Whether nothing of this sign-in is to come back any more.
    fn is_last(self) -> bool {
        !matches!(self, Self::Pending | Self::Stranger | Self::Unreached)
    }

    fn status(self) -> &'static str {
        match self {
            Self::Unreached => "502 Bad Gateway",
            _ => "200 OK",
        }
    }

    /// The title and what to do, in Italian and in English.
    fn words(self, italian: bool) -> (&'static str, &'static str) {
        let (it, en) = match self {
            Self::Connected => (
                ("Fatto. Torna in Vera.", "Puoi chiudere questa scheda."),
                ("Done. Go back to Vera.", "You can close this tab."),
            ),
            Self::Pending => (
                ("Torna in Vera.", "Il collegamento finisce lì."),
                ("Go back to Vera.", "The connection finishes there."),
            ),
            Self::Refused => (
                ("Accesso rifiutato", "Torna in Vera e riprova."),
                ("Access refused", "Go back to Vera and try again."),
            ),
            Self::Expired => (
                (
                    "Tempo scaduto",
                    "Un collegamento dura 10\u{a0}minuti. Torna in Vera e riprova.",
                ),
                (
                    "Time ran out",
                    "A connection lasts 10\u{a0}minutes. Go back to Vera and try again.",
                ),
            ),
            Self::OtherAccount => (
                (
                    "Hai usato un altro account",
                    "Esci dal sito del fornitore, poi riprova da Vera con quello di prima.",
                ),
                (
                    "You used a different account",
                    "Sign out on the provider's site, then try again from Vera with the one from before.",
                ),
            ),
            Self::Failed => (
                (
                    "Collegamento non riuscito",
                    "Torna in Vera per vedere perché e riprovare.",
                ),
                (
                    "The connection failed",
                    "Go back to Vera to see why and try again.",
                ),
            ),
            Self::Cancelled => (
                ("Collegamento annullato", "Per ricominciare, torna in Vera."),
                ("Connection cancelled", "To start again, go back to Vera."),
            ),
            Self::Stranger => (
                (
                    "Questa pagina è di un altro tentativo",
                    "Torna in Vera e apri di nuovo il browser.",
                ),
                (
                    "This page is from another attempt",
                    "Go back to Vera and open the browser again.",
                ),
            ),
            Self::Unreached => (
                (
                    "Vera non ha raggiunto il server",
                    "Copia l'indirizzo di questa pagina e incollalo in Vera.",
                ),
                (
                    "Vera couldn't reach the server",
                    "Copy this page's address and paste it into Vera.",
                ),
            ),
        };
        if italian { it } else { en }
    }
}

const TOKENS: &str = include_str!("../../../packages/ui/src/tokens.css");
const STYLE: &str = include_str!("../../server/assets/page.css");
const LOOKING: &str = include_str!("../../server/assets/greeter.js");
const GREETER: &str = include_str!("../../server/assets/greeter.svg");
const FONTS: [(&str, &[u8]); 2] = [
    (
        "/assets/instrument-sans-latin.woff2",
        include_bytes!(
            "../../../third_party/instrument-sans/instrument-sans-latin-wght-normal.woff2"
        ),
    ),
    (
        "/assets/instrument-sans-latin-ext.woff2",
        include_bytes!(
            "../../../third_party/instrument-sans/instrument-sans-latin-ext-wght-normal.woff2"
        ),
    ),
];
/// Light or dark as the system is.
const THEME: &str = "{const dark=matchMedia('(prefers-color-scheme: dark)');\
const theme=()=>{document.documentElement.dataset.theme=dark.matches?'dark':'light'};\
theme();dark.addEventListener('change',theme)}";
/// A browser closes a tab by script only where it may: elsewhere the page stays, and says that it can be closed.
const CLOSE: &str = "<script>setTimeout(()=>window.close(),3000)</script>";

fn page(outcome: Outcome, italian: bool) -> String {
    let (title, what) = outcome.words(italian);
    let language = if italian { "it" } else { "en" };
    let close = if outcome == Outcome::Connected {
        CLOSE
    } else {
        ""
    };
    format!(
        "<!doctype html>\n<html lang=\"{language}\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <meta name=\"color-scheme\" content=\"light dark\">\n<title>{title} · Vera</title>\n\
         <link rel=\"icon\" href=\"data:,\">\n<style>\n{TOKENS}{STYLE}</style>\n<script>{THEME}</script>\n\
         <script>{LOOKING}</script>\n</head>\n<body>\n<main>\n{GREETER}<section>\n<h1>{title}</h1>\n\
         <p class=\"sub\">{what}</p>\n</section>\n</main>\n{close}</body>\n</html>\n"
    )
}

impl Return {
    async fn accept(&self) -> io::Result<TcpStream> {
        let first = &self.listeners[0];
        let Some(second) = self.listeners.get(1) else {
            return first.accept().await.map(|(stream, _)| stream);
        };
        tokio::select! {
            accepted = first.accept() => accepted,
            accepted = second.accept() => accepted,
        }
        .map(|(stream, _)| stream)
    }

    /// Answers the browser until the sign-in is long over, or its last page was shown.
    async fn answer_all(self) {
        let mut shown = self.page.gate.following.watch();
        let mut deadline = Instant::now() + LONGEST;
        let mut over = false;
        // Dropped with this task, and what it still answers with it.
        let mut answering = JoinSet::new();
        loop {
            let stream = tokio::select! {
                () = sleep_until(deadline) => return,
                changed = shown.changed(), if !over => {
                    if changed.is_err() {
                        return;
                    }
                    let wait = match self.page.sign_in(&shown).map(|s| s.status) {
                        Some(SignInStatus::Working) => continue,
                        // The browser may still come, late, and is told so.
                        Some(SignInStatus::Expired | SignInStatus::Failed) => LINGER,
                        // Nothing is to come: another program may want the port.
                        Some(SignInStatus::Connected | SignInStatus::Cancelled) | None => GRACE,
                    };
                    over = true;
                    deadline = deadline.min(Instant::now() + wait);
                    continue;
                }
                Some(answered) = answering.join_next() => {
                    if let Ok(Some(outcome)) = answered
                        && Outcome::is_last(outcome)
                    {
                        over = true;
                        deadline = Instant::now() + GRACE;
                    }
                    continue;
                }
                stream = self.accept(), if answering.len() < AT_ONCE => stream,
            };
            let Ok(stream) = stream else {
                sleep(Duration::from_millis(500)).await;
                continue;
            };
            let page = self.page.clone();
            answering.spawn(async move {
                let patience = REQUEST_PATIENCE + OUTCOME_PATIENCE;
                let answered = time::timeout(patience, page.answer(stream)).await;
                answered.ok().and_then(Result::ok).flatten()
            });
        }
    }
}

impl Answering {
    fn sign_in(&self, shown: &watch::Receiver<Vec<SigningIn>>) -> Option<ModelSignIn> {
        let all = shown.borrow();
        let held = all.iter().find(|held| held.sign_in.id == self.id)?;
        Some(held.sign_in.clone())
    }

    /// One request of the browser: the outcome it was told, when it was a return.
    async fn answer(&self, mut stream: TcpStream) -> io::Result<Option<Outcome>> {
        let mut request = Vec::new();
        let mut part = [0; 2048];
        time::timeout(REQUEST_PATIENCE, async {
            while !request.windows(4).any(|end| end == b"\r\n\r\n") {
                let read = stream.read(&mut part).await?;
                if read == 0 || request.len() + read > LARGEST_REQUEST {
                    return Err(io::ErrorKind::InvalidData.into());
                }
                request.extend_from_slice(&part[..read]);
            }
            io::Result::Ok(())
        })
        .await??;
        if let Some((_, font)) = FONTS
            .iter()
            .find(|(path, _)| target(&request) == Some(path))
        {
            write(&mut stream, "200 OK", "font/woff2", font).await?;
            return Ok(None);
        }
        let Some(arrived) = returned(&self.address, &request) else {
            // A browser also asks for an icon.
            write(&mut stream, "404 Not Found", "text/plain", b"").await?;
            return Ok(None);
        };
        // Any page on the web can call this address: what is not of this sign-in ends nothing, and is not passed on.
        let outcome = if of_sign_in(&arrived, self.state.as_deref()) {
            self.hand(arrived).await
        } else {
            Outcome::Stranger
        };
        let italian =
            vera_domain::person::language(header(&request, "accept-language")) == Some("it");
        let page = page(outcome, italian);
        write(
            &mut stream,
            outcome.status(),
            "text/html; charset=utf-8",
            page.as_bytes(),
        )
        .await?;
        Ok(Some(outcome))
    }

    /// Gives the server the address the browser came back to, and waits to hear how the sign-in ended.
    async fn hand(&self, arrived: Url) -> Outcome {
        let refused = arrived.query_pairs().any(|(name, _)| name == "error");
        let mut shown = self.gate.following.watch();
        let Some(before) = self.sign_in(&shown) else {
            return Outcome::Cancelled;
        };
        if before.status != SignInStatus::Working {
            return Outcome::of(&before, refused);
        }
        let path = format!("/api/models/sign-ins/{}", self.id);
        let typed = SignInTyped::Paste(arrived.into());
        if self
            .api
            .hand(Method::POST, &path, &self.token, &typed)
            .await
            .is_err()
        {
            // The page says to paste the address: the app then shows where.
            self.gate
                .following
                .change(self.id, |held| held.listening = false);
            return Outcome::Unreached;
        }
        let settled = time::timeout(
            OUTCOME_PATIENCE,
            shown.wait_for(|all| {
                all.iter()
                    .find(|held| held.sign_in.id == self.id)
                    .is_none_or(|held| {
                        let now = &held.sign_in;
                        now.status != SignInStatus::Working
                            || (now.version > before.version && now.rejected)
                    })
            }),
        )
        .await;
        match settled {
            Ok(Ok(all)) => all
                .iter()
                .find(|held| held.sign_in.id == self.id)
                .map_or(Outcome::Cancelled, |held| {
                    Outcome::of(&held.sign_in, refused)
                }),
            _ => Outcome::Pending,
        }
    }
}

async fn write(stream: &mut TcpStream, status: &str, kind: &str, body: &[u8]) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {}\r\n\
         cache-control: no-store\r\nreferrer-policy: no-referrer\r\nconnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body).await?;
    stream.shutdown().await
}

/// What a `GET` asks for, when that is a path of this address.
fn target(request: &[u8]) -> Option<&str> {
    let line = request.split(|&byte| byte == b'\r').next()?;
    let line = std::str::from_utf8(line).ok()?;
    let target = line.strip_prefix("GET ")?.split(' ').next()?;
    // `//host/...` would be read as another address.
    (target.starts_with('/') && !target.starts_with("//")).then_some(target)
}

fn header<'a>(request: &'a [u8], name: &str) -> Option<&'a str> {
    let head = std::str::from_utf8(request).ok()?;
    head.lines().skip(1).find_map(|line| {
        let (key, value) = line.split_once(':')?;
        key.eq_ignore_ascii_case(name).then(|| value.trim())
    })
}

fn state_of(address: &Url) -> Option<String> {
    address
        .query_pairs()
        .find_map(|(name, value)| (name == "state").then(|| value.into_owned()))
}

fn of_sign_in(arrived: &Url, state: Option<&str>) -> bool {
    match state {
        Some(state) => state_of(arrived).as_deref() == Some(state),
        // With nothing to tell whose it is, a no is not believed: any page could say it.
        None => !arrived.query_pairs().any(|(name, _)| name == "error"),
    }
}

/// The address the browser was sent to, when the request is a return to `address`.
fn returned(address: &Url, request: &[u8]) -> Option<Url> {
    let arrived = address.join(target(request)?).ok()?;
    (arrived.path() == address.path() && arrived.query().is_some()).then_some(arrived)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_return_to_the_address_of_the_sign_in_is_one() {
        let address =
            Url::parse("http://localhost:54545/callback").unwrap_or_else(|e| panic!("{e}"));
        let of = |line: &str| {
            returned(
                &address,
                format!("{line}\r\nHost: localhost\r\n\r\n").as_bytes(),
            )
            .map(String::from)
        };
        assert_eq!(
            of("GET /callback?code=abc&state=s HTTP/1.1").as_deref(),
            Some("http://localhost:54545/callback?code=abc&state=s")
        );
        for other in [
            "GET /callback HTTP/1.1",
            "GET /favicon.ico HTTP/1.1",
            "POST /callback?code=abc HTTP/1.1",
            "GET //evil.example/callback?code=abc HTTP/1.1",
            "GET http://evil.example/callback?code=abc HTTP/1.1",
        ] {
            assert_eq!(of(other), None, "{other}");
        }
    }

    #[test]
    fn a_return_with_another_state_than_the_pages_is_not_of_the_sign_in() {
        let url = |text: &str| Url::parse(text).unwrap_or_else(|e| panic!("{e}"));
        let state = state_of(&url(
            "https://example.com/authorize?client_id=vera&state=s1",
        ));
        let of = |query: &str| {
            let arrived = url(&format!("http://localhost:1455/callback?{query}"));
            of_sign_in(&arrived, state.as_deref())
        };
        assert!(of("code=a&state=s1"));
        for other in ["code=a", "code=a&state=s2", "error=access_denied"] {
            assert!(!of(other), "{other}");
        }
        // A provider that sends none is asked for none, and its refusal is not taken from just anybody.
        assert!(of_sign_in(
            &url("http://localhost:54549/callback?code=a"),
            None
        ));
        assert!(!of_sign_in(
            &url("http://localhost:54549/callback?error=x"),
            None
        ));
    }

    #[test]
    fn the_end_of_a_sign_in_is_told_as_it_went() {
        let sign_in = |status, error: Option<&str>, rejected| ModelSignIn {
            id: Uuid::nil(),
            way: "anthropic".into(),
            provider: "anthropic".into(),
            replaces: None,
            version: 2,
            status,
            show: None,
            ask: None,
            paste: false,
            rejected,
            progress: None,
            error: error.map(Into::into),
            account: None,
        };
        use SignInStatus::{Connected, Expired, Failed, Working};
        for (status, error, rejected, refused, told) in [
            (Connected, None, false, false, Outcome::Connected),
            (Failed, Some("access_denied"), false, true, Outcome::Refused),
            (Failed, Some("HTTP 400"), false, false, Outcome::Failed),
            (
                Failed,
                Some("other_account"),
                false,
                false,
                Outcome::OtherAccount,
            ),
            (Expired, None, false, false, Outcome::Expired),
            (Working, None, true, false, Outcome::Stranger),
            (Working, None, false, false, Outcome::Pending),
        ] {
            let outcome = Outcome::of(&sign_in(status, error, rejected), refused);
            assert_eq!(outcome, told);
            for italian in [true, false] {
                let page = page(outcome, italian);
                let (title, what) = outcome.words(italian);
                assert!(page.contains(title) && page.contains(what), "{page}");
            }
        }
    }
}
