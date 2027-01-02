//! A computer of a person that runs their agents: how it is let in, what it keeps, the service that keeps the runner
//! running, the omp it runs, the runner that replaces itself and what it says of itself.

mod download;
pub mod join;
pub(crate) use join::seen_from;
pub mod machine;
pub mod omp;
pub(crate) mod record;
pub mod service;
#[cfg(test)]
mod testing;
pub mod update;

pub use record::{
    Data, Record, Unfit, default_data, given, given_read, given_work, home, look, may_work,
    new_work, placed, project_of, shared, there, withheld,
};

use std::net::IpAddr;

/// Whether the server of an address, as [`address`] writes it, is this machine.
pub fn is_here(server: &str) -> bool {
    reqwest::Url::parse(server).is_ok_and(|url| url.host_str().is_some_and(here))
}

/// Whether a host is this machine.
pub(crate) fn here(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    host == "localhost" || bare.parse().is_ok_and(|ip: IpAddr| ip.is_loopback())
}

/// The address of a server as the runner writes it: `https://` and the host, or `http://` towards this machine alone,
/// since the token would travel for anybody to read. Nothing when `text` is not one.
pub fn address(text: &str) -> Option<String> {
    let url = reqwest::Url::parse(text.trim()).ok()?;
    let safe = match url.scheme() {
        "https" => true,
        "http" => url.host_str().is_some_and(here),
        _ => false,
    };
    let alone = url.path() == "/"
        && url.query().is_none()
        && url.fragment().is_none()
        && url.username().is_empty()
        && url.password().is_none();
    (safe && alone && url.host_str().is_some()).then(|| url.origin().ascii_serialization())
}

#[cfg(test)]
mod tests {
    use super::address;

    #[test]
    fn a_server_is_reached_safely_or_not_at_all() {
        for (typed, kept) in [
            (
                "https://Vera.example.com/",
                Some("https://vera.example.com"),
            ),
            ("http://localhost:8740", Some("http://localhost:8740")),
            ("http://127.0.0.1:1", Some("http://127.0.0.1:1")),
            ("http://[::1]:2", Some("http://[::1]:2")),
            ("http://vera.example.com", None),
            ("http://localhost.example.com", None),
            ("vera.example.com", None),
            ("https://luca@vera.example.com", None),
            ("https://vera.example.com/app", None),
            ("ftp://localhost", None),
        ] {
            assert_eq!(address(typed).as_deref(), kept, "{typed}");
        }
    }
}
