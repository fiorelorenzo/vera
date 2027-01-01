//! A computer asking to be let in with a code, and what it asks of the server with its token once it is.

use reqwest::{Client, Method, Response, StatusCode, redirect};
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
    time::Duration,
};
use tokio::time::{self, Instant};
use vera_protocol::{
    About, AskJoin, JoinSecret, JoinStarted, Machine, Missing, NewSession, VERSION,
};

/// How often the server is asked whether the code was typed.
const ASK_EVERY: Duration = Duration::from_secs(3);
/// The server's clock starts before this one: a refusal this close to the end is the code running out.
const NEARLY: Duration = Duration::from_secs(15);

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("the server does not answer: {0}")]
    Unreachable(String),
    #[error("what answers there is not a Vera server")]
    NotVera,
    #[error("the server speaks version {theirs} of the protocol, this runner version {ours}")]
    Version { theirs: u32, ours: u32 },
    #[error("too many tries: wait a few minutes")]
    Busy,
    #[error("whoever typed the code said no")]
    Refused,
    #[error("the code ran out before anybody typed it")]
    Expired,
    #[error("the server answered {0}")]
    Answered(u16),
}

fn client() -> Client {
    // A redirect would send a token to wherever it says.
    Client::builder()
        .redirect(redirect::Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .expect("a client with the built-in certificates can always be made")
}

/// The first words of reqwest say little: the last cause says what happened.
fn unreachable(error: reqwest::Error) -> Error {
    let error = error.without_url();
    let mut cause: &dyn std::error::Error = &error;
    while let Some(deeper) = cause.source() {
        cause = deeper;
    }
    Error::Unreachable(cause.to_string())
}

async fn send(
    method: Method,
    url: String,
    token: Option<&str>,
    body: Option<Vec<u8>>,
) -> Result<Response, Error> {
    let mut request = client().request(method, url);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    if let Some(body) = body {
        request = request
            .header("content-type", "application/json")
            .body(body);
    }
    request.send().await.map_err(unreachable)
}

async fn read<T: serde::de::DeserializeOwned>(response: Response) -> Result<T, Error> {
    let bytes = response.bytes().await.map_err(unreachable)?;
    serde_json::from_slice(&bytes).map_err(|_| Error::NotVera)
}

fn written(value: &impl serde::Serialize) -> Vec<u8> {
    serde_json::to_vec(value).expect("what is asked of a server can be written as JSON")
}

/// That a Vera server of this runner's version is at `server`.
pub async fn check(server: &str) -> Result<(), Error> {
    let response = send(Method::GET, format!("{server}/health"), None, None).await?;
    match response.status() {
        StatusCode::OK => {}
        status @ (StatusCode::SERVICE_UNAVAILABLE | StatusCode::BAD_GATEWAY) => {
            return Err(Error::Answered(status.as_u16()));
        }
        _ => return Err(Error::NotVera),
    }
    let About { protocol, .. } = read(response).await?;
    if protocol != VERSION {
        return Err(Error::Version {
            theirs: protocol,
            ours: VERSION,
        });
    }
    Ok(())
}

/// A code that waits to be typed.
pub struct Asked {
    /// What the person types, as it is shown: two groups of four.
    pub code: String,
    /// How long the code lasts from now.
    pub valid: Duration,
    server: String,
    secret: String,
    until: Instant,
}

/// Asks to be let in as `name`.
pub async fn ask(
    server: &str,
    name: &str,
    system: &str,
    missing: Option<Missing>,
) -> Result<Asked, Error> {
    let body = AskJoin {
        name: name.to_owned(),
        system: Some(system.to_owned()),
        missing,
    };
    let response = send(
        Method::POST,
        format!("{server}/api/join"),
        None,
        Some(written(&body)),
    )
    .await?;
    let started: JoinStarted = match response.status() {
        StatusCode::OK => read(response).await?,
        StatusCode::TOO_MANY_REQUESTS => return Err(Error::Busy),
        status => return Err(Error::Answered(status.as_u16())),
    };
    let valid = Duration::from_secs(started.seconds.into());
    let code = match started.code.split_at_checked(4) {
        Some((first, rest)) => format!("{first}-{rest}"),
        None => started.code,
    };
    Ok(Asked {
        code,
        valid,
        server: server.to_owned(),
        secret: started.secret,
        until: Instant::now() + valid,
    })
}

impl Asked {
    /// Waits for the code to be typed, and gives the computer's token. A server that does not answer for a while is
    /// asked again until the code runs out.
    pub async fn wait(self) -> Result<String, Error> {
        let body = written(&JoinSecret {
            secret: self.secret.clone(),
        });
        let mut last = Error::Expired;
        loop {
            if Instant::now() > self.until {
                return Err(last);
            }
            time::sleep(ASK_EVERY).await;
            let asked = send(
                Method::POST,
                format!("{}/api/join/session", self.server),
                None,
                Some(body.clone()),
            )
            .await;
            let response = match asked {
                Ok(response) => response,
                Err(error) => {
                    last = error;
                    continue;
                }
            };
            last = Error::Expired;
            match response.status() {
                StatusCode::OK => {
                    let NewSession { token, .. } = read(response).await?;
                    return Ok(token);
                }
                StatusCode::ACCEPTED => {}
                StatusCode::GONE
                    if self.until.saturating_duration_since(Instant::now()) <= NEARLY =>
                {
                    return Err(Error::Expired);
                }
                StatusCode::GONE => return Err(Error::Refused),
                StatusCode::TOO_MANY_REQUESTS => time::sleep(ASK_EVERY * 3).await,
                status => last = Error::Answered(status.as_u16()),
            }
        }
    }
}

/// Whether the server still takes the computer of this token.
pub async fn mine(server: &str, token: &str) -> Result<bool, Error> {
    let url = format!("{server}/api/computer");
    match send(Method::GET, url, Some(token), None).await?.status() {
        StatusCode::NO_CONTENT => Ok(true),
        StatusCode::UNAUTHORIZED => Ok(false),
        status => Err(Error::Answered(status.as_u16())),
    }
}

/// Says what the computer is like while it has no line to say it on. False when the server does not know it any more.
pub async fn tell(server: &str, token: &str, machine: &Machine) -> Result<bool, Error> {
    let url = format!("{server}/api/computer");
    let body = Some(written(machine));
    match send(Method::PUT, url, Some(token), body).await?.status() {
        StatusCode::NO_CONTENT => Ok(true),
        StatusCode::UNAUTHORIZED => Ok(false),
        status => Err(Error::Answered(status.as_u16())),
    }
}

/// Takes the computer of this token off the server. Done also when it was gone already.
pub async fn leave(server: &str, token: &str) -> Result<(), Error> {
    let url = format!("{server}/api/computer");
    match send(Method::DELETE, url, Some(token), None).await?.status() {
        StatusCode::NO_CONTENT | StatusCode::UNAUTHORIZED => Ok(()),
        status => Err(Error::Answered(status.as_u16())),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::computer::testing::Served;

    /// What a code that lasts `seconds` comes to when the server answers `status` to the computer.
    async fn waited(seconds: u32, status: &'static str, body: &str) -> Result<String, Error> {
        let server = Served::empty().await;
        let started = format!(r#"{{"code":"ABCD2345","secret":"s","seconds":{seconds}}}"#);
        server.answer("/api/join", "200 OK", &started);
        server.answer("/api/join/session", status, body);
        let asked = ask(&server.address, "Server", "Linux (x86_64)", None)
            .await
            .unwrap();
        assert_eq!(asked.code, "ABCD-2345");
        asked.wait().await
    }

    #[tokio::test]
    async fn a_join_ends_as_the_server_and_the_clock_say() {
        let account = "00000000-0000-0000-0000-000000000000";
        let token = format!(r#"{{"token":"t","account":"{account}"}}"#);
        assert_eq!(waited(600, "200 OK", &token).await, Ok("t".to_owned()));
        assert_eq!(waited(600, "410 Gone", "").await, Err(Error::Refused));
        // Gone with the code about to end: nobody typed it in time.
        assert_eq!(waited(4, "410 Gone", "").await, Err(Error::Expired));
        assert_eq!(waited(4, "202 Accepted", "").await, Err(Error::Expired));
    }
}

/// The addresses `server` sees this computer at: it is asked over each family of addresses apart, so that it says the one
/// of each. Nothing for a family that does not reach it.
pub(crate) async fn seen_from(server: &str) -> Vec<IpAddr> {
    let mut seen = Vec::new();
    for from in [
        IpAddr::from(Ipv4Addr::UNSPECIFIED),
        Ipv6Addr::UNSPECIFIED.into(),
    ] {
        let client = Client::builder()
            .redirect(redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            // Through a proxy the server would see the proxy.
            .no_proxy()
            .local_address(from)
            .build();
        let Ok(client) = client else {
            continue;
        };
        if let Ok(answer) = client.get(format!("{server}/api/seen")).send().await
            && answer.status().is_success()
            && let Ok(address) = answer.json::<IpAddr>().await
        {
            seen.push(address);
        }
    }
    seen
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod seen_tests {
    use super::*;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    #[tokio::test]
    async fn the_server_is_asked_over_both_families() {
        // One server on both, on one port, that says the address it is asked from.
        let four = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let port = four.local_addr().unwrap().port();
        let six = TcpListener::bind(("::1", port)).await.unwrap();
        for listener in [four, six] {
            tokio::spawn(async move {
                while let Ok((mut stream, peer)) = listener.accept().await {
                    let mut asked = [0; 1024];
                    let _ = stream.read(&mut asked).await;
                    let said = format!("\"{}\"", peer.ip());
                    let answer = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{said}",
                        said.len()
                    );
                    let _ = stream.write_all(answer.as_bytes()).await;
                }
            });
        }
        let seen = seen_from(&format!("http://localhost:{port}")).await;
        let expected: [IpAddr; 2] = [Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()];
        assert_eq!(seen, expected);
    }
}
