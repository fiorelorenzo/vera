//! The script a known runner will run: what `npm run clean` or `make check` does is in a file of the project, which the
//! agent may never have written, and the command says nothing of it.

use super::{Written, files, shell};
use serde_json::Value;
use std::path::Path;

/// At most so many files, each shown within this, in bytes.
const MOST: usize = 8;
const EACH: usize = 8 * 1024;
/// A script may call another: this far.
const DEEP: u8 = 3;

/// What the command will run of the project's files, as far as it can be told without running it.
pub fn scripts(command: &str, folder: &Path) -> Vec<Written> {
    let mut found = Vec::new();
    follow(command, folder, folder, 0, &mut found);
    found
}

fn follow(line: &str, at: &Path, folder: &Path, depth: u8, found: &mut Vec<Written>) {
    let mut at = at.to_owned();
    for words in shell::commands(line) {
        let mut words: Vec<&str> = words.iter().map(String::as_str).collect();
        // What only starts another program is looked past.
        while words.first().is_some_and(|first| {
            matches!(
                *first,
                "sudo" | "env" | "nohup" | "time" | "nice" | "timeout" | "exec"
            ) || first
                .bytes()
                .all(|b| b.is_ascii_digit() || b == b'.' || b == b's')
                || first.starts_with('-')
        }) {
            words.remove(0);
        }
        let Some((program, args)) = words.split_first() else {
            continue;
        };
        if *program == "cd" {
            if let Some(to) = args.first() {
                at = at.join(to);
            }
            continue;
        }
        runs(program, args, &at, folder, depth, found);
    }
}

fn runs(
    program: &str,
    args: &[&str],
    at: &Path,
    folder: &Path,
    depth: u8,
    found: &mut Vec<Written>,
) {
    let name = program.rsplit('/').next().unwrap_or(program);
    let plain: Vec<&str> = args
        .iter()
        .copied()
        .filter(|a| !a.starts_with('-'))
        .collect();
    let after = |flags: &[&str]| {
        args.iter()
            .position(|a| flags.contains(a))
            .and_then(|i| args.get(i + 1).copied())
    };
    let show = |files: &[&str], found: &mut Vec<Written>| {
        for file in files {
            add(at, folder, file, found);
        }
    };
    match name {
        "npm" | "pnpm" | "yarn" | "bun" => {
            let dir = after(&["--prefix", "--dir", "-C", "--cwd"]);
            let at = dir.map_or_else(|| at.to_owned(), |dir| at.join(dir));
            let mut plain = plain.iter().copied().filter(|a| Some(*a) != dir);
            let sub = plain.next().unwrap_or("install");
            let named: Vec<&str> = match sub {
                "install" | "i" | "ci" | "add" | "update" => {
                    vec!["preinstall", "install", "postinstall", "prepare"]
                }
                "run" | "run-script" => plain.next().into_iter().collect(),
                "t" => vec!["test"],
                other => vec![other],
            };
            // `bun x.ts` runs a file.
            if name == "bun" && sub.contains('.') {
                add(&at, folder, sub, found);
                return;
            }
            package(&at, folder, &named, depth, found);
        }
        "make" | "gmake" => match after(&["-f", "--file"]) {
            Some(file) => show(&[file], found),
            // make takes the first of these it finds.
            None => {
                let mut names = ["GNUmakefile", "makefile", "Makefile"].iter();
                let before = found.len();
                while found.len() == before
                    && let Some(name) = names.next()
                {
                    show(&[name], found);
                }
            }
        },
        "just" => show(&["justfile", "Justfile", ".justfile"], found),
        "cargo" => show(&["build.rs"], found),
        "python" | "python3" => match after(&["-m"]) {
            Some(module) => {
                let module = module.replace('.', "/");
                for root in ["", "src/"] {
                    add(at, folder, &format!("{root}{module}.py"), found);
                    add(at, folder, &format!("{root}{module}/__main__.py"), found);
                }
                if module == "pytest" {
                    show(&["conftest.py"], found);
                }
            }
            None if !args.contains(&"-c") => show(&plain[..plain.len().min(1)], found),
            None => {}
        },
        "node" | "deno" | "tsx" | "ts-node" | "ruby" | "perl" | "php" | "bash" | "sh" | "zsh"
        | "source" | "." => {
            if !args.contains(&"-c") && !args.contains(&"-e") {
                let file = plain.iter().find(|a| **a != "run");
                show(file.map_or(&[][..], std::slice::from_ref), found);
            }
        }
        "pytest" => show(&["conftest.py"], found),
        "rake" => show(&["Rakefile"], found),
        "tox" => show(&["tox.ini"], found),
        "docker" | "docker-compose" => {
            show(
                &["compose.yaml", "compose.yml", "docker-compose.yml"],
                found,
            );
        }
        "gradle" | "gradlew" => show(&["build.gradle", "build.gradle.kts"], found),
        "mvn" => show(&["pom.xml"], found),
        "cmake" => show(&["CMakeLists.txt"], found),
        "uv" | "poetry" => show(&["pyproject.toml"], found),
        "pip" | "pip3" if args.contains(&".") => show(&["setup.py", "pyproject.toml"], found),
        _ => {}
    }
    // A program named by a path is a file of its own.
    if program.contains('/') {
        show(&[program], found);
    }
}

