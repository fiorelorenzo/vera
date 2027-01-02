//! The one way a walled job has to the network, run by the runner outside the wall: one for each process of omp, gone
//! with it. It does two things.
//!
//! As an HTTP proxy it lets through what [`Rules`] allows. As the model service of the session it forwards to the real
//! one and puts the key in on the way: the session holds only a token that means nothing anywhere else, so no key of a
//! model is in anything a job can read.

use super::rules::{Rules, Verdict, networks};
use crate::models::{self, Held};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;
use std::{
    collections::{BTreeMap, HashMap},
    io,
    net::{IpAddr, SocketAddr},
    pin::Pin,
    sync::{
        Arc, Mutex, PoisonError,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf},
    net::{TcpListener, TcpStream},
    sync::{mpsc, watch},
    task::{JoinHandle, JoinSet},
    time::timeout,
};
use tokio_rustls::{
    TlsConnector,
    rustls::{ClientConfig, RootCertStore, crypto::ring, pki_types::ServerName},
};
use uuid::Uuid;
use vera_omp::{Event, Outside};
use vera_protocol::{Notice, Traffic};

/// The name of the tool of an ask that a connection raises, and not a tool of omp.
pub(crate) const NETWORK: &str = "network";
/// The ports mail is sent through.
const MAIL: [u16; 4] = [25, 465, 587, 2525];
/// Connections of one session at a time: the runner's own are shared by all.
const MOST: usize = 64;
/// For a client to say what it wants.
const SAYING: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 30 });
/// Where a provider takes a key in a header.
const PROOFS: &[&str] = &["authorization", "x-api-key", "api-key", "x-goog-api-key"];
/// What comes before the calls of inference in the paths of the providers.
const PREFIXES: &[&str] = &["", "/v1", "/v1beta", "/codex"];
/// The longest head of a request or of an answer.
const HEAD: usize = 64 * 1024;
const CONNECT: Duration = Duration::from_secs(20);

/// A model service, and what opens it: never given to a session.
#[derive(Debug, PartialEq)]
pub(crate) struct Route {
    tls: bool,
    host: String,
    port: u16,
    /// The `Host` of its requests.
    authority: String,
    path: String,
    key: Option<Key>,
    headers: Vec<(String, String)>,
}

/// What opens a model service: written in the listing, or the token of the conversation, as it is when asked.
#[derive(Debug, PartialEq)]
pub(crate) enum Key {
    Written(String),
    Held(Held),
}

impl Key {
    fn now(&self) -> String {
        match self {
            Self::Written(key) => key.clone(),
            Self::Held(held) => held.now(),
        }
    }
}

/// Puts the runner between the session and every model service of `listing`, omp's `models.yml` written as JSON. Each
/// provider is answered at `base/<n>` and opened by `token`; its address, its key and its headers stay here.
pub(crate) fn behind(
    listing: &str,
    base: &str,
    token: &str,
    held: &Held,
) -> Result<(String, Vec<Route>), String> {
    let mut listing: Value = serde_json::from_str(listing)
        .map_err(|e| format!("the models of the job are not written as JSON: {e}"))?;
    let mut routes = Vec::new();
    let providers = listing["providers"]
        .as_object_mut()
        .ok_or("the models of the job name no providers")?;
    for (name, provider) in providers {
        let provider = provider
            .as_object_mut()
            .ok_or_else(|| format!("the provider {name} is not an object"))?;
        // A model or an override that says where it is or what opens it would go round the runner.
        let own = ["apiKey", "baseUrl", "headers"];
        let models = provider
            .get("models")
            .and_then(Value::as_array)
            .into_iter()
            .flatten();
        let overrides = provider.get("modelOverrides").and_then(Value::as_object);
        if models
            .chain(overrides.into_iter().flat_map(|o| o.values()))
            .any(|m| own.iter().any(|field| m.get(field).is_some()))
        {
            return Err(format!(
                "a model of {name} has an address, a key or headers of its own: give them for the provider"
            ));
        }
        let address = provider
            .get("baseUrl")
            .and_then(Value::as_str)
            .ok_or_else(|| format!("the provider {name} has no address (baseUrl)"))?;
        let mut route = route(address)
            .ok_or_else(|| format!("{address} is not an address of a model service"))?;
        if let Some(key) = provider.remove("apiKey") {
            route.key = Some(match key.as_str().ok_or("a key is not a string")? {
                models::HELD => Key::Held(held.clone()),
                written => Key::Written(written.to_owned()),
            });
            provider.insert("apiKey".into(), token.into());
        }
        if let Some(headers) = provider.remove("headers") {
            for (header, value) in headers.as_object().ok_or("headers are not an object")? {
                let value = value.as_str().ok_or("a header is not a string")?;
                if header.contains(['\r', '\n', ':']) || value.contains(['\r', '\n']) {
                    return Err(format!("the header {header} cannot be sent"));
                }
                route.headers.push((header.clone(), value.to_owned()));
            }
        }
        provider.insert("baseUrl".into(), format!("{base}/{}", routes.len()).into());
        routes.push(route);
    }
    Ok((listing.to_string(), routes))
}

fn route(address: &str) -> Option<Route> {
    let (tls, rest) = match address.split_once("://")? {
        ("https", rest) => (true, rest),
        ("http", rest) => (false, rest),
        _ => return None,
    };
    let (authority, path) = rest.split_at(rest.find('/').unwrap_or(rest.len()));
    let (host, port) = authority_of(authority, if tls { 443 } else { 80 })?;
    Some(Route {
        tls,
        host,
        port,
        authority: authority.to_owned(),
        path: path.trim_end_matches('/').to_owned(),
        key: None,
        headers: Vec::new(),
    })
}

/// The host and the port of `host:port`, with the brackets of an address of the sixth version taken off.
fn authority_of(authority: &str, otherwise: u16) -> Option<(String, u16)> {
    if authority.is_empty() || authority.contains(['@', '/', ' ']) {
        return None;
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((host, port)) if !port.contains(']') => (host, port.parse().ok()?),
        _ => (authority, otherwise),
    };
    let host = match host.strip_prefix('[') {
        Some(host) => host.strip_suffix(']')?,
        None if host.contains(':') => return None,
        None => host,
    };
    Some((host.to_owned(), port))
}

/// Destinations one process of a job may be asking about at a time, and connections that may wait for answers: waiting
/// ones must not use up the proxy, and a job that tries a whole network is refused. What was answered counts in neither.
const ASKS: usize = 8;
const WAITING: usize = 16;
/// Asks one process may raise between two ends of a turn, in all and for one destination: an ask that is dropped and
/// raised again is a card to draw and a line to keep each time.
const RAISED: usize = 32;
const AGAIN: usize = 3;
/// Places one process may try to reach: each is kept to be told, and nothing is looked up that is not on record.
const PLACES: usize = 1000;
/// The longest name there is.
const LONGEST_HOST: usize = 253;
/// For the person to answer.
const ANSWER: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 600 });

/// A destination that was asked about.
#[derive(Debug)]
struct Destination {
    id: String,
    /// What was asked about: a yes opens these and no others, whatever the name answers later.
    addresses: Vec<SocketAddr>,
    answer: watch::Sender<Option<bool>>,
    /// The connections waiting for the answer.
    waiting: usize,
    /// The networks the computer was on when it was answered: on others, the same address is another machine.
    networks: Option<Vec<(IpAddr, IpAddr)>>,
}

impl Destination {
    fn pending(&self) -> bool {
        self.answer.borrow().is_none()
    }
}

