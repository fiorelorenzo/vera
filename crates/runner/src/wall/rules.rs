//! Which addresses a job may reach. An entry is `*`, the whole internet, or `host`, `host:port` or `host:*`, without a
//! port meaning 80 and 443. The host is a name, `*.` and a name for what is under it, an address, or `localhost` for
//! this computer.
//!
//! The internet is every address of the public network that is not this computer's or of a network it is on, on every
//! port but those of mail. With `*`, what is beyond that is asked of the person; without it, it is refused. A name
//! reaches only addresses of the internet: who answers for it may send it anywhere. This computer and private networks
//! are reached unasked only when an entry says `localhost` or the address itself.

use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    str::FromStr,
};

/// The entry that opens the whole internet.
pub const INTERNET: &str = "*";
/// Where mail is handed over: sending it is asked also when the internet is open.
const MAIL: &[u16] = &[25, 465, 587];

/// What becomes of a connection.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    /// It goes to these and no others: a name cannot lead somewhere else a moment later.
    Open(Vec<SocketAddr>),
    /// The person is asked, and a yes opens these.
    Ask(Vec<SocketAddr>),
    Closed,
}

#[derive(Debug, PartialEq, Eq)]
enum Host {
    Internet,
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

    /// Whether a connection to `host` may be made, and to where.
    pub(crate) async fn check(&self, host: &str, port: u16) -> Verdict {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let internet = self.0.iter().any(|(h, _)| *h == Host::Internet);
        let local = || self.open(port, |h| *h == Host::Local);
        let given = |ip: IpAddr| self.open(port, |h| *h == Host::Address(ip));
        let named = self.open(port, |h| match h {
            Host::Name(name) => *name == host,
            Host::Under(end) => host.ends_with(end.as_str()),
            _ => false,
        });
        let found: Vec<SocketAddr> = if host == "localhost" {
            let found = [Ipv4Addr::LOCALHOST.into(), Ipv6Addr::LOCALHOST.into()]
                .map(|ip: IpAddr| SocketAddr::new(ip, port))
                .to_vec();
            if local() {
                return Verdict::Open(found);
            }
            found
        } else if let Ok(ip) = IpAddr::from_str(&host) {
            if given(ip) || (ip.is_loopback() && local()) {
                return Verdict::Open(vec![SocketAddr::new(ip, port)]);
            }
            vec![SocketAddr::new(ip, port)]
        } else if named || internet {
            match tokio::net::lookup_host((host.as_str(), port)).await {
                Ok(found) => found.collect(),
                Err(_) => Vec::new(),
            }
        } else {
            Vec::new()
        };
        judge(found, port, named, internet, given, &neighbours())
    }
}

/// What becomes of a connection to what a host was found to be: `named` when an entry names it, `given` for the
/// addresses the entries write themselves.
fn judge(
    found: Vec<SocketAddr>,
    port: u16,
    named: bool,
    internet: bool,
    given: impl Fn(IpAddr) -> bool,
    neighbours: &[(IpAddr, IpAddr)],
) -> Verdict {
    let mail = MAIL.contains(&port);
    if named || (internet && !mail) {
        let open: Vec<_> = found
            .iter()
            .copied()
            .filter(|a| given(a.ip()) || elsewhere(a.ip(), neighbours))
            .collect();
        if !open.is_empty() {
            return Verdict::Open(open);
        }
    }
    if internet && !found.is_empty() {
        Verdict::Ask(found)
    } else {
        Verdict::Closed
    }
}

/// Whether an address is one of the internet: not of this computer, nor of a network it is on.
fn elsewhere(ip: IpAddr, neighbours: &[(IpAddr, IpAddr)]) -> bool {
    public(ip) && !own(ip) && !neighbours.iter().any(|one| beside(ip.to_canonical(), *one))
}

/// The address and the mask of each interface of this computer: a network may use addresses that look public.
fn neighbours() -> Vec<(IpAddr, IpAddr)> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .map(|interface| match interface.addr {
            if_addrs::IfAddr::V4(at) => (at.ip.into(), at.netmask.into()),
            if_addrs::IfAddr::V6(at) => (at.ip.into(), at.netmask.into()),
        })
        .collect()
}

/// Whether `ip` is in the network of an interface. A mask of less than a byte is no network but a route to everything.
fn beside(ip: IpAddr, (at, mask): (IpAddr, IpAddr)) -> bool {
    match (ip, at, mask) {
        (IpAddr::V4(ip), IpAddr::V4(at), IpAddr::V4(mask)) => {
            let mask = u32::from(mask);
            mask.count_ones() >= 8 && u32::from(ip) & mask == u32::from(at) & mask
        }
        (IpAddr::V6(ip), IpAddr::V6(at), IpAddr::V6(mask)) => {
            let mask = u128::from(mask);
            mask.count_ones() >= 8 && u128::from(ip) & mask == u128::from(at) & mask
        }
        _ => false,
    }
}

