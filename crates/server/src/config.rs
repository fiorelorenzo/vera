//! What the server is told by its environment about the outside world. Secrets come from there only.

use anyhow::{Context, bail};
use webauthn_rs::prelude::Url;

/// Where people reach the server.
#[derive(Debug, Clone)]
pub struct Public {
    pub url: Url,
    /// "https://vera.example.com", with nothing after: what a browser says the pages of this server are.
    pub origin: String,
    /// Every request comes through a proxy that adds the address of its client as the last one of X-Forwarded-For.
    pub behind_proxy: bool,
}

impl Public {
    pub fn from_env() -> anyhow::Result<Self> {
        let behind_proxy = match std::env::var("VERA_BEHIND_PROXY").as_deref() {
            Ok("true") => Some(true),
            Ok("false") => Some(false),
            Ok("") | Err(_) => None,
            Ok(_) => bail!("VERA_BEHIND_PROXY is true or false"),
        };
        let url = std::env::var("VERA_URL").context("set VERA_URL to the address people reach")?;
        Self::of(&url, behind_proxy)
    }

    fn of(text: &str, behind_proxy: Option<bool>) -> anyhow::Result<Self> {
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
        })
    }

    /// The link of an invitation.
    pub fn invitation(&self, token: &str) -> String {
        format!("{}/invite/{token}", self.origin)
    }

    /// Only this machine reaches it: a server for development.
    pub fn is_local(&self) -> bool {
        local(&self.url)
    }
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
