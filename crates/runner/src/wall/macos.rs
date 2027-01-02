//! The wall on macOS: a profile of the sandbox of the system (Seatbelt), given to `sandbox-exec`. Everything is closed
//! and what a job needs is opened.

use super::{Allowed, Network};
use std::{io, path::Path, process::Stdio};
use tokio::process::Command;

pub(crate) const PROGRAM: &str = "/usr/bin/sandbox-exec";

/// What every job reads of the system: its programs and libraries, and the few settings they ask for. Of `/usr/local`
/// and Homebrew only those: `var` holds the databases of the person, and `etc` the passwords of their services.
pub(crate) const SYSTEM: &[&str] = &[
    "/usr/bin",
    "/usr/sbin",
    "/usr/lib",
    "/usr/libexec",
    "/usr/share",
    "/usr/include",
    "/usr/local/bin",
    "/usr/local/sbin",
    "/usr/local/lib",
    "/usr/local/libexec",
    "/usr/local/share",
    "/usr/local/include",
    "/usr/local/opt",
    "/usr/local/Cellar",
    "/usr/local/go",
    "/usr/local/etc/openssl@3",
    "/usr/local/etc/ca-certificates",
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/opt/homebrew/lib",
    "/opt/homebrew/libexec",
    "/opt/homebrew/share",
    "/opt/homebrew/include",
    "/opt/homebrew/opt",
    "/opt/homebrew/Cellar",
    "/opt/homebrew/Frameworks",
    "/opt/homebrew/etc/openssl@3",
    "/opt/homebrew/etc/openssl@4",
    "/opt/homebrew/etc/ca-certificates",
    "/opt/homebrew/etc/gitconfig",
    "/bin",
    "/sbin",
    "/System",
    "/Applications/Xcode.app",
    "/Library/Apple",
    "/Library/Developer",
    "/Library/Java",
    // Where installers of Python and the like put their programs, libraries and certificates.
    "/Library/Frameworks",
    "/private/etc",
    "/private/var/db/dyld",
    "/private/var/db/timezone",
    "/private/var/select",
];
/// Variables by which programs are told the file of the roots of certificates, unless the person set one of their own.
pub(crate) const ROOTS: &[&str] = &[
    "SSL_CERT_FILE",
    "CURL_CA_BUNDLE",
    "REQUESTS_CA_BUNDLE",
    "GIT_SSL_CAINFO",
    "CARGO_HTTP_CAINFO",
];
pub(crate) const ROOTS_FILE: &str = "roots.pem";
/// Apple's Python is built on a LibreSSL that reads no variable: it is told the file from inside.
const SITE: &str = r#"import os, ssl, sys

_roots = os.environ.get("SSL_CERT_FILE")
if _roots and ssl.OPENSSL_VERSION.startswith("LibreSSL"):
    _usual = ssl.SSLContext.load_default_certs

    def load_default_certs(self, purpose=ssl.Purpose.SERVER_AUTH):
        _usual(self, purpose)
        if purpose == ssl.Purpose.SERVER_AUTH:
            self.load_verify_locations(_roots)

    ssl.SSLContext.load_default_certs = load_default_certs

# Python imports one sitecustomize: the one this stands in front of, as Homebrew's that adds its packages, still runs.
_here = os.path.dirname(__file__)
sys.path[:] = [p for p in sys.path if p != _here]
this = sys.modules.pop("sitecustomize")
try:
    import sitecustomize
except ImportError as error:
    if error.name != "sitecustomize":
        raise
    sys.modules["sitecustomize"] = this
"#;

