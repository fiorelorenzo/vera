//! A person with two devices gives work to an agent on their computer.

use crate::{
    fresh::Fresh,
    kit::{Server, session, stored},
    model::Model,
    stage::{Computer, Line, PATIENCE, Screen, Shown, omp, until, with_agent},
};
use serde_json::{Value, json};
use vera_domain::conversation::{Did, State};
use vera_protocol::{
    Ask, Decision, DeviceKind, Ending, HelperState, How, LONGEST_MESSAGE, Mode, Reach, Refusal,
    Reply,
};

fn call(tool: &str, arguments: serde_json::Value) -> String {
    format!("@@{tool} {arguments}")
}

fn bash(command: &str) -> String {
    call("bash", json!({ "command": command, "i": "Working" }))
}

/// Both devices come to show the same, and it is what the database holds.
async fn same(
    t: &Fresh,
    account: vera_protocol::AccountId,
    screens: [&Screen; 2],
    talk: vera_protocol::ConversationId,
) {
    let end = std::time::Instant::now() + PATIENCE;
    loop {
        let whole = stored(t, account, talk).await;
        let shown = screens.map(|screen| screen.shown(talk));
        let differs = shown.iter().find(|shown| {
            shown.messages != whole.messages()
                || shown.work != whole.work()
                || !shown.state.sending.is_empty()
        });
        let Some(differs) = differs else { return };
        assert!(
            std::time::Instant::now() < end,
            "a screen shows {differs:#?}\nand the database holds {:#?} {:#?}",
            whole.messages(),
            whole.work()
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

/// Whether a permission waits on a screen.
fn offered(shown: &Shown) -> bool {
    shown.work.iter().any(|w| {
        matches!(
            &w.did,
            Did::Request {
                ask: Ask::Permission { .. },
                closed: None,
                ..
            }
        )
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn words_written_after_a_change_of_mode_reach_the_agent() {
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
    // A change that stays in the queue holds back all that the person writes after it.
    desk.app.set_mode(talk, Mode::Ask).await.unwrap();
    desk.app.say(talk, "@@say uno".into(), None).await.unwrap();
    desk.until(talk, "the first answer", |s| s.turns() == 1)
        .await;
    desk.app.set_mode(talk, Mode::Auto).await.unwrap();
    desk.app.say(talk, "@@say due".into(), None).await.unwrap();
    desk.until(talk, "the second answer", |s| {
        s.turns() == 2 && s.said("due") && s.state.sending.is_empty()
    })
    .await;
    drop(computer);
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn where_others_write_every_change_is_asked() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    until(
        "the team",
        || desk.list.lock().unwrap().spaces.len() == 2,
        || (),
    )
    .await;
    let write = |file: &str| {
        let arguments = json!({ "path": file, "content": "ciao", "i": "Working" });
        format!("{}\n@@say scritto", call("write", arguments))
    };
    let file = |name: &str| computer.folder.0.join(name);

    // Alone, on this computer, a file is written without asking, and a command asks.
    let alone = desk.start(agent).await;
    desk.app.say(alone, write("solo.txt"), None).await.unwrap();
    desk.until(alone, "written", |s| s.turns() == 1).await;
    assert!(file("solo.txt").exists() && desk.shown(alone).waiting().is_empty());
    desk.app.say(alone, bash("echo ciao"), None).await.unwrap();
    desk.until(alone, "a permission", offered).await;
    let request = desk.shown(alone).waiting()[0];
    desk.app
        .decide(alone, request, Decision::Allow)
        .await
        .unwrap();
    desk.until(alone, "the echo", |s| s.turns() == 2).await;

    // A call too long to show whole is not allowed until the person has been given all of it.
    let middle = "nel-mezzo";
    let long = format!(
        "echo {}{middle}{} > lungo.txt",
        "a".repeat(9000),
        "b".repeat(9000)
    );
    desk.app.say(alone, bash(&long), None).await.unwrap();
    desk.until(alone, "a long permission", |s| !s.waiting().is_empty())
        .await;
    let request = desk.shown(alone).waiting()[0];
    let (step, shown) = desk
        .shown(alone)
        .work
        .iter()
        .find_map(|w| match &w.did {
            Did::Request {
                ask:
                    Ask::Permission {
                        step,
                        input,
                        cut: Some(_),
                        ..
                    },
                closed: None,
                ..
            } => Some((step.clone().unwrap(), input.clone())),
            _ => None,
        })
        .expect("the call is not marked as cut");
    assert!(!shown.contains(middle), "the middle is left out");
    desk.app
        .decide(alone, request, Decision::Allow)
        .await
        .unwrap();
    desk.until(alone, "the yes refused", |s| !s.state.refused.is_empty())
        .await;
    assert_eq!(desk.shown(alone).waiting(), [request]);
    assert!(!file("lungo.txt").exists());
    // Its parts may still be on their way.
    let end = std::time::Instant::now() + PATIENCE;
    loop {
        let detail = desk.app.open_step(alone, step.clone()).await.unwrap();
        let input = detail.and_then(|detail| detail.input);
        if input.is_some_and(|input| input.contains(middle) && input.ends_with('}')) {
            break;
        }
        assert!(
            std::time::Instant::now() < end,
            "the whole input never came"
        );
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    desk.app
        .decide(alone, request, Decision::Allow)
        .await
        .unwrap();
    desk.until(alone, "written", |s| s.turns() == 3).await;
    assert!(file("lungo.txt").exists());

    // Where others write, the same file is asked first.
    let shared = desk
        .app
        .start_with(north, "Il listino".into(), Reach::Space, agent)
        .await
        .unwrap();
    for name in ["primo.txt", "secondo.txt"] {
        desk.app.say(shared, write(name), None).await.unwrap();
        desk.until(shared, "a permission", offered).await;
        assert!(!file(name).exists(), "nothing happens before the yes");
        let request = desk.shown(shared).waiting()[0];
        desk.app
            .decide(shared, request, Decision::Allow)
            .await
            .unwrap();
        desk.until(shared, "written", |s| {
            s.waiting().is_empty() && !s.working() && file(name).exists()
        })
        .await;
    }
    t.end().await;
}

/// The input of the permission waiting on a screen, and whether part of it is left out.
fn waiting_input(shown: &Shown) -> Option<(String, String, bool)> {
    shown.work.iter().find_map(|w| match &w.did {
        Did::Request {
            ask: Ask::Permission {
                step, input, cut, ..
            },
            closed: None,
            ..
        } => Some((
            step.clone().unwrap_or_default(),
            input.clone(),
            cut.is_some(),
        )),
        _ => None,
    })
}

/// Every tool a job is given is called, where others write: whatever of its input the person is not shown with the
/// permission is behind the mark that holds the yes until they open it.
#[tokio::test(flavor = "multi_thread")]
async fn a_permission_shows_the_input_of_every_tool_or_says_that_it_does_not() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.tools = "read,glob,grep,edit,ast_edit,write,bash,ask,task,wait";
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    until(
        "the team",
        || desk.list.lock().unwrap().spaces.len() == 2,
        || (),
    )
    .await;
    std::fs::write(computer.folder.0.join("a.js"), "uno();\ndue();\n").unwrap();
    let start = async || {
        desk.app
            .start_with(north, "Il listino".into(), Reach::Space, agent)
            .await
            .unwrap()
    };
    let first = start().await;
    desk.app
        .say(first, "@@say pronto".into(), None)
        .await
        .unwrap();
    desk.until(first, "ready", |s| s.turns() == 1).await;
    let offered: Vec<Value> = model.asked()[0]["tools"].as_array().unwrap().clone();

    let change = "cambiato-".repeat(40);
    for tool in &offered {
        let name = tool["function"]["name"].as_str().unwrap();
        let (arguments, asks) = match name {
            "bash" => (json!({ "command": "echo uno", "i": "Working" }), true),
            "write" => (
                json!({ "path": "b.txt", "content": change, "i": "Working" }),
                true,
            ),
            "edit" => (
                json!({ "input": format!("@@:open a.js\n@@:find\nuno();\n@@:rep\n{change}\n"), "i": "Working" }),
                true,
            ),
            "ast_edit" => (
                json!({ "ops": [{ "pat": "uno()", "out": "tre()" }, { "pat": "due()", "out": change }],
                    "paths": ["a.js"], "i": "Working" }),
                true,
            ),
            "task" => (
                json!({ "context": "Test.", "i": "Trying", "tasks": [{ "name": "Quick", "agent": "task",
                    "solutionSpace": "given", "task": "@@say trovato" }] }),
                true,
            ),
            // Applies what an earlier call, asked about with its input, set aside.
            "resolve" | "reject" => (json!({ "reason": "done", "i": "Working" }), false),
            // These change nothing and are not asked.
            "read" | "glob" | "grep" | "ask" | "wait" => continue,
            other => panic!("a job is given {other}, which this test does not try: {tool:#}"),
        };
        let talk = start().await;
        // An `@` in a person's words is kept from omp, and would reach the tool changed.
        let script = format!("@@{name} {}", arguments.to_string().replace('@', r"\u0040"));
        desk.app
            .say(talk, format!("{script}\n@@say fine"), None)
            .await
            .unwrap();
        desk.until(talk, name, |s| waiting_input(s).is_some() || s.turns() == 1)
            .await;
        let Some((_, input, cut)) = waiting_input(&desk.shown(talk)) else {
            assert!(
                !asks,
                "{name} was not asked: {tool:#}\n{:#?}",
                desk.shown(talk)
            );
            continue;
        };
        if !cut {
            let shown: Value = serde_json::from_str(&input).unwrap();
            for (key, value) in arguments.as_object().unwrap() {
                // The intent is shown beside the call.
                if key != "i" {
                    assert!(
                        shown[key] == *value || input.contains(&value.to_string()),
                        "{name}: {key} is not shown in {input}"
                    );
                }
            }
        }
        let request = desk.shown(talk).waiting()[0];
        desk.app
            .decide(talk, request, Decision::Deny)
            .await
            .unwrap();
        desk.until(talk, "denied", |s| s.turns() == 1).await;
    }
    t.end().await;
}

/// A model may give two calls one id: each is a step of its own, and a yes is for what its own input holds.
#[tokio::test(flavor = "multi_thread")]
async fn a_repeated_call_id_does_not_show_an_earlier_input() {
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
    for (turn, word) in ["primo", "secondo"].into_iter().enumerate() {
        let command = format!("echo {word} {}", "x".repeat(20_000));
        let words = format!(
            "@@bash#stesso {}\n@@say fine",
            json!({ "command": command, "i": "Working" })
        );
        desk.app.say(talk, words, None).await.unwrap();
        desk.until(talk, word, |s| waiting_input(s).is_some()).await;
        let (step, _, cut) = waiting_input(&desk.shown(talk)).unwrap();
        assert!(cut);
        let end = std::time::Instant::now() + PATIENCE;
        loop {
            let detail = desk.app.open_step(talk, step.clone()).await.unwrap();
            let input = detail.and_then(|detail| detail.input).unwrap_or_default();
            if input.ends_with('}') {
                assert!(input.contains(word), "the input of another call");
                break;
            }
            assert!(
                std::time::Instant::now() < end,
                "the whole input never came"
            );
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        let request = desk.shown(talk).waiting()[0];
        desk.app
            .decide(talk, request, Decision::Allow)
            .await
            .unwrap();
        desk.until(talk, "done", |s| s.turns() == turn + 1).await;
    }
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn work_given_on_one_device_is_followed_answered_and_stopped_from_the_other() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let phone =
        t.db.open_session(luca, "Telefono", DeviceKind::Phone)
            .await
            .unwrap()
            .1;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    computer.run(&server.address);
    // The desk's network can be cut, to have it answer what it still shows as waiting.
    let line = Line::new(&server.address).await;
    let desk = Screen::new(&line.address, "desk", &token);
    let pocket = Screen::new(&server.address, "pocket", &phone);
    desk.ready().await;
    pocket.ready().await;
    let written = computer.folder.0.join("fatto.txt");

    // A question: a step that asks permission, answered from the other device.
    let talk = desk.start(agent).await;
    let words = format!("{}\n@@say fatto", bash("echo ciao >> fatto.txt"));
    desk.app.say(talk, words.clone(), None).await.unwrap();
    pocket
        .until(talk, "a permission", |s| !s.waiting().is_empty())
        .await;
    let request = pocket.shown(talk).waiting()[0];
    assert!(!written.exists(), "nothing happens before the yes");
    let asked = pocket.shown(talk);
    let Some(Did::Request {
        ask: Ask::Permission {
            call: shown_call, ..
        },
        ..
    }) = asked
        .work
        .iter()
        .map(|w| &w.did)
        .find(|d| matches!(d, Did::Request { .. }))
    else {
        panic!("no permission in {asked:#?}")
    };
    assert!(shown_call.contains("fatto.txt"), "{shown_call}");
    desk.until(talk, "the same card", |s| s.waiting() == [request])
        .await;
    line.cut();
    pocket
        .app
        .decide(talk, request, Decision::Allow)
        .await
        .unwrap();
    pocket
        .until(talk, "the card closed", |s| s.waiting().is_empty())
        .await;
    // The other answer comes too late: the desk gives it while it still shows the card.
    desk.app
        .decide(talk, request, Decision::Deny)
        .await
        .unwrap();
    desk.until(talk, "the late answer on its way", |s| {
        !s.state.sending.is_empty()
    })
    .await;
    line.mend();
    desk.app.network_back();
    desk.until(talk, "the end of the turn", |s| {
        s.said("fatto") && s.turns() == 1
    })
    .await;
    // Who and where, for the device that did not answer.
    let closed = |shown: &Shown| {
        shown.work.iter().find_map(|w| match &w.did {
            Did::Request { closed, .. } => closed.clone(),
            _ => None,
        })
    };
    let seen = closed(&desk.shown(talk)).unwrap();
    assert_eq!(
        seen.how,
        How::Decided {
            decision: Decision::Allow
        }
    );
    assert_eq!(seen.by.unwrap().device, "Telefono");
    // And it changes nothing, and the one who gave it is told that theirs did not count.
    desk.until(talk, "the late answer said not to count", |s| {
        s.state.sending.is_empty()
            && s.state
                .refused
                .iter()
                .any(|refused| refused.why == Refusal::Answered)
    })
    .await;
    assert_eq!(closed(&desk.shown(talk)).unwrap().how, seen.how);
    assert_eq!(std::fs::read_to_string(&written).unwrap(), "ciao\n");
    same(&t, luca, [&desk, &pocket], talk).await;
    let turn = desk.shown(talk);
    assert!(turn.work.iter().any(|w| matches!(&w.did,
        Did::Step { tool, result: Some(result), .. } if tool == "bash" && result.ok)));
    assert!(turn.work.iter().any(|w| matches!(&w.did,
        Did::Turn { ending: Ending::Done, model: Some(model), usage, .. }
            if model == "scripted/scripted" && usage.output > 0)));
    assert!(turn.state.pending.is_empty());

    // The person's words reached the model as written, without their name: nobody else writes here.
    assert!(model.asked().iter().any(|request| {
        request["messages"].as_array().unwrap().iter().any(|m| {
            // After omp's note of the date, and nothing changed in them.
            m["role"] == "user" && crate::model::text(&m["content"]).ends_with(&words)
        })
    }));

    // A long output is shortened in the event, and whole when opened.
    let long = desk.start(agent).await;
    desk.app
        .say(long, format!("{}\n@@say contato", bash("seq 1 3000")), None)
        .await
        .unwrap();
    desk.until(long, "a permission", |s| !s.waiting().is_empty())
        .await;
    let request = desk.shown(long).waiting()[0];
    desk.app
        .decide(long, request, Decision::Allow)
        .await
        .unwrap();
    desk.until(long, "the count", |s| s.said("contato") && s.turns() == 1)
        .await;
    let (step, short) = desk
        .shown(long)
        .work
        .iter()
        .find_map(|w| match &w.did {
            Did::Step {
                step,
                result: Some(result),
                ..
            } if result.more => Some((step.clone(), result.output.clone())),
            _ => None,
        })
        .expect("the output was not shortened");
    assert!(short.len() <= 4096 && short.starts_with("1\n"));
    let end = std::time::Instant::now() + PATIENCE;
    let whole = loop {
        let detail = pocket.app.open_step(long, step.clone()).await.unwrap();
        match detail.and_then(|detail| detail.output) {
            // omp adds how long it took to a command that took long.
            Some(output) if output.contains("\n3000\n") => break output,
            _ => assert!(
                std::time::Instant::now() < end,
                "the whole output never came"
            ),
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    };
    assert!(
        whole.contains("\n1500\n") && whole.len() > short.len() && whole.len() < LONGEST_MESSAGE
    );

    // A helper, seen on both devices until it is done.
    let help = json!({ "context": "Test.", "i": "Trying", "tasks": [{
        "name": "Quick", "agent": "task", "solutionSpace": "given",
        "task": "@@say trovato" }] });
    let helped = desk.start(agent).await;
    desk.app
        .say(helped, format!("@@task {help}\n@@say avviato"), None)
        .await
        .unwrap();
    desk.until(helped, "a permission", |s| !s.waiting().is_empty())
        .await;
    let request = desk.shown(helped).waiting()[0];
    desk.app
        .decide(helped, request, Decision::Allow)
        .await
        .unwrap();
    for screen in [&desk, &pocket] {
        screen
            .until(helped, "a helper that is done", |s| {
                s.turns() >= 1
                    && s.work.iter().any(|w| {
                        matches!(
                            &w.did,
                            Did::Helper {
                                state: HelperState::Done,
                                ..
                            }
                        )
                    })
            })
            .await;
    }

    // A question of the agent, answered from the phone.
    let ask = json!({ "questions": [{ "id": "giorno", "question": "Che giorno?",
        "options": [{ "label": "Lunedì" }, { "label": "Venerdì" }], "recommended": 1 }] });
    let questioned = desk.start(agent).await;
    desk.app
        .say(questioned, format!("@@ask {ask}\n@@say segnato"), None)
        .await
        .unwrap();
    pocket
        .until(questioned, "a question", |s| !s.waiting().is_empty())
        .await;
    let request = pocket.shown(questioned).waiting()[0];
    let answers = vec![Reply {
        id: "giorno".into(),
        chosen: vec!["Venerdì".into()],
        other: None,
    }];
    pocket
        .app
        .answer(questioned, request, answers)
        .await
        .unwrap();
    desk.until(questioned, "the answer taken", |s| s.said("segnato"))
        .await;
    assert!(
        model.asked().iter().any(|request| request["messages"]
            .to_string()
            .contains("Che giorno?\\nVenerdì")),
        "the answer did not reach the model"
    );

    // A correction while it works, a queued message, and one taken back.
    let steered = desk.start(agent).await;
    desk.app
        .say(steered, format!("{}\n@@say primo", bash("sleep 4")), None)
        .await
        .unwrap();
    desk.until(steered, "a permission", |s| !s.waiting().is_empty())
        .await;
    let request = desk.shown(steered).waiting()[0];
    desk.app
        .decide(steered, request, Decision::Allow)
        .await
        .unwrap();
    pocket
        .until(steered, "the command at work", |s| {
            s.state
                .now
                .as_ref()
                .is_some_and(|now| now.progress.doing.is_some())
        })
        .await;
    let never = pocket
        .app
        .queue(steered, "@@say mai".into(), None)
        .await
        .unwrap();
    pocket
        .app
        .queue(steered, "@@say dopo".into(), None)
        .await
        .unwrap();
    pocket
        .until(steered, "two queued", |s| {
            s.state.pending.iter().filter(|p| p.later).count() == 2
        })
        .await;
    pocket.app.take_back(steered, never).await.unwrap();
    pocket
        .app
        .say(steered, "@@say corretto".into(), None)
        .await
        .unwrap();
    for screen in [&desk, &pocket] {
        screen
            .until(steered, "the correction and then the queued", |s| {
                s.said("corretto") && s.said("dopo") && !s.working() && s.state.pending.is_empty()
            })
            .await;
    }
    let shown = desk.shown(steered);
    assert!(!shown.said("primo") && !shown.said("mai"), "{shown:#?}");
    assert!(!shown.messages.iter().any(|m| m.text == "@@say mai"));
    same(&t, luca, [&desk, &pocket], steered).await;

    // What is left running shows, and stops.
    let server_left = desk.start(agent).await;
    let nap = format!("641.{}", uuid::Uuid::new_v4().as_u128() % 1_000_000);
    desk.app
        .say(
            server_left,
            format!(
                "{}\n@@say acceso",
                bash(&format!("/bin/sleep {nap} >/dev/null 2>&1 &"))
            ),
            None,
        )
        .await
        .unwrap();
    desk.until(server_left, "a permission", |s| !s.waiting().is_empty())
        .await;
    let request = desk.shown(server_left).waiting()[0];
    desk.app
        .decide(server_left, request, Decision::Allow)
        .await
        .unwrap();
    pocket
        .until(server_left, "what runs behind", |s| {
            s.state.behind.iter().any(|r| r.label.contains(&nap))
        })
        .await;
    let running = pocket.shown(server_left).state.behind[0].id.clone();
    assert!(!processes(&nap).is_empty());
    pocket.app.stop_running(server_left, running).await.unwrap();
    desk.until(server_left, "nothing behind", |s| s.state.behind.is_empty())
        .await;
    until(
        "the process gone",
        || processes(&nap).is_empty(),
        || processes(&nap),
    )
    .await;

    // A stop, from the device that did not start it.
    let stopped = desk.start(agent).await;
    desk.app.say(stopped, "@@hang".into(), None).await.unwrap();
    pocket.until(stopped, "at work", Shown::working).await;
    pocket.app.stop(stopped).await.unwrap();
    for screen in [&desk, &pocket] {
        screen
            .until(stopped, "the work stopped", |s| {
                !s.working()
                    && s.work.iter().any(|w| matches!(&w.did, Did::Stop { .. }))
                    && s.work.iter().any(|w| {
                        matches!(
                            w.did,
                            Did::Turn {
                                ending: Ending::Stopped,
                                ..
                            }
                        )
                    })
            })
            .await;
    }
    assert!(
        desk.shown(stopped)
            .messages
            .iter()
            .all(|m| m.state != State::Writing)
    );
    same(&t, luca, [&desk, &pocket], stopped).await;

    // A computer that is off: the words wait, and both devices say since when.
    let waiting = desk.start(agent).await;
    desk.app
        .say(waiting, "@@say eccomi".into(), None)
        .await
        .unwrap();
    desk.until(waiting, "answered", |s| s.said("eccomi") && s.turns() == 1)
        .await;
    computer.kill();
    let off = |s: &Shown| {
        s.state
            .now
            .as_ref()
            .and_then(|now| now.computer.as_ref())
            .is_some_and(|c| !c.on && c.since > 0)
    };
    pocket.until(waiting, "the computer off", off).await;
    desk.app
        .say(waiting, "@@say di nuovo".into(), None)
        .await
        .unwrap();
    pocket
        .until(waiting, "the words waiting", |s| {
            off(s) && s.said("@@say di nuovo") && s.state.pending.len() == 1
        })
        .await;
    computer.run(&server.address);
    pocket
        .until(waiting, "answered once it is on", |s| {
            s.said("di nuovo") && s.state.pending.is_empty()
        })
        .await;
    same(&t, luca, [&desk, &pocket], waiting).await;

    // A second device that starts later holds the same.
    let other = Screen::new(&server.address, "other", &session(&t, luca).await);
    for talk in [talk, steered, stopped, waiting] {
        same(&t, luca, [&other, &desk], talk).await;
    }
    computer.kill();
    t.end().await;
}

/// The processes whose command holds `text`, but for the ones that ended.
pub fn processes(text: &str) -> Vec<String> {
    let listed = std::process::Command::new("ps")
        .args(["-A", "-ww", "-o", "pid=,stat=,command="])
        .output()
        .unwrap();
    String::from_utf8_lossy(&listed.stdout)
        .lines()
        .filter(|l| {
            l.contains(text)
                && !l.contains("--mode rpc")
                && l.split_whitespace()
                    .nth(1)
                    .is_some_and(|s| !s.starts_with('Z'))
        })
        .map(str::to_owned)
        .collect()
}
