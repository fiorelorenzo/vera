//! `vera-line`, the development device on the command line, as one more device of a person: it signs in as the app
//! does, works with the agent while their other device watches, and stops at once when that one signs it out.

use crate::{
    fresh::Fresh,
    kit::Server,
    model::Model,
    stage::{Computer, Folder, PATIENCE, Screen, omp, with_agent},
};
use serde_json::{Value, json};
use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, BufReader, Lines};
use tokio::process::{Child, ChildStdout, Command};
use vera_protocol::{AccountId, ConversationId};

/// One home of `vera-line`: what it keeps is all in it, and it opens no browser and no keychain.
struct Line(Folder);

impl Line {
    fn new() -> Self {
        Self(Folder::new("line"))
    }

    fn command(&self, args: &[&str]) -> Command {
        let program = Path::new(env!("CARGO_BIN_EXE_vera-server")).with_file_name("vera-line");
        assert!(program.exists(), "build it first: cargo build -p vera-line");
        let mut command = Command::new(program);
        command
            .arg("--json")
            .args(args)
            .env("VERA_LINE_HOME", &self.0.0)
            .env("VERA_BROWSER", "true")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .kill_on_drop(true);
        command
    }

    /// The code it exits with, and the lines it wrote.
    async fn run(&self, args: &[&str]) -> (i32, Vec<Value>) {
        let output = tokio::time::timeout(PATIENCE, self.command(args).output())
            .await
            .unwrap_or_else(|_| panic!("never over: {args:?}"))
            .unwrap();
        eprint!("{}", String::from_utf8_lossy(&output.stderr));
        let lines = String::from_utf8(output.stdout).unwrap();
        let lines = lines
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        (output.status.code().unwrap(), lines)
    }

    /// The same for a command that answers one line and ends well.
    async fn ok(&self, args: &[&str]) -> Value {
        let (code, mut lines) = self.run(args).await;
        assert_eq!(code, 0, "{args:?}: {lines:?}");
        lines.pop().unwrap()
    }

    /// `follow` left running, once it has told something.
    async fn following(&self, talk: &str) -> (Child, Lines<BufReader<ChildStdout>>) {
        let mut child = self.command(&["follow", talk]).spawn().unwrap();
        let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
        let first = tokio::time::timeout(PATIENCE, lines.next_line()).await;
        assert!(
            matches!(first, Ok(Ok(Some(_)))),
            "follow told nothing: {first:?}"
        );
        (child, lines)
    }
}

/// How a `follow` left running ends: its code and its last line.
async fn ended((mut child, mut lines): (Child, Lines<BufReader<ChildStdout>>)) -> (i32, Value) {
    let end = tokio::time::timeout(PATIENCE, async {
        let mut last = String::new();
        while let Some(line) = lines.next_line().await.unwrap() {
            last = line;
        }
        (child.wait().await.unwrap().code().unwrap(), last)
    })
    .await
    .expect("follow never ended");
    (end.0, serde_json::from_str(&end.1).unwrap())
}

/// The sign-in by hand: the address the command prints, a yes in the browser, the link brought back with `--link`.
/// A server on this machine also brings it back by itself, which is tried with the pages, in a browser.
async fn sign_in(t: &Fresh, line: &Line, server: &str, account: AccountId) {
    let address = format!("http://{server}");
    let mut waiting = line.command(&["sign-in", &address]).spawn().unwrap();
    let mut lines = BufReader::new(waiting.stdout.take().unwrap()).lines();
    let asked: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    let open = asked["open"].as_str().unwrap();
    assert!(
        open.starts_with(&format!("{address}/signin?challenge=")),
        "{open}"
    );
    let challenge = open.split_once("challenge=").unwrap().1;
    let challenge = challenge.split('&').next().unwrap();
    // What the page keeps for the app once its person is in.
    let state = json!({ "account": account, "challenge": challenge }).to_string();
    let code = t.db.keep("return", &state, None).await.unwrap();
    let link = format!("com.letsrebase.vera://signin?code={code}");
    let done = line.ok(&["sign-in", &address, "--link", &link]).await;
    assert_eq!(done["signed_in"], "luca@example.com");
    waiting.kill().await.unwrap();
}

