//! What the system says of itself: its name and version, its power, when it sleeps and the room on its disk.

use std::{path::Path, process::Stdio, time::Duration};
use tokio::{process::Command, time::timeout};
use vera_protocol::{Missing, Power};

/// The name of this computer on its network, without its domain.
pub fn name() -> String {
    #[cfg(unix)]
    let named = rustix::system::uname()
        .nodename()
        .to_string_lossy()
        .into_owned();
    #[cfg(not(unix))]
    let named = std::env::var("COMPUTERNAME").unwrap_or_default();
    let short = named.split('.').next().unwrap_or_default().trim();
    if short.is_empty() {
        "computer".to_owned()
    } else {
        short.to_owned()
    }
}

async fn output(program: &str, arguments: &[&str]) -> Option<String> {
    let run = Command::new(program)
        .args(arguments)
        .stdin(Stdio::null())
        .kill_on_drop(true)
        .output();
    let output = timeout(Duration::from_secs(10), run).await.ok()?.ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned())
}

/// The system as it names itself, with the processor.
pub async fn system() -> String {
    let arch = std::env::consts::ARCH;
    let named = match std::env::consts::OS {
        "macos" => output("/usr/bin/sw_vers", &["-productVersion"])
            .await
            .map(|version| format!("macOS {}", version.trim())),
        "linux" => std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|released| pretty_name(&released)),
        "windows" => Some("Windows".to_owned()),
        _ => None,
    };
    let named = named.unwrap_or_else(|| std::env::consts::OS.to_owned());
    format!("{named} ({arch})")
}

fn pretty_name(os_release: &str) -> Option<String> {
    let value = os_release
        .lines()
        .find_map(|line| line.strip_prefix("PRETTY_NAME="))?;
    Some(value.trim().trim_matches('"').to_owned())
}

/// Nothing where the system does not tell, as on a server with no battery and no record of its supply.
pub async fn power() -> Option<Power> {
    match std::env::consts::OS {
        "macos" => battery(&output("/usr/bin/pmset", &["-g", "batt"]).await?),
        "linux" => supplies(Path::new("/sys/class/power_supply")),
        _ => None,
    }
}

/// What `pmset -g batt` says.
fn battery(said: &str) -> Option<Power> {
    let from = said.lines().next()?.split('\'').nth(1)?;
    let percent = said.lines().skip(1).find_map(|line| {
        let before = &line[..line.find("%;")?];
        before.rsplit(char::is_whitespace).next()?.parse().ok()
    });
    Some(Power {
        battery: from.starts_with("Battery"),
        percent,
    })
}

/// What Linux says in the folder of its power supplies.
fn supplies(folder: &Path) -> Option<Power> {
    let mut supplied = false;
    let mut battery = None;
    for supply in std::fs::read_dir(folder).ok()?.flatten() {
        let said = |name: &str| {
            std::fs::read_to_string(supply.path().join(name))
                .map(|value| value.trim().to_owned())
                .unwrap_or_default()
        };
        // The battery of a mouse or a headset is not the computer's.
        if said("scope") == "Device" {
            continue;
        }
        match said("type").as_str() {
            "Battery" => {
                battery = Some((
                    said("capacity").parse().ok(),
                    said("status") == "Discharging",
                ));
            }
            "Mains" | "USB" => supplied |= said("online") == "1",
            _ => {}
        }
    }
    let (percent, discharging) = battery?;
    Some(Power {
        battery: discharging && !supplied,
        percent,
    })
}

/// The minutes of nothing to do after which the system goes to sleep. Only macOS tells it in one place.
pub async fn sleeps_after() -> Option<u32> {
    if std::env::consts::OS != "macos" {
        return None;
    }
    sleep_minutes(&output("/usr/bin/pmset", &["-g"]).await?)
}

/// The `sleep` line of `pmset -g`: 0 is never.
fn sleep_minutes(said: &str) -> Option<u32> {
    let minutes = said.lines().find_map(|line| {
        let mut words = line.split_whitespace();
        (words.next()? == "sleep").then(|| words.next()?.parse().ok())?
    })?;
    (minutes > 0).then_some(minutes)
}

