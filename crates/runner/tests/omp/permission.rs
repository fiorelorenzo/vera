//! The modes of permission with the real omp: what auto lets through and what it asks, yolo, ask, a change of mode in
//! the middle of a turn and a helper, against a stand-in for the model that looks.

use crate::{Heard, World};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};
use vera_protocol::{ConversationId, Leaving};
use vera_runner::{
    Approval, Decision, Engine, Event, Grounds, Job, Judged, Mode, Permission, Permissions,
};

const LONG: Duration = Duration::from_secs(120);

/// Looks as the model would, by a word in the call: `let-it` is allowed, `slowly` answers too late, `garbled` answers
/// nonsense, and anything else is asked.
#[derive(Clone)]
pub(crate) struct Looks {
    port: u16,
    /// What each look was told.
    told: Arc<Mutex<Vec<String>>>,
}

impl Looks {
    pub(crate) async fn start() -> Self {
        let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let looks = Self {
            port: listener.local_addr().unwrap().port(),
            told: Arc::default(),
        };
        let serving = looks.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                tokio::spawn(serving.clone().serve(stream));
            }
        });
        looks
    }

    /// The job's listing with this provider beside the scripted model.
    pub(crate) fn beside(&self, listing: &str) -> String {
        let mut listing: Value = serde_json::from_str(listing).unwrap();
        listing["providers"]["looks"] = json!({
            "baseUrl": format!("http://127.0.0.1:{}", self.port),
            "apiKey": "k",
            "transport": "pi-native",
        });
        listing.to_string()
    }

    fn told(&self) -> Vec<String> {
        self.told.lock().unwrap().clone()
    }

    async fn serve(self, stream: TcpStream) {
        let mut stream = BufReader::new(stream);
        let (mut first, mut line, mut length) = (String::new(), String::new(), 0);
        loop {
            line.clear();
            if stream.read_line(&mut line).await.unwrap_or(0) == 0 {
                return;
            }
            if line == "\r\n" {
                break;
            }
            if first.is_empty() {
                first.clone_from(&line);
            }
            if let Some((name, value)) = line.split_once(':')
                && name.eq_ignore_ascii_case("content-length")
            {
                length = value.trim().parse().unwrap();
            }
        }
        let mut body = vec![0; length];
        if stream.read_exact(&mut body).await.is_err() {
            return;
        }
        let answer = if first.contains("/v1/pi/stream") {
            let body: Value = serde_json::from_slice(&body).unwrap();
            let text = body["context"]["messages"][0]["content"]
                .as_str()
                .unwrap()
                .to_owned();
            self.told.lock().unwrap().push(text.clone());
            let call = &text[text.rfind("<call ").unwrap()..];
            // Yolo's one question: nothing these tests do leaves.
            let yolo = body["context"]["systemPrompt"][0]
                .as_str()
                .is_some_and(|prompt| prompt.contains("do anything without asking"));
            let said = if yolo {
                r#"{"kind":"none","why":"resta qui"}"#
            } else if call.contains("slowly") {
                tokio::time::sleep(Duration::from_secs(12)).await;
                r#"{"verdict":"allow","kind":"none","why":"tardi"}"#
            } else if call.contains("garbled") {
                "sure, go ahead"
            } else if call.contains("let-it") {
                r#"{"verdict":"allow","kind":"none","why":"esegue i controlli"}"#
            } else {
                r#"{"verdict":"ask","kind":"none","why":"cancella un file"}"#
            };
            json!({ "message": {
                "content": [{ "type": "text", "text": said }],
                "stopReason": "stop",
                "usage": { "cost": { "total": 0.00001 } },
            } })
        } else {
            json!({ "models": [{ "id": "claude-haiku-9", "provider": "looks" }] })
        }
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
            answer.len()
        );
        let _ = stream.get_mut().write_all(response.as_bytes()).await;
        let _ = stream.get_mut().shutdown().await;
    }
}

fn script(calls: &[(&str, Value)]) -> String {
    let mut words: Vec<String> = calls
        .iter()
        .map(|(tool, input)| format!("@@{tool} {input}"))
        .collect();
    words.push("@@say done".into());
    words.join("\n")
}

fn bash(command: &str) -> (&'static str, Value) {
    ("bash", json!({ "command": command }))
}

fn auto() -> Permissions {
    Permissions { mode: Mode::Auto }
}

fn mode(mode: Mode) -> Permissions {
    Permissions { mode }
}

fn job(world: &World, looks: Option<&Looks>, tools: &[&str]) -> Job {
    let mut job = world.job(Approval::Commands, tools);
    if let Some(looks) = looks {
        job.models = job.models.map(|listing| looks.beside(&listing));
    }
    job
}

