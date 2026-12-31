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
            Ok("true") => true,
            Ok("false" | "") | Err(_) => false,
            Ok(_) => bail!("VERA_BEHIND_PROXY is true or false"),
        };
        let url = std::env::var("VERA_URL").context("set VERA_URL to the address people reach")?;
        Self::of(&url, behind_proxy)
    }

    fn of(text: &str, behind_proxy: bool) -> anyhow::Result<Self> {
        let url = Url::parse(text).context("VERA_URL is not an address")?;
        let secure = url.scheme() == "https" || url.scheme() == "http" && local(&url);
        if !secure {
            bail!("VERA_URL is https, or http towards this machine itself");
        }
        if url.host_str().is_none() || url.path() != "/" || url.query().is_some() {
            bail!("VERA_URL is the address of the server alone, with no path");
        }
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
            assert!(Public::of(good, false).is_ok(), "{good}");
        }
        for wrong in [
            "http://vera.example.com",
            "http://localhost.example.com",
            "ftp://localhost",
            "https://vera.example.com/app",
            "vera.example.com",
        ] {
            assert!(Public::of(wrong, false).is_err(), "{wrong}");
        }
        let origin = Public::of("https://Vera.Example.com:443/", false)
            .unwrap()
            .origin;
        assert_eq!(origin, "https://vera.example.com");
    }
}
