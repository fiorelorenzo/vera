//! Files of a person reach their agent and the ones of the agent reach them, through the real server, runner and omp.

use crate::{
    fresh::Fresh,
    kit::{self, Server, session, stored},
    model::{Model, text},
    stage::{Computer, Line, Screen, Shown, omp, until, with_agent},
};
use base64::{Engine, prelude::BASE64_STANDARD};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use vera_device::Error;
use vera_domain::conversation::{Did, Message, State};
use vera_protocol::{Ending, FileRef, LARGEST_FILE, Media, Reach, Role};

/// A picture of one dot.
const DOT: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const PDF: &[u8] = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\nPreventivo di Studio Nord: 600 euro\n%%EOF\n";

fn dot() -> Vec<u8> {
    BASE64_STANDARD.decode(DOT).unwrap()
}

/// The last words the model was given: their text, and the pictures with them.
fn given(model: &Model) -> (String, Vec<String>) {
    let asked = model.asked();
    let messages = asked
        .iter()
        .rev()
        .find_map(|body| body["messages"].as_array())
        .unwrap();
    let words = messages.iter().rev().find(|m| m["role"] == "user").unwrap();
    let pictures = words["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|part| part["image_url"]["url"].as_str().map(str::to_owned))
        .collect();
    (text(&words["content"]), pictures)
}

/// Where the computer put the file of that name, under its folder.
fn laid(computer: &Computer, name: &str) -> Vec<std::path::PathBuf> {
    let Ok(shelves) = std::fs::read_dir(computer.folder.0.join("vera-files")) else {
        return Vec::new();
    };
    shelves
        .flatten()
        .map(|shelf| shelf.path().join(name))
        .filter(|file| file.exists())
        .collect()
}

fn mine<'a>(shown: &'a Shown, words: &str) -> &'a Message {
    shown.messages.iter().find(|m| m.text == words).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_pasted_picture_is_seen_by_the_model_and_a_document_is_put_in_the_folder() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    std::fs::write(&computer.models, model.seeing()).unwrap();
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let talk = desk.start(agent).await;

    // Files leave with the words written in their field, in the order they were attached.
    desk.app
        .attach(Some(talk), "image.png".into(), dot())
        .await
        .unwrap();
    desk.app
        .attach(Some(talk), "preventivo.pdf".into(), PDF.to_vec())
        .await
        .unwrap();
    let words = "@@say visto";
    desk.app.say(talk, words.into(), Some(talk)).await.unwrap();
    assert!(desk.app.drafts().await.unwrap().is_empty());
    desk.until(talk, "the answer", |s| s.turns() == 1).await;

    let (said, pictures) = given(&model);
    assert!(
        pictures.len() == 1 && pictures[0].starts_with("data:image/"),
        "{said}"
    );
    assert!(
        said.contains(words) && said.contains("/image.png"),
        "{said}"
    );
    assert!(
        said.contains("vera-files/") && said.contains("/preventivo.pdf (PDF"),
        "{said}"
    );
    let found = laid(&computer, "preventivo.pdf");
    assert_eq!(found.len(), 1);
    assert_eq!(std::fs::read(&found[0]).unwrap(), PDF);
    assert_eq!(
        std::fs::read(&laid(&computer, "image.png")[0]).unwrap(),
        dot()
    );

    // On the screen: the person's words as written, and both files as the server knows them.
    let shown = desk.shown(talk);
    let files = &mine(&shown, words).files;
    assert_eq!(
        files
            .iter()
            .map(|f| (f.name.as_str(), f.media, f.bytes))
            .collect::<Vec<_>>(),
        [
            ("image.png", Media::Png, dot().len() as u64),
            ("preventivo.pdf", Media::Pdf, PDF.len() as u64),
        ]
    );
    // Another device of the person opens them, from the server.
    let phone = Screen::new(&server.address, "phone", &session(&t, luca).await);
    phone.until(talk, "the message", |s| s.said(words)).await;
    assert_eq!(phone.app.content(Some(talk), &files[1]).await.unwrap(), PDF);

    // A file with no words is a message too, and names a conversation nothing was typed in.
    desk.app
        .attach(Some(talk), "nota.txt".into(), b"solo un file".to_vec())
        .await
        .unwrap();
    desk.app.say(talk, String::new(), Some(talk)).await.unwrap();
    desk.until(talk, "the second answer", |s| s.turns() == 2)
        .await;
    assert!(given(&model).0.contains("<attached-files>\nvera-files/"));

    drop(computer);
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_model_that_cannot_see_is_told_where_the_picture_is() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let talk = desk.start(agent).await;
    desk.app
        .attach(Some(talk), "schermata.png".into(), dot())
        .await
        .unwrap();
    desk.app
        .say(talk, "@@say ok".into(), Some(talk))
        .await
        .unwrap();
    desk.until(talk, "the answer", |s| s.turns() == 1).await;
    // No picture on the wire: omp saved it, says no model of the job sees it, and the words say where it is.
    let (said, pictures) = given(&model);
    let all = model.asked().last().unwrap()["messages"].to_string();
    assert!(pictures.is_empty(), "{said}");
    assert!(said.contains("/schermata.png"), "{said}");
    assert!(all.contains("vision"), "{all}");
    drop(computer);
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_written_with_no_line_leaves_later_once() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&server.address);
    let line = Line::new(&server.address).await;
    let phone = Screen::new(&line.address, "phone", &token);
    phone.ready().await;
    let talk = phone.start(agent).await;
    phone.app.say(talk, "@@say uno".into(), None).await.unwrap();
    phone
        .until(talk, "the first answer", |s| s.turns() == 1)
        .await;

    line.cut();
    // Three parts, so that it takes more than one request.
    let big: Vec<u8> = (0..2_500_000u32).map(|n| (n % 251) as u8).collect();
    phone
        .app
        .attach(Some(talk), "video.bin".into(), big.clone())
        .await
        .unwrap();
    phone
        .app
        .say(talk, "@@say due".into(), Some(talk))
        .await
        .unwrap();
    phone
        .until(talk, "a message that waits with its file", |s| {
            s.messages
                .iter()
                .any(|m| m.state == State::Waiting && m.files.len() == 1 && m.sending == Some(0))
        })
        .await;
    // Closed and opened again with no line: it is still there.
    let phone = phone.restart().await;
    phone
        .until(talk, "the same after a restart", |s| {
            s.messages
                .iter()
                .any(|m| m.state == State::Waiting && m.files.len() == 1)
        })
        .await;
    line.mend();
    phone
        .until(talk, "the second answer", |s| {
            s.turns() == 2 && mine(s, "@@say due").state == State::Over(Ending::Done)
        })
        .await;
    let whole = stored(&t, luca, talk).await;
    let with_files: Vec<_> = whole
        .messages()
        .iter()
        .filter(|m| !m.files.is_empty())
        .collect();
    assert_eq!(with_files.len(), 1);
    let file = &with_files[0].files[0];
    assert_eq!(t.db.file(luca, talk, file.id).await.unwrap().1, big);
    let found = laid(&computer, "video.bin");
    assert_eq!(found.len(), 1);
    assert_eq!(std::fs::read(&found[0]).unwrap(), big);
    // The agent was given the words once.
    let times = model.asked().last().unwrap()["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "user" && text(&m["content"]).contains("video.bin"))
        .count();
    assert_eq!(times, 1);
    drop(computer);
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_hands_the_person_a_file_of_its_job_and_no_other() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let talk = desk.start(agent).await;
    let call = |tool: &str, arguments: Value| format!("@@{tool} {arguments}");
    let write = call(
        "write",
        json!({ "path": "rapporto.pdf", "content": "%PDF-1.4 rapporto", "i": "Writing" }),
    );
    let give = call("give_file", json!({ "path": "rapporto.pdf" }));
    // A file of the computer that is not the job's.
    let secret = computer.data.0.join("token");
    let steal = call("give_file", json!({ "path": secret }));
    let words = format!("{write}\n{give}\n{steal}\n@@say ecco");
    desk.app.say(talk, words, None).await.unwrap();
    desk.until(talk, "the turn", |s| s.turns() == 1).await;

    let shown = desk.shown(talk);
    let gave: Vec<&FileRef> = shown
        .work
        .iter()
        .filter_map(|work| match &work.did {
            Did::Gave { files } => Some(files),
            _ => None,
        })
        .flatten()
        .collect();
    assert_eq!(gave.len(), 1, "{shown:#?}");
    assert_eq!(
        (gave[0].name.as_str(), gave[0].media),
        ("rapporto.pdf", Media::Pdf)
    );
    assert_eq!(
        desk.app.content(Some(talk), gave[0]).await.unwrap(),
        b"%PDF-1.4 rapporto"
    );
    let results: Vec<bool> = shown
        .work
        .iter()
        .filter_map(|work| match &work.did {
            Did::Step { tool, result, .. } if tool == "give_file" => {
                Some(result.as_ref().unwrap().ok)
            }
            _ => None,
        })
        .collect();
    assert_eq!(results, [true, false]);
    drop(computer);
    t.end().await;
}