#[derive(Debug, Default)]
struct Asked {
    of: HashMap<(String, u16), Destination>,
    /// A refusal for the limit was said, and no ask has found room since.
    full: bool,
    /// The destinations asked about since a turn last ended, once for each time.
    raised: Vec<(String, u16)>,
}

/// What a job asks to reach beyond the internet, and what the person said.
#[derive(Debug)]
pub(crate) struct Asks {
    tell: mpsc::UnboundedSender<Event>,
    asked: Mutex<Asked>,
}

/// One connection waiting: when the last goes before an answer, nothing is asked any more.
struct Waiter<'a> {
    asks: &'a Asks,
    key: (String, u16),
    id: String,
}

impl Drop for Waiter<'_> {
    fn drop(&mut self) {
        let mut asked = self.asks.asked();
        let Some(destination) = asked.of.get_mut(&self.key).filter(|d| d.id == self.id) else {
            return;
        };
        destination.waiting -= 1;
        if destination.waiting == 0 && destination.pending() {
            asked.of.remove(&self.key);
            let _ = self.asks.tell.send(Event::Withdrawn(self.id.clone()));
        }
    }
}

impl Asks {
    /// The asks, and what they say to the person.
    pub(crate) fn new() -> (Arc<Self>, mpsc::UnboundedReceiver<Event>) {
        let (tell, told) = mpsc::unbounded_channel();
        let asks = Self {
            tell,
            asked: Mutex::default(),
        };
        (Arc::new(asks), told)
    }

    fn asked(&self) -> std::sync::MutexGuard<'_, Asked> {
        self.asked.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Yolo's answer to the ask of this `id`: a yes, but to a port of mail, which writes to people and stays for the
    /// person. Whether it was given.
    pub(crate) fn let_by(&self, id: &str) -> bool {
        let mail = self
            .asked()
            .of
            .iter()
            .any(|((_, port), d)| d.id == id && MAIL.contains(port));
        !mail && self.decide(id, true)
    }

    /// The answer of the person to the ask of this `id`. Whether it was one of these.
    pub(crate) fn decide(&self, id: &str, yes: bool) -> bool {
        let mut asked = self.asked();
        let Some(destination) = asked.of.values_mut().find(|d| d.id == id) else {
            return false;
        };
        destination.networks = networks();
        destination.answer.send_replace(Some(yes));
        true
    }

    /// Drops what still waits for an answer, and with `forget` what was answered too. Gives the ids of the asks that
    /// are to be taken back: a connection that waited is refused, and the next try asks again.
    pub(crate) fn over(&self, forget: bool) -> Vec<String> {
        let mut gone = Vec::new();
        let mut asked = self.asked();
        asked.raised.clear();
        asked.full = false;
        asked.of.retain(|_, destination| {
            if destination.pending() {
                gone.push(destination.id.clone());
                return false;
            }
            !forget
        });
        gone
    }

    /// Forgets what was answered on other networks than the computer is on now.
    pub(crate) fn moved(&self) {
        let now = networks();
        self.asked()
            .of
            .retain(|_, d| d.pending() || d.networks == now);
    }

    /// Where a connection to `host` may go once the person has answered: nowhere on a no, on none in time, or once the
    /// client is `gone`. With a yes, what tells when it ends: the connection is to end with it. Refused without asking
    /// for a limit, it says whether the limit is on asking again in this turn.
    async fn settle(
        &self,
        host: &str,
        port: u16,
        found: Vec<SocketAddr>,
        gone: impl Future<Output = ()>,
    ) -> Result<Option<(Vec<SocketAddr>, Yes)>, bool> {
        let key = (named(host), port);
        let (waiter, addresses, mut answer) = {
            let mut asked = self.asked();
            if let Some(destination) = asked.of.get(&key)
                && !destination.pending()
            {
                if destination.networks == networks() {
                    return Ok((*destination.answer.borrow() == Some(true)).then(|| {
                        let yes = Yes(destination.answer.subscribe());
                        (destination.addresses.clone(), yes)
                    }));
                }
                asked.of.remove(&key);
            }
            let waiting: usize = asked.of.values().map(|d| d.waiting).sum();
            let pending = asked.of.values().filter(|d| d.pending()).count();
            let new = !asked.of.contains_key(&key);
            let often = asked.raised.iter().filter(|one| **one == key).count();
            let spent = asked.raised.len() >= RAISED || often >= AGAIN;
            let again = new && spent;
            if waiting >= WAITING || (new && pending >= ASKS) || again {
                if !asked.full {
                    asked.full = true;
                    let to = format!("{host}:{port}");
                    let notice = Notice::TooManyAsks { to, again };
                    let _ = self.tell.send(Event::Notice(notice));
                }
                return Err(again);
            }
            if new {
                // Only a new ask lets a refusal be said again.
                asked.full = false;
                asked.raised.push(key.clone());
            }
            let destination = asked.of.entry(key.clone()).or_insert_with(|| {
                let id = format!("net-{}", Uuid::new_v4());
                // Nobody is listening when the process is ending.
                let _ = self.tell.send(Event::Outside(Outside {
                    id: id.clone(),
                    tool: NETWORK.into(),
                    reaches: vec![shown(host, port, &found)],
                }));
                Destination {
                    id,
                    addresses: found,
                    answer: watch::Sender::new(None),
                    waiting: 0,
                    networks: None,
                }
            });
            destination.waiting += 1;
            let waiter = Waiter {
                asks: self,
                key: key.clone(),
                id: destination.id.clone(),
            };
            (
                waiter,
                destination.addresses.clone(),
                destination.answer.subscribe(),
            )
        };
        let yes = tokio::select! {
            said = timeout(ANSWER, answer.wait_for(Option::is_some)) => {
                matches!(said, Ok(Ok(yes)) if *yes == Some(true))
            }
            () = gone => false,
        };
        drop(waiter);
        Ok(yes.then(|| (addresses, Yes(answer))))
    }
}

/// A yes that was given, until it is forgotten.
pub(crate) struct Yes(watch::Receiver<Option<bool>>);

impl Yes {
    /// Returns when the yes has ended.
    async fn ended(mut self) {
        while self.0.changed().await.is_ok() {}
    }
}

/// Returns when what opened a connection says it is to end: never for one that nobody was asked about.
async fn closing(yes: Option<Yes>) {
    match yes {
        Some(yes) => yes.ended().await,
        None => std::future::pending().await,
    }
}

/// A host as it is told apart from others: `localhost.` is `localhost`.
fn named(host: &str) -> String {
    host.trim_end_matches('.').to_ascii_lowercase()
}

/// A destination as the person is shown it, with where a name leads.
fn shown(host: &str, port: u16, found: &[SocketAddr]) -> String {
    let literal = host.parse::<IpAddr>().ok();
    let reaches = match literal {
        Some(IpAddr::V6(_)) => format!("[{host}]:{port}"),
        _ => format!("{host}:{port}"),
    };
    if literal.is_some_and(|ip| found.iter().all(|a| a.ip() == ip)) {
        return reaches;
    }
    let there: Vec<_> = found.iter().map(|a| a.ip().to_string()).collect();
    format!("{reaches} ({})", there.join(", "))
}

/// The bytes of one destination, counted as they pass.
#[derive(Debug, Default)]
struct Counts {
    sent: AtomicU64,
    received: AtomicU64,
}

/// Where a job connected and how much went each way: never what.
#[derive(Debug, Default)]
pub(crate) struct Log {
    places: Mutex<BTreeMap<(String, u16), Logged>>,
    /// That there is no room for another place was said.
    full: AtomicBool,
}

#[derive(Debug, Default)]
struct Logged {
    counts: Arc<Counts>,
    /// What was told already, and nothing when the destination never was.
    told: Option<(u64, u64)>,
}

