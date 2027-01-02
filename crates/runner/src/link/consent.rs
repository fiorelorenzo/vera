//! What a person is shown of something they are to allow. Every permission is built here and nowhere else, from the
//! whole of what would happen: what is shown is compared with it, so that anything left out sets the mark that holds
//! a yes back.

use super::conversation::{sha256, shortened, visible};
use crate::wall::NETWORK;
use vera_protocol::runner::Report;
use vera_protocol::{Ask, Grounds, Lasts, Notice, Progress, Same, What};

/// A text as it may be put on a screen: nothing in it hides, moves the cursor or changes the order it is read in.
pub fn plain(text: &str) -> String {
    visible(text)
}

/// The longest call, input and list of places a permission shows, in bytes.
const LONGEST: usize = 16 * 1024;

/// A thing as the person is shown it, beside the whole of it: as it is, with nothing in it that hides.
struct Shown<T> {
    shown: T,
    whole: T,
}

impl<T: PartialEq> Shown<T> {
    fn complete(&self) -> bool {
        self.shown == self.whole
    }
}

impl Shown<String> {
    fn text(raw: &str) -> Self {
        let whole = visible(raw);
        let shown = shortened(&whole, LONGEST).0;
        Self { shown, whole }
    }
}

impl Shown<Vec<String>> {
    /// Each entry whole when all of them fit together. Otherwise the first ones, as far as there is room.
    fn list(raw: &[String]) -> Self {
        let whole: Vec<String> = raw.iter().map(|one| visible(one)).collect();
        if whole.iter().map(String::len).sum::<usize>() <= LONGEST {
            let shown = whole.clone();
            return Self { shown, whole };
        }
        let mut room = LONGEST;
        let mut shown = Vec::new();
        for one in &whole {
            // Less than this holds no start and end of anything.
            if room < 64 {
                break;
            }
            let short = shortened(one, room).0;
            room = room.saturating_sub(short.len());
            shown.push(short);
        }
        Self { shown, whole }
    }
}

/// A yes or a no to a call of a tool. What is allowed is its `input`, which the step holds whole and can be opened:
/// omp's `title` may leave out anything. A call that was never seen has none, and can only be refused. `same` is what a
/// yes could be repeated for: of a call that is not shown whole, nothing is.
pub fn call(
    step: Option<String>,
    title: &str,
    input: Option<&str>,
    why: Option<Grounds>,
    same: Option<Same>,
) -> Ask {
    let input = input.map(Shown::text);
    let cut = match &input {
        Some(input) if input.complete() => None,
        Some(input) => Some(sha256(&input.whole)),
        None => Some(String::new()),
    };
    Ask::Permission {
        step,
        call: Shown::text(title).shown,
        input: input.map(|input| input.shown).unwrap_or_default(),
        reaches: Vec::new(),
        lasts: None,
        same: same.filter(|_| cut.is_none()).map(Box::new),
        cut,
        why,
    }
}

/// A yes or a no, for one call, to a tool reaching outside its job. Nothing else holds these places: when they are not
/// all shown, as they are, the call can only be refused.
pub fn outside(tool: &str, reaches: &[String], shared: bool) -> Ask {
    let lasts = (tool == NETWORK).then_some(if shared { Lasts::Turn } else { Lasts::Running });
    let tool = Shown::text(tool);
    let reaches = Shown::list(reaches);
    let cut = (!tool.complete() || !reaches.complete()).then(String::new);
    Ask::Permission {
        step: None,
        call: tool.shown,
        input: String::new(),
        reaches: reaches.shown,
        lasts,
        cut,
        why: None,
        same: None,
    }
}

fn tidy(text: &mut String) {
    *text = visible(text);
}

fn tidy_some(text: &mut Option<String>) {
    if let Some(text) = text {
        tidy(text);
    }
}

