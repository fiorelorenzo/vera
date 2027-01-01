//! The script a known runner will run: what `npm run clean` or `make check` does is in a file of the project, which the
//! agent may never have written, and the command says nothing of it.

use super::{
    Written,
    files::{self, Roots},
    shell,
};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// At most so many files, each shown within this, in bytes.
const MOST: usize = 8;
const EACH: usize = 8 * 1024;
/// The longest `package.json` read.
const MANIFEST: usize = 256 * 1024;
/// A script may call another: this far.
const DEEP: u8 = 3;

/// What the command will run of the project's files, as far as it can be told without running it.
pub fn scripts(command: &str, roots: Roots) -> Vec<Written> {
    let mut found = Vec::new();
    follow(command, roots.folder, roots, 0, &mut found);
    found
}

/// The files a line runs itself: the script an interpreter is given, a module, a program named by its path.
pub(super) fn run(line: &str) -> Vec<String> {
    let mut found = Vec::new();
    for words in shell::commands(line) {
        let Some((program, args)) = started(&words) else {
            continue;
        };
        if interpreter(program) {
            if let Some(module) = args.iter().position(|a| *a == "-m") {
                if let Some(module) = args.get(module + 1) {
                    found.push(format!("{}.py", module.replace('.', "/")));
                }
            } else if !args.contains(&"-c") && !args.contains(&"-e") {
                let file = args.iter().find(|a| !a.starts_with('-') && **a != "run");
                found.extend(file.map(|file| (*file).to_owned()));
            }
        }
        if program.contains('/') {
            found.push(program.to_owned());
        }
    }
    found
}

fn interpreter(program: &str) -> bool {
    matches!(
        program.rsplit('/').next().unwrap_or(program),
        "node"
            | "deno"
            | "bun"
            | "tsx"
            | "ts-node"
            | "python"
            | "python3"
            | "ruby"
            | "perl"
            | "php"
            | "bash"
            | "sh"
            | "zsh"
            | "source"
            | "."
    )
}

/// The program of a command and what it is given, looking past what only starts another.
fn started(words: &[String]) -> Option<(&str, Vec<&str>)> {
    let mut words = words.iter().map(String::as_str).skip_while(|first| {
        matches!(
            *first,
            "sudo" | "env" | "nohup" | "time" | "nice" | "timeout" | "exec"
        ) || (*first != "."
            && first
                .bytes()
                .all(|b| b.is_ascii_digit() || b == b'.' || b == b's'))
            || first.starts_with('-')
    });
    let program = words.next()?;
    Some((program, words.collect()))
}

fn follow(line: &str, at: &Path, roots: Roots, depth: u8, found: &mut Vec<Written>) {
    let mut at = at.to_owned();
    for words in shell::commands(line) {
        let Some((program, args)) = started(&words) else {
            continue;
        };
        if program == "cd" {
            if let Some(to) = args.first() {
                at = at.join(to);
            }
            continue;
        }
        runs(program, &args, &at, roots, depth, found);
    }
}

