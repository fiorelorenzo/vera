//! The answer of a sign-in brought back by the browser to this machine (RFC 8252), for a server that is on it: its
//! page sends the one-time code here instead of to the app. The code opens nothing without the secret of the sign-in
//! this program began, and the path is one only that sign-in was told.

use std::net::IpAddr;
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{Instant, timeout, timeout_at};
use uuid::Uuid;

use crate::Stop;

/// As long as a sign-in that was asked for stays good.
const WAITED: Duration = Duration::from_secs(30 * 60);
/// A request that has not arrived whole by then is not the browser's.
const REQUEST: Duration = Duration::from_secs(5);

/// Whether the server at `address` is on this machine.
pub fn is(address: &str) -> bool {
    let rest = address.split_once("://").map_or("", |(_, rest)| rest);
    let host = match rest.strip_prefix('[') {
        Some(v6) => v6.split(']').next(),
        None => rest.split([':', '/']).next(),
    };
    host.is_some_and(|host| {
        host == "localhost" || host.parse().is_ok_and(|ip: IpAddr| ip.is_loopback())
    })
}

pub struct Listener {
    listener: TcpListener,
    path: String,
    /// What the page is told to send the code to.
    pub address: String,
}

/// The browser, waiting to be told how it went.
pub struct Browser(TcpStream);

impl Listener {
    pub async fn open() -> Result<Self, Stop> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let path = format!("/{}", Uuid::new_v4().simple());
        let address = format!("http://{}{path}", listener.local_addr()?);
        Ok(Self {
            listener,
            path,
            address,
        })
    }

    /// The link of the sign-in, once the browser brought it. One answer is taken, and nobody else is listened to after.
    pub async fn answer(self) -> Result<(String, Browser), Stop> {
        let end = Instant::now() + WAITED;
        loop {
            let (line, _) = timeout_at(end, self.listener.accept())
                .await
                .map_err(|_| Stop::failed("nobody signed in: run `sign-in` again"))??;
            let mut line = BufReader::new(line.take(8 * 1024));
            let mut first = String::new();
            let mut rest = String::new();
            let read = timeout(REQUEST, async {
                line.read_line(&mut first).await?;
                // The headers, so that closing does not cut the answer off.
                while line.read_line(&mut rest).await? > 2 {
                    rest.clear();
                }
                Ok::<_, std::io::Error>(())
            })
            .await;
            let line = line.into_inner().into_inner();
            if !matches!(read, Ok(Ok(()))) {
                continue;
            }
            match code(&first, &self.path) {
                Some(code) => {
                    let link = format!("com.letsrebase.vera://signin?code={code}");
                    return Ok((link, Browser(line)));
                }
                None => respond(line, "404 Not Found", "").await,
            }
        }
    }
}

impl Browser {
    /// `account` is the one that was signed into, nothing when the sign-in did not finish.
    pub async fn tell(self, account: Option<&str>) {
        let words = match account {
            Some(account) => format!(
                "Signed in as {account}. You can close this page.\n\
                 Accesso fatto come {account}. Puoi chiudere questa pagina.\n"
            ),
            None => "The sign-in did not finish: the terminal says why.\n\
                     L'accesso non è riuscito: il terminale dice perché.\n"
                .into(),
        };
        respond(self.0, "200 OK", &words).await;
    }
}

/// The code of `GET <path>?code=... HTTP/1.1`.
fn code<'a>(request: &'a str, path: &str) -> Option<&'a str> {
    let target = request.strip_prefix("GET ")?.split(' ').next()?;
    let code = target.strip_prefix(path)?.strip_prefix("?code=")?;
    let plain = !code.is_empty() && code.bytes().all(|c| c.is_ascii_alphanumeric());
    plain.then_some(code)
}

/// Whoever does not wait for the answer is not an error.
async fn respond(mut line: TcpStream, status: &str, body: &str) {
    let answer = format!(
        "HTTP/1.1 {status}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: {}\r\n\
         cache-control: no-store\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = line.write_all(answer.as_bytes()).await;
    let _ = line.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_answer_of_this_sign_in_on_this_machine_is_taken() {
        assert!(is("http://localhost:8740") && is("http://127.0.0.1") && is("http://[::1]:9"));
        assert!(!is("https://vera.example.com") && !is("http://localhost.example.com"));
        let of = |request| code(request, "/abc");
        assert_eq!(of("GET /abc?code=f00 HTTP/1.1\r\n"), Some("f00"));
        for other in [
            "GET /abd?code=f00 HTTP/1.1",
            "GET /abcd?code=f00 HTTP/1.1",
            "GET /?code=f00 HTTP/1.1",
            "POST /abc?code=f00 HTTP/1.1",
            "GET /abc?code= HTTP/1.1",
            "GET /abc?code=f00&x=1 HTTP/1.1",
        ] {
            assert_eq!(of(other), None, "{other}");
        }
    }
}
