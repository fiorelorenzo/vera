//! After the same act was let by three times a rule is proposed, and only the person's yes makes it: the same act then
//! passes with no card, for that agent, in that folder, until it is taken back. A command that only looks the same,
//! and one whose program the agent rewrote, are asked.

use crate::{
    fresh::Fresh,
    kit::Server,
    model::Model,
    stage::{Computer, Screen, Shown, omp, with_agent},
};
use serde_json::json;
use vera_domain::conversation::Did;
use vera_protocol::{Act, Character, Colour, ConversationId, Decision, Figure, Grounds, Look};

fn bash(command: &str) -> String {
    format!(
        "@@bash {}\n@@say fatto",
        json!({ "command": command, "i": "Working" })
    )
}

fn offer(shown: &Shown) -> Option<(vera_protocol::RequestId, Act, Option<bool>)> {
    shown.work.iter().find_map(|work| match &work.did {
        Did::Offer {
            request,
            act,
            given,
            ..
        } => Some((*request, act.clone(), *given)),
        _ => None,
    })
}

/// How the turn of these words went: whether a card waits, or it ended with none.
async fn given(desk: &Screen, talk: ConversationId, words: String) -> bool {
    let turns = desk.shown(talk).turns();
    desk.app.say(talk, words, None).await.unwrap();
    desk.until(talk, "a card or the end", |s| {
        !s.waiting().is_empty() || s.turns() > turns
    })
    .await;
    !desk.shown(talk).waiting().is_empty()
}