impl Log {
    /// The counts of a destination, and none when there is no room for one more.
    fn open(&self, host: &str, port: u16) -> Option<Arc<Counts>> {
        let mut log = self.places.lock().unwrap_or_else(PoisonError::into_inner);
        let key = (named(host), port);
        if log.len() >= PLACES && !log.contains_key(&key) {
            return None;
        }
        Some(log.entry(key).or_default().counts.clone())
    }

    /// Makes room again, at the end of a turn: what was told and has no connection open is forgotten.
    pub(crate) fn forget(&self) {
        let mut log = self.places.lock().unwrap_or_else(PoisonError::into_inner);
        log.retain(|_, logged| {
            let counts = &logged.counts;
            let now = (
                counts.sent.load(Ordering::Relaxed),
                counts.received.load(Ordering::Relaxed),
            );
            Arc::strong_count(counts) > 1 || logged.told != Some(now)
        });
        self.full.store(false, Ordering::Relaxed);
    }

    /// The destinations that are new, or to or from which more passed, since this was last asked.
    pub(crate) fn take(&self) -> Vec<Traffic> {
        let mut log = self.places.lock().unwrap_or_else(PoisonError::into_inner);
        log.iter_mut()
            .filter_map(|((host, port), logged)| {
                let sent = logged.counts.sent.load(Ordering::Relaxed);
                let received = logged.counts.received.load(Ordering::Relaxed);
                let before = logged.told.replace((sent, received));
                (before != Some((sent, received))).then(|| {
                    let (was_sent, was_received) = before.unwrap_or_default();
                    Traffic {
                        host: host.clone(),
                        port: *port,
                        sent: sent - was_sent,
                        received: received - was_received,
                    }
                })
            })
            .collect()
    }
}

/// A connection to a service, counted.
struct Counted {
    service: TcpStream,
    counts: Arc<Counts>,
}

impl AsyncRead for Counted {
    fn poll_read(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        buffer: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buffer.filled().len();
        let read = Pin::new(&mut self.service).poll_read(context, buffer);
        let more = (buffer.filled().len() - before) as u64;
        self.counts.received.fetch_add(more, Ordering::Relaxed);
        read
    }
}

impl AsyncWrite for Counted {
    fn poll_write(
        mut self: Pin<&mut Self>,
        context: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        let written = Pin::new(&mut self.service).poll_write(context, bytes);
        if let Poll::Ready(Ok(n)) = written {
            self.counts.sent.fetch_add(n as u64, Ordering::Relaxed);
        }
        written
    }

    fn poll_flush(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.service).poll_flush(context)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, context: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.service).poll_shutdown(context)
    }
}

/// Returns when a client that only waits for an answer has gone. What it sends meanwhile is kept in `rest`.
async fn left(client: &mut (impl AsyncRead + Unpin), rest: &mut Vec<u8>) {
    loop {
        match client.read_buf(rest).await {
            Ok(1..) if rest.len() <= HEAD => {}
            // One that goes on sending is there, and is not read any further.
            Ok(1..) => std::future::pending().await,
            Ok(0) | Err(_) => return,
        }
    }
}

/// A connection to `host`, if the job may make it: asked of the person first when it is to be.
async fn reach(
    gate: &Gate,
    client: &mut (impl AsyncRead + Unpin),
    rest: &mut Vec<u8>,
    host: &str,
    port: u16,
) -> Result<(Counted, Option<Yes>), (&'static str, String)> {
    if host.len() > LONGEST_HOST {
        return Err(("400 Bad Request", "not an address\n".to_owned()));
    }
    // On record before the name is looked up: a name alone carries what is written in it to whoever answers for it.
    let counts = match gate.rules.of_omp(host) {
        true => Some(Arc::default()),
        false => gate.log.open(host, port),
    };
    // What cannot be kept is not looked up either.
    let Some(counts) = counts else {
        if !gate.log.full.swap(true, Ordering::Relaxed) {
            let to = format!("{host}:{port}");
            let _ = gate
                .asks
                .tell
                .send(Event::Notice(Notice::TooManyPlaces { to }));
        }
        let why = "it has tried too many places in this turn";
        return Err(("403 Forbidden", refused_for(host, port, why)));
    };
    let mut yes = None;
    let addresses = match gate.rules.check(host, port).await {
        Verdict::Open(addresses) => addresses,
        Verdict::Ask(found) => {
            let settled = gate.asks.settle(host, port, found, left(client, rest));
            let settled = settled.await.map_err(|again| {
                let why = if again {
                    "the person was asked too many times in this turn"
                } else {
                    "too many connections already wait for the person to answer"
                };
                ("403 Forbidden", refused_for(host, port, why))
            })?;
            let (addresses, given) = settled.unzip();
            yes = given;
            addresses.unwrap_or_default()
        }
        Verdict::Closed => Vec::new(),
        Verdict::Vera => {
            let why = format!(
                "Vera does not let this job reach {host}:{port}: it is Vera itself, on this computer, closed to every job. Nobody can allow it.\n"
            );
            return Err(("403 Forbidden", why));
        }
    };
    if addresses.is_empty() {
        return Err(("403 Forbidden", closed_to(host, port)));
    }
    let service = dial(&addresses)
        .await
        .map_err(|_| ("502 Bad Gateway", "nobody answers there\n".to_owned()))?;
    Ok((Counted { service, counts }, yes))
}

/// What the proxy of one session holds.
#[derive(Debug)]
pub(crate) struct Gate {
    pub token: String,
    pub rules: Rules,
    /// What the person is asked about.
    pub asks: Arc<Asks>,
    /// Where the job connected.
    pub log: Arc<Log>,
    pub routes: Vec<Route>,
}

/// Where the proxy of a session listens.
pub(crate) enum Listener {
    Tcp(TcpListener),
    /// A socket in a folder only this user opens, bound into the wall on Linux.
    #[cfg(target_os = "linux")]
    Unix(tokio::net::UnixListener),
}

/// The proxy of one session: it ends, with every connection it holds, when dropped.
#[derive(Debug)]
pub(crate) struct Proxy(JoinHandle<()>);

impl Proxy {
    pub(crate) fn stop(&self) {
        self.0.abort();
    }
}

impl Drop for Proxy {
    fn drop(&mut self) {
        self.0.abort();
    }
}