/// The message of `text` among the lines.
fn said<'a>(lines: &'a [Value], text: &str) -> Option<&'a Value> {
    lines.iter().find(|line| line["message"]["text"] == text)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_on_the_command_line_works_with_an_agent_until_it_is_signed_out() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;

    let line = Line::new();
    assert_eq!(line.run(&["list"]).await.0, 5, "nobody is signed in");
    sign_in(&t, &line, &server.address, luca).await;

    let team = line.ok(&["agents"]).await;
    assert_eq!(team["agents"][0]["name"], "Elia");
    let new = line
        .ok(&["new", "elia", "Il catalogo", "--mode", "ask"])
        .await;
    assert_eq!(new["title"], "[dev] Il catalogo");
    let talk = new["conversation"].as_str().unwrap().to_owned();
    let id = ConversationId(talk.parse().unwrap());

    // It says, follows to a permission, answers, follows to the end and reads.
    let script = "@@bash {\"command\":\"echo dal-comando\",\"i\":\"Working\"}\n@@say fatto";
    line.ok(&["say", &talk, script]).await;
    let (code, lines) = line.run(&["follow", &talk]).await;
    let end = lines.last().unwrap();
    assert_eq!((code, &end["end"]), (3, &json!("waits")), "{lines:#?}");
    assert!(said(&lines, script).is_some(), "{lines:#?}");
    let request = end["waiting"][0]["request"].as_str().unwrap().to_owned();
    // The other device has the words and the permission at once.
    desk.until(id, "the permission", |s| {
        s.said(script) && !s.waiting().is_empty()
    })
    .await;
    let listed = line.ok(&["list"]).await;
    assert_eq!(listed["conversations"][0]["stands"], "asks");
    assert_eq!(
        listed["conversations"][0]["waiting"][0]["request"],
        request.as_str()
    );
    // Shown, and not answered until told how.
    let (code, lines) = line.run(&["answer", &talk, &request]).await;
    assert_eq!(code, 3);
    assert!(
        lines[0]["ask"]["input"]
            .as_str()
            .unwrap()
            .contains("echo dal-comando"),
        "{lines:#?}"
    );
    assert_eq!(desk.shown(id).waiting().len(), 1);
    line.ok(&["answer", &talk, &request, "allow"]).await;
    let (code, lines) = line.run(&["follow", &talk]).await;
    assert_eq!(code, 0, "{lines:#?}");
    assert_eq!(lines.last().unwrap()["end"], "done");
    assert_eq!(said(&lines, "fatto").unwrap()["from"], "Elia");
    let read = line.ok(&["read", &talk, "--whole"]).await;
    let items = read["items"].as_array().unwrap();
    assert!(said(items, script).is_some() && said(items, "fatto").is_some());
    let last = items
        .iter()
        .rev()
        .find_map(|i| i["work"]["n"].as_i64())
        .unwrap();
    let since = line
        .ok(&["read", &talk, "--since", &last.to_string()])
        .await;
    assert_eq!(since["items"], json!([]));

    // A call too long for its event is shown whole, and then a yes to it is taken.
    let long = format!("echo {}nel-mezzo{}", "a".repeat(9000), "b".repeat(9000));
    let script = format!(
        "@@bash {}\n@@say lungo",
        json!({ "command": long, "i": "Working" })
    );
    line.ok(&["say", &talk, &script]).await;
    let (code, lines) = line.run(&["follow", &talk]).await;
    assert_eq!(code, 3, "{lines:#?}");
    let request = lines.last().unwrap()["waiting"][0]["request"]
        .as_str()
        .unwrap()
        .to_owned();
    let (code, lines) = line.run(&["answer", &talk, &request, "allow"]).await;
    assert_eq!(code, 0, "{lines:#?}");
    assert!(lines[0]["whole"].as_str().unwrap().contains("nel-mezzo"));
    assert_eq!(line.run(&["follow", &talk]).await.0, 0);

    // A question.
    let ask = json!({ "questions": [{ "id": "giorno", "question": "Che giorno?",
        "options": [{ "label": "Lunedì" }, { "label": "Venerdì" }] }] });
    line.ok(&["say", &talk, &format!("@@ask {ask}\n@@say segnato")])
        .await;
    let (code, lines) = line.run(&["follow", &talk]).await;
    assert_eq!(code, 3, "{lines:#?}");
    let request = lines.last().unwrap()["waiting"][0]["request"]
        .as_str()
        .unwrap()
        .to_owned();
    let wrong = line
        .run(&["answer", &talk, &request, "--choose", "Domenica"])
        .await;
    assert_eq!(wrong.0, 1);
    let (code, lines) = line
        .run(&["answer", &talk, &request, "--choose", "Venerdì"])
        .await;
    assert_eq!(code, 0, "{lines:#?}");
    let (code, lines) = line.run(&["follow", &talk]).await;
    assert_eq!((code, said(&lines, "segnato").is_some()), (0, true));

    // What the other device says is read here.
    desk.app.say(id, "dal telefono".into(), None).await.unwrap();
    desk.until(id, "an answer", |s| s.said("ok")).await;
    let read = line.ok(&["read", &talk]).await;
    assert!(said(read["items"].as_array().unwrap(), "dal telefono").is_some());

    // The chat with an agent: started here the first time, and the same one everywhere.
    let chat = line.ok(&["chat", "Elia"]).await["conversation"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        line.ok(&["chat", "Elia"]).await["conversation"],
        chat.as_str()
    );
    let there = desk.app.chat(agent).await.unwrap();
    assert_eq!(there.0.to_string(), chat);

    // Words queued behind the work in hand wait for it, and `follow` waits for them.
    let script = "@@bash {\"command\":\"echo prima\",\"i\":\"Working\"}\n@@say fatta";
    line.ok(&["say", &chat, script]).await;
    let (code, lines) = line.run(&["follow", &chat]).await;
    assert_eq!(code, 3, "{lines:#?}");
    let request = lines.last().unwrap()["waiting"][0]["request"]
        .as_str()
        .unwrap()
        .to_owned();
    line.ok(&["say", &chat, "--after", "@@say poi"]).await;
    desk.until(there, "queued", |s| s.state.pending.iter().any(|p| p.later))
        .await;
    assert_eq!(line.run(&["answer", &chat, &request, "allow"]).await.0, 0);
    let (code, lines) = line.run(&["follow", &chat]).await;
    assert_eq!(code, 0, "{lines:#?}");
    let read = line.ok(&["read", &chat, "--whole"]).await;
    assert!(
        said(read["items"].as_array().unwrap(), "poi").is_some(),
        "{read:#}"
    );

    // A folder no computer shares starts nothing.
    let refused = line
        .run(&["new", "Elia", "Altrove", "--folder", "/non/condivisa"])
        .await;
    assert_eq!(refused.0, 1, "{refused:?}");

    // `stop` works while `follow` is on the line, and both are heard.
    line.ok(&["say", &talk, "@@hang"]).await;
    let follow = line.following(&talk).await;
    desk.until(id, "at work", |s| s.working()).await;
    line.ok(&["stop", &talk]).await;
    let (code, end) = ended(follow).await;
    assert_eq!((code, &end["end"]), (0, &json!("stopped")), "{end:#}");

    // Signed out from another device, it stops at once.
    line.ok(&["say", &talk, "@@hang \n@@say mai"]).await;
    let follow = line.following(&talk).await;
    desk.until(id, "at work", |s| s.working()).await;
    let devices = reqwest::Client::new();
    let address = format!("http://{}/api/devices", server.address);
    let listed = devices.get(&address).bearer_auth(&token).send().await;
    let listed = listed.unwrap().text().await.unwrap();
    let listed: Vec<Value> = serde_json::from_str(&listed).unwrap();
    let this = listed
        .iter()
        .find(|device| device["name"] == "Agente di sviluppo")
        .expect("it is not among the person's devices");
    let address = format!("{address}/{}", this["id"].as_str().unwrap());
    let gone = devices.delete(address).bearer_auth(&token).send().await;
    assert!(gone.unwrap().status().is_success());
    let began = std::time::Instant::now();
    let (code, last) = ended(follow).await;
    assert_eq!(code, 5, "{last:#}");
    assert!(began.elapsed() < std::time::Duration::from_secs(10));
    assert_eq!(line.run(&["list"]).await.0, 5);
    computer.stop();
}