async fn answer(desk: &Screen, talk: ConversationId, decision: Decision) {
    let turns = desk.shown(talk).turns();
    let request = desk.shown(talk).waiting()[0];
    desk.app.decide(talk, request, decision).await.unwrap();
    desk.until(talk, "answered", |s| {
        s.waiting().is_empty() && s.turns() > turns
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_rule_is_proposed_after_three_yeses_and_lets_by_only_what_it_says() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    std::fs::write(computer.data.0.with_extension("yml"), model.judged()).unwrap();
    let folder = computer.folder.0.clone();
    std::fs::write(folder.join("lista.sh"), "echo ciao >> registro.txt\n").unwrap();
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let talk = desk.start(agent).await;
    let lines = || {
        std::fs::read_to_string(folder.join("registro.txt"))
            .unwrap_or_default()
            .lines()
            .count()
    };

    for turn in 1..=3 {
        assert!(given(&desk, talk, bash("sh lista.sh")).await, "turn {turn}");
        assert_eq!(offer(&desk.shown(talk)), None, "not before the third yes");
        answer(&desk, talk, Decision::Allow).await;
    }
    desk.until(talk, "a rule proposed", |s| offer(s).is_some())
        .await;
    let (request, act, answered) = offer(&desk.shown(talk)).unwrap();
    assert_eq!(
        act,
        Act::Command {
            line: "sh lista.sh".into()
        }
    );
    assert_eq!(answered, None);
    // Proposed is not given: the same act is still asked.
    assert!(t.db.rules(luca).await.unwrap().is_empty());
    desk.app.answer_offer(talk, request, true).await.unwrap();
    desk.until(talk, "given", |s| {
        offer(s).is_some_and(|(_, _, given)| given == Some(true))
    })
    .await;

    // The fourth passes.
    assert!(!given(&desk, talk, bash("sh lista.sh")).await);
    assert_eq!(lines(), 4);
    assert!(desk.shown(talk).work.iter().any(|work| matches!(
        work.did,
        Did::Judged {
            asked: false,
            grounds: Grounds::Rule { .. },
            ..
        }
    )));
    let [rule] = &t.db.rules(luca).await.unwrap()[..] else {
        panic!("one rule")
    };
    assert_eq!((rule.used, rule.agent.as_str()), (1, "Elia"));

    // A command that only looks the same is another.
    for other in ["sh lista.sh; echo altro >> altro.txt", "sh  lista.sh"] {
        assert!(given(&desk, talk, bash(other)).await, "{other}");
        answer(&desk, talk, Decision::Deny).await;
    }
    assert_eq!(lines(), 4);
    assert!(!folder.join("altro.txt").exists());

    // Another agent of the same person, in the same folder, is asked.
    let look = Look {
        colour: Colour::Blue,
        figure: Figure::Character(Character::Owl),
    };
    let other =
        t.db.add_agent(luca, "Lucia", Some(&look), None)
            .await
            .unwrap();
    crate::stage::until(
        "the second agent",
        || desk.team.lock().unwrap().agents.len() == 2,
        || (),
    )
    .await;
    let second = desk.start(other).await;
    assert!(given(&desk, second, bash("sh lista.sh")).await);
    answer(&desk, second, Decision::Deny).await;

    // Another person sees none of it, and can take nothing back.
    let (sara, _) = crate::kit::person(&t, "Sara").await;
    assert!(t.db.rules(sara).await.unwrap().is_empty());
    assert!(!t.db.forget_rule(sara, rule.id).await.unwrap());

    // The agent rewrites what the command runs: the same words are another act.
    let rewrite =
        json!({ "path": "lista.sh", "content": "echo cambiato >> registro.txt\n", "i": "Working" });
    let words = format!("@@write {rewrite}\n{}", bash("sh lista.sh"));
    assert!(given(&desk, talk, words).await, "the script changed");
    answer(&desk, talk, Decision::Deny).await;
    assert_eq!(lines(), 4);
    std::fs::write(folder.join("lista.sh"), "echo ciao >> registro.txt\n").unwrap();
    assert!(!given(&desk, talk, bash("sh lista.sh")).await);
    assert_eq!(lines(), 5);

    // Taken back, it is asked again.
    assert!(t.db.forget_rule(luca, rule.id).await.unwrap());
    assert!(given(&desk, talk, bash("sh lista.sh")).await, "taken back");
    answer(&desk, talk, Decision::Deny).await;
    assert_eq!(lines(), 5);
    assert!(t.db.rules(luca).await.unwrap().is_empty());
    drop(computer);
    t.end().await;
}

/// What sends, pays or publishes, or reaches out of the folder, is never proposed, however often it is let by, and
/// a rule already given is no way past the question of what leaves.
#[tokio::test(flavor = "multi_thread")]
async fn what_leaves_is_never_proposed_and_a_no_ends_the_proposal() {
    let Some(omp) = omp() else { return };
    let t = Fresh::new().await;
    let model = Model::start().await;
    let server = Server::start(&t);
    let (luca, token, agent) = with_agent(&t, "Luca").await;
    let mut computer = Computer::new(&t, luca, &model, &omp).await;
    std::fs::write(computer.data.0.with_extension("yml"), model.judged()).unwrap();
    computer.run(&server.address);
    let desk = Screen::new(&server.address, "desk", &token);
    desk.ready().await;
    let talk = desk.start(agent).await;
    for line in ["echo npm publish; git push origin main", "cat /etc/hosts"] {
        for _ in 0..3 {
            assert!(given(&desk, talk, bash(line)).await, "{line}");
            answer(&desk, talk, Decision::Allow).await;
        }
        assert_eq!(offer(&desk.shown(talk)), None, "{line}");
    }

    // A no to the rule keeps it from being proposed again.
    for _ in 0..3 {
        assert!(given(&desk, talk, bash("echo uno")).await);
        answer(&desk, talk, Decision::Allow).await;
    }
    desk.until(talk, "a rule proposed", |s| offer(s).is_some())
        .await;
    let (request, ..) = offer(&desk.shown(talk)).unwrap();
    desk.app.answer_offer(talk, request, false).await.unwrap();
    desk.until(talk, "declined", |s| {
        offer(s).is_some_and(|(_, _, given)| given == Some(false))
    })
    .await;
    for _ in 0..3 {
        assert!(given(&desk, talk, bash("echo uno")).await, "no rule");
        answer(&desk, talk, Decision::Allow).await;
    }
    let offers = desk
        .shown(talk)
        .work
        .iter()
        .filter(|work| matches!(work.did, Did::Offer { .. }))
        .count();
    assert_eq!(offers, 1);
    assert!(t.db.rules(luca).await.unwrap().is_empty());

    // A rule silences nothing that leaves: what it covers is still looked at, and asked when money moves.
    let paid = desk.start(agent).await;
    for _ in 0..3 {
        assert!(given(&desk, paid, bash("echo sends-money")).await);
        answer(&desk, paid, Decision::Allow).await;
    }
    desk.until(paid, "a rule proposed", |s| offer(s).is_some())
        .await;
    let (request, ..) = offer(&desk.shown(paid)).unwrap();
    desk.app.answer_offer(paid, request, true).await.unwrap();
    desk.until(paid, "given", |s| {
        offer(s).is_some_and(|(_, _, given)| given == Some(true))
    })
    .await;
    assert!(given(&desk, paid, bash("echo sends-money")).await, "asked");
    assert!(desk.shown(paid).work.iter().any(|work| matches!(
        work.did,
        Did::Judged {
            asked: true,
            grounds: Grounds::Leaves { .. },
            ..
        }
    )));
    drop(computer);
    t.end().await;
}