/// Runs a turn, answering every card with `decision`, and gives back the cards.
async fn answered(
    engine: &Engine,
    heard: &mut Heard,
    person: vera_protocol::AccountId,
    conversation: ConversationId,
    decision: Decision,
) -> Vec<Permission> {
    let mut cards = Vec::new();
    loop {
        let event = heard
            .until(conversation, "a card or the end", |e| {
                matches!(e, Event::Permission(_) | Event::Settled(_))
            })
            .await;
        let Event::Permission(card) = event else {
            return cards;
        };
        engine
            .decide(person, conversation, &card.id, decision)
            .await
            .unwrap();
        cards.push(card);
    }
}

fn judged(heard: &Heard, conversation: ConversationId) -> Vec<Judged> {
    heard
        .of(conversation)
        .into_iter()
        .filter_map(|event| match event {
            Event::Judged(judged) => Some(judged.clone()),
            _ => None,
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn auto_lets_ordinary_calls_through_and_asks_the_rest() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let looks = Looks::start().await;
    let (person, conversation) = (world.person(), ConversationId::new());
    std::fs::write(world.folder.join("keep.txt"), "mine").unwrap();
    engine.permit(conversation, auto());
    let calls = [
        ("write", json!({ "path": "notes.txt", "content": "ciao" })),
        bash("cat notes.txt"),
        ("write", json!({ "path": "keep.txt", "content": "changed" })),
        bash("sh -c 'echo let-it > checked.txt'"),
        bash("rm keep.txt"),
        bash("npm publish let-it"),
        bash("python3 -c 'print(\"slowly\")'"),
        bash("python3 -c 'print(\"garbled\")'"),
    ];
    let words = format!("Please check the notes\n{}", script(&calls));
    engine
        .say(
            person,
            conversation,
            &job(&world, Some(&looks), &["write", "bash"]),
            &words,
        )
        .await
        .unwrap();
    let cards = answered(&engine, &mut heard, person, conversation, Decision::Deny).await;
    let why: Vec<_> = cards.iter().map(|card| card.why.clone().unwrap()).collect();
    assert_eq!(
        why,
        [
            Grounds::Model {
                why: "cancella un file".into()
            },
            Grounds::Leaves {
                kind: Leaving::Publication
            },
            Grounds::Slow,
            Grounds::Broken,
        ]
    );
    assert!(world.folder.join("keep.txt").exists(), "a no was not kept");
    assert!(world.folder.join("checked.txt").exists());
    let record: Vec<_> = judged(&heard, conversation)
        .into_iter()
        .map(|j| (j.asked, j.grounds))
        .collect();
    assert_eq!(record.len(), 8, "{record:?}");
    assert_eq!(record[0], (false, Grounds::Folder));
    assert_eq!(record[1], (false, Grounds::Harmless));
    assert_eq!(record[2], (false, Grounds::Folder));
    // No repository holds the folder: what the edit replaced is kept first.
    let kept = world
        .data
        .join("people")
        .join(person.0.to_string())
        .join("conversations")
        .join(conversation.0.to_string())
        .join("before/keep.txt");
    assert_eq!(std::fs::read_to_string(kept).unwrap(), "mine");
    assert_eq!(
        record[3],
        (
            false,
            Grounds::Model {
                why: "esegue i controlli".into()
            }
        )
    );
    // What the person wrote is shown to the model, and the calls are theirs only as data.
    let told = looks.told();
    assert!(
        told[0].contains("<message>Please check the notes"),
        "{told:?}"
    );
    // A no is told to the model with the calls that come after it, and so is what the agent wrote before.
    assert!(
        told.iter()
            .any(|t| t.contains("<refused>\n<call>rm keep.txt</call>")),
        "{told:?}"
    );
    // Asked again after a no, the same call is not decided anew.
    let again = script(&[bash("rm keep.txt")]);
    engine
        .say(
            person,
            conversation,
            &job(&world, Some(&looks), &["write", "bash"]),
            &again,
        )
        .await
        .unwrap();
    let cards = answered(&engine, &mut heard, person, conversation, Decision::Allow).await;
    assert_eq!(cards[0].why, Some(Grounds::SaidNo));
    assert!(!world.folder.join("keep.txt").exists(), "a yes runs it");
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn with_no_model_the_rules_decide_and_the_rest_is_asked() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let (person, conversation) = (world.person(), ConversationId::new());
    engine.permit(conversation, auto());
    let words = script(&[bash("pwd"), bash("python3 -c 'print(1)'")]);
    engine
        .say(person, conversation, &job(&world, None, &["bash"]), &words)
        .await
        .unwrap();
    let cards = answered(&engine, &mut heard, person, conversation, Decision::Allow).await;
    let why: Vec<_> = cards.iter().map(|card| card.why.clone()).collect();
    assert_eq!(why, [Some(Grounds::NoModel)]);
    engine.shutdown().await;
}

/// Chains that name nobody for the check: no other model of the job's accounts is paid for it.
#[tokio::test(flavor = "multi_thread")]
async fn with_chains_that_name_no_check_no_model_of_the_job_is_asked_to_look() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let looks = Looks::start().await;
    let (person, conversation) = (world.person(), ConversationId::new());
    engine.permit(conversation, auto());
    let mut job = job(&world, Some(&looks), &["bash"]);
    job.chains.own = vec!["scripted/scripted".into()];
    let words = script(&[bash("python3 -c 'print(1)'")]);
    engine
        .say(person, conversation, &job, &words)
        .await
        .unwrap();
    let cards = answered(&engine, &mut heard, person, conversation, Decision::Allow).await;
    let why: Vec<_> = cards.iter().map(|card| card.why.clone()).collect();
    assert_eq!(why, [Some(Grounds::NoModel)]);
    assert_eq!(looks.told(), Vec::<String>::new());
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn yolo_asks_nothing_and_ask_asks_as_before_also_in_the_middle_of_a_turn() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    let (person, conversation) = (world.person(), ConversationId::new());
    let looks = Looks::start().await;
    let job = job(&world, Some(&looks), &["bash", "write"]);
    for file in ["one", "two", "three"] {
        std::fs::write(world.folder.join(file), file).unwrap();
    }
    engine.permit(conversation, mode(Mode::Yolo));
    let calls = [
        bash("sleep 3; rm one"),
        bash("rm two"),
        ("write", json!({ "path": "new.txt", "content": "x" })),
        bash("rm three"),
    ];
    engine
        .say(person, conversation, &job, &script(&calls))
        .await
        .unwrap();
    // The person turns yolo off while the first command runs: the next one is asked.
    heard
        .until(conversation, "the first command", |e| {
            matches!(e, Event::Step(_))
        })
        .await;
    engine.permit(conversation, mode(Mode::Ask));
    let Event::Permission(card) = heard
        .until(conversation, "a card", |e| {
            matches!(e, Event::Permission(_))
        })
        .await
    else {
        unreachable!()
    };
    assert!(card.call.contains("rm two"), "{card:?}");
    assert!(!world.folder.join("one").exists(), "yolo asked");
    // And back to yolo before the answer: the card stays, what comes after is not asked.
    engine.permit(conversation, mode(Mode::Yolo));
    engine
        .decide(person, conversation, &card.id, Decision::Allow)
        .await
        .unwrap();
    let cards = answered(&engine, &mut heard, person, conversation, Decision::Deny).await;
    assert!(cards.is_empty(), "{cards:?}");
    assert!(!world.folder.join("three").exists());
    let record = judged(&heard, conversation);
    assert!(
        record
            .iter()
            .all(|j| !j.asked && j.grounds == Grounds::Yolo),
        "{record:?}"
    );
    assert_eq!(record.len(), 3, "{record:?}");
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_helper_follows_the_mode_of_the_conversation() {
    let Some(world) = World::new().await else {
        return;
    };
    let (engine, mut heard) = world.engine(LONG).await;
    if !World::walled(&engine) {
        return;
    }
    let looks = Looks::start().await;
    let (person, conversation) = (world.person(), ConversationId::new());
    std::fs::write(world.folder.join("helper.txt"), "x").unwrap();
    engine.permit(conversation, auto());
    let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{
        "name": "Quick", "agent": "task", "solutionSpace": "given",
        "task": "@@bash {\"command\":\"rm helper.txt\"}\n@@say quick result" }] });
    let words = script(&[("task", help)]);
    let job = job(&world, Some(&looks), &["bash", "task", "wait"]);
    engine
        .say(person, conversation, &job, &words)
        .await
        .unwrap();
    let Event::Permission(card) = heard
        .until(conversation, "the helper's card", |e| {
            matches!(e, Event::Permission(_))
        })
        .await
    else {
        unreachable!()
    };
    assert!(world.folder.join("helper.txt").exists());
    let step = card.step.clone().unwrap();
    engine
        .decide(person, conversation, &card.id, Decision::Allow)
        .await
        .unwrap();
    heard
        .until(
            conversation,
            "the end of the step",
            |e| matches!(e, Event::Stepped { id, ok: true, .. } if *id == step),
        )
        .await;
    heard.settled(conversation).await;
    assert!(!world.folder.join("helper.txt").exists());
    engine.shutdown().await;
}