/// Writes into `folder` what a job needs to check certificates by itself. Behind the wall the system cannot be asked:
/// what answers fetches the addresses a certificate names, outside any sandbox. The file holds the public roots the
/// system comes with, the ones of `/etc/ssl` and of Homebrew, read from files: no keychain of a person or of the
/// computer.
pub(crate) async fn certificates(folder: &Path) -> io::Result<()> {
    let found = Command::new("/usr/bin/security")
        .args(["find-certificate", "-a", "-p"])
        .arg("/System/Library/Keychains/SystemRootCertificates.keychain")
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output()
        .await?;
    let mut roots = found.stdout;
    roots.extend(tokio::fs::read("/private/etc/ssl/cert.pem").await?);
    // Homebrew keeps a file of its own, which may hold a company's root: the programs told of this one no longer read it.
    for brew in ["/opt/homebrew", "/usr/local"] {
        match tokio::fs::read(Path::new(brew).join("etc/ca-certificates/cert.pem")).await {
            Ok(more) => roots.extend(more),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    tokio::fs::create_dir_all(folder).await?;
    // Whole or not at all: a job of another start of the runner may be reading it.
    let new = folder.join("roots.new");
    tokio::fs::write(&new, roots).await?;
    tokio::fs::rename(new, folder.join(ROOTS_FILE)).await?;
    tokio::fs::write(folder.join("sitecustomize.py"), SITE).await?;
    // A curl built with SSH, as Homebrew's, ends with error 100 before any transfer when it cannot open this file of the
    // home folder; it looks for it under `CURL_HOME` first.
    tokio::fs::create_dir_all(folder.join(".ssh")).await?;
    tokio::fs::write(folder.join(".ssh/known_hosts"), "").await
}

const FILES: &[&str] = &[
    "/",
    // Without it git and the compiler believe the license of Xcode was never accepted.
    "/Library/Preferences/com.apple.dt.Xcode.plist",
    "/private/var/db/xcode_select_link",
];

/// The rules that do not depend on the job.
const ALWAYS: &str = r##"(version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
; By default a process may ask about every other of its user, environment included.
(deny process-info-pidinfo)
(allow process-info-pidinfo (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow process-info-listpids)
(allow sysctl-read
  (sysctl-name-prefix "hw.")
  (sysctl-name-prefix "machdep.cpu.")
  (sysctl-name "kern.argmax" "kern.boottime" "kern.hostname" "kern.iossupportversion" "kern.maxfiles"
    "kern.maxfilesperproc" "kern.maxproc" "kern.maxprocperuid" "kern.ngroups" "kern.osproductversion"
    "kern.osproductversioncompat" "kern.osrelease" "kern.ostype" "kern.osvariant_status" "kern.osversion"
    "kern.secure_kernel" "kern.tcsm_available" "kern.tcsm_enable" "kern.usrstack" "kern.usrstack64"
    "kern.version" "kern.willshutdown" "vm.loadavg" "sysctl.proc_cputype" "sysctl.proc_native"
    "sysctl.proc_translated" "security.mac.lockdown_mode_state"))
; Who the user is, and the log. No keychain, no Apple events, no pasteboard, no window. Not "trustd": it fetches the
; addresses a certificate names, outside any sandbox.
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.opendirectoryd.membership")
  (global-name "com.apple.system.notification_center")
  (global-name "com.apple.system.logger"))
(allow ipc-posix-sem)
(allow ipc-posix-shm (ipc-posix-name-prefix "/psm_"))
; Terminals the job opens itself, never one of the person.
(allow pseudo-tty)
(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))
(allow file-read* file-write* file-ioctl
  (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))
(allow file-read* file-write-data file-ioctl
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom")
  (literal "/dev/dtracehelper"))
(allow file-read* file-write-data (subpath "/dev/fd"))
; That a file is there, never what it holds, nor what a folder lists.
(allow file-read-metadata)
"##;

fn quoted(path: &Path) -> String {
    format!(
        "\"{}\"",
        path.to_string_lossy()
            .replace('\\', "\\\\")
            .replace('"', "\\\"")
    )
}

/// `(allow <what> (<kind> "path") ...)`, or nothing when there is no path.
fn rule(profile: &mut String, what: &str, kind: &str, paths: &[impl AsRef<Path>]) {
    if paths.is_empty() {
        return;
    }
    profile.push_str(&format!("({what}"));
    for path in paths {
        profile.push_str(&format!("\n  ({kind} {})", quoted(path.as_ref())));
    }
    profile.push_str(")\n");
}

pub(crate) fn profile(allowed: &Allowed, network: &Network) -> String {
    let mut profile = String::from(ALWAYS);
    rule(&mut profile, "allow file-read*", "literal", FILES);
    rule(&mut profile, "allow file-read*", "subpath", SYSTEM);
    rule(&mut profile, "allow file-read*", "subpath", &allowed.read);
    rule(
        &mut profile,
        "allow file-read* file-write*",
        "subpath",
        &allowed.write,
    );
    rule(&mut profile, "deny file-write*", "subpath", &allowed.keep);
    if let Some(folder) = &allowed.no_git {
        profile.push_str(&format!(
            "(deny file-write* (require-all (subpath {}) (regex #\"/\\.[Gg][Ii][Tt](/|$)\")))\n",
            quoted(folder)
        ));
    }
    // The same files by their other path.
    profile.push_str("(deny file-read* (subpath \"/System/Volumes/Data\"))\n");
    // A folder the job may write in stays where it is: moved away, a link could take its place.
    rule(
        &mut profile,
        "deny file-write-unlink",
        "literal",
        &allowed.write,
    );
    rule(
        &mut profile,
        "deny file-write-unlink",
        "literal",
        &allowed.pinned,
    );

    // The port of the proxy stays the first rule: tried without it, "localhost:*" left open the ports denied after it.
    let mut ports = vec![format!("localhost:{}", network.proxy)];
    let local: Vec<_> = if network.all_local {
        vec!["localhost:*".to_owned()]
    } else {
        network
            .local
            .iter()
            .map(|p| format!("localhost:{p}"))
            .collect()
    };
    ports.extend(local.iter().cloned());
    for port in ports {
        profile.push_str(&format!(
            "(allow network-outbound (remote ip \"{port}\"))\n"
        ));
    }
    // To its own programs on this computer the job listens where it may connect. "localhost" is every address of the
    // computer to the system, so a server of the job on such a port can be reached from its network too.
    for port in local {
        profile.push_str(&format!(
            "(allow network-bind network-inbound (local ip \"{port}\"))\n"
        ));
    }
    // After what is allowed, since the last rule that matches is the one that holds: Vera's own ports stay closed also
    // where every port of this computer is open. Not listened on either: a job that took the server's place for a moment
    // would be handed the computer's token.
    for port in &network.closed {
        profile.push_str(&format!(
            "(deny network-outbound (remote ip \"localhost:{port}\"))\n(deny network-bind network-inbound (local ip \"localhost:{port}\"))\n"
        ));
    }
    // Sockets of its own, in the folders it writes in.
    rule(
        &mut profile,
        "allow network-outbound",
        "subpath",
        &allowed.write,
    );
    rule(
        &mut profile,
        "allow network-bind network-inbound",
        "subpath",
        &allowed.write,
    );
    profile
}
