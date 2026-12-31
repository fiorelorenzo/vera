//! The wall on macOS: a profile of the sandbox of the system (Seatbelt), given to `sandbox-exec`. Everything is closed
//! and what a job needs is opened.

use super::{Allowed, Network};
use std::path::Path;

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
    "/private/etc",
    "/private/var/db/dyld",
    "/private/var/db/timezone",
    "/private/var/select",
];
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