pub(crate) fn serve(listener: Listener, gate: Gate) -> Proxy {
    let gate = Arc::new(gate);
    Proxy(tokio::spawn(async move {
        let mut open = JoinSet::new();
        loop {
            while open.try_join_next().is_some() {}
            // Full: the next one waits to be taken.
            while open.len() >= MOST {
                open.join_next().await;
            }
            let accepted = match &listener {
                Listener::Tcp(listener) => listener.accept().await.map(|(stream, _)| {
                    open.spawn(handle(stream, gate.clone()));
                }),
                #[cfg(target_os = "linux")]
                Listener::Unix(listener) => listener.accept().await.map(|(stream, _)| {
                    open.spawn(handle(stream, gate.clone()));
                }),
            };
            // Out of files for a moment: the next one may pass.
            if accepted.is_err() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }))
}

pub(super) struct Head {
    /// The first line.
    pub(super) first: String,
    headers: Vec<(String, String)>,
}

impl Head {
    fn get(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }

    fn write(&self) -> Vec<u8> {
        let mut text = format!("{}\r\n", self.first);
        for (name, value) in &self.headers {
            text.push_str(&format!("{name}: {value}\r\n"));
        }
        text.push_str("\r\n");
        text.into_bytes()
    }
}

/// Reads a head and gives with it what came after it.
pub(super) async fn head(
    from: &mut (impl AsyncRead + Unpin),
    mut read: Vec<u8>,
) -> io::Result<(Head, Vec<u8>)> {
    let wrong = || io::Error::new(io::ErrorKind::InvalidData, "not HTTP");
    let end = loop {
        if let Some(at) = read.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
        if read.len() > HEAD || from.read_buf(&mut read).await? == 0 {
            return Err(wrong());
        }
    };
    let rest = read.split_off(end + 4);
    read.truncate(end);
    let text = String::from_utf8(read).map_err(|_| wrong())?;
    let mut lines = text.split("\r\n");
    // A line break of another kind is read as one by some servers and not by others.
    if text
        .split("\r\n")
        .any(|line| line.contains(['\r', '\n', '\0']))
    {
        return Err(wrong());
    }
    let first = lines.next().ok_or_else(wrong)?.to_owned();
    let headers = lines
        .map(|line| {
            let (name, value) = line.split_once(':')?;
            // A space in a name is read in two ways.
            (!name.contains([' ', '\t', '\n'])).then(|| (name.to_owned(), value.trim().to_owned()))
        })
        .collect::<Option<_>>()
        .ok_or_else(wrong)?;
    Ok((Head { first, headers }, rest))
}

async fn refuse(to: &mut (impl AsyncWrite + Unpin), status: &str, why: &str) -> io::Result<()> {
    let extra = if status.starts_with("407") {
        "proxy-authenticate: Basic realm=\"vera\"\r\n"
    } else {
        ""
    };
    let answer = format!(
        "HTTP/1.1 {status}\r\n{extra}content-type: text/plain\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{why}",
        why.len()
    );
    to.write_all(answer.as_bytes()).await?;
    to.shutdown().await
}

/// Connects to the first of `addresses` that answers.
async fn dial(addresses: &[SocketAddr]) -> io::Result<TcpStream> {
    let mut last = io::Error::from(io::ErrorKind::NotFound);
    for address in addresses {
        match timeout(CONNECT, TcpStream::connect(address)).await {
            Ok(Ok(stream)) => return Ok(stream),
            Ok(Err(error)) => last = error,
            Err(_) => last = io::ErrorKind::TimedOut.into(),
        }
    }
    Err(last)
}

fn closed_to(host: &str, port: u16) -> String {
    format!("Vera does not let this job reach {host}:{port}.\n")
}

/// A refusal for a limit, which a later turn lifts: the agent is to tell it from a rule.
fn refused_for(host: &str, port: u16, why: &str) -> String {
    format!("Vera does not let this job reach {host}:{port} now: {why}.\n")
}

async fn handle<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
    mut client: S,
    gate: Arc<Gate>,
) {
    // A client that went away, or a service that did: there is nobody left to tell.
    let _ = answer(&mut client, &gate).await;
}

async fn answer<S: AsyncRead + AsyncWrite + Unpin + Send>(
    client: &mut S,
    gate: &Gate,
) -> io::Result<()> {
    let (mut head, mut rest) = timeout(SAYING, head(client, Vec::new()))
        .await
        .map_err(|_| io::Error::from(io::ErrorKind::TimedOut))??;
    let mut parts = head.first.split(' ');
    let (Some(method), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next())
    else {
        return refuse(client, "400 Bad Request", "not a request\n").await;
    };
    let (method, target, version) = (method.to_owned(), target.to_owned(), version.to_owned());

    if let Some(model) = target.strip_prefix("/m/") {
        return forward(client, gate, &method, model, &version, head, rest).await;
    }

    let expected = format!("Basic {}", STANDARD.encode(format!("vera:{}", gate.token)));
    if head.get("proxy-authorization") != Some(expected.as_str()) {
        return refuse(
            client,
            "407 Proxy Authentication Required",
            "this proxy serves one job\n",
        )
        .await;
    }
    if method == "CONNECT" {
        let Some((host, port)) = authority_of(&target, 443) else {
            return refuse(client, "400 Bad Request", "not an address\n").await;
        };
        let (mut service, yes) = match reach(gate, client, &mut rest, &host, port).await {
            Ok(reached) => reached,
            Err((status, why)) => return refuse(client, status, &why).await,
        };
        client
            .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
            .await?;
        service.write_all(&rest).await?;
        tokio::select! {
            copied = tokio::io::copy_bidirectional(client, &mut service) => { copied?; }
            () = closing(yes) => {}
        }
        return Ok(());
    }

    let Some(address) = target.strip_prefix("http://") else {
        return refuse(
            client,
            "403 Forbidden",
            "only http and CONNECT go through this proxy\n",
        )
        .await;
    };
    let (authority, path) = address.split_at(address.find(['/', '?']).unwrap_or(address.len()));
    let Some((host, port)) = authority_of(authority, 80) else {
        return refuse(client, "400 Bad Request", "not an address\n").await;
    };
    let (service, yes) = match reach(gate, client, &mut rest, &host, port).await {
        Ok(reached) => reached,
        Err((status, why)) => return refuse(client, status, &why).await,
    };
    let slash = if path.starts_with('/') { "" } else { "/" };
    head.first = format!("{method} {slash}{path} {version}");
    // The address the rules were asked about is the one the service is told.
    hop(&mut head, authority);
    tokio::select! {
        relayed = relay(client, service, head, rest, Scrub::default()) => relayed,
        () = closing(yes) => Ok(()),
    }
}

/// A request for the model service of provider `n`, as `<token>/<n><path>`.
async fn forward<S: AsyncRead + AsyncWrite + Unpin + Send>(
    client: &mut S,
    gate: &Gate,
    method: &str,
    model: &str,
    version: &str,
    mut head: Head,
    rest: Vec<u8>,
) -> io::Result<()> {
    let found = model.split_once('/').and_then(|(token, path)| {
        let (number, path) = path.split_at(path.find(['/', '?']).unwrap_or(path.len()));
        (token == gate.token).then_some(())?;
        Some((gate.routes.get(number.parse::<usize>().ok()?)?, path))
    });
    let Some((route, path)) = found else {
        return refuse(client, "403 Forbidden", "no model service of this job\n").await;
    };
    if !inference(method, path.split('?').next().unwrap_or_default()) {
        return refuse(
            client,
            "403 Forbidden",
            "this token asks a model and nothing else\n",
        )
        .await;
    }
    let mut target = format!("{}{path}", route.path);
    if !target.starts_with('/') {
        target.insert(0, '/');
    }
    hop(&mut head, &route.authority);
    head.headers.retain(|(name, _)| {
        !name.eq_ignore_ascii_case("accept-encoding")
            && !route
                .headers
                .iter()
                .any(|(own, _)| own.eq_ignore_ascii_case(name))
    });
    // The answer is read for the key on its way back, so it must come as it is.
    head.headers
        .push(("accept-encoding".into(), "identity".into()));
    let key = route.key.as_ref().map(Key::now);
    if let Some(key) = &key {
        // The key goes where a provider takes it and nowhere else: put anywhere else the token was, a service that
        // repeats it, cut or changed, would hand the key to the job.
        for (name, value) in &mut head.headers {
            if PROOFS.iter().any(|p| name.eq_ignore_ascii_case(p)) {
                if *value == gate.token {
                    value.clone_from(key);
                } else if value.strip_prefix("Bearer ") == Some(&gate.token) {
                    *value = format!("Bearer {key}");
                }
            }
        }
        target = keyed(&target, &gate.token, key);
    }
    head.headers.extend(route.headers.iter().cloned());
    head.first = format!("{method} {target} {version}");
    let scrub = Scrub::new(
        key.iter()
            .chain(route.headers.iter().map(|(_, value)| value)),
    );
    let Ok(addresses) = tokio::net::lookup_host((route.host.as_str(), route.port)).await else {
        return refuse(
            client,
            "502 Bad Gateway",
            "the model service has no address\n",
        )
        .await;
    };
    let Ok(service) = dial(&addresses.collect::<Vec<_>>()).await else {
        return refuse(
            client,
            "502 Bad Gateway",
            "the model service does not answer\n",
        )
        .await;
    };
    if !route.tls {
        return relay(client, service, head, rest, scrub).await;
    }
    let name = ServerName::try_from(route.host.clone()).map_err(io::Error::other)?;
    let service = tls()?.connect(name, service).await?;
    relay(client, service, head, rest, scrub).await
}

