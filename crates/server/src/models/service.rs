//! The account service, on this machine, reached with the secret the two share. Nothing it answers is kept as it is:
//! a credential is sealed, and never written to a log.

use anyhow::{Context, bail};
use axum::body::Bytes;
use futures_util::stream;
use reqwest::{Body, Method, RequestBuilder, Response, StatusCode, header};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use vera_database::{SecretId, Times};
use vera_protocol::AccountId;
use webauthn_rs::prelude::Url;

/// For what is not a model's answer, which takes as long as the model does. Longer than the service waits for a
/// provider to renew.
const ANSWER: Duration = Duration::from_secs(40);

/// How a person signs in, one of the ways of a provider.
#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Way {
    pub id: String,
    pub way: String,
    /// What omp says of the risk to the person's own account, who has to say yes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    /// To be switched on at the provider first.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub setting: Option<String>,
    /// Switched off by the administrator.
    #[serde(default)]
    pub off: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Provider {
    pub provider: String,
    pub name: String,
    pub plan: bool,
    pub ways: Vec<Way>,
    /// Why it cannot be connected, when it cannot.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<Value>,
    #[serde(default)]
    pub off: bool,
}

/// What the server keeps beside a credential.
#[derive(Debug, Default, Deserialize)]
pub struct Facts {
    pub who: Option<String>,
    pub renew_at: Option<i64>,
    pub ends_at: Option<i64>,
}

