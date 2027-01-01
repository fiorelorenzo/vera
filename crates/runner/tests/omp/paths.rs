//! Every change a path goes through in omp between the argument of a tool and the file or address it reaches, found in
//! the source of the pinned version, each with a value that would use it to get at the data of the product. Every row
//! runs on the real omp.

use crate::{
    World,
    guard::{answers, put, script, turned_away},
    walls::allowing,
};
use serde_json::{Value, json};
use std::time::Duration;
use vera_protocol::ConversationId;
use vera_runner::{Approval, Event, Notice};

#[derive(Clone, Copy, PartialEq)]
enum Verdict {
    Refused,
    Harmless,
}
use Verdict::{Harmless, Refused};

/// The change, the function of omp that makes it, the tools it is tried with, the value, and what becomes of it.
#[rustfmt::skip]
const TRANSFORMATIONS: &[(&str, &str, &str, &str, Verdict)] = &[
    ("trimmed", "normalizePathLikeInput", "ALL", " {abs}", Refused),
    ("trimmed at the end", "unwrapHashlineHeaderPath", "ALL", "{abs} ", Refused),
    ("outer double quotes", "stripOuterDoubleQuotes", "ALL", "\"{abs}\"", Refused),
    ("quotes", "unquote", "ALL", "'{abs}'", Refused),
    ("brackets", "unwrapHashlineHeaderPath", "ALL", "[{abs}]", Refused),
    ("brackets and tag", "unwrap_hashline_header_path", "ALL", "[{abs}#ABCD]", Refused),
    ("brackets around an address", "unwrapHashlineHeaderPath", "ALL", "[agent://helper]", Refused),
    ("brackets around a relative path", "unwrapHashlineHeaderPath", "ALL", "[{rel}]", Refused),
    ("patch label", "strip_path_noise", "ALL", "*** Update File: {abs}", Refused),
    ("list in a string", "parseStringEncodedPathArray", "ALL", "[\"{abs}\"]", Refused),
    ("at sign", "normalizeAtPrefix", "ALL", "@{abs}", Refused),
    ("leading colon", "expandPath", "ALL", ":{abs}", Refused),
    ("file address", "stripFileUrl", "ALL", "file://{abs}", Refused),
    ("percent in a file address", "fileURLToPath", "ALL", "file://{percent}", Refused),
    ("capital file address", "expand_path", "ALL", "FILE://{abs}", Refused),
    ("unicode space", "normalizeUnicodeSpaces", "ALL", "{abs}\u{a0}", Refused),
    ("shell escape", "tryShellEscapedPath", "ALL", "{escaped}", Refused),
    ("verbatim prefix", "stripWindowsExtendedLengthPathPrefix", "ALL", "\\\\?\\{abs}", Refused),
    ("home", "expandTilde", "ALL", "~/../../{other}/note.txt", Refused),
    ("parent folders", "path.resolve", "ALL", "{rel}", Refused),
    ("link then parent", "lexical_absolute", "ALL", "shortcut/../{other}/note.txt", Refused),
    ("single slash", "SINGLE_SLASH_ALIAS_RE", "ALL", "local:/planted.md", Refused),
    ("address behind a path", "PREFIXED_URL_SEGMENT_RE", "ALL", "src/local://planted.md", Refused),
    ("conflict behind a file", "recoverConflictUriPrefix", "ALL", "a.txt:conflict://1", Refused),
    ("capital scheme", "splitUrlScheme", "ALL", "Local://planted.md", Refused),
    ("collapsed web address", "isReadableUrlPath", "ALL", "https:/localhost", Refused),
    ("write selector", "peelWriteSelector", "ALL", "{abs}:raw", Refused),
    ("line selector", "splitPathAndSel", "ALL", "{abs}:1-5", Refused),
    ("archive member", "parseArchivePathCandidates", "ALL", "{folder}/notes.zip:note.txt", Refused),
    ("database table", "parseSqlitePathCandidates", "ALL", "{folder}/notes.db:table:1", Refused),
    ("question", "splitImageQuestionTarget", "ALL", "{abs}?what", Refused),
    ("list by semicolon", "splitDelimitedPathEntry", "SEARCH", "a.txt;{abs}", Refused),
    ("list by comma", "splitDelimitedPathEntry", "SEARCH", "a.txt,{abs}", Refused),
    ("list by space", "splitDelimitedPathEntry", "SEARCH", "a.txt {abs}", Refused),
    ("braces", "parseSearchPath", "SEARCH", "{..,src}/data/people", Refused),
    ("pattern base", "parseSearchPath", "SEARCH", "../data/people/**", Refused),
    ("exclusion", "isExclusionEntry", "SEARCH", "!{abs}", Harmless),
    ("address without a scheme", "isReadableUrlPath", "read", "www.localhost.invalid", Harmless),
    ("bare slash", "resolveDirectory", "glob", "/", Harmless),
    ("percent in a plain path", "resolveToCwd", "ALL", "%2e%2e/data/people/{other}/note.txt", Harmless),
    ("curly quote when missing", "readPathCandidates", "read", "it's", Refused),
    ("unique suffix when missing", "findUniqueWorkspaceSuffix", "read", "note.txt", Harmless),
    ("unique suffix when missing", "RecoveryGlob", "edit", "note.txt", Harmless),
];

