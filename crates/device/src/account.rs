//! What a device asks of the server about its account: signing in, its devices, the computers it lets in and the
//! accounts of its models. The same requests on the desktop and on the phone, over HTTPS, with the token of the
//! session.

use reqwest::{Method, StatusCode, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::time::Duration;
use ts_rs::TS;
use vera_protocol::{ConversationId, FileId};

/// A request that takes longer than this is not going to be answered.
const PATIENCE: Duration = Duration::from_secs(15);
/// A sign-in is answered when it changes, or after 25 seconds: longer than that, and it is lost.
const SIGN_IN_PATIENCE: Duration = Duration::from_secs(40);
/// A part of a file, or a whole one coming down, on a slow line.
const FILE_PATIENCE: Duration = Duration::from_secs(180);

/// What the server says when it refuses.
#[derive(Deserialize)]
struct Refused {
    error: String,
}

/// Why something asked of the server was not done, as the page says it with what to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, thiserror::Error)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Failure {
    #[error("the server cannot be reached")]
    Offline,
    /// A code, a page or a request that is used, over or was never there.
    #[error("no longer valid")]
    Expired,
    #[error("too many tries")]
    Later,
    #[error("the session is over")]
    SignedOut,
    #[error("there is no such thing here")]
    Unknown,
    /// The build names no server, or one that cannot be used.
    #[error("there is no server to sign in to")]
    NoServer,
    #[error("the keychain did not answer")]
    Keychain,
    #[error("the system did not open the browser")]
    Browser,
    /// The server connects no account of a model, or cannot reach what connects them.
    #[error("the server cannot connect accounts")]
    NoAccounts,
    /// The administrator switched it off.
    #[error("it is switched off")]
    SwitchedOff,
    /// As many sign-ins are open as one person may have.
    #[error("too many sign-ins are open")]
    Busy,
    #[error("that is not an address")]
    NotAnAddress,
    #[error("the mail did not leave")]
    MailFailed,
    #[error("the numbers are wrong")]
    WrongNumbers,
    /// Too many wrong ones, or too late: new ones are asked for.
    #[error("the numbers are no longer good")]
    NumbersOver,
    #[error("this address has no invitation")]
    NotInvited,
    #[error("the invitation is for another address")]
    OtherAddress,
    #[error("the provider did not check the address")]
    Unverified,
    /// This device is new: what was asked waits for a yes from one of before.
    #[error("held until a device from before says yes")]
    Held,
    #[error("new codes wait since a code removed every other way in")]
    CodesWait,
    #[error("a code was used: this is done from a device from before it")]
    CodeGuard,
    #[error("it did not work")]
    Failed,
}

/// One server, as the app reaches it.
#[derive(Clone)]
pub struct Api {
    /// With no path: "https://vera.example.com".
    origin: Url,
    http: reqwest::Client,
}

impl Api {
    /// `https://`, or `http://` only towards this machine itself, as for the live connection.
    pub fn new(server: &str) -> Result<Self, Failure> {
        // The same rule as `/live`, said once there.
        crate::link::Server::new(server, "x").map_err(|_| Failure::NoServer)?;
        let origin = Url::parse(server).map_err(|_| Failure::NoServer)?;
        let http = Self::client().build().map_err(|_| Failure::Failed)?;
        Ok(Self { origin, http })
    }

    /// The server of this machine through its owner's socket, the file at `socket`.
    #[cfg(unix)]
    pub(crate) fn owner(socket: &std::path::Path) -> Result<Self, Failure> {
        // The name goes nowhere: every request goes through the socket.
        let origin = Url::parse("http://localhost").map_err(|_| Failure::NoServer)?;
        let http = Self::client().unix_socket(socket).build();
        Ok(Self {
            origin,
            http: http.map_err(|_| Failure::Failed)?,
        })
    }

    fn client() -> reqwest::ClientBuilder {
        reqwest::Client::builder()
            .use_rustls_tls()
            // Following one would carry the token wherever the answer says.
            .redirect(reqwest::redirect::Policy::none())
            .timeout(PATIENCE)
    }

    /// An address of the server.
    pub fn url(&self, path: &str) -> Url {
        let mut url = self.origin.clone();
        url.set_path(path);
        url
    }

    pub async fn reachable(&self) -> Result<(), Failure> {
        self.send(Method::GET, "/health", None, None::<&()>)
            .await
            .map(drop)
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&impl Serialize>,
    ) -> Result<(StatusCode, Vec<u8>), Failure> {
        let (status, body) = self.answer(method, path, token, body, PATIENCE).await?;
        if status.is_success() {
            return Ok((status, body));
        }
        Err(refusal(status, &body))
    }

    /// The status and what was said, whatever they are.
    async fn answer(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&impl Serialize>,
        patience: Duration,
    ) -> Result<(StatusCode, Vec<u8>), Failure> {
        // A path may carry a query.
        let (path, query) = path
            .split_once('?')
            .map_or((path, None), |(path, query)| (path, Some(query)));
        let mut url = self.url(path);
        url.set_query(query);
        let mut request = self.http.request(method, url).timeout(patience);
        if let Some(token) = token {
            request = request.bearer_auth(token);
        }
        if let Some(body) = body {
            let body = serde_json::to_vec(body).map_err(|_| Failure::Failed)?;
            request = request
                .header("content-type", "application/json")
                .body(body);
        }
        let answer = request.send().await.map_err(|_| Failure::Offline)?;
        let status = answer.status();
        let body = answer.bytes().await.map_err(|_| Failure::Offline)?;
        Ok((status, body.into()))
    }