/// Whether a request asks a model: the paths of the providers omp speaks to, and the list of their models.
fn inference(method: &str, path: &str) -> bool {
    let Some(rest) = PREFIXES
        .iter()
        .rev()
        .find_map(|p| path.strip_prefix(p).filter(|rest| rest.starts_with('/')))
    else {
        return false;
    };
    match method {
        "GET" => rest == "/models" || rest == "/pi/models",
        "POST" => {
            [
                "/chat/completions",
                "/responses",
                "/messages",
                "/messages/count_tokens",
                "/pi/stream",
            ]
            .contains(&rest)
                || rest.strip_prefix("/models/").is_some_and(|model| {
                    model.split_once(':').is_some_and(|(name, call)| {
                        !name.contains('/')
                            && ["generateContent", "streamGenerateContent", "countTokens"]
                                .contains(&call)
                    })
                })
        }
        _ => false,
    }
}

/// The target with the key in the place of the token, where a provider takes it in the address.
fn keyed(target: &str, token: &str, key: &str) -> String {
    let Some((path, query)) = target.split_once('?') else {
        return target.to_owned();
    };
    let query: Vec<_> = query
        .split('&')
        .map(|part| {
            if part.strip_prefix("key=") == Some(token) {
                format!("key={key}")
            } else {
                part.to_owned()
            }
        })
        .collect();
    format!("{path}?{}", query.join("&"))
}

fn tls() -> io::Result<TlsConnector> {
    let roots = RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    // The one the rest of the workspace uses: the other wants a C toolchain for every system built for.
    #[allow(deprecated)]
    let provider = ring::default_provider();
    let config = ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .map_err(io::Error::other)?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(TlsConnector::from(Arc::new(config)))
}

/// Makes the head of a request one for the next server: one request on one connection, so that nothing that follows is
/// taken where this one goes.
fn hop(head: &mut Head, authority: &str) {
    let upgrade = head.get("upgrade").is_some();
    head.headers.retain(|(name, _)| {
        let name = name.to_ascii_lowercase();
        !(name == "host"
            || name.starts_with("proxy-")
            || (name == "connection" && !upgrade)
            || name == "keep-alive")
    });
    head.headers
        .insert(0, ("host".into(), authority.to_owned()));
    if !upgrade {
        head.headers.push(("connection".into(), "close".into()));
    }
}

/// Sends a request and gives back its answer, which closes the connection: a client that kept it would send its next
/// request where this one went.
async fn relay(
    client: &mut (impl AsyncRead + AsyncWrite + Unpin),
    service: impl AsyncRead + AsyncWrite + Unpin,
    request: Head,
    rest: Vec<u8>,
    mut scrub: Scrub,
) -> io::Result<()> {
    let (mut from_client, mut to_client) = tokio::io::split(client);
    let (mut from_service, mut to_service) = tokio::io::split(service);
    let mut first = request.write();
    first.extend(rest);
    to_service.write_all(&first).await?;
    to_service.flush().await?;
    let sending = async {
        let mut buffer = vec![0; 16 * 1024];
        loop {
            match from_client.read(&mut buffer).await {
                Ok(read) if read > 0 => {
                    if to_service.write_all(&buffer[..read]).await.is_err()
                        || to_service.flush().await.is_err()
                    {
                        break;
                    }
                }
                _ => break,
            }
        }
    };
    let answering = async {
        let mut read = Vec::new();
        let chunked = loop {
            let (mut answer, rest) = head(&mut from_service, read).await?;
            let status = answer
                .first
                .split(' ')
                .nth(1)
                .unwrap_or_default()
                .to_owned();
            // "100 Continue" comes before the answer, and an upgrade keeps its connection.
            if status != "100" && status != "101" {
                answer.headers.retain(|(name, _)| {
                    !["connection", "keep-alive", "proxy-connection"]
                        .iter()
                        .any(|hop| name.eq_ignore_ascii_case(hop))
                });
                answer.headers.push(("connection".into(), "close".into()));
            }
            to_client.write_all(&scrub.pass(&answer.write())).await?;
            to_client.write_all(&scrub.rest()).await?;
            read = rest;
            if status != "100" {
                break answer
                    .get("transfer-encoding")
                    .is_some_and(|how| how.to_ascii_lowercase().contains("chunked"));
            }
        };
        // A key split between two chunks has their framing in its middle: it is looked for in what they hold, and what
        // is passed on is framed again.
        let mut chunks = chunked.then(Chunked::default);
        let mut buffer = vec![0; 16 * 1024];
        loop {
            let (held, whole) = match &mut chunks {
                Some(chunks) => chunks.take(&read)?,
                None => (std::mem::take(&mut read), false),
            };
            let out = scrub.pass(&held);
            send(&mut to_client, &out, chunked).await?;
            to_client.flush().await?;
            if whole {
                send(&mut to_client, &scrub.rest(), chunked).await?;
                to_client.write_all(b"0\r\n\r\n").await?;
                break;
            }
            let count = match from_service.read(&mut buffer).await {
                Ok(count) => count,
                // A service that closes without saying goodbye: what it sent is what there is.
                Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => 0,
                Err(error) => return Err(error),
            };
            if count == 0 {
                // Cut short: a chunked answer is left without its end, so that the client sees it was.
                send(&mut to_client, &scrub.rest(), chunked).await?;
                break;
            }
            read.clear();
            read.extend_from_slice(&buffer[..count]);
        }
        to_client.shutdown().await
    };
    tokio::pin!(sending, answering);
    let mut sent = false;
    loop {
        tokio::select! {
            done = &mut answering => return done,
            () = &mut sending, if !sent => sent = true,
        }
    }
}

async fn send(to: &mut (impl AsyncWrite + Unpin), bytes: &[u8], chunked: bool) -> io::Result<()> {
    if bytes.is_empty() {
        return Ok(());
    }
    if !chunked {
        return to.write_all(bytes).await;
    }
    to.write_all(format!("{:x}\r\n", bytes.len()).as_bytes())
        .await?;
    to.write_all(bytes).await?;
    to.write_all(b"\r\n").await
}

/// The data inside an answer in chunks, as it arrives.
#[derive(Default)]
struct Chunked {
    /// Read and not yet taken apart: a size line, or the end of a chunk.
    held: Vec<u8>,
    /// How much of the chunk at hand is still to come.
    left: usize,
    /// The line break after a chunk is still to come.
    after: bool,
    /// The last chunk was read.
    ended: bool,
}

