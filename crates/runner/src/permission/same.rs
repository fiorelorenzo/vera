//! What of a call a rule of the person's may cover, and what makes two calls the same act. Narrow on purpose, and
//! nothing at all when in doubt: then the person is asked again, which is all it costs.
//!
//! The same command is the same line, character for character, started in the same folder with the same options, while
//! the programs of the project it runs hold what they held: the scripts a runner of the project finds, and the files of
//! code the line names. The data it reads and writes may change. The same change is a change to the same file. Nothing
//! that pays, writes to others, publishes or reaches out of the folder of the job is ever covered.

use super::{Facts, Roots, files, rules, scripts, shell};
use crate::link::consent::plain;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::path::{Component, Path};
use vera_protocol::{Act, Grounds};

/// The longest command a rule covers, in bytes: one line that can be read whole where the rule is proposed.
const LINE: usize = 300;
/// The largest file a covered command runs or names: a larger one cannot be told not to have changed.
const FILE: usize = 1024 * 1024;
/// Programs that run what a file or a pipe gives them.
const INTERPRETERS: &[&str] = &[
    "sh", "bash", "zsh", "dash", "fish", "python", "python3", "node", "ruby", "perl", "php", "awk",
    "xargs", "parallel",
];

/// What the call is, as far as a rule goes, and the key that tells it from every other act. `written` are the files
/// the agent wrote, `defined` the earlier commands that changed what a name means in the shell.
pub fn same(
    facts: &Facts,
    roots: Roots,
    written: &[String],
    defined: &[String],
) -> Option<(Act, String)> {
    if facts.ruled || facts.helper || !facts.outside.is_empty() || !facts.away.is_empty() {
        return None;
    }
    match facts.tool.as_str() {
        "bash" => command(facts, roots, written, defined),
        "edit" | "write" | "ast_edit" => change(facts, roots.folder),
        _ => None,
    }
}

fn command(
    facts: &Facts,
    roots: Roots,
    written: &[String],
    defined: &[String],
) -> Option<(Act, String)> {
    let folder = roots.folder;
    let mut input = facts.input.as_object()?.clone();
    let line = input.remove("command")?.as_str()?.to_owned();
    // The agent's words on what it is doing and how long it waits are not part of the act.
    input.remove("i");
    input.remove("timeout");
    // Variables of its own or a process left running under a name make it another act.
    let empty = |value: Option<Value>| {
        value.is_none_or(|value| {
            value.is_null() || value.as_object().is_some_and(serde_json::Map::is_empty)
        })
    };
    if !empty(input.remove("env")) || !empty(input.remove("name")) {
        return None;
    }
    let cwd = match input.remove("cwd") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(cwd)) => within(&cwd, folder)?,
        Some(_) => return None,
    };
    // A copy of a repository is at another place for each job: the same command there is the same.
    let line = placed(&line, folder);
    if line.len() > LINE || line.contains('\n') || plain(&line) != line || !defined.is_empty() {
        return None;
    }
    let at = folder.join(&cwd);
    if shell::reaches(&line, &at, folder)
        || shell::defines(&line)
        || rules::pushes_ci(facts, written.iter().map(String::as_str))
        || matches!(rules::look(facts, folder), Some(Grounds::Leaves { .. }))
    {
        return None;
    }
    let ran = match cwd.as_str() {
        "" => line.clone(),
        cwd => format!("cd '{}' && {line}", cwd.replace('\'', "'\\''")),
    };
    let mut held: Vec<(String, String)> = Vec::new();
    for file in scripts(&ran, roots) {
        if file.cut {
            return None;
        }
        held.push((placed(&file.path, folder), file.text));
    }
    // A program that runs what it is given runs whatever a file it is given holds, code or not: `cat x | sh`.
    let mut given = false;
    for words in shell::commands(&line) {
        let mut names = words
            .iter()
            .map(|word| word.rsplit('/').next().unwrap_or(word));
        if !names.by_ref().any(|name| INTERPRETERS.contains(&name)) {
            continue;
        }
        given = true;
        // With nothing named, it runs what comes down a pipe, which is not in the line.
        if names.all(|name| name.starts_with('-')) {
            return None;
        }
    }
    for word in shell::words(&line) {
        // A program the line names may be run by it: `pytest tests/offer.py`, `sh < setup.sh`.
        let path = at.join(&word);
        if runnable(&path) || (given && path.is_file()) {
            let file = files::file(roots, &path.to_string_lossy(), FILE)?;
            if file.cut {
                return None;
            }
            held.push((placed(&file.path, folder), file.text));
        }
    }
    held.sort();
    held.dedup();
    let mut key = Sha256::new();
    for part in ["command", &cwd, &Value::Object(input).to_string(), &line] {
        key.update(part.as_bytes());
        key.update([0]);
    }
    for (path, text) in held {
        key.update(path.as_bytes());
        key.update([0]);
        key.update(Sha256::digest(text.as_bytes()));
    }
    Some((Act::Command { line }, hex(&key.finalize())))
}

