//! What the server is told by its environment about the outside world. Secrets come from there only.

use anyhow::{Context, bail};
use vera_protocol::Update;
use webauthn_rs::prelude::Url;

/// Where people reach the server.
#[derive(Debug, Clone)]
pub struct Public {
    pub url: Url,
    /// "https://vera.example.com", with nothing after: what a browser says the pages of this server are.
    pub origin: String,
    /// Every request comes through a proxy that adds the address of its client as the last one of X-Forwarded-For.
    pub behind_proxy: bool,
    /// A switch of development, off unless `VERA_DEVELOPMENT_SIGN_IN` is `true`: the sign-in page of a server on
    /// this machine may send its code to a program of this machine instead of the app.
    pub programs_sign_in: bool,
}

impl Public {
    pub fn from_env() -> anyhow::Result<Self> {
        let behind_proxy = match std::env::var("VERA_BEHIND_PROXY").as_deref() {
            Ok("true") => Some(true),
            Ok("false") => Some(false),
            Ok("") | Err(_) => None,
            Ok(_) => bail!("VERA_BEHIND_PROXY is true or false"),
        };
        let programs_sign_in = match std::env::var("VERA_DEVELOPMENT_SIGN_IN").as_deref() {
            Ok("true") => true,
            Ok("false" | "") | Err(_) => false,
            Ok(_) => bail!("VERA_DEVELOPMENT_SIGN_IN is true or false"),
        };
        let url = std::env::var("VERA_URL").context("set VERA_URL to the address people reach")?;
        let public = Self::of(&url, behind_proxy)?;
        Ok(Self {
            programs_sign_in,
            ..public
        })
    }

    pub(crate) fn of(text: &str, behind_proxy: Option<bool>) -> anyhow::Result<Self> {
        let url = Url::parse(text).context("VERA_URL is not an address")?;
        let secure = url.scheme() == "https" || url.scheme() == "http" && local(&url);
        if !secure {
            bail!("VERA_URL is https, or http towards this machine itself");
        }
        if url.host_str().is_none() || url.path() != "/" || url.query().is_some() {
            bail!("VERA_URL is the address of the server alone, with no path");
        }
        // The server does no TLS, so a public one has a proxy in front, and then every client would come from the
        // proxy's address and be limited as one.
        let behind_proxy = match behind_proxy {
            Some(behind_proxy) => behind_proxy,
            None if local(&url) => false,
            None => bail!("set VERA_BEHIND_PROXY to true behind a proxy, or to false"),
        };
        Ok(Self {
            origin: url.origin().ascii_serialization(),
            url,
            behind_proxy,
            programs_sign_in: false,
        })
    }

    /// The link of an invitation.
    pub fn invitation(&self, token: &str) -> String {
        format!("{}/invite/{token}", self.origin)
    }

    /// The link that lets somebody back in after the wait.
    pub fn way_back(&self, token: &str) -> String {
        format!("{}/way-back/new?t={token}", self.origin)
    }

    /// The link that says a request to come back was not the person's.
    pub fn stop(&self, token: &str) -> String {
        format!("{}/way-back/stop?t={token}", self.origin)
    }

    /// Only this machine reaches it: a server for development.
    pub fn is_local(&self) -> bool {
        local(&self.url)
    }
}

/// The runner this server wants its computers to have, when it is told one: the version in `VERA_RUNNER_VERSION`, and in
/// `VERA_RUNNER_DOWNLOADS` the address its releases are downloaded from. A runner takes only one signed with the key it
/// was built with, and never an older one.
pub fn runner_update() -> anyhow::Result<Option<Update>> {
    let variable = |name| std::env::var(name).unwrap_or_default();
    update(
        &variable("VERA_RUNNER_VERSION"),
        &variable("VERA_RUNNER_DOWNLOADS"),
    )
}

fn update(version: &str, from: &str) -> anyhow::Result<Option<Update>> {
    if version.is_empty() && from.is_empty() {
        return Ok(None);
    }
    semver::Version::parse(version).context(
        "VERA_RUNNER_VERSION is a version such as 0.2.0, set with VERA_RUNNER_DOWNLOADS",
    )?;
    let url = Url::parse(from)
        .context("VERA_RUNNER_DOWNLOADS is an address, set with VERA_RUNNER_VERSION")?;
    if !(url.scheme() == "https" || url.scheme() == "http" && local(&url)) {
        bail!("VERA_RUNNER_DOWNLOADS is https, or http towards this machine itself");
    }
    Ok(Some(Update {
        version: version.into(),
        from: from.trim_end_matches('/').into(),
    }))
}

/// Whether the host of the address is this machine.
pub fn local(url: &Url) -> bool {
    // `localhost` and the loopback addresses, and nothing that merely starts like them.
    match url.host_str() {
        Some("localhost") => true,
        Some(host) => host
            .trim_start_matches('[')
            .trim_end_matches(']')
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback()),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_wanted_runner_is_a_version_with_an_address_or_nothing() {
        assert_eq!(update("", "").unwrap(), None);
        let wanted = update("0.2.0", "https://downloads.example.com/releases/").unwrap();
        assert_eq!(
            wanted.unwrap().from,
            "https://downloads.example.com/releases"
        );
        for (version, from) in [
            ("0.2.0", ""),
            ("", "https://downloads.example.com"),
            ("latest", "https://downloads.example.com"),
            ("0.2.0", "http://downloads.example.com"),
        ] {
            assert!(update(version, from).is_err(), "{version} {from}");
        }
    }

    #[test]
    fn a_public_server_is_reached_over_https_only() {
        for good in [
            "https://vera.example.com",
            "http://localhost:8740",
            "http://127.0.0.1:1",
            "http://[::1]:2",
        ] {
            assert!(Public::of(good, Some(false)).is_ok(), "{good}");
        }
        for wrong in [
            "http://vera.example.com",
            "http://localhost.example.com",
            "ftp://localhost",
            "https://vera.example.com/app",
            "vera.example.com",
        ] {
            assert!(Public::of(wrong, Some(false)).is_err(), "{wrong}");
        }
        // A server that others reach is told whether a proxy is in front of it, and does not guess.
        assert!(Public::of("https://vera.example.com", None).is_err());
        assert!(
            !Public::of("http://localhost:8740", None)
                .unwrap()
                .behind_proxy
        );
        let origin = Public::of("https://Vera.Example.com:443/", Some(true))
            .unwrap()
            .origin;
        assert_eq!(origin, "https://vera.example.com");
    }
}