impl Chunked {
    /// The data of `read`, and whether the answer ended.
    fn take(&mut self, read: &[u8]) -> io::Result<(Vec<u8>, bool)> {
        let wrong = || io::Error::new(io::ErrorKind::InvalidData, "not an answer in chunks");
        if self.ended {
            return Ok((Vec::new(), true));
        }
        self.held.extend_from_slice(read);
        let mut data = Vec::new();
        let mut at = 0;
        let ended = loop {
            let rest = &self.held[at..];
            if self.left > 0 {
                let count = self.left.min(rest.len());
                data.extend_from_slice(&rest[..count]);
                at += count;
                self.left -= count;
                if self.left > 0 {
                    break false;
                }
                self.after = true;
                continue;
            }
            let Some(end) = rest.windows(2).position(|w| w == b"\r\n") else {
                if rest.len() > HEAD {
                    return Err(wrong());
                }
                break false;
            };
            if self.after {
                if end != 0 {
                    return Err(wrong());
                }
                self.after = false;
                at += 2;
                continue;
            }
            let line = std::str::from_utf8(&rest[..end]).map_err(|_| wrong())?;
            let size = line.split(';').next().unwrap_or_default().trim();
            let size = usize::from_str_radix(size, 16).map_err(|_| wrong())?;
            at += end + 2;
            // Whatever follows the last chunk is not passed on.
            if size == 0 {
                self.ended = true;
                break true;
            }
            self.left = size;
        };
        self.held.drain(..at);
        Ok((data, ended))
    }
}

/// Takes the keys out of an answer, also one split between two reads: a service that repeats what it was sent would
/// hand the key to the session. What stands in for it is as long, so that no length in the answer is off.
#[derive(Default)]
struct Scrub {
    secrets: Vec<Vec<u8>>,
    held: Vec<u8>,
}