fn rule(entry: &str) -> Result<(Host, Port), String> {
    let wrong =
        || format!("{entry} is not an address a job can be given: write host, host:port or host:*");
    let text = entry.trim().to_ascii_lowercase();
    if text == INTERNET {
        return Ok((Host::Internet, Port::Any));
    }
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
        // Assigned for special uses: one cloud answers its machines there.
        || (a == 192 && b == 0 && ip.octets()[2] == 0)
        // Set aside for measures, and used by tunnels to stand for other places.
        || (a == 198 && (18..20).contains(&b))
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
        matches!(rules.check(host, port).await, Verdict::Open(_))
    }

    async fn asked(rules: &Rules, host: &str, port: u16) -> bool {
        matches!(rules.check(host, port).await, Verdict::Ask(_))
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

    #[tokio::test]
    async fn the_internet_is_open_and_what_is_near_is_asked() {
        let open = rules(&[INTERNET, "localhost:5432", "smtp.example.com:587"]);
        for (host, port) in [
            ("1.1.1.1", 443),
            ("1.1.1.1", 22),
            ("1.1.1.1", 5432),
            ("1.1.1.1", 6543),
            ("2606:4700::1111", 8443),
            ("::ffff:1.1.1.1", 80),
        ] {
            assert!(reaches(&open, host, port).await, "{host}:{port}");
        }
        for mail in [25, 465, 587] {
            assert!(asked(&open, "1.1.1.1", mail).await, "{mail}");
        }
        assert!(reaches(&open, "localhost", 5432).await);
        // This computer and what is near it, on odd ports too, however the address is written.
        for host in [
            "localhost",
            "127.0.0.1",
            "127.1",
            "2130706433",
            "0x7f.0.0.1",
            "localhost.localdomain",
            "0.0.0.0",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.100.100.100",
            "100.100.100.200",
            "192.0.0.192",
            "198.18.0.1",
            "224.0.0.1",
            "255.255.255.255",
            "168.63.129.16",
            "::1",
            "::",
            "::127.0.0.1",
            "fe80::1",
            "fd00:ec2::254",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::7f00:1",
            "64:ff9b::a9fe:a9fe",
            "2002:7f00:1::1",
            "2002:a00:1::1",
        ] {
            for port in [80, 31337] {
                let got = open.check(host, port).await;
                // A name this computer does not know is nowhere.
                assert!(
                    matches!(got, Verdict::Ask(_))
                        || (got == Verdict::Closed && host.contains("localdomain")),
                    "{host}:{port}: {got:?}"
                );
            }
        }
        // A job narrowed to a list is refused, and nothing is asked.
        let narrow = rules(&["1.1.1.1"]);
        assert_eq!(narrow.check("10.1.2.3", 80).await, Verdict::Closed);
        assert_eq!(narrow.check("8.8.8.8", 443).await, Verdict::Closed);
    }

    #[test]
    fn a_name_that_answers_with_both_goes_to_the_internet_only() {
        let at = |ip: &str| SocketAddr::new(ip.parse().unwrap(), 80);
        let none = |_| false;
        let both = vec![at("10.0.0.1"), at("1.1.1.1"), at("127.0.0.1")];
        let got = judge(both, 80, false, true, none, &[]);
        assert_eq!(got, Verdict::Open(vec![at("1.1.1.1")]));
        let near = vec![at("10.0.0.1")];
        assert_eq!(
            judge(near.clone(), 80, false, true, none, &[]),
            Verdict::Ask(near.clone())
        );
        assert_eq!(judge(near, 80, false, false, none, &[]), Verdict::Closed);
    }

    #[test]
    fn a_network_this_computer_is_on_is_near_whatever_its_addresses() {
        let here = |at: &str, mask: &str| (at.parse().unwrap(), mask.parse().unwrap());
        let mine = [
            here("2a00:1450:1:2::5", "ffff:ffff:ffff:ffff::"),
            here("93.184.216.9", "255.255.255.0"),
            here("10.8.0.1", "0.0.0.0"),
        ];
        for near in [
            "2a00:1450:1:2:a:b:c:d",
            "93.184.216.34",
            "::ffff:93.184.216.34",
        ] {
            assert!(!elsewhere(near.parse().unwrap(), &mine), "{near}");
        }
        for far in ["2a00:1450:1:3::1", "93.184.217.1", "1.1.1.1"] {
            assert!(elsewhere(far.parse().unwrap(), &mine), "{far}");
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
