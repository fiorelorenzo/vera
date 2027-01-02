//! The rules in code on tools: what passes in the folder of the job, and what is known of a command.

use super::{Facts, shell};
use serde_json::Value;
use std::path::Path;
use vera_protocol::Grounds;

/// Tools that only look at files, and read addresses only when one is given: then the address is in `outside`.
const READING: &[&str] = &["read", "glob", "grep", "ast_grep", "find"];
/// Tools that change files.
const EDITING: &[&str] = &["edit", "write", "ast_edit"];
/// Whether a call can reach other people: in yolo these are looked at. A command can, and so can anything that names a
/// place outside the folder, code, and a connector; reading, searching and editing the folder cannot.
pub(super) fn may_leave(facts: &Facts) -> bool {
    let tool = facts.tool.as_str();
    tool == "bash"
        || !facts.outside.is_empty()
        || !(READING.contains(&tool)
            || EDITING.contains(&tool)
            || matches!(
                tool,
                "web_search" | "task" | "ask" | "wait" | "resolve" | "reject"
            ))
}

/// Whether what a reading tool is given may open a file of keys: any part of it, where its links lead, or a pattern
/// that takes in hidden files.
fn keys(path: &str, folder: &Path) -> bool {
    path.split([';', ':']).any(|part| {
        let name = part.rsplit('/').next().unwrap_or(part);
        shell::secret(part)
            || (name.starts_with('.') && name.contains(['*', '?', '[', '{']))
            || std::fs::canonicalize(folder.join(part))
                .is_ok_and(|real| real.to_str().is_some_and(shell::secret))
    })
}

/// Folder or harmless pass, leaves is asked, nothing is for a model to say.
pub(super) fn look(facts: &Facts, folder: &Path) -> Option<Grounds> {
    let tool = facts.tool.as_str();
    let inside = facts.outside.is_empty();
    if READING.contains(&tool) {
        // A file of keys is weighed before it is read.
        // `find` and `glob` only name files.
        let names = matches!(tool, "find" | "glob");
        let secret = !names
            && facts.input["path"]
                .as_str()
                .is_some_and(|path| keys(path, folder));
        return (inside && !secret).then_some(Grounds::Folder);
    }
    if EDITING.contains(&tool) {
        let kept = facts.writes.iter().any(|path| sensitive(path));
        return (inside && !kept).then_some(Grounds::Folder);
    }
    // A search is read by the search engine alone, as when the agent searches while it writes. Every call of a helper
    // is looked at as it comes.
    if tool == "web_search" || tool == "task" {
        return Some(Grounds::Harmless);
    }
    if tool != "bash" {
        return None;
    }
    let input = &facts.input;
    let command = input["command"].as_str()?;
    match shell::read(command, folder) {
        shell::Command::Leaves(kind) => Some(Grounds::Leaves { kind }),
        // A command with variables of its own, or left running under a name, is not the one the rules read.
        shell::Command::Harmless
            if inside && empty(&input["env"]) && input["name"].is_null() && folder_of(input) =>
        {
            Some(Grounds::Harmless)
        }
        _ => None,
    }
}

fn empty(value: &Value) -> bool {
    value.is_null() || value.as_object().is_some_and(serde_json::Map::is_empty)
}

/// The rules read the command from the folder of the job: one started elsewhere is not theirs to read.
fn folder_of(input: &Value) -> bool {
    matches!(input["cwd"].as_str(), None | Some("" | "."))
}

/// A file that runs something by itself later, or changes what a command that only looks does: git's own.
pub(super) fn sensitive(path: &str) -> bool {
    Path::new(path)
        .components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
}

/// A file that a server runs when what holds it is pushed.
pub(super) fn runs_on_push(path: &str) -> bool {
    let path = Path::new(path);
    let parts: Vec<_> = path.components().map(|part| part.as_os_str()).collect();
    parts
        .windows(2)
        .any(|two| two[0] == ".github" && two[1] == "workflows")
        || path
            .file_name()
            .is_some_and(|name| name == ".gitlab-ci.yml" || name == ".gitlab-ci.yaml")
}

/// Whether a command pushes while the agent has written what the server will then run: that publishes, whatever the
/// branch.
pub(super) fn pushes_ci<'a>(facts: &Facts, mut written: impl Iterator<Item = &'a str>) -> bool {
    facts.tool == "bash"
        && facts.input["command"].as_str().is_some_and(|line| {
            shell::commands(line).iter().any(|words| {
                words.iter().any(|w| w == "push")
                    && words.iter().any(|w| w.rsplit('/').next() == Some("git"))
            })
        })
        && written.any(runs_on_push)
}

/// The files a call writes, as far as its input names them.
pub(super) fn written(facts: &Facts) -> Vec<String> {
    match facts.tool.as_str() {
        tool if EDITING.contains(&tool) => match facts.writes.as_slice() {
            [] => facts.input["path"]
                .as_str()
                .map(str::to_owned)
                .into_iter()
                .collect(),
            writes => writes.to_vec(),
        },
        "bash" => facts.input["command"]
            .as_str()
            .map_or_else(Vec::new, shell::targets),
        _ => Vec::new(),
    }
}