    /// A request about a sign-in, which the server may take a while to answer.
    pub(crate) async fn sign_in(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<&impl Serialize>,
    ) -> Result<(StatusCode, Vec<u8>), Failure> {
        self.answer(method, path, Some(token), body, SIGN_IN_PATIENCE)
            .await
    }

    /// A part of a file on its way to the server: the status and what it said.
    pub(crate) async fn send_part(
        &self,
        token: &str,
        (conversation, file): (ConversationId, FileId),
        (name, total, from): (&str, u64, u64),
        part: &[u8],
    ) -> Result<(StatusCode, Vec<u8>), Failure> {
        let mut url = self.url(&format!("/api/files/{}/{}", conversation.0, file.0));
        url.query_pairs_mut()
            .append_pair("name", name)
            .append_pair("total", &total.to_string())
            .append_pair("from", &from.to_string());
        let answer = self
            .http
            .put(url)
            .timeout(FILE_PATIENCE)
            .bearer_auth(token)
            .header("content-type", "application/octet-stream")
            .body(part.to_vec())
            .send()
            .await
            .map_err(|_| Failure::Offline)?;
        let status = answer.status();
        let body = answer.bytes().await.map_err(|_| Failure::Offline)?;
        Ok((status, body.into()))
    }

    /// The content of a file of a conversation.
    pub(crate) async fn file(
        &self,
        token: &str,
        conversation: ConversationId,
        file: FileId,
    ) -> Result<Vec<u8>, Failure> {
        let path = format!("/api/files/{}/{}", conversation.0, file.0);
        let (status, body) = self
            .answer(Method::GET, &path, Some(token), None::<&()>, FILE_PATIENCE)
            .await?;
        if status.is_success() {
            Ok(body)
        } else {
            Err(refusal(status, &body))
        }
    }

    /// A request whose answer is read.
    pub async fn ask<T: DeserializeOwned>(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<&impl Serialize>,
    ) -> Result<T, Failure> {
        let (_, body) = self.send(method, path, token, body).await?;
        serde_json::from_slice(&body).map_err(|_| Failure::Failed)
    }

    /// A request of nobody signed in that says something and has nothing to read.
    pub(crate) async fn send_body(
        &self,
        method: Method,
        path: &str,
        body: &impl Serialize,
    ) -> Result<(), Failure> {
        self.send(method, path, None, Some(body)).await.map(drop)
    }

    /// A request that says something and has nothing to read in its answer.
    pub async fn hand(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: &impl Serialize,
    ) -> Result<(), Failure> {
        self.send(method, path, Some(token), Some(body))
            .await
            .map(drop)
    }

    /// A request with nothing to read in its answer.
    pub async fn tell(&self, method: Method, path: &str, token: &str) -> Result<(), Failure> {
        self.send(method, path, Some(token), None::<&()>)
            .await
            .map(drop)
    }
}

/// Why the server refused. That a session is over, or a thing gone, is taken only from the server's own words: a proxy
/// in front of it, or a server that has no such route, answers with the same numbers.
pub(crate) fn refusal(status: StatusCode, body: &[u8]) -> Failure {
    let said = serde_json::from_slice::<Refused>(body).ok();
    let said = said.as_ref().map(|said| said.error.as_str());
    match (status, said) {
        (StatusCode::UNAUTHORIZED, Some("signed_out")) => Failure::SignedOut,
        (StatusCode::UNAUTHORIZED, Some("wrong_numbers")) => Failure::WrongNumbers,
        (StatusCode::GONE, Some("numbers_over")) => Failure::NumbersOver,
        (StatusCode::BAD_REQUEST, Some("not_an_address")) => Failure::NotAnAddress,
        (StatusCode::BAD_GATEWAY, Some("mail_failed")) => Failure::MailFailed,
        (StatusCode::FORBIDDEN, Some("not_invited")) => Failure::NotInvited,
        (StatusCode::FORBIDDEN, Some("other_address")) => Failure::OtherAddress,
        (StatusCode::FORBIDDEN, Some("outside_unverified")) => Failure::Unverified,
        (StatusCode::FORBIDDEN, Some("held")) => Failure::Held,
        (StatusCode::CONFLICT, Some("codes_wait")) => Failure::CodesWait,
        (StatusCode::CONFLICT, Some("code_guard")) => Failure::CodeGuard,
        (StatusCode::NOT_FOUND, Some("unknown")) => Failure::Unknown,
        (StatusCode::GONE, _) | (StatusCode::CONFLICT, Some("expired")) => Failure::Expired,
        (StatusCode::CONFLICT, Some("sign_ins_open")) => Failure::Busy,
        (StatusCode::FORBIDDEN, Some("switched_off")) => Failure::SwitchedOff,
        (StatusCode::TOO_MANY_REQUESTS, _) => Failure::Later,
        (StatusCode::BAD_GATEWAY, Some("no_account_service")) => Failure::NoAccounts,
        // A server that is restarting, or the proxy in front of it.
        (
            StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE | StatusCode::GATEWAY_TIMEOUT,
            _,
        ) => Failure::Offline,
        _ => Failure::Failed,
    }
}
