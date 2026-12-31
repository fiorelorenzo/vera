//! The connection to `/live`: it comes back by itself and does not trust silence.

use std::io;
use std::net::IpAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::task::{Context, Poll};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc, watch};
use tokio::task::JoinSet;
use tokio::time::{Instant, interval, sleep};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::handshake::client::Request;
use tokio_tungstenite::tungstenite::http::{HeaderValue, StatusCode, header};
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{Connector, client_async_tls_with_config};
use vera_protocol::{
    AccountId, Asked, FromDevice, Refusal, Space, Summary, TOO_MANY_CONNECTIONS, ToDevice, VERSION,
};

use crate::Error;
use crate::view::Connection;

/// How long nothing may arrive before the server is asked for a sign of life, and before the line is given up, while
/// somebody is looking.
const ASK_AFTER: Duration = Duration::from_millis(1500);
const GIVE_UP_AFTER: Duration = Duration::from_secs(4);
/// The same while nobody looks: a phone's radio is left to sleep between two questions.
const ASK_AFTER_UNSEEN: Duration = Duration::from_secs(30);
const GIVE_UP_AFTER_UNSEEN: Duration = Duration::from_secs(40);
/// A long message on a slow line keeps the answer away: the line is not given up while what was written may still be
/// leaving, at this many bytes a second.
const SLOWEST: u64 = 4096;
/// A write smaller than this is a question or its frame: it keeps the line busy for no time worth counting.
const SMALL: usize = 128;
/// The first wait before trying again, and the longest with somebody looking and without.
const FIRST_WAIT: Duration = Duration::from_millis(200);
const LONGEST_WAIT: Duration = Duration::from_secs(5);
const LONGEST_WAIT_UNSEEN: Duration = Duration::from_secs(60);
/// A connection that lasted this long was a good one: the next wait is the first again.
const STEADY: Duration = Duration::from_secs(30);

/// A line to the server.
pub trait Stream: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Stream for T {}

pub type Dialing = Pin<Box<dyn Future<Output = io::Result<Box<dyn Stream>>> + Send>>;

/// How lines are opened. The app uses [`Tcp`]; a test can stand between the device and the server.
pub trait Network: Send + Sync + 'static {
    fn dial(&self, host: &str, port: u16) -> Dialing;
}

pub struct Tcp;

impl Network for Tcp {
    fn dial(&self, host: &str, port: u16) -> Dialing {
        let host = host.to_owned();
        Box::pin(async move {
            let line = TcpStream::connect((host.as_str(), port)).await?;
            line.set_nodelay(true)?;
            Ok(Box::new(line) as Box<dyn Stream>)
        })
    }
}

/// Where the server is and who asks.
pub(crate) struct Server {
    request: Request,
    host: String,
    port: u16,
    tls: Connector,
}

impl Server {
    /// `address` is `http://` or `https://`, with the host, the port if it is not the usual one, and no path.
    pub fn new(address: &str, token: &str) -> Result<Self, Error> {
        let address = address.trim_end_matches('/');
        let (scheme, rest) = address.split_once("://").ok_or(Error::Address)?;
        let plain = matches!(scheme, "http" | "ws");
        let (scheme, usual) = match scheme {
            "http" | "ws" => ("ws", 80),
            "https" | "wss" => ("wss", 443),
            _ => return Err(Error::Address),
        };
        let mut request = format!("{scheme}://{rest}/live")
            .into_client_request()
            .map_err(|_| Error::Address)?;
        let mut bearer =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| Error::Address)?;
        bearer.set_sensitive(true);
        request.headers_mut().insert(header::AUTHORIZATION, bearer);
        let host = request.uri().host().ok_or(Error::Address)?;
        let host = host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .to_owned();
        // The token would travel for anybody to read.
        let here = host == "localhost" || host.parse().is_ok_and(|ip: IpAddr| ip.is_loopback());
        if plain && !here {
            return Err(Error::Address);
        }
        let port = request.uri().port_u16().unwrap_or(usual);
        let roots = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.into(),
        };
        // The provider is named here, so that no other part of the app can change it or leave it unset. It is `ring`,
        // as in the server: the other one needs more tools to build for phones, and rustls warns that `ring` has no
        // post-quantum exchange.
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        let tls = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .map_err(|_| Error::Address)?
            .with_root_certificates(roots)
            .with_no_client_auth();
        Ok(Self {
            request,
            host,
            port,
            tls: Connector::Rustls(Arc::new(tls)),
        })
    }
}

/// From the connection to the core.
pub(crate) enum FromLink {
    State(Connection),
    /// The first part of `Welcome`.
    Joined {
        account: AccountId,
        spaces: Vec<Space>,
        conversations: Vec<Summary>,
        more: bool,
        out: Out,
    },
    Said(ToDevice),
}

/// Into one connection. What is put in after it has ended goes nowhere.
pub(crate) struct Out {
    to: mpsc::UnboundedSender<Message>,
    pulse: Pulse,
}

impl Out {
    pub fn send(&self, say: &FromDevice) {
        write(&self.to, say);
    }

    /// How many bytes have arrived on this connection.
    pub fn received(&self) -> u64 {
        self.pulse.beat().received
    }
}