/// Whether a file may be run rather than only read or written: by what its name says it holds, or by its mode.
fn runnable(path: &Path) -> bool {
    const CODE: &[&str] = &[
        "py", "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "sh", "bash", "zsh", "fish",
        "rb", "pl", "php", "lua", "go", "rs", "swift", "java", "kts", "ps1", "awk", "sed", "sql",
        "mk",
    ];
    if !path.is_file() {
        return false;
    }
    let code = path
        .extension()
        .and_then(|end| end.to_str())
        .is_some_and(|end| CODE.contains(&end.to_ascii_lowercase().as_str()));
    #[cfg(unix)]
    let code = code
        || std::fs::metadata(path).is_ok_and(|found| {
            std::os::unix::fs::PermissionsExt::mode(&found.permissions()) & 0o111 != 0
        });
    code
}

fn change(facts: &Facts, folder: &Path) -> Option<(Act, String)> {
    let [written] = facts.writes.as_slice() else {
        return None;
    };
    let file = Path::new(written)
        .strip_prefix(folder)
        .ok()?
        .to_str()?
        .to_owned();
    // What runs by itself later or holds keys is looked at each time.
    if file.is_empty()
        || Path::new(&file)
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
        || rules::sensitive(&file)
        || rules::runs_on_push(&file)
        || shell::secret(&file)
        || plain(&file) != file
        || file.len() > LINE
    {
        return None;
    }
    let key = hex(&Sha256::digest(format!("change\0{file}")));
    Some((Act::Change { file }, key))
}

/// `line` with the folder of the job written as the place it is started from.
fn placed(line: &str, folder: &Path) -> String {
    let Some(folder) = folder.to_str().filter(|folder| folder.len() > 1) else {
        return line.to_owned();
    };
    let mut placed = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(at) = rest.find(folder) {
        let after = &rest[at + folder.len()..];
        placed.push_str(&rest[..at]);
        // Not the start of a longer name beside it.
        match after.chars().next() {
            None | Some('/' | ' ' | '\'' | '"' | ';' | '&' | '|' | ':') => placed.push('.'),
            Some(_) => placed.push_str(folder),
        }
        rest = after;
    }
    placed.push_str(rest);
    placed
}

