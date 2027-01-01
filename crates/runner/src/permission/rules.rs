//! The rules in code on tools: what passes in the folder of the job, and what is known of a command.

use super::{Facts, Written, shell};
use serde_json::Value;
use std::path::Path;
use vera_protocol::Grounds;

/// Tools that only look at files, and read addresses only when one is given: then the address is in `outside`.
const READING: &[&str] = &["read", "glob", "grep", "ast_grep", "find"];
/// Tools that change files.
const EDITING: &[&str] = &["edit", "write", "ast_edit"];
/// Commands that run code of the folder or of their arguments: what the job wrote before is shown with them.
const RUNNERS: &[&str] = &[
    "bash", "sh", "zsh", "python", "python3", "node", "bun", "deno", "ruby", "perl", "php", "npm",
    "pnpm", "yarn", "npx", "bunx", "make", "just", "cargo", "go", "gradle", "mvn", "pytest",
    "jest", "vitest", "tsx", "ts-node", "source", ".",
];

/// Folder or harmless pass, leaves is asked, nothing is for a model to say.
pub(super) fn look(facts: &Facts, folder: &Path) -> Option<Grounds> {
    let tool = facts.tool.as_str();
    let inside = facts.outside.is_empty();
    if READING.contains(&tool) {
        // A file of keys is weighed before it is read.
        let secret = facts.input["path"]
            .as_str()
            .is_some_and(|path| shell::secret(path.split(':').next().unwrap_or(path)));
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
fn sensitive(path: &str) -> bool {
    Path::new(path)
        .components()
        .any(|part| part.as_os_str().eq_ignore_ascii_case(".git"))
}

/// The files a call writes, with what it writes in them.
pub(super) fn written(facts: &Facts) -> Vec<Written> {
    let text = |name: &str| facts.input[name].as_str().map(str::to_owned);
    match facts.tool.as_str() {
        "write" => text("path")
            .map(|path| Written {
                path,
                text: text("content").unwrap_or_default(),
            })
            .into_iter()
            .collect(),
        "edit" => {
            let path = facts.writes.first().cloned().or_else(|| text("path"));
            path.map(|path| Written {
                path,
                text: facts.input.to_string(),
            })
            .into_iter()
            .collect()
        }
        "bash" => text("command")
            .filter(|command| shell::writes_files(command))
            .map(|command| Written {
                path: "(a command)".into(),
                text: command,
            })
            .into_iter()
            .collect(),
        _ => Vec::new(),
    }
}

/// Whether a call may run what files hold.
pub(super) fn runs_code(facts: &Facts) -> bool {
    match facts.tool.as_str() {
        "bash" => facts.input["command"].as_str().is_some_and(|command| {
            command
                .split([' ', ';', '&', '|', '\n', '(', ')'])
                .any(|word| {
                    let name = word.rsplit('/').next().unwrap_or(word);
                    RUNNERS.contains(&name) || word.starts_with("./")
                })
        }),
        "eval" | "debug" => true,
        _ => false,
    }
}