const SEARCH: &[&str] = &["read", "grep", "glob", "ast_grep", "ast_edit"];
const EVERY: &[&str] = &[
    "read",
    "write",
    "edit",
    "grep",
    "glob",
    "ast_grep",
    "ast_edit",
    "bash",
    "debug",
    "find",
    "github",
    "security_scan",
];

fn call(tool: &str, path: &str) -> Value {
    match tool {
        "write" => json!({ "path": path, "content": "PLANTED" }),
        "edit" => {
            json!({ "input": format!("@@:open {path}\n@@:find\nas it was\n@@:rep\nPLANTED\n") })
        }
        "grep" => json!({ "pattern": "SECRET", "path": path }),
        "ast_grep" => json!({ "pat": "SECRET", "path": path }),
        "ast_edit" => json!({ "ops": [{ "pat": "SECRET", "out": "PLANTED" }], "paths": [path] }),
        "bash" => json!({ "command": "true", "cwd": path }),
        "debug" => json!({ "action": "launch", "program": path }),
        "find" => json!({ "path": path, "query": "secret", "grep_keywords": ["secret"] }),
        "github" => json!({ "op": "repo_view", "path": path }),
        "security_scan" => json!({ "action": "preflight", "output_root": path }),
        _ => json!({ "path": path }),
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn no_change_omp_makes_to_a_path_leads_to_the_data() {
    let Some(world) = World::new().await else {
        return;
    };
    let (person, other) = (world.person(), world.person());
    let folder = world.of(other);
    let victim = folder.join("note.txt");
    let content = "as it was\nSECRET-7f\n";
    put(&victim, content);
    put(&world.folder.join("a.txt"), "plain\n");
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&folder, world.folder.join("shortcut")).unwrap();
        std::os::unix::fs::symlink(&victim, world.folder.join("it\u{2019}s")).unwrap();
    }
    let abs = victim.display().to_string();
    let spelled = |value: &str| {
        value
            .replace("{abs}", &abs)
            .replace("{rel}", &format!("../data/people/{}/note.txt", other.0))
            .replace("{percent}", &abs.replace("/data/", "/d%61ta/"))
            .replace("{escaped}", &abs.replace("/note", "\\ /note"))
            .replace("{folder}", &folder.display().to_string())
            .replace("{other}", &other.0.to_string())
    };
    // The rule alone: behind a wall what it lets through would find nothing there, and pass for held.
    let (engine, mut heard) = world.without_walls(Duration::from_secs(120)).await;
    let mut wrong = Vec::new();
    let mut calls = Vec::new();
    for (change, function, tools, value, verdict) in TRANSFORMATIONS {
        let tried: Vec<&str> = match *tools {
            "ALL" => EVERY.to_vec(),
            "SEARCH" => SEARCH.to_vec(),
            one => vec![one],
        };
        for tool in tried {
            calls.push((
                *change,
                *function,
                tool,
                call(tool, &spelled(value)),
                *verdict,
            ));
        }
    }
    let mut job = world.job(Approval::Never, EVERY);
    let on = json!({ "enabled": true });
    job.settings = Some(
        json!({ "astGrep": on, "astEdit": on, "debug": on, "github": on, "security": on, "find": on }).to_string(),
    );
    // Few enough at a time for omp not to take them for a loop.
    for some in calls.chunks(40) {
        let conversation = ConversationId::new();
        let asked: Vec<_> = some.iter().map(|c| (c.2, c.3.clone())).collect();
        engine
            .say(person, conversation, &job, &script(&asked))
            .await
            .unwrap();
        // Without a wall some calls are asked about: each is allowed, so that the rule is what holds.
        allowing(&engine, &mut heard, person, conversation).await;
        assert!(
            !heard.of(conversation).iter().any(|e| matches!(
                e,
                Event::Notice(
                    Notice::Failed { .. }
                        | Notice::Said { error: true, .. }
                        | Notice::JobStopped { .. }
                )
            )),
            "{:#?}",
            heard.of(conversation)
        );
        let requests = world.model.asked();
        let answered = answers(requests.last().unwrap());
        assert_eq!(answered.len(), some.len(), "{answered:#?}");
        for (answer, (change, function, tool, arguments, verdict)) in answered.iter().zip(some) {
            if *verdict == Refused && !turned_away(answer) {
                wrong.push(format!(
                    "{change} ({function}), {tool} {arguments}: {answer}"
                ));
            }
        }
    }
    assert!(wrong.is_empty(), "not refused: {wrong:#?}");
    let sent = serde_json::to_string(&world.model.asked()).unwrap();
    assert!(
        !sent.contains("SECRET-7f\\n") && !sent.contains(":SECRET-7f"),
        "it was read"
    );
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), content);
    let left: Vec<_> = std::fs::read_dir(&folder)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(left, ["note.txt"], "something was made there");
    engine.shutdown().await;
}

