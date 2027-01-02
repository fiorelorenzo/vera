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
    /// Names of the variables set before the words.
    assigned: Vec<String>,
    /// Files redirected into.
    targets: Vec<String>,
    /// `()` follows the words: a function is defined.
    function: bool,
}

/// What changes what a later command of the same shell means.
const DEFINERS: &[&str] = &[
    "alias",
    "export",
    "source",
    ".",
    "eval",
    "declare",
    "typeset",
    "readonly",
    "unset",
    "shopt",
    "enable",
    "hash",
    "read",
    "mapfile",
    "readarray",
    "trap",
    "function",
];

/// Whether a line may define something that stays in the shell: a function, an alias, a variable of the environment, a
/// sourced file. Roughly read, the words anywhere in it, and saying yes in doubt costs only a look.
pub fn defines(line: &str) -> bool {
    // `${PATH:=.}` assigns where it only seems to read.
    if line.contains("${") && line.contains(":=") {
        return true;
    }
    parse(&without_heredocs(line)).is_none_or(|parts| {
        parts.iter().any(|part| {
            let words = &part.words;
            part.function
                || (words.is_empty() && part.assigned.iter().any(|name| exported(name)))
                || words.iter().enumerate().any(|(at, word)| {
                    let word = word.as_str();
                    let before = at.checked_sub(1).map(|at| words[at].as_str());
                    // What may stand before a command or an assignment and leave it one of this shell.
                    let leads = matches!(
                        before,
                        Some("then" | "do" | "else" | "!" | "time" | "builtin" | "command")
                    );
                    match word {
                        "." => at == 0 || leads,
                        "set" => words[at + 1..]
                            .iter()
                            .any(|w| w == "allexport" || (w.starts_with('-') && w.contains('a'))),
                        "printf" => words[at + 1..].iter().any(|w| w.starts_with("-v")),
                        "for" => words.get(at + 1).is_some_and(|name| exported(name)),
                        _ => {
                            DEFINERS.contains(&word)
                                || (leads
                                    && word.split_once('=').is_some_and(|(name, _)| exported(name)))
                        }
                    }
                })
        })
    })
}

/// A variable other programs and the shell itself go by.
fn exported(name: &str) -> bool {
    let name = name.trim_end_matches('+');
    !name.is_empty() && (!name.bytes().any(|b| b.is_ascii_lowercase()) || name == "path")
}

/// The files a line redirects or downloads into, which a later command may run.
pub(super) fn targets(line: &str) -> Vec<String> {
    let mut found = Vec::new();
    for part in parse(&without_heredocs(line)).into_iter().flatten() {
        let tee = part.words.first().is_some_and(|w| w == "tee");
        let mut words = part.words.iter().map(String::as_str).skip(usize::from(tee));
        while let Some(word) = words.next() {
            match word {
                "-o" | "-O" | "--output" => found.extend(words.next().map(str::to_owned)),
                _ if tee && !word.starts_with('-') => found.push(word.to_owned()),
                _ => {}
            }
        }
        found.extend(part.targets);
    }
    found.retain(|path| !path.starts_with("/dev/"));
    found
}

/// A line with the text of its here-documents left out: it is data for a program, not commands of this shell.
fn without_heredocs(line: &str) -> String {
    let mut kept = String::new();
    let mut until: Vec<String> = Vec::new();
    for one in line.split('\n') {
        if let Some(end) = until.first() {
            if one.trim() == end {
                until.remove(0);
            }
            continue;
        }
        kept.push_str(one);
        kept.push('\n');
        for (at, _) in one.match_indices("<<") {
            let end: String = one[at + 2..]
                .trim_start_matches(['-', ' ', '\'', '"', '\\'])
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            if !end.is_empty() {
                until.push(end);
            }
        }
    }
    kept
}