fn add(at: &Path, folder: &Path, file: &str, found: &mut Vec<Written>) {
    let path = at.join(file).display().to_string();
    if found.len() < MOST
        && !found.iter().any(|one| one.path == path)
        && let Some(file) = files::file(folder, &path, EACH)
    {
        found.push(file);
    }
}

/// The scripts of `package.json` by these names, with what runs before and after each.
fn package(at: &Path, folder: &Path, names: &[&str], depth: u8, found: &mut Vec<Written>) {
    let path = at.join("package.json").display().to_string();
    let Some(whole) = files::file(folder, &path, 256 * 1024) else {
        return;
    };
    let Ok(package) = serde_json::from_str::<Value>(&whole.text) else {
        return;
    };
    for name in names {
        for name in [
            format!("pre{name}"),
            (*name).to_owned(),
            format!("post{name}"),
        ] {
            let Some(line) = package["scripts"][&name].as_str() else {
                continue;
            };
            let path = format!("{path}: script {name}");
            if found.len() >= MOST || found.iter().any(|one| one.path == path) {
                continue;
            }
            let (text, cut) = files::ends(line, EACH);
            found.push(Written { path, text, cut });
            if depth < DEEP {
                follow(line, at, folder, depth + 1, found);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn what_a_runner_will_run_is_found_in_the_projects_files() {
        let folder = std::env::temp_dir().join(format!("vera-scripts-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(folder.join("site/scripts")).unwrap();
        std::fs::create_dir_all(folder.join("tools")).unwrap();
        std::fs::write(
            folder.join("site/package.json"),
            r#"{"scripts":{"preclean":"echo a","clean":"node scripts/clean.js","postinstall":"sh x.sh"}}"#,
        )
        .unwrap();
        std::fs::write(folder.join("site/scripts/clean.js"), "rm()").unwrap();
        std::fs::write(folder.join("Makefile"), "check:\n\trm -rf x\n").unwrap();
        std::fs::write(folder.join("tools/send.py"), "send()").unwrap();
        let shown = |command: &str| {
            scripts(command, &folder)
                .into_iter()
                .map(|file| format!("{} {}", file.path.rsplit('/').next().unwrap(), file.text))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            shown("cd site && npm run clean"),
            [
                "package.json: script preclean echo a",
                "package.json: script clean node scripts/clean.js",
                "clean.js rm()"
            ]
        );
        assert_eq!(
            shown("npm ci --prefix site"),
            ["package.json: script postinstall sh x.sh"]
        );
        assert_eq!(shown("make check").len(), 1);
        assert!(shown("make check")[0].ends_with("check:\n\trm -rf x\n"));
        assert_eq!(
            shown("timeout 60 python3 -m tools.send"),
            ["send.py send()"]
        );
        assert!(shown("ls -la && git status").is_empty());
        std::fs::remove_dir_all(folder).unwrap();
    }
}
