//! The wall on Linux: bubblewrap makes namespaces of the job's own (files, network, processes, sockets), with nothing
//! in them but what is allowed. `vera-runner inside` finishes it from within: the one way to the proxy, and the calls
//! of the kernel a namespace does not hold.

use super::{Allowed, Network, proxy};
use base64::{Engine as _, engine::general_purpose::STANDARD};
#[cfg(target_arch = "x86_64")]
use seccompiler::sock_filter;
use seccompiler::{
    BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
    SeccompRule, apply_filter_all_threads,
};
use std::{
    ffi::OsString,
    io,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    os::unix::{fs::MetadataExt, process::ExitStatusExt},
    path::{Path, PathBuf},
};
use tokio::{
    io::{AsyncWriteExt, copy_bidirectional},
    net::{TcpListener, TcpStream, UnixStream},
};

/// The socket of the proxy, as the wall shows it.
const SOCKET: &str = "/run/vera/proxy.sock";
/// The variable that holds the token of the proxy for the program inside.
pub(crate) const TOKEN: &str = "VERA_GATE";

/// What every job reads of the system: its programs and libraries. Not the whole of `/usr` or `/opt`, where services and
/// products keep settings and data of theirs.
pub(crate) const SYSTEM: &[&str] = &[
    "/usr/bin",
    "/usr/sbin",
    "/usr/lib",
    "/usr/lib32",
    "/usr/lib64",
    "/usr/libx32",
    "/usr/libexec",
    "/usr/share",
    "/usr/include",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/local/lib",
    "/usr/local/libexec",
    "/usr/local/share",
    "/usr/local/include",
    "/usr/local/go",
    "/bin",
    "/sbin",
    "/lib",
    "/lib32",
    "/lib64",
    "/libx32",
    "/nix/store",
];
/// The settings of the system its programs ask for. Not the whole of `/etc`, where services keep keys of theirs.
const ETC: &[&str] = &[
    "alternatives",
    "bash.bashrc",
    "ca-certificates",
    "gitconfig",
    "group",
    "host.conf",
    "hosts",
    "inputrc",
    "java",
    "java-17-openjdk",
    "java-21-openjdk",
    "ld.so.cache",
    "ld.so.conf",
    "ld.so.conf.d",
    "locale.alias",
    "locale.conf",
    "localtime",
    "mime.types",
    "nsswitch.conf",
    "os-release",
    "passwd",
    "pki",
    "profile",
    "protocols",
    "python3",
    "services",
    "ssl",
    "terminfo",
    "timezone",
];
/// The most processes and threads a job runs at once.
const PROCESSES: u64 = 4096;
/// On x86-64 the calls of the x32 way in carry numbers of their own, which the filter below does not name: none passes.
#[cfg(target_arch = "x86_64")]
const NATIVE: [sock_filter; 4] = {
    const fn step(code: u16, jt: u8, jf: u8, k: u32) -> sock_filter {
        sock_filter { code, jt, jf, k }
    }
    [
        // The number of the call.
        step(0x20, 0, 0, 0),
        // At or over the bit of x32: refused.
        step(0x35, 0, 1, 0x4000_0000),
        step(0x06, 0, 0, 0x0005_0000 | libc::EPERM as u32),
        step(0x06, 0, 0, 0x7fff_0000),
    ]
};
const MACHINE: &[&str] = &["/sys/devices/system/cpu"];

/// Where bubblewrap is, when it is installed: never looked for on the `PATH`, where anybody may put a program of that name.
pub(crate) fn bubblewrap() -> Option<PathBuf> {
    ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]
        .iter()
        .map(PathBuf::from)
        .find(|p| super::trusted(p))
}

/// The arguments of bubblewrap, up to the program the wall is around.
pub(crate) fn arguments(
    allowed: &Allowed,
    network: &Network,
    temporary: &Path,
    socket: &Path,
    helper: &Path,
) -> Vec<OsString> {
    let mut wall = Wall(Vec::new());
    for one in [
        "--unshare-user",
        "--unshare-pid",
        "--unshare-net",
        "--unshare-ipc",
        "--unshare-uts",
        "--unshare-cgroup-try",
        "--die-with-parent",
        // No terminal of the person to type into.
        "--new-session",
    ] {
        wall.0.push(one.into());
    }
    wall.two("--proc", "/proc");
    wall.two("--dev", "/dev");
    // First, so that a folder of the job that is under /tmp comes on top.
    wall.three("--bind", temporary, "/tmp");
    for path in SYSTEM.iter().map(Path::new) {
        wall.show(path, "--ro-bind-try");
    }
    for name in ETC {
        wall.show(&Path::new("/etc").join(name), "--ro-bind-try");
    }
    for path in MACHINE.iter().map(Path::new) {
        wall.show(path, "--ro-bind-try");
    }
    for path in &allowed.read {
        // A link inside what is shown already is there.
        let there = path.is_symlink()
            && (super::system(path.parent().unwrap_or(path))
                || allowed
                    .read
                    .iter()
                    .any(|o| o != path && path.starts_with(o)));
        if !there {
            wall.show(path, "--ro-bind-try");
        }
    }
    wall.show(helper, "--ro-bind");
    for path in &allowed.write {
        wall.three("--bind", path, path);
    }
    // A folder bound on itself cannot be moved away and made again without what is kept in it.
    for path in &allowed.pinned {
        wall.three("--bind", path, path);
    }
    for path in &allowed.keep {
        wall.three("--ro-bind-try", path, path);
    }
    wall.three("--ro-bind", socket, SOCKET);
    // The folders that only lead to what is shown: without this a write in one of them would seem to hold.
    wall.two("--remount-ro", "/");
    wall.0.push("--".into());
    wall.0.push(helper.into());
    wall.0.push("inside".into());
    if let Some(((dev, ino), path)) = &allowed.held {
        wall.two("--held", format!("{dev}:{ino}"));
        wall.two("--at", path);
    }
    wall.two("--proxy", network.proxy.to_string());
    for port in &network.local {
        wall.two("--forward", port.to_string());
    }
    wall.0.push("--".into());
    wall.0
}