impl Scrub {
    fn new<'a>(secrets: impl Iterator<Item = &'a String>) -> Self {
        Self {
            // Shorter than this is no secret, and would be found in any text.
            secrets: secrets
                .filter(|s| s.len() >= 8)
                .map(|s| s.clone().into_bytes())
                .collect(),
            held: Vec::new(),
        }
    }

    /// What of everything read so far can be passed on.
    fn pass(&mut self, chunk: &[u8]) -> Vec<u8> {
        self.held.extend_from_slice(chunk);
        for secret in &self.secrets {
            let mut at = 0;
            while let Some(found) = self.held[at..]
                .windows(secret.len())
                .position(|w| w == secret)
            {
                at += found;
                self.held[at..at + secret.len()].fill(b'*');
                at += secret.len();
            }
        }
        // Kept back: an end that may be the start of a key.
        let keep = self
            .secrets
            .iter()
            .filter_map(|secret| {
                let longest = (secret.len() - 1).min(self.held.len());
                (1..=longest)
                    .rev()
                    .find(|n| self.held.ends_with(&secret[..*n]))
            })
            .max()
            .unwrap_or(0);
        self.held.drain(..self.held.len() - keep).collect()
    }

    fn rest(&mut self) -> Vec<u8> {
        std::mem::take(&mut self.held)
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    /// A service that answers one request with what it was sent, and lets itself be kept open.
    async fn echo() -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let (head, _) = head(&mut stream, Vec::new()).await.unwrap();
                    let said = String::from_utf8(head.write()).unwrap();
                    let answer = format!(
                        "HTTP/1.1 200 OK\r\nconnection: keep-alive\r\ncontent-length: {}\r\n\r\n{said}",
                        said.len()
                    );
                    stream.write_all(answer.as_bytes()).await.unwrap();
                });
            }
        });
        port
    }

    async fn ask(port: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut answer = Vec::new();
        stream.read_to_end(&mut answer).await.unwrap();
        String::from_utf8(answer).unwrap()
    }

    /// A proxy of a job, with what it is asked and where it connected.
    async fn proxy(
        reach: &[&str],
    ) -> (
        u16,
        Arc<Asks>,
        mpsc::UnboundedReceiver<Event>,
        Arc<Log>,
        Proxy,
    ) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (asks, asked) = Asks::new();
        let log = Arc::<Log>::default();
        let reach: Vec<_> = reach.iter().map(|r| (*r).to_owned()).collect();
        let gate = Gate {
            token: "tok3n".into(),
            rules: Rules::read(&reach).unwrap(),
            asks: asks.clone(),
            log: log.clone(),
            routes: Vec::new(),
        };
        let proxy = serve(Listener::Tcp(listener), gate);
        (port, asks, asked, log, proxy)
    }

    fn get(to: u16) -> String {
        let proof = STANDARD.encode("vera:tok3n");
        format!(
            "GET http://127.0.0.1:{to}/x HTTP/1.1\r\nhost: x\r\nproxy-authorization: Basic {proof}\r\n\r\n"
        )
    }

    async fn outside(asked: &mut mpsc::UnboundedReceiver<Event>) -> Outside {
        match asked.recv().await {
            Some(Event::Outside(outside)) => outside,
            other => panic!("not asked: {other:?}"),
        }
    }

    #[tokio::test]
    async fn what_is_near_waits_for_the_person_and_is_counted() {
        let (service, other) = (echo().await, echo().await);
        let (port, asks, mut asked, log, _proxy) = proxy(&["*"]).await;
        // Two at once are asked once, and both go on with the yes.
        let first = tokio::spawn(async move { ask(port, &get(service)).await });
        let second = tokio::spawn(async move { ask(port, &get(service)).await });
        let one = outside(&mut asked).await;
        assert_eq!(one.tool, "network");
        assert_eq!(one.reaches, [format!("127.0.0.1:{service}")]);
        assert!(!asks.decide("net-of-another", true));
        assert!(asks.decide(&one.id, true));
        for answer in [first.await.unwrap(), second.await.unwrap()] {
            assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        }
        assert!(asked.try_recv().is_err());
        let to = log.take();
        assert_eq!((to[0].host.as_str(), to[0].port), ("127.0.0.1", service));
        assert!(to[0].sent > 40 && to[0].received > 40, "{to:?}");
        // Told once, and then only what passed since.
        assert!(log.take().is_empty());
        ask(port, &get(service)).await;
        assert_eq!(log.take()[0].sent, to[0].sent / 2);

        // A no stays, and what was refused was not connected to.
        let refused = tokio::spawn(async move { ask(port, &get(other)).await });
        assert!(asks.decide(&outside(&mut asked).await.id, false));
        assert!(refused.await.unwrap().starts_with("HTTP/1.1 403"));
        assert!(ask(port, &get(other)).await.starts_with("HTTP/1.1 403"));
        assert!(asked.try_recv().is_err());
        // Where it was not let go is on record all the same, with nothing sent.
        let to = log.take();
        assert_eq!((to[0].port, to[0].sent, to[0].received), (other, 0, 0));
    }

    async fn withdrawn(asked: &mut mpsc::UnboundedReceiver<Event>, id: &str) {
        match timeout(Duration::from_secs(5), asked.recv()).await {
            Ok(Some(Event::Withdrawn(gone))) => assert_eq!(gone, id),
            other => panic!("not withdrawn: {other:?}"),
        }
    }

    #[tokio::test]
    async fn an_ask_nobody_answers_is_withdrawn() {
        let service = echo().await;
        let (port, _asks, mut asked, _log, _proxy) = proxy(&["*"]).await;
        let answer = ask(port, &get(service)).await;
        assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
        let one = outside(&mut asked).await;
        withdrawn(&mut asked, &one.id).await;
    }

    #[tokio::test]
    async fn a_client_that_goes_takes_its_ask_with_it_and_is_asked_again() {
        let service = echo().await;
        let (port, asks, mut asked, _log, _proxy) = proxy(&["*"]).await;
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        client.write_all(get(service).as_bytes()).await.unwrap();
        let first = outside(&mut asked).await;
        drop(client);
        // At once, not when the time to answer is over.
        let gone = timeout(Duration::from_secs(1), asked.recv()).await;
        assert!(matches!(gone, Ok(Some(Event::Withdrawn(id))) if id == first.id));
        assert!(!asks.decide(&first.id, true));
        let again = tokio::spawn(async move { ask(port, &get(service)).await });
        assert!(asks.decide(&outside(&mut asked).await.id, true));
        assert!(again.await.unwrap().starts_with("HTTP/1.1 200"));
    }

    fn at(ip: &str) -> Vec<SocketAddr> {
        vec![SocketAddr::new(ip.parse().unwrap(), 80)]
    }

    /// One connection that waits to be let go to `host`.
    fn waiting(asks: &Arc<Asks>, host: &str, port: u16) -> JoinHandle<Vec<SocketAddr>> {
        let (asks, host) = (asks.clone(), host.to_owned());
        tokio::spawn(async move {
            let found = at("10.0.0.1");
            let settled = asks.settle(&host, port, found, std::future::pending());
            let settled = settled.await.ok().flatten();
            settled.map(|(there, _)| there).unwrap_or_default()
        })
    }

    #[tokio::test]
    async fn a_yes_opens_what_was_shown_whatever_a_name_says_later() {
        let (asks, mut asked) = Asks::new();
        let first = waiting(&asks, "Near.Example.com", 80);
        let one = outside(&mut asked).await;
        assert_eq!(one.reaches, ["Near.Example.com:80 (10.0.0.1)"]);
        asks.decide(&one.id, true);
        assert_eq!(first.await.unwrap(), at("10.0.0.1"));
        // The same name with a dot after it, answering otherwise now.
        let later = asks
            .settle(
                "near.example.com.",
                80,
                at("10.9.9.9"),
                std::future::pending(),
            )
            .await;
        let later = later.ok().flatten();
        assert_eq!(later.map(|(there, _)| there), Some(at("10.0.0.1")));
        assert!(asked.try_recv().is_err());
    }

    #[tokio::test]
    async fn only_what_waits_is_limited_and_a_refusal_for_it_is_said() {
        let (asks, mut asked) = Asks::new();
        // Answered ones take no place.
        for port in 1..=20 {
            let one = waiting(&asks, "near", port);
            asks.decide(&outside(&mut asked).await.id, true);
            assert!(!one.await.unwrap().is_empty());
        }
        let mut pending = Vec::new();
        for port in 100..100 + u16::try_from(ASKS).unwrap() {
            pending.push(waiting(&asks, "near", port));
            outside(&mut asked).await;
        }
        assert!(waiting(&asks, "near", 200).await.unwrap().is_empty());
        assert!(waiting(&asks, "near", 201).await.unwrap().is_empty());
        // Said once, not for every try.
        match asked.try_recv() {
            Ok(Event::Notice(Notice::TooManyAsks { to, again })) => {
                assert_eq!((to.as_str(), again), ("near:200", false));
            }
            other => panic!("not said: {other:?}"),
        }
        assert!(asked.try_recv().is_err());
        // More wait for what is asked, up to the limit of those that wait: and what was allowed still goes.
        for _ in ASKS..WAITING {
            pending.push(waiting(&asks, "near", 100));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(waiting(&asks, "near", 100).await.unwrap().is_empty());
        assert!(!waiting(&asks, "near", 3).await.unwrap().is_empty());
        // Connections that are dropped give their places back.
        pending.iter().for_each(JoinHandle::abort);
        for one in pending {
            let _ = one.await;
        }
        while asked.try_recv().is_ok() {}
        let next = waiting(&asks, "near", 300);
        asks.decide(&outside(&mut asked).await.id, true);
        assert!(!next.await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn at_the_end_of_a_turn_what_waits_is_taken_back_and_a_shared_yes_forgotten() {
        let (asks, mut asked) = Asks::new();
        let yes = waiting(&asks, "near", 1);
        asks.decide(&outside(&mut asked).await.id, true);
        yes.await.unwrap();
        let pending = waiting(&asks, "near", 2);
        let one = outside(&mut asked).await;
        assert_eq!(asks.over(false), [one.id]);
        assert!(pending.await.unwrap().is_empty());
        // Kept where only its person writes, and asked again where others do.
        assert!(!waiting(&asks, "near", 1).await.unwrap().is_empty());
        assert!(asks.over(true).is_empty());
        let again = waiting(&asks, "near", 1);
        asks.decide(&outside(&mut asked).await.id, false);
        assert!(again.await.unwrap().is_empty());
    }

    /// A `CONNECT` to `to`, answered with a yes: what stays open of it.
    async fn tunnel(
        port: u16,
        to: u16,
        asks: &Asks,
        asked: &mut mpsc::UnboundedReceiver<Event>,
    ) -> TcpStream {
        let mut client = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let proof = STANDARD.encode("vera:tok3n");
        let connect = format!(
            "CONNECT 127.0.0.1:{to} HTTP/1.1\r\nproxy-authorization: Basic {proof}\r\n\r\n"
        );
        client.write_all(connect.as_bytes()).await.unwrap();
        asks.decide(&outside(asked).await.id, true);
        let (answer, _) = head(&mut client, Vec::new()).await.unwrap();
        assert!(answer.first.contains(" 200 "), "{}", answer.first);
        client
    }

    #[tokio::test]
    async fn what_a_yes_opened_is_closed_when_the_yes_ends() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let to = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                tokio::spawn(async move {
                    let (mut read, mut write) = stream.split();
                    let _ = tokio::io::copy(&mut read, &mut write).await;
                });
            }
        });
        let (port, asks, mut asked, _log, _proxy) = proxy(&["*"]).await;
        let mut open = tunnel(port, to, &asks, &mut asked).await;
        let mut echoed = [0; 2];
        // A turn that ends where only its person writes leaves it, and the computer staying where it is too.
        asks.over(false);
        asks.moved();
        open.write_all(b"hi").await.unwrap();
        open.read_exact(&mut echoed).await.unwrap();
        asks.over(true);
        let after = timeout(Duration::from_secs(5), open.read(&mut echoed)).await;
        assert!(matches!(after, Ok(Ok(0) | Err(_))), "{after:?}");
    }

    #[tokio::test]
    async fn one_destination_is_asked_about_a_few_times_a_turn_and_asks_in_all_too() {
        let (asks, mut asked) = Asks::new();
        let dropped = async |port: u16| {
            let settled = asks.settle("near", port, at("10.0.0.1"), std::future::ready(()));
            assert!(!matches!(settled.await, Ok(Some(_))));
        };
        for _ in 0..100 {
            dropped(1).await;
        }
        let cards = |asked: &mut mpsc::UnboundedReceiver<Event>| {
            std::iter::from_fn(|| asked.try_recv().ok())
                .filter(|e| matches!(e, Event::Outside(_)))
                .count()
        };
        // Said as what it is: nothing waits, it was asked too often.
        let said: Vec<_> = std::iter::from_fn(|| asked.try_recv().ok()).collect();
        let often =
            |e: &&Event| matches!(e, Event::Notice(Notice::TooManyAsks { again: true, .. }));
        assert_eq!(said.iter().filter(often).count(), 1, "{said:?}");
        let raised = said
            .iter()
            .filter(|e| matches!(e, Event::Outside(_)))
            .count();
        assert_eq!(raised, AGAIN);
        for port in 2..200 {
            dropped(port).await;
        }
        assert_eq!(cards(&mut asked), RAISED - AGAIN);
        // A new turn asks again.
        asks.over(false);
        dropped(1).await;
        assert_eq!(cards(&mut asked), 1);
    }

    #[tokio::test]
    async fn what_a_job_can_make_the_runner_keep_has_an_end() {
        let (port, _asks, mut asked, log, _proxy) = proxy(&["example.com"]).await;
        let proof = STANDARD.encode("vera:tok3n");
        let tried = async |host: String| {
            let request =
                format!("CONNECT {host}:9 HTTP/1.1\r\nproxy-authorization: Basic {proof}\r\n\r\n");
            ask(port, &request).await
        };
        assert!(tried("a".repeat(60_000)).await.starts_with("HTTP/1.1 400"));
        assert!(log.take().is_empty());
        for n in 0..PLACES + 20 {
            let answer = tried(format!("n{n}.test")).await;
            assert!(answer.starts_with("HTTP/1.1 403"));
            // The agent can tell a limit from a rule.
            assert_eq!(answer.contains("too many places"), n >= PLACES, "{answer}");
        }
        assert_eq!(log.take().len(), PLACES);
        // Said once.
        match asked.try_recv() {
            Ok(Event::Notice(Notice::TooManyPlaces { to })) => {
                assert_eq!(to, format!("n{PLACES}.test:9"));
            }
            other => panic!("not said: {other:?}"),
        }
        assert!(asked.try_recv().is_err());
        // The next turn has room again, for what was told and holds nothing.
        log.forget();
        assert!(tried("later.test".into()).await.contains("403"));
        let to = log.take();
        assert_eq!((to.len(), to[0].host.as_str()), (1, "later.test"));
    }

    #[tokio::test]
    async fn a_list_asks_nothing() {
        let service = echo().await;
        let (port, _asks, mut asked, _log, _proxy) = proxy(&["example.com"]).await;
        assert!(ask(port, &get(service)).await.starts_with("HTTP/1.1 403"));
        assert!(asked.try_recv().is_err());
    }

    #[tokio::test]
    async fn the_key_goes_out_and_never_comes_back() {
        let service = echo().await;
        let key = "sk-the-real-key-of-a-person";
        let listing = format!(
            r#"{{"providers":{{"one":{{"baseUrl":"http://127.0.0.1:{service}/v1","apiKey":"{key}","headers":{{"x-team":"a-team-secret"}}}}}}}}"#
        );
        let (given, routes) = behind(
            &listing,
            "http://127.0.0.1:1/m/tok3n",
            "tok3n",
            &Held::default(),
        )
        .unwrap();
        assert!(
            !given.contains(key)
                && !given.contains("a-team-secret")
                && !given.contains(&service.to_string())
        );
        assert!(given.contains("tok3n/0") && given.contains(r#""apiKey":"tok3n""#));
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let gate = Gate {
            token: "tok3n".into(),
            rules: Rules::default(),
            asks: Asks::new().0,
            log: Arc::default(),
            routes,
        };
        let _proxy = serve(Listener::Tcp(listener), gate);
        let request = |path: &str| {
            format!(
                "POST {path} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer tok3n\r\nx-mine: tok3n\r\n\r\n"
            )
        };
        let answer = ask(
            port,
            &request("/m/tok3n/0/chat/completions?n=tok3n&key=tok3n"),
        )
        .await;
        // The service was sent the key and the headers, and said so: neither comes back.
        let stars = "*".repeat(key.len());
        assert!(
            answer.contains(&format!(
                "POST /v1/chat/completions?n=tok3n&key={stars} HTTP/1.1"
            )),
            "{answer}"
        );
        assert!(answer.contains("x-mine: tok3n\r\n"), "{answer}");
        assert!(
            answer.contains(&format!("authorization: Bearer {}", "*".repeat(key.len()))),
            "{answer}"
        );
        assert!(
            answer.contains(&format!("x-team: {}", "*".repeat("a-team-secret".len()))),
            "{answer}"
        );
        assert!(!answer.contains(key), "{answer}");
        assert!(
            answer.contains("connection: close\r\n") && !answer.contains("keep-alive"),
            "{answer}"
        );
        for path in [
            "/m/other/0/chat/completions",
            "/m/tok3n/1/chat/completions",
            "/m/tok3n/0/files",
            "/m/tok3n/0/batches",
            "/m/tok3n/0/responses/abc",
            "/m/tok3n/0/../chat/completions",
            "/m/tok3n/0/%2E%2e/chat/completions",
        ] {
            assert!(
                ask(port, &request(path)).await.starts_with("HTTP/1.1 403"),
                "{path}"
            );
        }
        let trace = request("/m/tok3n/0/chat/completions").replacen("POST", "TRACE", 1);
        assert!(ask(port, &trace).await.starts_with("HTTP/1.1 403"));
        // The proxy itself serves only who has the token, and only what the rules allow.
        let through = format!("GET http://127.0.0.1:{service}/ HTTP/1.1\r\nhost: x\r\n\r\n");
        assert!(ask(port, &through).await.starts_with("HTTP/1.1 407"));
        let proved = format!(
            "proxy-authorization: Basic {}\r\n\r\n",
            STANDARD.encode("vera:tok3n")
        );
        let answer = ask(port, &through.replace("\r\n\r\n", &format!("\r\n{proved}"))).await;
        assert!(answer.starts_with("HTTP/1.1 403"), "{answer}");
    }

    #[tokio::test]
    async fn connections_that_say_nothing_are_let_go() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let gate = Gate {
            token: "tok3n".into(),
            rules: Rules::default(),
            asks: Asks::new().0,
            log: Arc::default(),
            routes: Vec::new(),
        };
        let _proxy = serve(Listener::Tcp(listener), gate);
        let mut idle = Vec::new();
        for _ in 0..MOST {
            idle.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }
        // Full: it is answered once the silent ones are given up.
        let answer = timeout(SAYING * 3, ask(port, "GET http://a/ HTTP/1.1\r\n\r\n"));
        assert!(answer.await.unwrap().starts_with("HTTP/1.1 407"));
    }

    #[test]
    fn a_key_split_between_two_chunks_is_taken_out() {
        let echoed = "0123456789abcdef".to_owned();
        let answer = b"a\r\nxx01234567\r\na\r\n89abcdefyy\r\n0\r\n\r\n";
        for split in 0..answer.len() {
            let (mut chunks, mut scrub) = (Chunked::default(), Scrub::new([&echoed].into_iter()));
            let mut out = Vec::new();
            let mut ended = false;
            for part in [&answer[..split], &answer[split..]] {
                let (data, end) = chunks.take(part).unwrap();
                out.extend(scrub.pass(&data));
                ended |= end;
            }
            out.extend(scrub.rest());
            assert!(ended, "{split}");
            assert_eq!(out, b"xx****************yy", "{split}");
        }
    }

    #[test]
    fn a_key_split_between_two_reads_is_taken_out() {
        let echoed = "0123456789abcdef".to_owned();
        for split in 0..30 {
            let text = b"before 0123456789abcdef after 01234";
            let mut scrub = Scrub::new([&echoed].into_iter());
            let mut out = scrub.pass(&text[..split]);
            out.extend(scrub.pass(&text[split..]));
            out.extend(scrub.rest());
            assert_eq!(out, b"before **************** after 01234", "{split}");
        }
    }

    #[test]
    fn a_model_cannot_go_round_the_runner() {
        for listing in [
            "providers:\n  one: {}",
            r#"{"providers":{"one":{}}}"#,
            r#"{"providers":{"one":{"baseUrl":"file:///x"}}}"#,
            r#"{"providers":{"one":{"baseUrl":"http://a","models":[{"id":"m","baseUrl":"http://b"}]}}}"#,
            r#"{"providers":{"one":{"baseUrl":"http://a","modelOverrides":{"m":{"headers":{}}}}}}"#,
        ] {
            assert!(
                behind(listing, "http://127.0.0.1:1", "t", &Held::default()).is_err(),
                "{listing}"
            );
        }
    }
}
