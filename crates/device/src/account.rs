//! What a device asks of the server about its account: signing in, its devices and the computers it lets in. The same
//! requests on the desktop and on the phone, over HTTPS, with the token of the session.

use reqwest::{Method, StatusCode, Url};
use serde::{Serialize, de::DeserializeOwned};
use std::time::Duration;
use ts_rs::TS;

/// A request that takes longer than this is not going to be answered.
const PATIENCE: Duration = Duration::from_secs(15);

/// Why something asked of the server was not done, as the page says it with what to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS, thiserror::Error)]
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
        let http = reqwest::Client::builder()
            .use_rustls_tls()
            // Following one would carry the token wherever the answer says.
            .redirect(reqwest::redirect::Policy::none())
            .timeout(PATIENCE)
            .build()
            .map_err(|_| Failure::Failed)?;
        Ok(Self { origin, http })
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
        let mut request = self.http.request(method, self.url(path));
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
        match status {
            status if status.is_success() => {
                let body = answer.bytes().await.map_err(|_| Failure::Offline)?;
                Ok((status, body.into()))
            }
            StatusCode::UNAUTHORIZED => Err(Failure::SignedOut),
            StatusCode::GONE => Err(Failure::Expired),
            StatusCode::NOT_FOUND => Err(Failure::Unknown),
            StatusCode::TOO_MANY_REQUESTS => Err(Failure::Later),
            // A server that is restarting, or the proxy in front of it.
            StatusCode::BAD_GATEWAY
            | StatusCode::SERVICE_UNAVAILABLE
            | StatusCode::GATEWAY_TIMEOUT => Err(Failure::Offline),
            _ => Err(Failure::Failed),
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

    /// A request with nothing to read in its answer.
    pub async fn tell(&self, method: Method, path: &str, token: &str) -> Result<(), Failure> {
        self.send(method, path, Some(token), None::<&()>)
            .await
            .map(drop)
    }
}