struct Wall(Vec<OsString>);

impl Wall {
    fn two(&mut self, flag: &str, value: impl Into<OsString>) {
        self.0.extend([flag.into(), value.into()]);
    }

    fn three(&mut self, flag: &str, from: impl AsRef<Path>, to: impl AsRef<Path>) {
        self.0
            .extend([flag.into(), from.as_ref().into(), to.as_ref().into()]);
    }

    /// The path as it is on the system: a link stays a link.
    fn show(&mut self, path: &Path, bind: &str) {
        match std::fs::read_link(path) {
            Ok(target) => self.three("--symlink", target, path),
            Err(_) => self.three(bind, path, path),
        }
    }
}

/// Runs `command` inside the wall: lets it reach the proxy on `proxy` and the ports of this computer it is allowed on
/// `forward`, closes the calls of the kernel that would get round the wall, and gives the status it ended with.
pub async fn inside(
    proxy: u16,
    forward: &[u16],
    held: Option<(&str, &Path)>,
    command: &[OsString],
) -> io::Result<i32> {
    // What the wall shows as the folder of the job is the one that was checked, and not what a link put there meanwhile
    // leads to.
    if let Some((what, at)) = held {
        let shown = std::fs::symlink_metadata(at)?;
        if format!("{}:{}", shown.dev(), shown.ino()) != what {
            return Err(io::Error::other(format!(
                "{} is not the folder that was checked",
                at.display()
            )));
        }
    }
    let Some((program, arguments)) = command.split_first() else {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "nothing to run",
        ));
    };
    listen((Ipv4Addr::LOCALHOST, proxy).into(), None).await?;
    let token = std::env::var(TOKEN).unwrap_or_default();
    let proof = STANDARD.encode(format!("vera:{token}"));
    for port in forward {
        let ask = format!(
            "CONNECT localhost:{port} HTTP/1.1\r\nproxy-authorization: Basic {proof}\r\n\r\n"
        );
        // A port below 1024 cannot be taken without rights the job has not: that one is reached through the proxy only,
        // as on a computer without the sixth version.
        let _ = listen((Ipv4Addr::LOCALHOST, *port).into(), Some(ask.clone())).await;
        let _ = listen((Ipv6Addr::LOCALHOST, *port).into(), Some(ask)).await;
    }
    // Processes of this job alone: the kernel counts them in the namespace of the user the wall made.
    let most = rustix::process::Rlimit {
        current: Some(PROCESSES),
        maximum: Some(PROCESSES),
    };
    rustix::process::setrlimit(rustix::process::Resource::Nproc, most)?;
    apply_filter_all_threads(&closed()?).map_err(io::Error::other)?;
    #[cfg(target_arch = "x86_64")]
    apply_filter_all_threads(&NATIVE).map_err(io::Error::other)?;
    let status = tokio::process::Command::new(program)
        .args(arguments)
        .status()
        .await?;
    Ok(status
        .code()
        .unwrap_or_else(|| 128 + status.signal().unwrap_or_default()))
}

/// Passes every connection to `address` on to the proxy, after `ask` when one has to be asked for.
async fn listen(address: SocketAddr, ask: Option<String>) -> io::Result<()> {
    let listener = TcpListener::bind(address).await?;
    tokio::spawn(async move {
        while let Ok((client, _)) = listener.accept().await {
            tokio::spawn(pass(client, ask.clone()));
        }
    });
    Ok(())
}

async fn pass(mut client: TcpStream, ask: Option<String>) -> io::Result<()> {
    let mut proxy = UnixStream::connect(SOCKET).await?;
    if let Some(ask) = ask {
        proxy.write_all(ask.as_bytes()).await?;
        let (head, rest) = proxy::head(&mut proxy, Vec::new()).await?;
        if !head.first.contains(" 200 ") {
            return Ok(());
        }
        client.write_all(&rest).await?;
    }
    copy_bidirectional(&mut client, &mut proxy).await?;
    Ok(())
}

/// The calls a job may not make: the keys the kernel keeps for a user are not parted by any namespace, and neither is
/// the channel to the machine under a virtual one.
fn closed() -> io::Result<BpfProgram> {
    let vsock = SeccompCondition::new(
        0,
        SeccompCmpArgLen::Dword,
        SeccompCmpOp::Eq,
        libc::AF_VSOCK as u64,
    )
    .and_then(|condition| SeccompRule::new(vec![condition]))
    .map_err(io::Error::other)?;
    let rules = [
        (libc::SYS_keyctl, vec![]),
        (libc::SYS_add_key, vec![]),
        (libc::SYS_request_key, vec![]),
        (libc::SYS_socket, vec![vsock]),
        // It opens sockets without the call that opens sockets. Programs that try it go on without it.
        (libc::SYS_io_uring_setup, vec![]),
    ];
    SeccompFilter::new(
        rules.into_iter().collect(),
        SeccompAction::Allow,
        SeccompAction::Errno(libc::EPERM as u32),
        std::env::consts::ARCH
            .try_into()
            .map_err(io::Error::other)?,
    )
    .and_then(TryInto::try_into)
    .map_err(io::Error::other)
}
