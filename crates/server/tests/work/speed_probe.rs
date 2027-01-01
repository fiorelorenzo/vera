//! Temporary, not committed: the speed table of the review, measured the same way.

use crate::{
    fresh::Fresh,
    kit::Server,
    model::Model,
    stage::{Computer, Screen, omp, with_agent},
};
use std::time::{Duration, Instant};
use vera_protocol::{Author, DeviceKind};

fn statements() -> usize {
    std::env::var("PROBE_LOG").ok().map_or(0, |path| {
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .filter(|l| l.contains("LOG:  statement:") || l.contains("LOG:  execute "))
            .count()
    })
}

async fn turn(
    desk: &Screen,
    pocket: &Screen,
    talk: vera_protocol::ConversationId,
    n: usize,
) -> (u128, u128, usize, u128) {
    let words = format!("@@say risposta numero {n}");
    let page = pocket.page(talk);
    let before = statements();
    let start = Instant::now();
    desk.app.say(talk, words.clone()).await.unwrap();
    let mut seen = 0;
    let (first, count) = loop {
        {
            let page = page.lock().unwrap();
            if seen == 0 && page.messages.iter().any(|m| m.text == words) {
                seen = start.elapsed().as_millis().max(1);
            }
            if page
                .messages
                .iter()
                .filter(|m| matches!(m.author, Author::Agent(_)) && !m.text.is_empty())
                .count()
                >= n
            {
                break (start.elapsed().as_millis(), statements() - before);
            }
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    };
    let turns = loop {
        if page.lock().unwrap().turns() >= n {
            break start.elapsed().as_millis();
        }
        tokio::time::sleep(Duration::from_millis(1)).await;
    };
    (seen, first, count, turns)
}

#[tokio::test(flavor = "multi_thread")]
async fn speed() {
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
    let desk = Screen::new(&server.address, "desk", &token);
    let pocket = Screen::new(&server.address, "pocket", &phone);
    desk.ready().await;
    pocket.ready().await;
    let mut talks = Vec::new();
    for at in 0..6 {
        let talk = desk.start(agent).await;
        pocket.until(talk, "listed", |_| true).await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let m = turn(&desk, &pocket, talk, 1).await;
        eprintln!(
            "SPEED new {at}: words {} first {} statements {} turn {}",
            m.0, m.1, m.2, m.3
        );
        talks.push(talk);
    }
    for n in 2..10 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let m = turn(&desk, &pocket, talks[5], n).await;
        eprintln!(
            "SPEED warm {n}: words {} first {} statements {} turn {}",
            m.0, m.1, m.2, m.3
        );
    }
    computer.kill();
    t.end().await;
}