/// A link that drops in the middle of a file: what arrived whole is held, the part that was cut is not, and the sender
/// goes on from there.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_cut_on_its_way_goes_on_from_what_is_held() {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token, _) = with_agent(&t, "Luca").await;
    let spaces = t.db.spaces(luca).await.unwrap();
    let talk = vera_protocol::ConversationId::new();
    t.db.start(luca, talk, spaces[0].id, "Catalogo", Reach::Private)
        .await
        .unwrap();
    let content: Vec<u8> = (0..1_500_000u32).map(|n| (n % 251) as u8).collect();
    let id = uuid::Uuid::now_v7();
    let path = format!(
        "/api/files/{}/{id}?name=video.bin&total={}",
        talk.0,
        content.len()
    );
    let http = reqwest::Client::new();
    let send = async |from: usize, to: usize| -> Value {
        let answer = http
            .put(format!("http://{}{path}&from={from}", server.address))
            .bearer_auth(&token)
            .body(content[from..to].to_vec())
            .send()
            .await
            .unwrap();
        serde_json::from_str(&answer.text().await.unwrap()).unwrap()
    };
    let part = vera_protocol::FILE_PART;
    assert_eq!(send(0, part).await["held"], part);

    // The second part: half of it, and the line is gone.
    let mut line = tokio::net::TcpStream::connect(&server.address)
        .await
        .unwrap();
    let head = format!(
        "PUT {path}&from={part} HTTP/1.1\r\nHost: {}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n",
        server.address,
        content.len() - part,
    );
    line.write_all(head.as_bytes()).await.unwrap();
    line.write_all(&content[part..part + 100_000])
        .await
        .unwrap();
    drop(line);

    // Asked again with nothing, the server says how far it got.
    assert_eq!(send(0, 0).await["held"], part);
    let whole = send(part, content.len()).await;
    assert_eq!(whole["held"], content.len());
    assert_eq!(
        t.db.file(luca, talk, vera_protocol::FileId(id))
            .await
            .unwrap()
            .1,
        content
    );
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hostile_name_a_file_too_large_and_a_stranger_are_kept_out() {
    let t = Fresh::new().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let (_, sara, _) = with_agent(&t, "Sara").await;
    let desk = Screen::new(&server.address, "desk", &token);
    until(
        "the space",
        || !desk.list.lock().unwrap().spaces.is_empty(),
        || (),
    )
    .await;
    let space = desk.list.lock().unwrap().spaces[0].id;
    let talk = desk
        .app
        .start_with(space, "File".into(), Reach::Private, agent)
        .await
        .unwrap();

    // The device already cleans the name and refuses what is too large.
    let kept = desk
        .app
        .attach(
            Some(talk),
            "../../.ssh/authorized_keys".into(),
            b"x".to_vec(),
        )
        .await
        .unwrap();
    assert_eq!(kept.name, "authorized_keys");
    let large = vec![0; usize::try_from(LARGEST_FILE).unwrap() + 1];
    let refused = desk
        .app
        .attach(Some(talk), "grande.bin".into(), large)
        .await;
    assert!(matches!(refused, Err(Error::TooLong)), "{refused:?}");
    desk.app.say(talk, "ecco".into(), Some(talk)).await.unwrap();
    desk.until(talk, "taken", |s| {
        s.messages
            .iter()
            .any(|m| m.text == "ecco" && m.state != State::Waiting)
    })
    .await;

    // A message's files go back into a field all together or not at all.
    for n in 0..6 {
        desk.app
            .attach(Some(talk), format!("{n}.txt"), b"x".to_vec())
            .await
            .unwrap();
    }
    desk.app.say(talk, "sei".into(), Some(talk)).await.unwrap();
    desk.until(talk, "the six", |s| {
        s.messages
            .iter()
            .any(|m| m.text == "sei" && m.state != State::Waiting)
    })
    .await;
    let six = desk.shown(talk).messages.last().unwrap().files.clone();
    for n in 0..5 {
        desk.app
            .attach(Some(talk), format!("nuovo-{n}.txt"), b"x".to_vec())
            .await
            .unwrap();
    }
    let back = desk.app.refill(Some(talk), talk, six).await;
    assert!(matches!(back, Err(Error::TooLong)), "{back:?}");
    assert_eq!(desk.app.drafts().await.unwrap()[0].files.len(), 5);

    // The server does the same with what any other program sends it.
    let http = reqwest::Client::new();
    let address = |id: uuid::Uuid| format!("http://{}/api/files/{}/{id}", server.address, talk.0);
    let send = |bearer: &str, id, name: &str, total: u64, body: &[u8]| {
        http.put(address(id))
            .query(&[("name", name)])
            .query(&[("total", total), ("from", 0)])
            .bearer_auth(bearer)
            .body(body.to_vec())
            .send()
    };
    let raw = uuid::Uuid::now_v7();
    let answer = send(&token, raw, "..\\..\\<script>.exe", 2, b"MZ")
        .await
        .unwrap();
    let said: Value = serde_json::from_str(&answer.text().await.unwrap()).unwrap();
    assert_eq!(said["file"]["name"], "_script_.exe");
    assert_eq!(said["file"]["media"], "other");
    let huge = send(&token, uuid::Uuid::now_v7(), "a", LARGEST_FILE + 1, b"x")
        .await
        .unwrap();
    assert_eq!(huge.status(), 413);

    // Nobody else reads it, writes it or learns that it is there.
    let read = |bearer: &str, id| http.get(address(id)).bearer_auth(bearer).send();
    for id in [kept.id.0, raw] {
        assert_eq!(read(&sara, id).await.unwrap().status(), 404);
    }
    let put = send(&sara, kept.id.0, "a", 1, b"y").await.unwrap();
    assert_eq!(put.status(), 404);
    let none = http.get(address(kept.id.0)).send().await.unwrap();
    assert_eq!(none.status(), 401);
    let own = read(&token, kept.id.0).await.unwrap();
    assert_eq!(own.headers()["content-type"], "application/octet-stream");
    assert_eq!(own.headers()["x-content-type-options"], "nosniff");
    assert_eq!(own.bytes().await.unwrap().as_ref(), b"x");
    // A colleague of the team reads the files of a conversation shared with the team, and of no private one.
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let (giulia, theirs) = kit::person(&t, "Giulia").await;
    t.db.join(north, giulia, Role::Member).await.unwrap();
    let shared = vera_protocol::ConversationId::new();
    t.db.start(luca, shared, north, "Catalogo", Reach::Space)
        .await
        .unwrap();
    let file = uuid::Uuid::now_v7();
    let address =
        |file: uuid::Uuid| format!("http://{}/api/files/{}/{file}", server.address, shared.0);
    let sent = http
        .put(address(file))
        .query(&[("name", "listino.pdf")])
        .query(&[("total", PDF.len()), ("from", 0)])
        .bearer_auth(&token)
        .body(PDF.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(sent.status(), 200);
    let read = |bearer: &str| http.get(address(file)).bearer_auth(bearer).send();
    // Not before a message holds it.
    assert_eq!(read(&theirs).await.unwrap().status(), 404);
    t.db.words(
        luca,
        shared,
        vera_protocol::MessageId::new(),
        "il listino",
        &[vera_protocol::FileId(file)],
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        read(&theirs).await.unwrap().bytes().await.unwrap().as_ref(),
        PDF
    );
    assert_eq!(read(&sara).await.unwrap().status(), 404);

    // A file one message holds is no other's.
    let again =
        t.db.words(
            luca,
            talk,
            vera_protocol::MessageId::new(),
            "ancora",
            &[kept.id],
            false,
        )
        .await;
    assert!(again.is_err(), "{again:?}");
    t.end().await;
}