fn runs(
    program: &str,
    args: &[&str],
    at: &Path,
    roots: Roots,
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
            add(at, roots, file, found);
        }
    };
    match name {
        "npm" | "pnpm" | "yarn" | "bun" => manager(name, args, at, roots, depth, found),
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
                    add(at, roots, &format!("{root}{module}.py"), found);
                    add(at, roots, &format!("{root}{module}/__main__.py"), found);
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

/// What a package manager will run: a script of the package it is in, of those it is pointed to, or of all.
fn manager(
    name: &str,
    args: &[&str],
    at: &Path,
    roots: Roots,
    depth: u8,
    found: &mut Vec<Written>,
) {
    let mut at = at.to_owned();
    let (mut wanted, mut all, mut plain) = (Vec::new(), false, Vec::new());
    let mut args = args.iter().copied();
    while let Some(arg) = args.next() {
        let (flag, value) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with('-') => (flag, Some(value)),
            _ => (arg, None),
        };
        let mut value = || value.or_else(|| args.next());
        match flag {
            // What follows is the script's own.
            "--" => break,
            "--prefix" | "--dir" | "-C" | "--cwd" => {
                if let Some(to) = value() {
                    at = at.join(to);
                }
            }
            "--filter" | "-F" | "--workspace" => wanted.extend(value()),
            // For pnpm `-w` is the root itself.
            "-w" if name != "pnpm" => wanted.extend(value()),
            "-r" | "--recursive" | "--workspaces" | "-ws" => all = true,
            flag if flag.starts_with('-') => {}
            word => plain.push(word),
        }
    }
    if name == "yarn" {
        match plain.first() {
            Some(&"workspace") if plain.len() > 2 => {
                wanted.push(plain[1]);
                plain.drain(..2);
            }
            Some(&"workspaces") => {
                all = true;
                plain.retain(|word| !matches!(*word, "workspaces" | "foreach"));
            }
            _ => {}
        }
    }
    let mut plain = plain.into_iter();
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
        add(&at, roots, sub, found);
        return;
    }
    if wanted.is_empty() && !all {
        package(&at, roots, &named, depth, found);
        return;
    }
    let packages = packages(&at);
    // A pattern, or a name no package has: any of them may be meant.
    let chosen: Vec<&PathBuf> = packages
        .iter()
        .filter(|dir| all || wanted.iter().any(|one| is_package(&at, dir, one, roots)))
        .collect();
    let chosen = match chosen.is_empty() {
        true => packages.iter().collect(),
        false => chosen,
    };
    for dir in chosen {
        package(dir, roots, &named, depth, found);
    }
}

/// Whether a filter names the package in `dir`: by its name or by where it is.
fn is_package(at: &Path, dir: &Path, filter: &str, roots: Roots) -> bool {
    let filter = filter.trim_matches('.').trim_start_matches('/');
    if dir
        .strip_prefix(at)
        .is_ok_and(|rest| rest == Path::new(filter))
    {
        return true;
    }
    let path = dir.join("package.json").display().to_string();
    files::file(roots, &path, MANIFEST)
        .and_then(|whole| serde_json::from_str::<Value>(&whole.text).ok())
        .is_some_and(|package| {
            package["name"]
                .as_str()
                .is_some_and(|name| name == filter || name.rsplit('/').next() == Some(filter))
        })
}

/// The folders under `at` that hold a package, no deeper than workspaces usually lie and no more than a few hundred
/// folders looked into.
fn packages(at: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut waiting = vec![(at.to_owned(), 0)];
    let mut seen = 0;
    while let Some((dir, depth)) = waiting.pop() {
        seen += 1;
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name == "package.json" && depth > 0 {
                found.push(dir.clone());
            } else if depth < 3
                && seen + waiting.len() < 400
                && !name.starts_with('.')
                && !matches!(&*name, "node_modules" | "target" | "dist" | "build")
                && entry.file_type().is_ok_and(|kind| kind.is_dir())
            {
                waiting.push((entry.path(), depth + 1));
            }
        }
    }
    found.sort_unstable();
    found
}

fn add(at: &Path, roots: Roots, file: &str, found: &mut Vec<Written>) {
    let path = at.join(file).display().to_string();
    if found.len() < MOST
        && !found.iter().any(|one| one.path == path)
        && let Some(file) = files::file(roots, &path, EACH)
    {
        found.push(file);
    }
}

/// The scripts of `package.json` by these names, with what runs before and after each.
fn package(at: &Path, roots: Roots, names: &[&str], depth: u8, found: &mut Vec<Written>) {
    let path = at.join("package.json").display().to_string();
    let Some(whole) = files::file(roots, &path, MANIFEST) else {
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
                follow(line, at, roots, depth + 1, found);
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
            scripts(
                command,
                Roots {
                    folder: &folder,
                    temporary: None,
                },
            )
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
        std::fs::write(
            folder.join("site/package.json"),
            r#"{"name":"@studio/site","scripts":{"test":"echo t"}}"#,
        )
        .unwrap();
        for command in [
            "pnpm --filter site test",
            "pnpm -F ./site test",
            "npm test -w @studio/site",
            "yarn workspace @studio/site test",
            "pnpm -r test",
            "npm test --workspaces",
        ] {
            assert_eq!(
                shown(command),
                ["package.json: script test echo t"],
                "{command}"
            );
        }
        std::fs::remove_dir_all(folder).unwrap();
    }
}