fn write(to: &mpsc::UnboundedSender<Message>, say: &FromDevice) {
    match serde_json::to_string(say) {
        // A closed channel means the line is gone, and the core is about to hear it.
        Ok(json) => drop(to.send(Message::text(json))),
        Err(error) => tracing::error!(%error, "a message could not be written"),
    }
}

/// What has passed on a line, and when.
#[derive(Clone)]
struct Pulse(Arc<Mutex<Beat>>);

struct Beat {
    heard: Instant,
    /// Until when what was written may still be leaving.
    busy_until: Instant,
    received: u64,
    /// When the server said `Welcome`.
    joined: Option<Instant>,
}

impl Pulse {
    fn new() -> Self {
        let now = Instant::now();
        Self(Arc::new(Mutex::new(Beat {
            heard: now,
            busy_until: now,
            received: 0,
            joined: None,
        })))
    }

    fn beat(&self) -> MutexGuard<'_, Beat> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A line that notes every byte that passes: a long message that is still arriving is not silence.
struct Heard {
    line: Box<dyn Stream>,
    pulse: Pulse,
}

impl AsyncRead for Heard {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let before = buf.filled().len();
        let read = Pin::new(&mut self.line).poll_read(cx, buf);
        let count = buf.filled().len() - before;
        if count > 0 {
            let mut beat = self.pulse.beat();
            beat.heard = Instant::now();
            beat.received += count as u64;
        }
        read
    }
}

impl AsyncWrite for Heard {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let written = Pin::new(&mut self.line).poll_write(cx, buf);
        if let Poll::Ready(Ok(count @ SMALL..)) = written {
            let leaving = Duration::from_micros(count as u64 * 1_000_000 / SLOWEST);
            let mut beat = self.pulse.beat();
            beat.busy_until = beat.busy_until.max(Instant::now()) + leaving;
        }
        written
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.line).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.line).poll_shutdown(cx)
    }
}

/// Why one connection is over.
enum End {
    Lost,
    /// The network is back while this try was still hanging on the old one.
    Again,
    SignedOut,
    Outdated,
    /// The server closed it as one too many.
    PutOut,
    /// Nobody listens any more.
    Closed,
}

/// Connects, again and again, until the core goes away. `account` is whose copy this is, once known, and `seen` whether
/// somebody is looking.
pub(crate) async fn run(
    server: Server,
    network: Arc<dyn Network>,
    core: mpsc::Sender<FromLink>,
    back: Arc<Notify>,
    mut seen: watch::Receiver<bool>,
    mut account: Option<AccountId>,
) {
    let mut tries = 0;
    loop {
        if core
            .send(FromLink::State(Connection::Connecting))
            .await
            .is_err()
        {
            return;
        }
        let pulse = Pulse::new();
        let (out, outbox) = mpsc::unbounded_channel();
        let end = tokio::select! {
            end = session(&server, &*network, &core, &pulse, out.clone(), outbox, &mut account) => end,
            end = keep_watch(&pulse, &out, &back, &mut seen) => end,
        };
        if pulse
            .beat()
            .joined
            .is_some_and(|since| since.elapsed() >= STEADY)
        {
            tries = 0;
        }
        let state = match end {
            End::Closed => return,
            End::SignedOut => Connection::SignedOut,
            End::Outdated => Connection::Outdated,
            End::PutOut => Connection::TooManyDevices,
            End::Lost | End::Again => Connection::Offline,
        };
        if core.send(FromLink::State(state)).await.is_err() {
            return;
        }
        match end {
            End::Closed => return,
            End::Again => tries = 0,
            // Coming back by itself would push out another device, which would push out a third, for ever. It tries
            // again when somebody looks at it again, which being looked at already is not, or when the system says
            // that the network is back.
            End::PutOut => {
                seen.mark_unchanged();
                loop {
                    tokio::select! {
                        () = back.notified() => break,
                        Ok(()) = seen.changed() => {
                            if *seen.borrow_and_update() {
                                break;
                            }
                        }
                    }
                }
                tries = 0;
            }
            // Trying again by itself would give the same answer.
            End::SignedOut | End::Outdated => {
                back.notified().await;
                tries = 0;
            }
            End::Lost => {
                let unseen = !*seen.borrow_and_update();
                let wait = wait(tries, unseen);
                tries += 1;
                tokio::select! {
                    () = sleep(wait) => {}
                    () = back.notified() => tries = 0,
                    // Somebody looks again: there is no reason to leave them waiting.
                    Ok(_) = seen.wait_for(|seen| *seen), if unseen => tries = 0,
                }
            }
        }
    }
}

/// Grows with every try, with some chance in it so that devices cut together do not come back together.
fn wait(tries: u32, unseen: bool) -> Duration {
    let longest = FIRST_WAIT
        .saturating_mul(1 << tries.min(10))
        .min(if unseen {
            LONGEST_WAIT_UNSEEN
        } else {
            LONGEST_WAIT
        });
    // Without chance the longest wait is as good as any.
    let chance = getrandom::u32().unwrap_or(u32::MAX);
    longest.mul_f64(0.5 + f64::from(chance) / f64::from(u32::MAX) / 2.0)
}

