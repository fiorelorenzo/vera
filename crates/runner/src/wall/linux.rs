//! The wall on Linux: bubblewrap makes namespaces of the job's own (files, network, processes, sockets), with nothing
//! in them but what is allowed. `vera-runner inside` finishes it from within: the one way to the proxy, and the calls
//! of the kernel a namespace does not hold.

use super::{Allowed, Network, proxy};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use seccompiler::{
    BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
    SeccompRule, apply_filter_all_threads,
};
use std::{
    ffi::OsString,
    io,
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    os::unix::process::ExitStatusExt,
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

/// What every job reads of the system.
pub(crate) const SYSTEM: &[&str] = &[
    "/usr",
    "/bin",
    "/sbin",
    "/lib",
    "/lib32",
    "/lib64",
    "/libx32",
    "/opt",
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
const MACHINE: &[&str] = &["/sys/devices/system/cpu"];

/// Where bubblewrap is, when it is installed.
pub(crate) fn bubblewrap() -> Option<PathBuf> {
    ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"]
        .iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
        .or_else(|| super::on_path("bwrap"))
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
pub async fn inside(proxy: u16, forward: &[u16], command: &[OsString]) -> io::Result<i32> {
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
        listen((Ipv4Addr::LOCALHOST, *port).into(), Some(ask.clone())).await?;
        // A computer without the sixth version has nothing that asks there.
        let _ = listen((Ipv6Addr::LOCALHOST, *port).into(), Some(ask)).await;
    }
    apply_filter_all_threads(&closed()?).map_err(io::Error::other)?;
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