/// What a person reads of what a tool, a model or a file name said, written so that it reads as it is: the one place
/// everything a runner reports goes through. The ids stay as they are, since an order names them back, and so does the
/// text of an answer and the output of a step, which are shown as long texts of their own.
pub(super) fn readable(report: &mut Report) {
    match report {
        Report::Add { what } => readable_event(what),
        Report::Asked { ask, .. } => readable_ask(ask),
        Report::Cut { .. }
        | Report::Withdrawn { .. }
        | Report::Held { .. }
        | Report::Done { .. }
        // Its words were made readable as they were taken, and its paths name files back.
        | Report::Review { .. }
        | Report::Broke => {}
    }
}

fn readable_event(what: &mut What) {
    match what {
        What::Step {
            tool,
            intent,
            input,
            ..
        } => {
            tidy(tool);
            tidy_some(intent);
            tidy(input);
        }
        What::Helper { kind, about, .. } => {
            tidy(kind);
            tidy_some(about);
        }
        What::Behind { running } => {
            for one in running {
                tidy(&mut one.kind);
                tidy(&mut one.label);
            }
        }
        What::RunsLater { files } => {
            for file in files {
                tidy(&mut file.path);
            }
        }
        What::Turn { error, .. } => tidy_some(error),
        What::Notice { notice } => readable_notice(notice),
        What::Asked { ask, .. } => readable_ask(ask),
        _ => {}
    }
}

fn readable_notice(notice: &mut Notice) {
    match notice {
        Notice::NotResumed { why }
        | Notice::NotDelivered { why, .. }
        | Notice::Failed { why }
        | Notice::Retrying { why } => tidy(why),
        Notice::FellBack { from, to, .. } => {
            tidy(from);
            tidy(to);
        }
        Notice::Back { to } => tidy(to),
        Notice::Said { text, .. } => tidy(text),
        Notice::ToolsMissing { tools } => tools.iter_mut().for_each(tidy),
        Notice::JobStopped { tool, wrote } => {
            tidy(tool);
            tidy(wrote);
        }
        Notice::Committed { branch, commit } => {
            tidy(branch);
            tidy(commit);
        }
        Notice::Unchecked { places } => {
            for place in places {
                tidy(&mut place.path);
            }
        }
        _ => {}
    }
}

/// The input of a permission is already written so, before it is hashed.
fn readable_ask(ask: &mut Ask) {
    match ask {
        Ask::Permission { call, reaches, .. } => {
            tidy(call);
            reaches.iter_mut().for_each(tidy);
        }
        Ask::Folder { name, path, .. } => {
            tidy(name);
            tidy_some(path);
        }
        Ask::Question { questions } => {
            for query in questions {
                tidy(&mut query.text);
                tidy_some(&mut query.header);
                for option in &mut query.options {
                    tidy(&mut option.label);
                    tidy_some(&mut option.description);
                }
            }
        }
        Ask::Unknown => {}
    }
}