/// Returns when the line has to be given up.
async fn keep_watch(
    pulse: &Pulse,
    out: &mpsc::UnboundedSender<Message>,
    back: &Notify,
    seen: &mut watch::Receiver<bool>,
) -> End {
    let mut tick = interval(Duration::from_millis(250));
    // How much had arrived when the last question was asked: one question for each quiet.
    let mut asked = None;
    let ping = || drop(out.send(Message::Ping(Default::default())));
    // Changed only where the line is given its time again: a tick must not judge the unseen quiet by the seen rule.
    let mut looking = *seen.borrow_and_update();
    loop {
        tokio::select! {
            _ = tick.tick() => {
                let (ask_after, give_up_after) = if looking {
                    (ASK_AFTER, GIVE_UP_AFTER)
                } else {
                    (ASK_AFTER_UNSEEN, GIVE_UP_AFTER_UNSEEN)
                };
                let beat = pulse.beat();
                let now = Instant::now();
                if now.saturating_duration_since(beat.heard.max(beat.busy_until)) > give_up_after {
                    return End::Lost;
                }
                if beat.heard.elapsed() > ask_after
                    && beat.joined.is_some()
                    && asked != Some(beat.received)
                {
                    asked = Some(beat.received);
                    ping();
                }
            }
            () = back.notified() => {
                if pulse.beat().joined.is_none() {
                    return End::Again;
                }
                ping();
            }
            Ok(()) = seen.changed() => {
                looking = *seen.borrow_and_update();
                if looking {
                    let mut beat = pulse.beat();
                    if beat.joined.is_none() {
                        return End::Again;
                    }
                    // The quiet while nobody looked proves nothing. The line has the usual time to answer from now.
                    beat.heard = Instant::now();
                    asked = Some(beat.received);
                    ping();
                }
            }
        }
    }
}

/// What a message of the server calls itself, when the rest of it cannot be read.
#[derive(Deserialize)]
struct Named<'a> {
    is: &'a str,
}

/// One connection, from the dialing to its end.
async fn session(
    server: &Server,
    network: &dyn Network,
    core: &mpsc::Sender<FromLink>,
    pulse: &Pulse,
    out: mpsc::UnboundedSender<Message>,
    mut outbox: mpsc::UnboundedReceiver<Message>,
    account: &mut Option<AccountId>,
) -> End {
    let Ok(line) = network.dial(&server.host, server.port).await else {
        return End::Lost;
    };
    let line = Heard {
        line,
        pulse: pulse.clone(),
    };
    let socket =
        client_async_tls_with_config(server.request.clone(), line, None, Some(server.tls.clone()))
            .await;
    let socket = match socket {
        Ok((socket, _)) => socket,
        Err(tungstenite::Error::Http(answer)) if answer.status() == StatusCode::UNAUTHORIZED => {
            return End::SignedOut;
        }
        Err(_) => return End::Lost,
    };
    let (mut sink, mut stream) = socket.split();
    write(&out, &FromDevice::Hello { protocol: VERSION });
    // Writing has its own task, so that a slow upload does not stop the reading. It ends with this connection.
    let mut writer = JoinSet::new();
    writer.spawn(async move {
        while let Some(message) = outbox.recv().await {
            if sink.send(message).await.is_err() {
                break;
            }
        }
    });
    let mut out = Some(out);
    loop {
        let text = match stream.next().await {
            Some(Ok(Message::Text(text))) => text,
            Some(Ok(Message::Close(Some(close))))
                if u16::from(close.code) == TOO_MANY_CONNECTIONS =>
            {
                return End::PutOut;
            }
            Some(Ok(Message::Close(_)) | Err(_)) | None => return End::Lost,
            Some(Ok(_)) => continue,
        };
        let said = match serde_json::from_str::<ToDevice>(&text) {
            Ok(said) => said,
            Err(error) => {
                tracing::warn!(%error, "the server said something this app does not know");
                // A part of everything the person may see. Going on without it would have its conversations read as
                // gone, and erased.
                if serde_json::from_str::<Named>(&text).is_ok_and(|said| said.is == "welcome") {
                    return End::Outdated;
                }
                continue;
            }
        };
        let news = match said {
            ToDevice::Welcome {
                account: whose,
                spaces,
                conversations,
                more,
            } if out.is_some() => {
                if *account.get_or_insert(whose) != whose {
                    return End::SignedOut;
                }
                let Some(out) = out.take() else { continue };
                pulse.beat().joined = Some(Instant::now());
                FromLink::Joined {
                    account: whose,
                    spaces,
                    conversations,
                    more,
                    out: Out {
                        to: out,
                        pulse: pulse.clone(),
                    },
                }
            }
            ToDevice::Refused {
                asked: Asked::Hello,
                why,
            } => {
                return match why {
                    Refusal::Outdated => End::Outdated,
                    _ => End::Lost,
                };
            }
            said if out.is_none() => FromLink::Said(said),
            _ => continue,
        };
        if core.send(news).await.is_err() {
            return End::Closed;
        }
    }
}
