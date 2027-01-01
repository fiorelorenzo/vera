use crate::{World, eventually, model::text, nap, omp_of, running};
use std::{collections::HashSet, time::Duration};
use tokio::task::JoinSet;
use vera_protocol::ConversationId;
use vera_runner::{
    Answer, Approval, Config, Decision, Ending, Engine, Error, Event, HelperState, Job, Note, Walls,
};

const LONG: Duration = Duration::from_secs(120);

#[tokio::test(flavor = "multi_thread")]
async fn a_turn_says_what_happens_and_what_it_cost() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Always, &["read", "bash", "write"]);
    let words = "@@bash {\"command\":\"echo from-the-tool\"}\n@@write {\"path\":\"no.txt\",\"content\":\"x\"}\n@@say all done";
    engine.say(person, conversation, &job, words).await.unwrap();

    for decision in [Decision::Allow, Decision::Deny] {
        let Event::Permission(permission) = heard
            .until(conversation, "permission", |e| {
                matches!(e, Event::Permission(_))
            })
            .await
        else {
            unreachable!()
        };
        assert!(permission.for_session, "{permission:?}");
        engine
            .decide(person, conversation, &permission.id, decision)
            .await
            .unwrap();
    }
    let turn = heard.settled(conversation).await;
    assert_eq!(turn.ending, Ending::Done);
    assert_eq!(turn.model.as_deref(), Some("scripted/scripted"));
    // Three requests of ten tokens in and five out, at the model's price.
    assert_eq!((turn.usage.input, turn.usage.output), (30, 15));
    assert!((turn.usage.cost_usd - 0.00006).abs() < 1e-9, "{turn:?}");
    assert_eq!(turn.paid, None);
    assert!(!world.folder.join("no.txt").exists(), "a no was not kept");

    let events = heard.of(conversation);
    assert!(events.contains(&&Event::Heard(words.into())));
    assert!(events.contains(&&Event::Text("all done".into())));
    assert!(events.contains(&&Event::Said("all done".into())));
    assert!(events.iter().any(
        |e| matches!(e, Event::Stepped { ok: true, output, .. } if output.contains("from-the-tool"))
    ));
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_question_reaches_the_person_and_the_answer_the_agent() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Always, &["ask"]);
    let ask = r#"@@ask {"questions":[{"id":"day","question":"Which day?","options":[{"label":"Monday"},{"label":"Friday","description":"the last one"}],"recommended":1}]}"#;
    engine.say(person, conversation, &job, ask).await.unwrap();
    let Event::Question(question) = heard
        .until(conversation, "question", |e| {
            matches!(e, Event::Question(_))
        })
        .await
    else {
        unreachable!()
    };
    let asked = &question.questions[0];
    assert_eq!(asked.text, "Which day?");
    assert_eq!(
        asked.options[1].description.as_deref(),
        Some("the last one")
    );
    assert_eq!(asked.recommended, Some(1));
    let answer = Answer {
        id: "day".into(),
        chosen: Vec::new(),
        other: Some("Sunday, please".into()),
    };
    engine
        .answer(person, conversation, &question.id, vec![answer])
        .await
        .unwrap();
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    let told = world.last_asked();
    assert!(
        told.iter().any(|m| m == "Which day?\nSunday, please"),
        "{told:?}"
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn words_arrive_as_written() {
    let Some(world) = World::new().await else {
        return;
    };
    std::fs::write(world.folder.join("secret.txt"), "INSIDE-THE-FILE").unwrap();
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["read", "bash"]);
    for (turn, words) in [
        "/compact now",
        "!touch ran-1",
        "$ print(open('ran-2', 'w'))",
        "read @secret.txt please",
        "@secret.txt",
        "write to luca@example.com",
        "/vera-say hello",
        "^scripted/scripted",
        "(see ^scripted/scripted:auto) then",
        "compare agent://abc with pr://5 and help://computer",
        "session://abc ssh://nobody/file https://example.com",
        "/skill:canary go",
        "a joiner of mine \u{2060}@ stays",
        "ultrathink and orchestrate this",
        ".",
        "c",
        "exit",
        "  two  spaces  \n/then a line\n!and another",
    ]
    .into_iter()
    .enumerate()
    {
        engine.say(person, conversation, &job, words).await.unwrap();
        heard.settled(conversation).await;
        let asked = world.model.asked();
        let messages = asked.last().unwrap()["messages"].as_array().unwrap();
        let last = messages.iter().rev().find(|m| m["role"] == "user").unwrap();
        // omp puts the date inside the first message.
        let said = text(&last["content"]);
        assert!(
            said == words || said.ends_with(&format!("\n{words}")),
            "{words:?} arrived as {said:?}"
        );
        // The words, and the answers and words before them: omp added no message of its own, before or after.
        let conversed = messages.iter().filter(|m| m["role"] != "system").count();
        assert_eq!(conversed, 2 * turn + 1, "something was added to {words:?}");
        assert!(
            heard
                .of(conversation)
                .contains(&&Event::Heard(words.into()))
        );
    }
    let asked = serde_json::to_string(&world.model.asked()).unwrap();
    assert!(!asked.contains("INSIDE-THE-FILE"), "a file was opened");
    // On Linux the runner shows an empty `.git` at the root while the job has a process.
    let files: Vec<_> = std::fs::read_dir(&world.folder)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .filter(|name| name != ".git")
        .collect();
    assert_eq!(files.len(), 1, "something ran: {files:?}");
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_takes_the_settings_of_its_file_and_no_others() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    // A setting that shows in what the model receives, and two a session cannot do with.
    let settings =
        r#"{"tools":{"intentTracing":true,"commands":true},"magicKeywords":{"enabled":true}}"#;
    let job = Job {
        settings: Some(settings.into()),
        ..world.job(Approval::Never, &["read", "bash"])
    };
    engine
        .say(person, conversation, &job, "ultrathink about it")
        .await
        .unwrap();
    heard.settled(conversation).await;
    let asked = world.model.asked();
    assert_eq!(asked.len(), 1);
    let tools = asked[0]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 2);
    assert!(
        tools[0]["function"]["parameters"]["properties"]["i"].is_object(),
        "{tools:#?}"
    );
    assert!(!asked[0].to_string().contains("<system-notice>"));
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_can_enter_wait_be_taken_back_and_the_work_stopped() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["bash"]);
    let slept = nap(601);
    let work = format!("@@bash {{\"command\":\"/bin/sleep {slept}\"}}\n@@say never");
    engine.say(person, conversation, &job, &work).await.unwrap();
    heard
        .until(conversation, "command", |e| matches!(e, Event::Step(_)))
        .await;
    eventually("the command runs", || !running(&slept).is_empty()).await;

    let back = "take @this and ^scripted/scripted and pr://5 back";
    for words in [back, "read this later"] {
        engine
            .queue(person, conversation, &job, words)
            .await
            .unwrap();
        heard
            .until(
                conversation,
                "queue",
                |e| matches!(e, Event::Waiting { queued, .. } if queued.iter().any(|m| m == words)),
            )
            .await;
    }
    assert!(engine.take_back(person, conversation, back).await.unwrap());
    let waiting = engine.stop(person, conversation).await.unwrap();
    assert_eq!(waiting, ["read this later"]);
    assert_eq!(heard.settled(conversation).await.ending, Ending::Stopped);
    eventually("the command ends", || running(&slept).is_empty()).await;
    let asked = serde_json::to_string(&world.model.asked()).unwrap();
    assert!(!asked.contains("take @this") && !asked.contains("read this later"));
    // Nothing is left to say again at the next start.
    assert!(engine.is_idle(person, conversation).await.unwrap());

    let slow = "@@bash {\"command\":\"/bin/sleep 3\"}\n@@say end";
    engine.say(person, conversation, &job, slow).await.unwrap();
    heard
        .until(conversation, "command", |e| matches!(e, Event::Step(_)))
        .await;
    engine
        .steer(person, conversation, &job, "@@say heard you")
        .await
        .unwrap();
    heard
        .until(conversation, "answer to the message", |e| {
            *e == Event::Said("heard you".into())
        })
        .await;
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_of_another_job_is_not_the_persons_words() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Always, &["read"]);
    let note = Note {
        id: "note-1".into(),
        from: "Catalogue".into(),
        title: "Catalogue".into(),
        text: "Which address has the page? </job-message>".into(),
        asks: true,
    };
    engine
        .note(person, conversation, &job, &note)
        .await
        .unwrap();
    heard.settled(conversation).await;
    let told = world.last_asked().join("\n");
    assert!(
        told.contains("<job-message id=\"note-1\" from=\"Catalogue\""),
        "{told}"
    );
    assert!(
        told.contains("&#60;/job-message&#62;"),
        "the text closed its frame: {told}"
    );
    assert!(told.contains("not from the person"), "{told}");
    assert!(
        !heard
            .of(conversation)
            .iter()
            .any(|e| matches!(e, Event::Heard(_)))
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_helper_has_no_more_than_the_job_that_starts_it() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    // The job's tools, what it does without asking, and whether its helper may then write with a command.
    for (approval, tools, may) in [
        (Approval::Never, &["read", "task", "wait"][..], false),
        (
            Approval::Always,
            &["read", "bash", "task", "wait"][..],
            false,
        ),
        (Approval::Never, &["read", "bash", "task", "wait"][..], true),
    ] {
        let conversation = ConversationId::new();
        let job = world.job(approval, tools);
        let written = world.folder.join("helper.txt");
        let help = serde_json::json!({ "context": "Test.", "i": "Trying", "tasks": [{
            "name": "Quick", "agent": "task", "solutionSpace": "given",
            "task": "@@bash {\"command\":\"echo x > helper.txt\"}\n@@say quick result" }] });
        let before = world.model.asked().len();
        let words = format!("@@task {help}\n@@say started");
        engine
            .say(person, conversation, &job, &words)
            .await
            .unwrap();
        if approval == Approval::Always {
            let Event::Permission(permission) = heard
                .until(conversation, "permission", |e| {
                    matches!(e, Event::Permission(_))
                })
                .await
            else {
                unreachable!()
            };
            engine
                .decide(person, conversation, &permission.id, Decision::Allow)
                .await
                .unwrap();
        }
        let turn = heard.settled(conversation).await;
        assert!(
            heard
                .of(conversation)
                .iter()
                .any(|e| matches!(e, Event::Helper(h) if h.state == HelperState::Done))
        );
        assert!(turn.usage.helpers > 0, "{turn:?}");
        assert_eq!(written.exists(), may, "{approval:?} {tools:?}");
        let _ = std::fs::remove_file(written);

        // What the model of the helper was offered.
        let offered: HashSet<String> = world.model.asked()[before..]
            .iter()
            .filter(|r| {
                r["messages"].as_array().unwrap().iter().any(|m| {
                    m["role"] == "user" && text(&m["content"]).contains("Complete assignment")
                })
            })
            .flat_map(|r| r["tools"].as_array().unwrap())
            .map(|t| t["function"]["name"].as_str().unwrap().to_owned())
            .collect();
        assert!(offered.contains("read"), "{offered:?}");
        assert!(
            offered
                .iter()
                .all(|t| t == "yield" || tools.contains(&t.as_str())),
            "{offered:?} is more than {tools:?}"
        );
        // Offered also where every command is asked: the runner refuses a helper's, since nobody answers it.
        assert_eq!(
            offered.contains("bash"),
            tools.contains(&"bash"),
            "{offered:?}"
        );
    }
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn twenty_conversations_leave_no_idle_process() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(Duration::from_secs(2)).await;
    let job = world.job(Approval::Never, &["read"]);
    let conversations: Vec<_> = (0..20).map(|_| ConversationId::new()).collect();
    let mut saying = JoinSet::new();
    for (n, conversation) in conversations.iter().copied().enumerate() {
        let (engine, job) = (engine.clone(), job.clone());
        saying.spawn(async move {
            let words = format!("@@say hello {n}");
            engine
                .say(person, conversation, &job, &words)
                .await
                .unwrap();
        });
    }
    while let Some(said) = saying.join_next().await {
        said.unwrap();
    }
    for conversation in &conversations {
        heard.settled(*conversation).await;
    }
    eventually("no process is left", || omp_of(&world.data).is_empty()).await;
    assert_eq!(engine.processes().await, []);
    assert_eq!(
        running(&world.data.display().to_string()),
        Vec::<String>::new()
    );

    // Reopened by the next message, with its past.
    engine
        .say(person, conversations[7], &job, "@@say again")
        .await
        .unwrap();
    heard.settled(conversations[7]).await;
    let asked = world.last_asked().join("\n");
    assert!(
        asked.contains("@@say hello 7") && asked.contains("@@say again"),
        "{asked}"
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_process_that_dies_in_a_command_goes_on_with_its_past() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["bash"]);
    let remember = "remember the word lighthouse";
    engine
        .say(person, conversation, &job, remember)
        .await
        .unwrap();
    heard.settled(conversation).await;
    let slept = nap(602);
    let work = format!("@@bash {{\"command\":\"/bin/sleep {slept}\"}}\n@@say never");
    engine.say(person, conversation, &job, &work).await.unwrap();
    eventually("the command runs", || !running(&slept).is_empty()).await;

    let [(_, _, pid)] = engine.processes().await[..] else {
        panic!("one conversation, one process");
    };
    let killed = std::process::Command::new("kill")
        .args(["-9", &pid.to_string()])
        .status()
        .unwrap();
    assert!(killed.success());
    heard
        .until(conversation, "end of the process", |e| {
            matches!(e, Event::Closed(Some(_)))
        })
        .await;
    assert_eq!(heard.settled(conversation).await.ending, Ending::Done);
    let asked = world.last_asked().join("\n");
    assert!(asked.contains(remember), "the past is lost: {asked}");
    assert!(
        asked.contains("<vera-notice>")
            && asked.contains(&format!("bash {{\"command\":\"/bin/sleep {slept}\"}}")),
        "the agent was not told: {asked}"
    );
    if cfg!(target_os = "linux") {
        eventually("the command ends", || running(&slept).is_empty()).await;
    } else {
        // macOS hides the environment of its own programs: a command of a killed omp is not found there.
        for line in running(&slept) {
            let pid = line.split_whitespace().next().unwrap();
            let _ = std::process::Command::new("kill").arg(pid).status();
        }
    }
    let after = engine.processes().await;
    assert!(after.len() == 1 && after[0].2 != pid, "{after:?}");
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_engine_stopped_in_the_middle_goes_on_at_its_next_start() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, _heard) = world.engine(LONG).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["bash"]);
    let slept = nap(607);
    let work = format!("@@bash {{\"command\":\"/bin/sleep {slept}\"}}\n@@say never");
    engine.say(person, conversation, &job, &work).await.unwrap();
    eventually("the command runs", || !running(&slept).is_empty()).await;
    // While it runs, the data of the engine is its own.
    let second = Engine::start(world.config(LONG)).await;
    assert!(matches!(second, Err(Error::Taken(_))));
    engine.shutdown().await;
    assert_eq!(omp_of(&world.data), Vec::<String>::new());
    eventually("the command ends", || running(&slept).is_empty()).await;

    let (engine, mut heard) = world.engine(LONG).await;
    heard.settled(conversation).await;
    let asked = world.last_asked().join("\n");
    assert!(
        asked.contains("<vera-notice>") && asked.contains(&slept),
        "the agent was not told: {asked}"
    );
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn what_runs_behind_keeps_the_process_and_ends_with_it() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, mut heard) = world.engine(Duration::from_secs(1)).await;
    let conversation = ConversationId::new();
    let job = world.job(Approval::Never, &["bash"]);
    let slept = nap(603);
    let leave =
        format!("@@bash {{\"command\":\"/bin/sleep {slept} >/dev/null 2>&1 &\"}}\n@@say it runs");
    engine
        .say(person, conversation, &job, &leave)
        .await
        .unwrap();
    heard.settled(conversation).await;
    let behind = heard.of(conversation).into_iter().any(|e| {
        matches!(e, Event::Behind(running) if running.iter().any(|r| r.label.contains(&slept) && !r.wakes))
    });
    assert!(behind, "{:#?}", heard.of(conversation));

    // Longer than a few idle times, and after a stop: it was left there on purpose.
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(
        engine.stop(person, conversation).await.unwrap(),
        Vec::<String>::new()
    );
    assert_eq!(engine.processes().await.len(), 1);
    assert_eq!(engine.running(person, conversation).await.unwrap().len(), 1);
    assert!(!running(&slept).is_empty());

    engine.shutdown().await;
    eventually("nothing is left", || {
        running(&slept).is_empty() && omp_of(&world.data).is_empty()
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn two_people_never_share_a_process() {
    let Some(world) = World::new().await else {
        return;
    };
    let (first, second) = (world.person(), world.person());
    let (engine, mut heard) = world.engine(LONG).await;
    let job = world.job(Approval::Never, &["read"]);
    let (theirs, mine) = (ConversationId::new(), ConversationId::new());
    engine.say(first, theirs, &job, "@@say one").await.unwrap();
    engine.say(second, mine, &job, "@@say two").await.unwrap();
    heard.settled(theirs).await;
    heard.settled(mine).await;

    let refused = engine.say(second, theirs, &job, "let me in").await;
    assert!(matches!(refused, Err(Error::NotTheirs)), "{refused:?}");
    let refused = engine.stop(second, theirs).await;
    assert!(matches!(refused, Err(Error::NotTheirs)), "{refused:?}");

    let processes = engine.processes().await;
    assert_eq!(processes.len(), 2);
    assert_ne!(processes[0].2, processes[1].2);
    let commands = omp_of(&world.data);
    assert_eq!(commands.len(), 2, "{commands:?}");
    for (person, ..) in processes {
        // One omp holds what is this person's, and nothing of the other: behind a wall its id is not the one above.
        let command = commands
            .iter()
            .find(|c| c.contains(&person.0.to_string()))
            .unwrap();
        let other = if person == first { second } else { first };
        assert!(!command.contains(&other.0.to_string()), "{command}");
    }
    engine.shutdown().await;
    assert_eq!(omp_of(&world.data), Vec::<String>::new());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_start_that_fails_is_tried_again() {
    let Some(world) = World::new().await else {
        return;
    };
    // omp that fails to start as many times as there are folders left to make.
    let flaky = world.data.join("omp.sh");
    let failed = world.data.join("failed");
    let script = |times: u32| {
        format!(
            "#!/bin/sh\n[ \"$1\" = --version ] && exec '{omp}' --version\n[ \"$2\" = rpc ] && exec '{omp}' \"$@\"\nfor n in $(seq 1 {times}); do\n  mkdir '{failed}'-$n 2>/dev/null && {{ echo 'no thread left' >&2; exit 1; }}\ndone\nexec '{omp}' \"$@\"\n",
            omp = world.omp.display(),
            failed = failed.display(),
        )
    };
    std::fs::write(&flaky, script(2)).unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&flaky, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    let person = world.person();
    // Without walls: this omp is a script that runs another program and marks its failures outside the job's folder.
    let (engine, mut happened) = Engine::start(Config {
        omp: flaky.clone(),
        walls: Walls::Off,
        ..world.config(LONG)
    })
    .await
    .unwrap();
    let job = world.job(Approval::Never, &["read"]);
    engine
        .say(person, ConversationId::new(), &job, "@@say here")
        .await
        .unwrap();
    assert!(world.data.join("failed-2").exists());
    while !matches!(happened.recv().await.unwrap().event, Event::Settled(_)) {}

    // One that never starts says why, and its words are not kept to be said later.
    std::fs::write(&flaky, script(9)).unwrap();
    let conversation = ConversationId::new();
    let refused = engine.say(person, conversation, &job, "anybody?").await;
    let why = refused.unwrap_err().to_string();
    assert!(why.contains("no thread left"), "{why}");
    assert!(engine.is_idle(person, conversation).await.unwrap());
    engine.shutdown().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_session_starts_only_with_the_tools_of_the_job() {
    let Some(world) = World::new().await else {
        return;
    };
    let person = world.person();
    let (engine, _heard) = world.engine(LONG).await;
    // One omp takes and does not give, and one it does not know.
    let refused = world.job(Approval::Always, &["read", "resolve"]);
    let refused = engine
        .say(person, ConversationId::new(), &refused, "hello")
        .await;
    assert!(
        matches!(refused, Err(Error::Omp(vera_omp::Error::Tools { .. }))),
        "{refused:?}"
    );
    let unknown = world.job(Approval::Always, &["read", "teleport"]);
    let unknown = engine
        .say(person, ConversationId::new(), &unknown, "hello")
        .await;
    assert!(
        unknown
            .as_ref()
            .is_err_and(|e| e.to_string().contains("teleport")),
        "{unknown:?}"
    );
    assert_eq!(world.model.asked().len(), 0);
    assert_eq!(omp_of(&world.data), Vec::<String>::new());
    engine.shutdown().await;
}