/// Bytes a program of the person can still write on the disk of `folder`, to the nearest hundred megabytes: finer than
/// that it changes all the time.
pub fn free(folder: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        const STEP: u64 = 100_000_000;
        let disk = rustix::fs::statvfs(folder).ok()?;
        Some(disk.f_bavail.saturating_mul(disk.f_frsize) / STEP * STEP)
    }
    #[cfg(not(unix))]
    {
        let _ = folder;
        None
    }
}

/// The AppArmor profile Ubuntu 24.04 and later want before a user may make the namespaces of the wall, put there once by
/// an administrator.
const APPARMOR: &str = "sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap";

/// The commands that give the wall back, when it is AppArmor that stands in its way. They are shown, never run.
pub fn apparmor_step(missing: &Missing) -> Option<&'static str> {
    let restricted =
        std::fs::read_to_string("/proc/sys/kernel/apparmor_restrict_unprivileged_userns").ok();
    let bwrap = Path::new("/usr/bin/bwrap").is_file();
    step(missing, restricted.as_deref(), bwrap)
}

fn step(missing: &Missing, restricted: Option<&str>, bwrap: bool) -> Option<&'static str> {
    let stands = matches!(missing, Missing::Refused { .. })
        && restricted.is_some_and(|value| value.trim() == "1")
        && bwrap;
    stands.then_some(APPARMOR)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn what_the_system_says_is_read() {
        let laptop = "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t87%; discharging; 3:12 remaining present: true\n";
        assert_eq!(
            battery(laptop),
            Some(Power {
                battery: true,
                percent: Some(87)
            })
        );
        assert_eq!(
            battery("Now drawing from 'AC Power'\n"),
            Some(Power {
                battery: false,
                percent: None
            })
        );
        let settings = "System-wide power settings:\n disksleep            10\n displaysleep         2\n sleep                15 (sleep prevented by powerd)\n";
        assert_eq!(sleep_minutes(settings), Some(15));
        assert_eq!(sleep_minutes(" sleep 0\n displaysleep 2\n"), None);
        assert_eq!(
            pretty_name("NAME=Ubuntu\nPRETTY_NAME=\"Ubuntu 24.04.3 LTS\"\n").as_deref(),
            Some("Ubuntu 24.04.3 LTS")
        );
    }

    #[test]
    fn a_laptop_on_linux_says_its_battery_and_a_server_nothing() {
        let folder = std::env::temp_dir().join(format!("vera-power-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        assert_eq!(supplies(&folder), None);
        let supply = |name: &str, said: &[(&str, &str)]| {
            let at = folder.join(name);
            std::fs::create_dir_all(&at).unwrap();
            for (file, value) in said {
                std::fs::write(at.join(file), format!("{value}\n")).unwrap();
            }
        };
        supply("hid", &[("type", "Battery"), ("scope", "Device")]);
        assert_eq!(supplies(&folder), None);
        supply("AC", &[("type", "Mains"), ("online", "0")]);
        supply(
            "BAT0",
            &[
                ("type", "Battery"),
                ("capacity", "40"),
                ("status", "Discharging"),
            ],
        );
        assert_eq!(
            supplies(&folder),
            Some(Power {
                battery: true,
                percent: Some(40)
            })
        );
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn the_apparmor_step_is_offered_only_when_apparmor_is_in_the_way() {
        let refused = Missing::Refused {
            why: "bwrap: setting up uid map: Permission denied".into(),
        };
        assert!(
            step(&refused, Some("1\n"), true)
                .unwrap()
                .contains("profile bwrap")
        );
        assert_eq!(step(&refused, Some("0\n"), true), None);
        assert_eq!(step(&refused, None, true), None);
        assert_eq!(step(&refused, Some("1\n"), false), None);
        assert_eq!(step(&Missing::Bubblewrap, Some("1\n"), true), None);
    }
}