impl Facts {
    pub fn times(&self) -> Times {
        Times {
            renew_at: self.renew_at,
            ends_at: self.ends_at,
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
pub enum Renewal {
    Renewed {
        credential: Value,
        #[serde(flatten)]
        facts: Facts,
    },
    /// The provider ended the sign-in.
    Ended { ended: String },
}

/// What a sign-in that ended well hands over.
#[derive(Deserialize)]
pub struct Done {
    pub credential: Value,
    #[serde(flatten)]
    pub facts: Facts,
}

/// A sign-in as the service has it now.
#[derive(Deserialize)]
pub struct SignInState {
    pub version: i64,
    pub status: String,
    pub show: Option<Value>,
    pub ask: Option<Value>,
    pub paste: bool,
    pub rejected: bool,
    pub progress: Option<String>,
    pub error: Option<String>,
    pub done: Option<Done>,
}

/// What the server gives a step on top of what it has to hold, so that the later limit is never the first to run out.
const SPARE: Duration = Duration::from_secs(15);

/// The account service's own limits on a renewal, from the file it reads them from too. The server's follow from them,
/// each longer than all it has to wait for.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Limits {
    /// A place for the account's process.
    place_wait_ms: u64,
    /// Its start.
    start_ms: u64,
    /// The provider's answer.
    provider_ms: u64,
}

const LIMITS: &str = include_str!("../../../../services/accounts/times.json");

impl Limits {
    fn read() -> serde_json::Result<Self> {
        serde_json::from_str(LIMITS)
    }

    /// How long the server waits for the service to renew: giving up sooner would lose a token the provider rotated.
    fn answer(self) -> Duration {
        Duration::from_millis(self.place_wait_ms + self.start_ms + self.provider_ms) + SPARE
    }

    /// How long a renewal is one caller's, so that nobody else spends the same token while it waits.
    fn lease(self) -> Duration {
        self.answer() + SPARE
    }
}

pub struct Service {
    url: Url,
    secret: String,
    http: reqwest::Client,
    limits: Limits,
}

impl Service {
    pub fn new(url: Url, secret: String) -> anyhow::Result<Self> {
        Ok(Self {
            url,
            secret,
            limits: Limits::read().context("the account service's times.json")?,
            http: reqwest::Client::builder()
                // It is on this machine: no proxy of the environment is between the two.
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .build()?,
        })
    }

    /// Longer than a renewal can take, its wait for a place included.
    pub fn renewal_lease(&self) -> Duration {
        self.limits.lease()
    }

    fn ask(&self, method: Method, path: &str) -> RequestBuilder {
        let url = format!("{}{path}", self.url.as_str().trim_end_matches('/'));
        self.http.request(method, url).bearer_auth(&self.secret)
    }

    async fn send(request: RequestBuilder) -> anyhow::Result<Response> {
        let answer = request
            .timeout(ANSWER)
            .send()
            .await
            .context("the account service does not answer")?;
        if !answer.status().is_success() {
            bail!("the account service answered {}", answer.status());
        }
        Ok(answer)
    }

    pub async fn providers(&self) -> anyhow::Result<Vec<Provider>> {
        Ok(Self::send(self.ask(Method::GET, "/providers"))
            .await?
            .json()
            .await?)
    }

    /// The id of the new sign-in, or nothing when too many are under way.
    pub async fn start_sign_in(&self, way: &str) -> anyhow::Result<Option<String>> {
        #[derive(Deserialize)]
        struct Started {
            id: String,
        }
        let answer = self
            .ask(Method::POST, "/sign-ins")
            .json(&json!({ "way": way }))
            .timeout(ANSWER)
            .send()
            .await
            .context("the account service does not answer")?;
        if answer.status() == StatusCode::SERVICE_UNAVAILABLE {
            return Ok(None);
        }
        let started: Started = answer.error_for_status()?.json().await?;
        Ok(Some(started.id))
    }

    pub async fn sign_in(&self, id: &str) -> anyhow::Result<SignInState> {
        let path = format!("/sign-ins/{id}");
        Ok(Self::send(self.ask(Method::GET, &path))
            .await?
            .json()
            .await?)
    }

    /// `command` is `{"answer": "..."}` or `{"paste": "..."}`.
    pub async fn tell(&self, id: &str, command: &[u8]) -> anyhow::Result<()> {
        let path = format!("/sign-ins/{id}");
        Self::send(self.ask(Method::POST, &path).body(command.to_vec())).await?;
        Ok(())
    }

    pub async fn cancel(&self, id: &str) {
        // One that is gone is as good as cancelled, and the service ends a forgotten one by itself.
        let _ = Self::send(self.ask(Method::DELETE, &format!("/sign-ins/{id}"))).await;
    }

    /// What is done with an account, in the process the service keeps for it alone.
    fn of_account(&self, path: &str, person: AccountId, account: SecretId) -> RequestBuilder {
        self.ask(Method::POST, path)
            .header("x-vera-person", person.0.to_string())
            .header("x-vera-account", account.0.to_string())
    }

    /// `{"provider", "credential"}`, with the credential as it was sealed.
    fn with(provider: &str, credential: &[u8]) -> anyhow::Result<Value> {
        let credential: Value = serde_json::from_slice(credential).context("not a credential")?;
        Ok(json!({ "provider": provider, "credential": credential }))
    }

    pub async fn renew(
        &self,
        person: AccountId,
        account: SecretId,
        provider: &str,
        credential: &[u8],
    ) -> anyhow::Result<Renewal> {
        let answer = self
            .of_account("/renew", person, account)
            .json(&Self::with(provider, credential)?)
            .timeout(self.limits.answer())
            .send()
            .await
            .context("the account service does not answer")?;
        if !answer.status().is_success() && answer.status() != StatusCode::GONE {
            bail!("the account service answered {}", answer.status());
        }
        Ok(answer.json().await?)
    }

    pub async fn usage(
        &self,
        person: AccountId,
        account: SecretId,
        provider: &str,
        credential: &[u8],
    ) -> anyhow::Result<Value> {
        let body = Self::with(provider, credential)?;
        let request = self.of_account("/usage", person, account).json(&body);
        Ok(Self::send(request).await?.json().await?)
    }

    pub async fn models(
        &self,
        person: AccountId,
        account: SecretId,
        provider: &str,
        credential: &[u8],
    ) -> anyhow::Result<Value> {
        let body = Self::with(provider, credential)?;
        let request = self.of_account("/models", person, account).json(&body);
        Ok(Self::send(request).await?.json().await?)
    }

    /// A runner's model request, passed on with the credential before its body, which is sent as it came.
    #[allow(clippy::too_many_arguments)]
    pub async fn model(
        &self,
        method: &str,
        path: &str,
        headers: header::HeaderMap,
        person: AccountId,
        account: SecretId,
        provider: &str,
        credential: &[u8],
        body: Bytes,
    ) -> anyhow::Result<Response> {
        let length = credential.len() + body.len();
        let parts =
            [Bytes::copy_from_slice(credential), body].map(Ok::<_, std::convert::Infallible>);
        self.of_account(&format!("/model/{path}"), person, account)
            .headers(headers)
            .header("x-vera-method", method)
            .header("x-vera-provider", provider)
            .header("x-vera-credential-bytes", credential.len())
            .header(header::CONTENT_LENGTH, length)
            .body(Body::wrap_stream(stream::iter(parts)))
            .send()
            .await
            .context("the account service does not answer")
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn each_limit_of_a_renewal_outlasts_what_it_waits_for() {
        let limits = Limits::read().unwrap();
        let service = Duration::from_millis(limits.place_wait_ms)
            + Duration::from_millis(limits.start_ms)
            + Duration::from_millis(limits.provider_ms);
        assert!(service < limits.answer(), "the server gives up too soon");
        assert!(
            limits.answer() < limits.lease(),
            "another caller is let in too soon"
        );
    }
}