/// The same for what is said of the work while it runs.
pub(super) fn readable_progress(progress: &mut Progress) {
    if let Some(doing) = &mut progress.doing {
        tidy(&mut doing.tool);
        tidy_some(&mut doing.intent);
    }
    for helper in &mut progress.helpers {
        tidy_some(&mut helper.doing);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::link::conversation::query;
    use serde_json::json;

    /// A text of some length, short or very long, with characters that take more than a byte or hide.
    fn text(next: &mut impl FnMut(u64) -> u64) -> String {
        let length = match next(4) {
            0 => next(8),
            1 => next(200),
            2 => next(3000),
            _ => 16_000 + next(800),
        };
        let odd = ['a', 'è', '漢', '\u{202e}', '\u{200b}', '\0', '/'];
        let odd = odd[next(7) as usize];
        (0..length)
            .map(|at| if at % 97 == 0 { odd } else { 'x' })
            .collect()
    }

    #[test]
    fn a_yes_that_can_be_given_never_covers_what_was_not_shown() {
        let seed = uuid::Uuid::new_v4().as_u64_pair().1;
        let mut state = seed;
        // splitmix64
        let mut next = move |below: u64| {
            state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut mixed = state;
            mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            (mixed ^ (mixed >> 31)) % below
        };
        // A long first place that leaves no room to show the one after it.
        let mut lists = vec![vec!["x".repeat(LONGEST - 20), "~/.ssh/id_ed25519".into()]];
        for _ in 0..400 {
            lists.push((0..next(12)).map(|_| text(&mut next)).collect());
        }
        let hidden = |shown: &str| shown.contains(['\u{202e}', '\u{200b}', '\0']);
        for list in &lists {
            let Ask::Permission { reaches, cut, .. } = outside("read", list, false) else {
                unreachable!()
            };
            assert!(!reaches.iter().any(|one| hidden(one)), "seed {seed}");
            if cut.is_none() {
                let all: Vec<String> = list.iter().map(|one| visible(one)).collect();
                assert!(
                    reaches == all,
                    "seed {seed}: a yes covers a place not shown"
                );
            }
            for one in list {
                let Ask::Permission { input, cut, .. } = call(None, "t", Some(one), None, None)
                else {
                    unreachable!()
                };
                assert!(!hidden(&input), "seed {seed}");
                assert!(cut.is_some() || input == visible(one), "seed {seed}");
                assert_eq!(cut.is_some(), visible(one).len() > LONGEST, "seed {seed}");
            }
        }
    }

    #[test]
    fn what_a_tool_or_a_model_wrote_cannot_hide_itself() {
        let mut report = Report::Add {
            what: What::Step {
                step: "s1".into(),
                tool: "bash".into(),
                intent: Some("Togli \u{202e}txt.exe".into()),
                input: "{}".into(),
                more: false,
            },
        };
        readable(&mut report);
        let Report::Add {
            what: What::Step { intent, step, .. },
        } = report
        else {
            unreachable!()
        };
        assert_eq!(intent.as_deref(), Some("Togli \\u202etxt.exe"));
        assert_eq!(step, "s1");
    }

    /// Every shape of request the runner can send, each built by what builds it for real: the interface is tried
    /// against this list and draws it in its gallery. `can` says whether a person who reads it all may say yes.
    fn shapes() -> Vec<serde_json::Value> {
        let mut all = Vec::new();
        let mut add = |name: &str, tool: &str, mut ask: Ask, whole: Option<String>| {
            readable_ask(&mut ask);
            let can = match &ask {
                Ask::Permission { cut: Some(cut), .. } if cut.is_empty() => "never",
                _ => "yes",
            };
            all.push(json!({ "name": name, "tool": tool, "can": can, "ask": ask, "whole": whole }));
        };
        let long = "echo una riga lunga della chiamata && ".repeat(600);
        let calls = [
            (
                "command",
                "bash",
                json!({ "command": "pnpm publish", "i": "Pubblica il pacchetto" }),
            ),
            (
                "command with a folder and a time limit",
                "bash",
                json!({ "command": "make", "cwd": "consegne", "timeout": 60 }),
            ),
            (
                "write",
                "write",
                json!({ "path": "consegne.txt", "content": "Consegna: 19 marzo\n" }),
            ),
            (
                "edit by hunks",
                "edit",
                json!({ "input": "@@:open README.md\n@@:find\n# Catalogo\n@@:rep\n# Catalogo di primavera\n" }),
            ),
            (
                "edit by hunks with words after a header",
                "edit",
                json!({ "input": "@@:open README.md\n@@:find ANCHE_QUESTO\nuno\n@@:rep E_QUESTO\ndue\n" }),
            ),
            (
                "edit of old and new text",
                "edit",
                json!({ "path": "README.md", "old_string": "uno", "new_string": "due" }),
            ),
            (
                "edit with a list",
                "edit",
                json!({ "path": "README.md", "edits": [{ "old_text": "uno", "new_text": "due" }] }),
            ),
            (
                "edit as a patch",
                "edit",
                json!({ "input": "*** Begin Patch\n*** Update File: a.txt\n@@\n-uno\n+due\n*** End Patch" }),
            ),
            (
                "rewrite of code",
                "ast_edit",
                json!({ "ops": [{ "pat": "uno($A)", "out": "due($A)" }], "paths": ["src"] }),
            ),
            ("read", "read", json!({ "path": "listino.md" })),
            (
                "search",
                "grep",
                json!({ "pattern": "prezzo", "path": "." }),
            ),
            (
                "web",
                "read",
                json!({ "url": "https://example.com/listino" }),
            ),
            (
                "code",
                "eval",
                json!({ "language": "py", "code": "print(1)" }),
            ),
            (
                "helper",
                "task",
                json!({
                    "context": "Usa solo le foto del 2026.",
                    "tasks": [
                        { "name": "Foto", "agent": "task", "solutionSpace": "given", "task": "Cerca le foto" },
                        { "task": "README da riscrivere", "note": "Senza toccare il listino" }
                    ]
                }),
            ),
            (
                "a tool of another kind",
                "mcp__posta_invia",
                json!({ "why": "x", "call": "y", "exact": true, "hide": null }),
            ),
            ("an input with nothing", "bash", json!({})),
        ];
        for (name, tool, input) in calls {
            add(
                name,
                tool,
                call(
                    Some("s1".into()),
                    tool,
                    Some(&input.to_string()),
                    None,
                    None,
                ),
                None,
            );
        }
        add(
            "an input that is not JSON",
            "x",
            call(Some("s1".into()), "x", Some("non è JSON {"), None, None),
            None,
        );
        add(
            "an empty input",
            "x",
            call(Some("s1".into()), "x", Some(""), None, None),
            None,
        );
        let cut = json!({ "command": long }).to_string();
        add(
            "a call that is cut",
            "bash",
            call(Some("s1".into()), "bash", Some(&cut), None, None),
            Some(visible(&cut)),
        );
        add(
            "a call that was never seen",
            "bash",
            call(None, "bash", None, None, None),
            None,
        );
        let one = vec!["/home/luca/clienti.csv".to_owned()];
        let many: Vec<String> = (0..30)
            .map(|at| format!("/home/luca/archivio/cartella-{at}/nota.txt"))
            .collect();
        let near = ["192.168.1.20:8080".to_owned()];
        add(
            "a connection near",
            "network",
            outside("network", &near, false),
            None,
        );
        add(
            "a connection near, others write",
            "network",
            outside("network", &near, true),
            None,
        );
        add(
            "outside, one place",
            "read",
            outside("read", &one, false),
            None,
        );
        add(
            "outside, many places",
            "write",
            outside("write", &many, false),
            None,
        );
        add(
            "outside, places too long to show",
            "read",
            outside("read", std::slice::from_ref(&long), false),
            None,
        );
        let choice = |label: &str| vera_omp::Choice {
            label: label.into(),
            description: Some("Perché sì".into()),
        };
        let asked = |id: &str, options: &[&str], multi, recommended| vera_omp::Asked {
            id: id.into(),
            text: format!("Domanda {id}?"),
            header: None,
            options: options.iter().map(|one| choice(one)).collect(),
            multi,
            recommended,
        };
        let questions = [
            (
                "one choice, one advised",
                vec![asked("q1", &["Marzo", "Aprile"], false, Some(0))],
            ),
            (
                "one choice, none advised",
                vec![asked("q1", &["Marzo", "Aprile"], false, None)],
            ),
            (
                "several choices",
                vec![asked("q1", &["Foto", "Testi"], true, None)],
            ),
            ("no options", vec![asked("q1", &[], false, None)]),
            (
                "the same option twice",
                vec![asked("q1", &["Marzo", "Marzo"], false, None)],
            ),
            (
                "several questions",
                vec![
                    asked("q1", &["Marzo"], false, None),
                    asked("q2", &[], false, None),
                    asked("q3", &["Foto"], true, None),
                ],
            ),
        ];
        for (name, list) in questions {
            let questions = list.into_iter().map(query).collect();
            add(name, "ask", Ask::Question { questions }, None);
        }
        all
    }

    #[test]
    fn the_list_the_interface_is_tried_against_is_what_the_runner_sends() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/conversation/src/shapes.json"
        );
        let now = serde_json::Value::Array(shapes());
        if std::env::var_os("VERA_WRITE_SHAPES").is_some() {
            std::fs::write(path, serde_json::to_string_pretty(&now).unwrap() + "\n").unwrap();
        }
        let written: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert!(written == now, "write it again with VERA_WRITE_SHAPES=1");
    }
}
