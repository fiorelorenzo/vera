//! Ends the processes of a session. omp gives every command a process group of its own, and a command left with `&`
//! outlives omp: the group of omp is not enough.
//!
//! What is under omp is found by its parent. On Linux what left the tree (a command that detaches itself) is found by
//! the mark in its environment, which every process of a session inherits. macOS hides the environment of its own
//! programs, so there a detached one escapes. Windows ends the tree of omp while omp is alive, and nothing after.

/// Every process of a session carries this variable with a value of its own.
pub(crate) const MARK: &str = "VERA_MARK";
/// Every process of every session of one engine carries this one, so that the next start of the engine finds them.
pub(crate) const OWNER: &str = "VERA_RUNNER";

/// Ends what an engine left running when it was stopped without the time to do it. Linux only.
pub fn end_owned(owner: &str) {
    end(None, OWNER, owner);
}

/// Ends what is left of the group that `leader` led.
pub(crate) fn end_group(leader: u32) {
    #[cfg(unix)]
    if let Some(group) = i32::try_from(leader)
        .ok()
        .and_then(rustix::process::Pid::from_raw)
    {
        // An empty group is not an error worth telling.
        let _ = rustix::process::kill_process_group(group, rustix::process::Signal::KILL);
    }
    #[cfg(not(unix))]
    let _ = leader;
}

/// Ends the processes under `root`, and the ones that carry `variable=value` wherever they are. `root` itself and the
/// caller are left alone.
#[cfg(unix)]
pub(crate) fn end(root: Option<u32>, variable: &str, value: &str) {
    use rustix::process::{Pid, Signal, kill_process};
    // False when there is no such process any more.
    let signal = |pid: u32, signal| {
        i32::try_from(pid)
            .ok()
            .and_then(Pid::from_raw)
            .is_some_and(|pid| kill_process(pid, signal).is_ok())
    };
    let entry = format!("{variable}={value}");
    let mut held = std::collections::HashSet::new();
    // Held still first, so that none of them can start another while they are ended. Only the ones that could be held
    // count, or a short program that shows up in every look would keep this going for ever.
    loop {
        let fresh: Vec<u32> = started(root, &entry)
            .into_iter()
            .filter(|pid| !held.contains(pid) && signal(*pid, Signal::STOP))
            .collect();
        if fresh.is_empty() {
            break;
        }
        held.extend(fresh);
    }
    for pid in held {
        signal(pid, Signal::KILL);
    }
}

#[cfg(unix)]
fn started(root: Option<u32>, entry: &str) -> Vec<u32> {
    let table = table();
    // Never the caller or what it runs in, also when it was itself started from a session.
    let mut spared = vec![std::process::id()];
    let mut at = 0;
    while at < spared.len() {
        let child = spared[at];
        spared.extend(
            table
                .iter()
                .filter(|(pid, _)| *pid == child)
                .map(|(_, parent)| *parent)
                .filter(|parent| *parent > 1),
        );
        at += 1;
    }
    let mut found: Vec<u32> = root.into_iter().collect();
    for (pid, _) in &table {
        if carries(*pid, entry) && !spared.contains(pid) && !found.contains(pid) {
            found.push(*pid);
        }
    }
    let mut at = 0;
    while at < found.len() {
        let parent = found[at];
        for (pid, _) in table.iter().filter(|(_, p)| *p == parent) {
            if !spared.contains(pid) && !found.contains(pid) {
                found.push(*pid);
            }
        }
        at += 1;
    }
    found.retain(|pid| Some(*pid) != root);
    found
}

/// Every process with its parent.
#[cfg(target_os = "linux")]
fn table() -> Vec<(u32, u32)> {
    let Ok(processes) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    processes
        .filter_map(|entry| {
            let pid: u32 = entry.ok()?.file_name().to_str()?.parse().ok()?;
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let after_name = &stat[stat.rfind(')')? + 2..];
            Some((pid, after_name.split(' ').nth(1)?.parse().ok()?))
        })
        .collect()
}

#[cfg(all(unix, not(target_os = "linux")))]
fn table() -> Vec<(u32, u32)> {
    let Ok(listed) = std::process::Command::new("ps")
        .args(["-A", "-o", "pid=,ppid="])
        .output()
    else {
        return Vec::new();
    };
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter_map(|line| {
            let mut columns = line.split_whitespace();
            Some((columns.next()?.parse().ok()?, columns.next()?.parse().ok()?))
        })
        .collect()
}

#[cfg(target_os = "linux")]
fn carries(pid: u32, entry: &str) -> bool {
    std::fs::read(format!("/proc/{pid}/environ"))
        .is_ok_and(|all| all.split(|b| *b == 0).any(|one| one == entry.as_bytes()))
}

#[cfg(all(unix, not(target_os = "linux")))]
fn carries(_: u32, _: &str) -> bool {
    false
}

#[cfg(windows)]
pub(crate) fn end(root: Option<u32>, _: &str, _: &str) {
    if let Some(root) = root {
        // The tree, omp included: nothing else on Windows ends a command omp left behind.
        let _ = std::process::Command::new("taskkill")
            .args(["/F", "/T", "/PID", &root.to_string()])
            .output();
    }
}
