//! Which addresses a job may reach. An entry is `host`, `host:port` or `host:*`, without a port meaning 80 and 443. The
//! host is a name, `*.` and a name for what is under it, an address, or `localhost` for this computer.
//!
//! A name reaches only addresses of the public network: who answers for it may send it anywhere. This computer and
//! private networks are reached only when the entry says `localhost` or the address itself.

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    str::FromStr,
};

#[derive(Debug, PartialEq, Eq)]
enum Host {
    /// This computer.
    Local,
    Address(IpAddr),
    Name(String),
    /// Every name that ends so, with its dot.
    Under(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Port {
    Web,
    One(u16),
    Any,
}

impl Port {
    fn holds(self, port: u16) -> bool {
        match self {
            Self::Web => port == 80 || port == 443,
            Self::One(one) => port == one,
            Self::Any => true,
        }
    }
}

#[derive(Debug, Default)]
pub(crate) struct Rules(Vec<(Host, Port)>);

impl Rules {
    pub(crate) fn read(entries: &[String]) -> Result<Self, String> {
        entries
            .iter()
            .map(|e| rule(e))
            .collect::<Result<_, _>>()
            .map(Self)
    }

    /// The ports of this computer the job may reach, when not every one of them.
    pub(crate) fn local_ports(&self) -> Vec<u16> {
        let mut ports = Vec::new();
        for (host, port) in &self.0 {
            match (host, port) {
                (Host::Local, Port::Web) => ports.extend([80, 443]),
                (Host::Local, Port::One(one)) => ports.push(*one),
                _ => {}
            }
        }
        ports.sort_unstable();
        ports.dedup();
        ports
    }

    /// Whether every port of this computer is open to the job.
    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn all_local(&self) -> bool {
        self.0.contains(&(Host::Local, Port::Any))
    }

    fn open(&self, port: u16, host: impl Fn(&Host) -> bool) -> bool {
        self.0.iter().any(|(h, p)| p.holds(port) && host(h))
    }

    /// Where a connection to `host` may go: nowhere when the job may not reach it. The connection is made to what is
    /// given here, so that a name cannot lead somewhere else a moment later.
    pub(crate) async fn addresses(&self, host: &str, port: u16) -> Vec<SocketAddr> {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let local = || self.open(port, |h| *h == Host::Local);
        let given = |ip: IpAddr| self.open(port, |h| *h == Host::Address(ip));
        if host == "localhost" {
            if local() {
                return [Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()]
                    .map(|ip: IpAddr| SocketAddr::new(ip, port))
                    .to_vec();
            }
            return Vec::new();
        }
        if let Ok(ip) = IpAddr::from_str(&host) {
            if given(ip) || (ip.is_loopback() && local()) {
                return vec![SocketAddr::new(ip, port)];
            }
            return Vec::new();
        }
        let named = self.open(port, |h| match h {
            Host::Name(name) => *name == host,
            Host::Under(end) => host.ends_with(end.as_str()),
            _ => false,
        });
        if !named {
            return Vec::new();
        }
        match tokio::net::lookup_host((host.as_str(), port)).await {
            Ok(found) => found
                .filter(|a| given(a.ip()) || (public(a.ip()) && !own(a.ip())))
                .collect(),
            Err(_) => Vec::new(),
        }
    }
}

fn rule(entry: &str) -> Result<(Host, Port), String> {
    let wrong =
        || format!("{entry} is not an address a job can be given: write host, host:port or host:*");
    let text = entry.trim().to_ascii_lowercase();
    let (host, port) = match text.strip_prefix('[') {
        Some(rest) => {
            let (host, after) = rest.split_once(']').ok_or_else(wrong)?;
            let port = match after {
                "" => None,
                after => Some(after.strip_prefix(':').ok_or_else(wrong)?),
            };
            (host, port)
        }
        // More than one colon without brackets is an address of the sixth version, with no port.
        None => match text.split_once(':') {
            Some((host, port)) if !port.contains(':') => (host, Some(port)),
            _ => (text.as_str(), None),
        },
    };
    let port = match port {
        None => Port::Web,
        Some("*") => Port::Any,
        Some(number) => Port::One(number.parse().ok().filter(|p| *p != 0).ok_or_else(wrong)?),
    };
    let named = |name: &str| {
        !name.is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "-._".contains(c))
    };
    let host = if host == "localhost" {
        Host::Local
    } else if let Ok(ip) = IpAddr::from_str(host) {
        if ip.is_loopback() {
            Host::Local
        } else {
            Host::Address(ip)
        }
    } else if let Some(end) = host.strip_prefix("*.") {
        // At least two parts: "*.com" would be the whole network.
        if !named(end) || !end.contains('.') {
            return Err(wrong());
        }
        Host::Under(format!(".{end}"))
    } else if named(host) {
        Host::Name(host.to_owned())
    } else {
        return Err(wrong());
    };
    Ok((host, port))
}

/// Whether an address is one of this computer's, its public one too: only those can be listened on.
fn own(ip: IpAddr) -> bool {
    std::net::UdpSocket::bind((ip, 0)).is_ok()
}

/// Whether an address is one of the public network.
fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_v4(ip),
        IpAddr::V6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return public_v4(mapped);
            }
            let [a, b, c, ..] = ip.segments();
            // Addresses that carry one of the fourth version inside: the translation prefix and 6to4.
            let carried =
                |high: u16, low: u16| Ipv4Addr::from((u32::from(high) << 16) | u32::from(low));
            if a == 0x64 && b == 0xff9b {
                let [.., high, low] = ip.segments();
                return c == 0 && public_v4(carried(high, low));
            }
            if a == 0x2002 {
                return public_v4(carried(b, c));
            }
            // Global unicast and nothing else: not loopback, link local, unique local or multicast.
            a & 0xe000 == 0x2000
        }
    }
}