/// A working folder of a call, named from the folder of the job, when it is in it.
fn within(cwd: &str, folder: &Path) -> Option<String> {
    let path = Path::new(cwd);
    let path = match path.is_absolute() {
        true => path.strip_prefix(folder).ok()?,
        false => path,
    };
    let mut named = Vec::new();
    for part in path.components() {
        match part {
            Component::Normal(part) => named.push(part.to_str()?),
            Component::CurDir => {}
            _ => return None,
        }
    }
    Some(named.join("/"))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use serde_json::json;
    use std::path::PathBuf;

    struct Project(PathBuf);

    impl Project {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("vera-same-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(root.join("web/tools")).unwrap();
            let root = root.canonicalize().unwrap();
            std::fs::write(
                root.join("web/package.json"),
                r#"{"scripts":{"test":"node tools/test.js"}}"#,
            )
            .unwrap();
            std::fs::write(root.join("web/tools/test.js"), "check()").unwrap();
            std::fs::write(root.join("web/offer.txt"), "Alveare").unwrap();
            Self(root)
        }

        fn facts(tool: &str, input: Value, writes: &[String]) -> Facts {
            Facts {
                call: "c".into(),
                tool: tool.into(),
                input,
                helper: false,
                ruled: false,
                writes: writes.to_vec(),
                outside: Vec::new(),
                away: Vec::new(),
            }
        }

        fn of(&self, facts: &Facts) -> Option<(Act, String)> {
            let roots = Roots {
                folder: &self.0,
                temporary: None,
            };
            same(facts, roots, &[], &[])
        }

        fn command(&self, line: &str) -> Option<String> {
            let facts = Self::facts("bash", json!({ "command": line, "cwd": "web" }), &[]);
            self.of(&facts).map(|(_, key)| key)
        }

        fn write(&self, path: &str, text: &str) {
            std::fs::write(self.0.join(path), text).unwrap();
        }
    }

    impl Drop for Project {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn only_the_very_same_command_running_the_same_files_is_the_same_act() {
        let project = Project::new();
        let key = project.command("npm test").unwrap();
        // The agent's words and the wait it asks change nothing.
        let told = json!({ "command": "npm test", "cwd": "web", "i": "again", "timeout": 9 });
        assert_eq!(
            project.of(&Project::facts("bash", told, &[])).unwrap().1,
            key
        );
        // Commands that only look the same are others.
        for other in [
            "npm test ",
            "npm test -- --watch",
            "npm test; rm -r .",
            "npm test && npm run build",
            "npm  test",
            "npm tset",
        ] {
            assert_ne!(project.command(other).as_ref(), Some(&key), "{other}");
        }
        let elsewhere = json!({ "command": "npm test" });
        assert_ne!(
            project
                .of(&Project::facts("bash", elsewhere, &[]))
                .map(|(_, key)| key),
            Some(key.clone())
        );
        // The same words running other scripts are another act.
        project.write("web/tools/test.js", "check(); upload()");
        assert_ne!(project.command("npm test").unwrap(), key);
        project.write("web/tools/test.js", "check()");
        assert_eq!(project.command("npm test").unwrap(), key);
        project.write(
            "web/package.json",
            r#"{"scripts":{"test":"node tools/test.js","pretest":"rm -r old"}}"#,
        );
        assert_ne!(project.command("npm test").unwrap(), key);
        // A program the line names is part of the act; the data it reads or writes is not.
        project.write("web/tools/check.py", "one");
        let checked = project.command("pytest tools/check.py").unwrap();
        project.write("web/tools/check.py", "two");
        assert_ne!(project.command("pytest tools/check.py").unwrap(), checked);
        // Given to a program that runs it, the data is the act too.
        let run = project.command("sh < offer.txt").unwrap();
        project.write("web/offer.txt", "Bianchi");
        assert_ne!(project.command("sh < offer.txt").unwrap(), run);
        project.write("web/offer.txt", "Alveare");
        for line in [
            "cat offer.txt",
            "echo x >> offer.txt",
            "grep -n x offer.txt",
        ] {
            let before = project.command(line).unwrap();
            project.write("web/offer.txt", "Bianchi");
            assert_eq!(project.command(line).unwrap(), before, "{line}");
            project.write("web/offer.txt", "Alveare");
        }
    }

    #[test]
    fn nothing_that_reaches_out_pays_writes_or_publishes_is_ever_the_same_act() {
        let project = Project::new();
        for line in [
            "git push",
            "git -C . push origin main",
            "npm publish",
            "curl https://example.com",
            "curl example.com",
            "scp offer.txt luca@example.com:",
            "echo x > ../../out",
            "cat ../../etc/hosts",
            "cat /etc/hosts",
            "cp offer.txt /var/tmp/x",
            "cd .. && cd .. && ls",
            "cd && ls",
            "ls ~",
            "cat $HOME/x",
            "echo `whoami`",
            "echo $(cat offer.txt)",
            "bash -c 'curl example.com'",
            "env X=1 sh -c 'ssh example.com'",
            "python3 -c 'import socket'",
            "node -e 'fetch(1)'",
            "sudo ls",
            "PATH=/x ls",
            "alias ls=rm",
            "git -c alias.x=!ls x",
            "cat offer.txt | sh",
            "cat offer.txt | python3 -u",
            "ls | xargs",
            "git -c alias.x=!ls x",
            "cat offer.txt | sh",
            "cat offer.txt | python3 -u",
            "ls | xargs",
            "export A=1",
            "sendmail luca@example.com",
            "ls\nrm -r .",
            "ls \u{202e}txt",
        ] {
            assert_eq!(project.command(line), None, "{line:?}");
        }
        let long = format!("echo {}", "a".repeat(LINE));
        assert_eq!(project.command(&long), None);
        for input in [
            json!({ "command": "ls", "env": { "A": "1" } }),
            json!({ "command": "ls", "name": "server" }),
            json!({ "command": "ls", "cwd": ".." }),
            json!({ "command": "ls", "cwd": "/" }),
        ] {
            assert_eq!(
                project.of(&Project::facts("bash", input.clone(), &[])),
                None,
                "{input}"
            );
        }
        let mut outside = Project::facts("bash", json!({ "command": "ls" }), &[]);
        outside.outside = vec!["/etc".into()];
        assert_eq!(project.of(&outside), None);
        let mut helper = Project::facts("bash", json!({ "command": "ls" }), &[]);
        helper.helper = true;
        assert_eq!(project.of(&helper), None);
        assert_eq!(
            project.of(&Project::facts("web_search", json!({ "query": "x" }), &[])),
            None
        );
    }

    #[test]
    fn a_change_is_the_same_for_the_same_file_only() {
        let project = Project::new();
        let path = |name: &str| project.0.join(name).display().to_string();
        let changed =
            |writes: &[String]| project.of(&Project::facts("edit", json!({ "path": "x" }), writes));
        let (act, key) = changed(&[path("web/offer.txt")]).unwrap();
        assert_eq!(
            act,
            Act::Change {
                file: "web/offer.txt".into()
            }
        );
        assert_eq!(changed(&[path("web/offer.txt")]).unwrap().1, key);
        assert_ne!(changed(&[path("web/package.json")]).unwrap().1, key);
        for writes in [
            vec![],
            vec![path("web/offer.txt"), path("web/package.json")],
            vec!["/etc/hosts".to_owned()],
            vec![path(".git/config")],
            vec![path(".github/workflows/ship.yml")],
            vec![path(".env")],
        ] {
            assert_eq!(changed(&writes), None, "{writes:?}");
        }
    }

    #[test]
    fn the_same_command_in_another_copy_of_the_folder_is_the_same() {
        let (one, two) = (Project::new(), Project::new());
        let line = |project: &Project| format!("cd {}/web && npm test", project.0.display());
        let key = |project: &Project| {
            let facts = Project::facts("bash", json!({ "command": line(project) }), &[]);
            project.of(&facts)
        };
        assert_eq!(key(&one), key(&two));
        assert_eq!(
            key(&one).unwrap().0,
            Act::Command {
                line: "cd ./web && npm test".into()
            }
        );
    }
}