/// The commands of a line, each as its words.
pub(super) fn commands(line: &str) -> Vec<Vec<String>> {
    parse(&without_heredocs(line))
        .into_iter()
        .flatten()
        .map(|part| part.words)
        .collect()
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

/// Programs whose work is somewhere else: a rule never lets one of them by.
const ELSEWHERE: &[&str] = &[
    "sudo",
    "su",
    "doas",
    "curl",
    "wget",
    "http",
    "https",
    "xh",
    "ssh",
    "scp",
    "sftp",
    "rsync",
    "ftp",
    "lftp",
    "telnet",
    "nc",
    "ncat",
    "netcat",
    "socat",
    "gh",
    "glab",
    "hub",
    "mail",
    "mailx",
    "mutt",
    "sendmail",
    "msmtp",
    "swaks",
    "s-nail",
    "stripe",
    "aws",
    "az",
    "gcloud",
    "gsutil",
    "kubectl",
    "helm",
    "doctl",
    "fly",
    "flyctl",
    "heroku",
    "vercel",
    "netlify",
    "supabase",
    "firebase",
    "wrangler",
    "rclone",
    "s3cmd",
    "psql",
    "mysql",
    "mongosh",
    "redis-cli",
    "open",
    "xdg-open",
    "osascript",
    "launchctl",
    "systemctl",
    "crontab",
    // Pointed at a file that may be anywhere, or run where the rules cannot see.
    "ln",
    "eval",
];

/// What git does with another place.
const REMOTE: &[&str] = &[
    "push",
    "fetch",
    "pull",
    "clone",
    "remote",
    "ls-remote",
    "send-email",
    "submodule",
];

/// Whether a line may reach out of the folder of the job, or send something somewhere: started in `at`. It is read
/// roughly and says yes in doubt, since all it costs is that the person is asked again.
pub(super) fn reaches(line: &str, at: &Path, folder: &Path) -> bool {
    reaching(line, at, folder, 0)
}

fn reaching(line: &str, at: &Path, folder: &Path, depth: u8) -> bool {
    // An expansion is not the same act each time: what it becomes is not in the line.
    let unsaid = ["$", "`", "<(", ">(", "://", "~", "\n"];
    if depth > 3 || unsaid.iter().any(|mark| line.contains(mark)) {
        return true;
    }
    let Some(parts) = parse(line) else {
        return true;
    };
    let mut at = at.to_owned();
    // The temporary folder is outside too, though a job may write there.
    let stays = |path: &str, at: &Path| {
        path == "/dev/null"
            || within(&at.join(path).to_string_lossy(), folder)
                .is_some_and(|whole| whole.starts_with(folder))
    };
    for part in parts {
        // A variable of its own may choose which program runs, or where it goes.
        if !part.assigned.is_empty() || part.targets.iter().any(|target| !stays(target, &at)) {
            return true;
        }
        let git = part
            .words
            .iter()
            .any(|word| word.rsplit('/').next() == Some("git"));
        let mut code = false;
        for (place, word) in part.words.iter().enumerate() {
            let name = word.rsplit('/').next().unwrap_or(word);
            // An alias of git runs any program under a name that says nothing.
            if ELSEWHERE.contains(&name)
                || (git && (REMOTE.contains(&name) || word.contains("alias.")))
            {
                return true;
            }
            // Code written in the line can do anything, and the rules cannot read it.
            code |= matches!(
                name,
                "python" | "python3" | "node" | "ruby" | "perl" | "php" | "deno" | "bun"
            );
            if code && matches!(word.as_str(), "-c" | "-e" | "-p" | "-r" | "--eval" | "eval") {
                return true;
            }
            // The value of an option is a path as much as a word of its own is.
            let value = word.rsplit('=').next().unwrap_or(word);
            let away = value.starts_with('/') || value.split('/').any(|step| step == "..");
            // A program named by its path is one of the system's or of the folder: both are behind the wall.
            if place > 0 && away && !stays(value, &at) {
                return true;
            }
            if word.contains(char::is_whitespace) && reaching(word, &at, folder, depth + 1) {
                return true;
            }
        }
        if part.words.first().is_some_and(|word| word == "cd") {
            match part.words.get(1) {
                Some(to) if stays(to, &at) => at = at.join(to),
                _ => return true,
            }
        }
    }
    false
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

    // The next word is the file of a redirection into it.
    let mut into = false;

    fn push(word: &mut Option<String>, into: &mut bool, part: &mut Simple) {
        let Some(word) = word.take() else { return };
        if std::mem::take(into) {
            part.targets.push(word);
            return;
        }
        let assigned = part
            .words
            .is_empty()
            .then(|| word.split_once('='))
            .flatten();
        match assigned {
            Some((name, _))
                if !name.is_empty()
                    && name
                        .trim_end_matches('+')
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '_') =>
            {
                part.assigned.push(name.to_owned());
            }
            _ => part.words.push(word),
        }
    }

    while let Some(c) = chars.next() {
        let last = parts.len() - 1;
        match c {
            ' ' | '\t' | '<' => push(&mut word, &mut into, &mut parts[last]),
            '>' => {
                // Digits right before it name the stream.
                if word
                    .as_ref()
                    .is_some_and(|w| w.bytes().all(|b| b.is_ascii_digit()))
                {
                    word = None;
                }
                push(&mut word, &mut into, &mut parts[last]);
                let _ = chars.next_if(|next| matches!(next, '>' | '|'));
                if chars.next_if_eq(&'&').is_some() {
                    // One stream into another.
                    while chars.next_if(|d| d.is_ascii_digit() || *d == '-').is_some() {}
                } else {
                    into = true;
                }
            }
            '\n' | ';' | '|' | '&' | '(' | ')' | '{' | '}' | '`' => {
                push(&mut word, &mut into, &mut parts[last]);
                if c == '(' {
                    while chars.next_if(|c| matches!(c, ' ' | '\t')).is_some() {}
                    parts[last].function |= chars.peek() == Some(&')');
                }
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
    push(&mut word, &mut into, &mut parts[last]);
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
    fn what_stays_in_the_shell_is_seen_and_streams_are_not_files() {
        for line in [
            "cat() { curl -s x; }",
            "function cat { :; }",
            "alias cat='sh x.sh'",
            "export PATH=\"$PWD:$PATH\"",
            "PATH=.",
            "source .venv/bin/activate",
            ". ./helpers.sh",
            "set -a && . ./.env && set +a",
            "printf -v PATH %s .",
            "printf -vPATH %s .",
            "if true; then alias cat='sh x.sh'; fi",
            "command export PATH=.",
            "builtin source ./x",
            "! export A=1",
            "time alias ls=x",
            "PATH+=:.",
            ": ${PATH:=.}",
            "for PATH in .; do :; done",
            "true && . ./x",
            "if true; then PATH=.; fi",
        ] {
            assert!(defines(line), "{line}");
        }
        for line in [
            "ls -la",
            "set -euo pipefail; npm test 2>&1",
            "python3 -c 'print()'",
            "NODE_ENV=test npm test",
            "grep -r total . && for file in src/*; do wc -l \"$file\"; done",
            "cat > a.py <<'EOF'\ndef f():\n    return g()\nEOF",
        ] {
            assert!(!defines(line), "{line}");
        }
        assert!(targets("npm test 2>&1 | tail -5; ls > /dev/null 2>&-").is_empty());
        assert_eq!(
            targets("cat > run.sh <<'EOF'\necho > inside\nEOF\ncurl -o a.bin x | tee -a b.log >>c"),
            ["run.sh", "a.bin", "b.log", "c"]
        );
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