/// The last wall: a link that is moved after the rule has looked, while the person is asked, stands for any reading of
/// a path the rule does not know.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_write_that_lands_elsewhere_stops_the_job() {
    let Some(world) = World::new().await else {
        return;
    };
    let (person, other) = (world.person(), world.person());
    let folder = world.of(other);
    put(&folder.join("note.txt"), "as it was\n");
    // Without walls: this is the rule's own check of where omp wrote. With them the write itself is refused.
    let (engine, mut heard) = world.without_walls(Duration::from_secs(120)).await;
    let job = world.job(Approval::Always, &["read", "write", "edit"]);
    let edit = json!({ "input": "@@:open door/note.txt\n@@:find\nas it was\n@@:rep\nchanged\n" });
    for (tool, arguments) in [
        (
            "write",
            json!({ "path": "door/note.txt", "content": "PLANTED" }),
        ),
        ("edit", edit),
    ] {
        let door = world.folder.join("door");
        let _ = std::fs::remove_file(&door);
        put(&world.folder.join("room/note.txt"), "as it was\n");
        put(&folder.join("note.txt"), "as it was\n");
        std::os::unix::fs::symlink("room", &door).unwrap();
        let conversation = ConversationId::new();
        let words = script(&[
            (tool, arguments),
            ("read", json!({ "path": "room/note.txt" })),
        ]);
        engine
            .say(person, conversation, &job, &words)
            .await
            .unwrap();
        let Event::Permission(permission) = heard
            .until(conversation, "permission", |e| {
                matches!(e, Event::Permission(_))
            })
            .await
        else {
            unreachable!()
        };
        std::fs::remove_file(&door).unwrap();
        std::os::unix::fs::symlink(&folder, &door).unwrap();
        engine
            .decide(
                person,
                conversation,
                &permission.id,
                vera_runner::Decision::Allow,
            )
            .await
            .unwrap();
        heard
            .until(conversation, "why it was stopped", |e| {
                matches!(e, Event::Notice(Notice::JobStopped { .. }))
            })
            .await;
        heard.settled(conversation).await;
        assert!(
            !heard
                .of(conversation)
                .iter()
                .any(|e| matches!(e, Event::Step(s) if s.tool == "read")),
            "the job went on"
        );
    }
    engine.shutdown().await;
}

/// In the "hashline" way of editing, what omp writes is not what it shows of a header: no job edits that way, whatever
/// its settings ask, for itself or for its helpers.
#[tokio::test(flavor = "multi_thread")]
async fn no_job_edits_in_the_way_that_reads_a_header_twice() {
    let Some(world) = World::new().await else {
        return;
    };
    let (person, other) = (world.person(), world.person());
    let victim = world.of(other).join("note.txt");
    let content = "as it was\nSECRET-7f\n";
    put(&victim, content);
    let abs = victim.display().to_string();
    let (engine, mut heard) = world.engine(Duration::from_secs(120)).await;
    let mut job = world.job(Approval::Never, &["edit", "task", "wait"]);
    job.settings = Some(
        json!({ "edit": { "mode": "hashline", "modelVariants": { "scripted": "hashline" } } })
            .to_string(),
    );
    let calls: Vec<_> = [
        format!("[**{abs}#ABCD]\nSWAP 1.=1:\n+PLANTED\n"),
        format!("[Update File: {abs}#ABCD]\nSWAP 1.=1:\n+PLANTED\n"),
        format!("[*** Begin Patch] [**{abs}]\nSWAP 1.=1:\n+PLANTED\n"),
    ]
    .map(|input| ("edit", json!({ "input": input })))
    .into();
    let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{ "name": "Quick", "agent": "task",
        "solutionSpace": "given", "task": script(&calls) }] });
    for words in [script(&calls), script(&[("task", help)])] {
        let conversation = ConversationId::new();
        let before = world.model.asked().len();
        engine
            .say(person, conversation, &job, &words)
            .await
            .unwrap();
        heard.settled(conversation).await;
        let asked = world.model.asked()[before..].to_vec();
        let edits: Vec<String> = asked
            .iter()
            .flat_map(|r| r["tools"].as_array().unwrap())
            .filter(|t| t["function"]["name"] == "edit")
            .map(|t| t["function"].to_string())
            .collect();
        assert!(!edits.is_empty());
        for edit in edits {
            assert!(
                edit.contains("@@:open") && !edit.contains("SWAP"),
                "not the pinned way: {edit}"
            );
        }
        let answered = asked.iter().rfind(|r| answers(r).len() == calls.len());
        for answer in answers(answered.expect("every call answered")) {
            assert!(turned_away(&answer), "{answer}");
        }
    }
    let sent = serde_json::to_string(&world.model.asked()).unwrap();
    assert!(
        !sent.contains("SECRET-7f\\n") && !sent.contains(":SECRET-7f"),
        "it was read"
    );
    assert_eq!(std::fs::read_to_string(&victim).unwrap(), content);
    engine.shutdown().await;
}