fn public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    !(ip.is_loopback()
        || ip.is_private()
        || ip.is_link_local()
        || ip.is_multicast()
        || ip.is_broadcast()
        || a == 0
        // Shared by providers, and used by private overlays.
        || (a == 100 && (64..128).contains(&b))
        || a >= 240
        // The address Azure answers its machines on, which looks public.
        || ip == Ipv4Addr::new(168, 63, 129, 16))
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn rules(entries: &[&str]) -> Rules {
        Rules::read(&entries.iter().map(|e| (*e).to_owned()).collect::<Vec<_>>()).unwrap()
    }

    async fn reaches(rules: &Rules, host: &str, port: u16) -> bool {
        !rules.addresses(host, port).await.is_empty()
    }

    #[tokio::test]
    async fn only_what_is_listed_is_reached() {
        let rules = rules(&[
            "1.1.1.1",
            "8.8.8.8:53",
            "[2606:4700::1111]:443",
            "localhost:5432",
        ]);
        assert!(reaches(&rules, "1.1.1.1", 443).await && reaches(&rules, "1.1.1.1", 80).await);
        assert!(!reaches(&rules, "1.1.1.1", 22).await);
        assert!(reaches(&rules, "8.8.8.8", 53).await && !reaches(&rules, "8.8.4.4", 53).await);
        assert!(reaches(&rules, "2606:4700::1111", 443).await);
        for host in ["localhost", "LocalHost.", "127.0.0.1", "127.9.9.9", "::1"] {
            assert!(reaches(&rules, host, 5432).await, "{host}");
            assert!(!reaches(&rules, host, 5433).await, "{host}");
        }
        assert!(!reaches(&rules, "example.com", 443).await);
    }

    #[tokio::test]
    async fn this_computer_and_private_networks_are_closed_unless_written() {
        let open = rules(&[
            "*.example.com:*",
            "10.0.0.5:5432",
            "localhost.localdomain:*",
        ]);
        // A name that answers with this computer reaches nothing.
        assert!(!reaches(&open, "localhost.localdomain", 80).await);
        assert!(!reaches(&open, "127.0.0.1", 80).await);
        assert!(!reaches(&open, "169.254.169.254", 80).await);
        assert!(reaches(&open, "10.0.0.5", 5432).await);
        assert!(!reaches(&open, "10.0.0.6", 5432).await);
        for hidden in [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.100.100.100",
            "0.0.0.0",
            "224.0.0.1",
            "255.255.255.255",
            "168.63.129.16",
            "::1",
            "::",
            "fe80::1",
            "fd00::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::7f00:1",
            "2002:7f00:1::1",
        ] {
            assert!(!public(hidden.parse().unwrap()), "{hidden}");
        }
        for seen in [
            "1.1.1.1",
            "2606:4700::1111",
            "::ffff:1.1.1.1",
            "64:ff9b::101:101",
        ] {
            assert!(public(seen.parse().unwrap()), "{seen}");
        }
    }

    #[test]
    fn an_address_of_this_computer_is_known_for_one() {
        assert!(own("127.0.0.1".parse().unwrap()));
        assert!(!own("1.1.1.1".parse().unwrap()));
    }

    #[test]
    fn what_cannot_be_an_address_is_refused() {
        for entry in [
            "",
            "http://example.com",
            "example.com/path",
            "*.com",
            "a:0",
            "a:port",
            "a b",
        ] {
            assert!(rule(entry).is_err(), "{entry}");
        }
        let all = rules(&["localhost:*", "localhost:3000", "localhost"]);
        assert!(all.all_local());
        assert_eq!(all.local_ports(), [80, 443, 3000]);
    }
}
