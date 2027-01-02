//! Model accounts: real server processes on a real database and the account service, against stand-ins for every
//! provider. Nothing leaves the machine and nothing costs. The service runs on the bun that `pnpm install` brings, or
//! on `VERA_BUN`.

// The helpers of the live tests are here in part only, and a helper fails the test like the test itself.
#![allow(clippy::unwrap_used, dead_code)]

#[path = "../live/kit.rs"]
mod kit;

#[path = "../../../database/tests/it/fresh.rs"]
mod fresh;

mod chains;
mod look;
mod omp;
mod page;
mod world;

use serde_json::{Value, json};
use sqlx::{ConnectOptions, Row};
use std::time::{Duration, Instant};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    time,
};
use vera_database::{Opens, SecretId};
use vera_protocol::{
    Character, Colour, ConversationId, Fault, Figure, Look, Notice, Reach, SpaceKind, What,
};
use world::{Person, World, drain};

/// A desktop app that listens where the provider sends the browser back, and hands the address over.
async fn catch(world: &World, person: &Person, mut view: Value, account: &str) -> Value {
    view = world
        .until(&world.server, person, view, |v| {
            v["show"]["url"].is_string() && v["paste"] == true
        })
        .await;
    let back = view["show"]["returns_to"].as_str().unwrap();
    let address = back
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap()
        .replace("localhost", "127.0.0.1");
    let listener = TcpListener::bind(&address)
        .await
        .expect("the port of the return is taken on this machine");
    let url = view["show"]["url"].as_str().unwrap().to_owned();
    let sent = world.browse(&url, account).await;
    let (http, target) = (world.http.clone(), sent.replace("localhost", "127.0.0.1"));
    let browser = tokio::spawn(async move { http.get(target).send().await.unwrap().status() });
    let (mut stream, _) = listener.accept().await.unwrap();
    let mut request = vec![0; 16 * 1024];
    let read = stream.read(&mut request).await.unwrap();
    let path = String::from_utf8_lossy(&request[..read])
        .split(' ')
        .nth(1)
        .unwrap()
        .to_owned();
    stream
        .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
        .await
        .unwrap();
    assert!(browser.await.unwrap().is_success());
    let origin = back.split('/').take(3).collect::<Vec<_>>().join("/");
    world
        .type_in(
            person,
            &view["id"],
            json!({ "paste": format!("{origin}{path}") }),
        )
        .await;
    world
        .until(&world.server, person, view, |v| v["status"] != "working")
        .await
}

#[tokio::test(flavor = "multi_thread")]
async fn every_kind_of_sign_in_from_a_desktop_and_a_phone() {
    let world = World::new().await;
    let sara = world.person("Sara").await;

    // A desktop catches the return to localhost while the service is elsewhere.
    let view = world
        .start_sign_in(&sara, json!({ "way": "anthropic" }))
        .await;
    let view = catch(&world, &sara, view, "sara").await;
    assert_eq!(view["status"], "connected", "{view}");
    // A phone pastes the address its browser could not open; the other kinds are the same on both.
    let kinds: &[(&str, &[&str])] = &[
        ("openai-codex", &[]),
        ("openai-codex-device", &[]),
        ("github-copilot", &[]),
        ("cursor", &[]),
        ("perplexity", &[]),
        ("gitlab-duo-agent", &[]),
        ("deepseek", &[]),
        ("cloudflare-workers-ai", &[]),
        ("kiro", &[]),
    ];
    for (way, answers) in kinds {
        let view = world.walk(&sara, "sara", way, answers, json!({})).await;
        assert_eq!(view["status"], "connected", "{way}: {view}");
    }
    // Somebody else's, since one person starts ten sign-ins at once and then two a minute.
    let luca = world.person("Luca").await;
    world.connect(&luca, "luca", "openai").await;
    let lucas = world.accounts(&luca).await;
    assert_eq!(lucas[0]["connection"], "key");
    assert_eq!(lucas[0]["plan"], false);
    // An account of another kind, which the sign-in offers to who cannot get in.
    world.connect(&luca, "luca", "kiro-company").await;
    let accounts = world.accounts(&sara).await;
    let of = |provider: &str| {
        accounts
            .iter()
            .find(|a| a["provider"] == provider)
            .unwrap_or_else(|| panic!("no account of {provider} in {accounts:#?}"))
    };
    assert_eq!(of("anthropic")["who"], "sara@example.com");
    assert_eq!(of("anthropic")["plan"], true);
    // The site and the code of ChatGPT are one provider, and both connected the same person once.
    assert_eq!(
        accounts
            .iter()
            .filter(|a| a["provider"] == "openai-codex")
            .count(),
        1
    );

    let (status, providers) = world
        .api(&sara.session, "GET", "/api/models/providers", None)
        .await;
    assert_eq!(status, 200);
    let chatgpt = providers
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["provider"] == "openai-codex")
        .unwrap();
    // The way that needs a setting switched on elsewhere comes second, and says so.
    assert_eq!(chatgpt["ways"][0]["id"], "openai-codex");
    assert_eq!(chatgpt["ways"][1]["setting"], "chatgpt_device_code");
    let bedrock = providers
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["provider"] == "amazon-bedrock")
        .unwrap();
    assert_eq!(bedrock["unavailable"]["code"], "cloud_credentials");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn signing_in_again_keeps_to_the_same_person_also_where_the_way_is_no_longer_offered() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let claude = world.connect(&sara, "sara", "anthropic").await;
    sqlx::query("update provider_account set way = 'anthropic-long-lived'")
        .execute(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap();
    // It goes on working, and its way cannot be started again.
    assert_eq!(world.accounts(&sara).await[0]["state"], "ok");
    let old = Some(json!({ "way": "anthropic-long-lived" }));
    let (status, _) = world
        .api(&sara.session, "POST", "/api/models/sign-ins", old)
        .await;
    assert_eq!(status, 404);

    let replaces = json!({ "replaces": claude });
    let view = world
        .walk(&sara, "giulia", "anthropic", &[], replaces.clone())
        .await;
    assert_eq!(view["error"], "other_account", "{view}");
    let accounts = world.accounts(&sara).await;
    assert_eq!(accounts.len(), 1, "{accounts:#?}");
    assert_eq!(accounts[0]["who"], "sara@example.com");

    let view = world.walk(&sara, "sara", "anthropic", &[], replaces).await;
    assert_eq!(view["status"], "connected", "{view}");
    assert_eq!(world.accounts(&sara).await[0]["way"], "anthropic");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_that_says_nothing_of_whose_it_is_is_not_one_more_each_time() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let first = world.connect(&sara, "sara", "kiro").await;
    assert_eq!(world.connect(&sara, "sara", "kiro").await, first);
    // Another kind of account is another one.
    assert_ne!(world.connect(&sara, "sara", "kiro-github").await, first);
    let accounts = world.accounts(&sara).await;
    assert_eq!(accounts.len(), 2, "{accounts:#?}");
    assert!(accounts.iter().all(|a| a["who"].is_null()), "{accounts:#?}");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn two_people_sign_in_together_and_any_server_answers() {
    let world = World::new().await;
    let other = world.service.server(&world.t);
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    for way in ["anthropic", "openai-codex"] {
        let ready = |v: &Value| v["show"]["url"].is_string() && v["paste"] == true;
        let saras = world.start_sign_in(&sara, json!({ "way": way })).await;
        let lucas = world.start_sign_in(&luca, json!({ "way": way })).await;
        // Started on one server, followed and answered on the other.
        let saras = world.until(&other, &sara, saras, ready).await;
        let lucas = world.until(&other, &luca, lucas, ready).await;
        let sent_to_sara = world
            .browse(saras["show"]["url"].as_str().unwrap(), "sara")
            .await;
        let path = |view: &Value| format!("/api/models/sign-ins/{}", view["id"].as_str().unwrap());

        // Nobody else sees a sign-in, or types into it.
        let (status, _) = world.api(&luca.session, "GET", &path(&saras), None).await;
        assert_eq!(status, 404);
        let typed = Some(json!({ "paste": sent_to_sara }));
        let (status, _) = world
            .api(&luca.session, "POST", &path(&saras), typed.clone())
            .await;
        assert_eq!(status, 404);

        // Sara's address does not end Luca's sign-in.
        let (status, _) = world
            .on(&other, &luca.session, "POST", &path(&lucas), typed.clone())
            .await;
        assert_eq!(status, 204);
        let lucas = world
            .until(&world.server, &luca, lucas, |v| v["rejected"] == true)
            .await;
        let sent_to_luca = world
            .browse(lucas["show"]["url"].as_str().unwrap(), "luca")
            .await;
        world
            .type_in(&luca, &lucas["id"], json!({ "paste": sent_to_luca }))
            .await;
        let (status, _) = world
            .on(&other, &sara.session, "POST", &path(&saras), typed)
            .await;
        assert_eq!(status, 204);
        for (person, view) in [(&sara, saras), (&luca, lucas)] {
            let view = world
                .until(&world.server, person, view, |v| v["status"] != "working")
                .await;
            assert_eq!(view["status"], "connected", "{view}");
        }
    }
    for (person, name) in [(&sara, "sara"), (&luca, "luca")] {
        let accounts = world.accounts(person).await;
        assert_eq!(accounts.len(), 2, "{accounts:#?}");
        for account in accounts {
            assert_eq!(account["who"], format!("{name}@example.com"));
        }
    }
    drop(other);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_renewal_is_made_once_for_two_servers_at_once() {
    let world = World::new().await;
    let other = world.service.server(&world.t);
    let sara = world.person("Sara").await;
    // A token that is already near its end when it is given.
    world.set(json!({ "tokenSeconds": 30 })).await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let model = world.model(&sara, &account, "haiku").await;
    world.set(json!({ "tokenSeconds": 3600 })).await;
    // Asking the list renewed it: due again, for the servers to fight over.
    sqlx::query("update provider_account set renew_at = now()")
        .execute(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap();
    let before = world.stand_in(json!({})).await["renewals"]
        .as_array()
        .unwrap()
        .len();
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut asking = Vec::new();
    for at in 0..12 {
        let server = if at % 2 == 0 { &world.server } else { &other };
        asking.push(world.ask(server, &token, &model));
    }
    for answer in futures_util::future::join_all(asking).await {
        assert_eq!(answer.status(), 200);
        assert!(answer.text().await.unwrap().contains("hello from sara"));
    }
    let renewals = world.stand_in(json!({})).await["renewals"]
        .as_array()
        .unwrap()
        .len();
    assert_eq!(renewals - before, 1);
    let bearers = world.bearers().await;
    let last = &bearers[bearers.len() - 12..];
    assert!(
        last.iter().all(|b| b == &last[0]),
        "not all on the new token"
    );
    drop(other);
    world.end().await;
}

/// Starts a slow answer and waits until it is on its way.
async fn running(
    world: &World,
    token: &str,
    model: &str,
) -> tokio::task::JoinHandle<(String, Instant)> {
    let answer = world.ask(&world.server, token, model).await;
    assert_eq!(answer.status(), 200);
    let running = drain(answer);
    time::sleep(Duration::from_millis(500)).await;
    assert!(!running.is_finished());
    running
}

/// The answer ended soon after `since`, and without the words that close a whole one.
async fn cut(
    running: tokio::task::JoinHandle<(String, Instant)>,
    since: Instant,
    within: Duration,
) {
    let (text, at) = running.await.unwrap();
    assert!(at - since < within, "cut after {:?}", at - since);
    assert!(!text.contains("message_stop"), "{text}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_opens_its_own_persons_account_only_while_it_holds() {
    let world = World::new().await;
    let other = world.service.server(&world.t);
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    let claude = world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sara", "deepseek").await;
    world.connect(&luca, "luca", "deepseek").await;
    let claude = world.model(&sara, &claude, "haiku").await;
    let token = |given: Value| {
        (
            given["id"].as_str().unwrap().to_owned(),
            given["token"].as_str().unwrap().to_owned(),
        )
    };
    let given = world.token(&sara).await;
    assert_eq!(given["providers"], json!(["anthropic", "deepseek"]));
    let (id, sara_token) = token(given);
    let (_, luca_token) = token(world.token(&luca).await);

    let (status, answer) = world.answered(&sara_token, &claude).await;
    assert_eq!(status, 200, "{answer}");
    assert!(answer.contains("hello from sara"), "{answer}");
    let seen = world.bearers().await.pop().unwrap();
    assert!(!answer.contains(&seen));
    // The same model, with Luca's token: he never connected Claude, and nobody else's pays for him.
    let calls = world.bearers().await.len();
    assert_eq!(world.answered(&luca_token, &claude).await.0, 401);
    assert_eq!(world.answered("vera_run_nobody", &claude).await.0, 401);
    // Nothing but a model.
    for path in [
        "v1/usage",
        "v1/tunnel",
        "v1/embeddings",
        "v1/credentials/check",
    ] {
        let url = format!("http://{}/model/anthropic/{path}", world.server.address);
        let answer = world
            .http
            .get(url)
            .bearer_auth(&sara_token)
            .send()
            .await
            .unwrap();
        assert_eq!(answer.status(), 404, "{path}");
    }
    assert_eq!(world.bearers().await.len(), calls);
    // A team pays for its own work.
    let team = world
        .t
        .db
        .make_team(sara.account, "Studio Nord")
        .await
        .unwrap();
    let spaces = world.t.db.spaces(sara.account).await.unwrap();
    assert!(
        spaces
            .iter()
            .any(|s| s.id == team && s.kind == SpaceKind::Team)
    );
    let (status, refused) = world
        .api(
            &sara.session,
            "POST",
            "/api/models/token",
            Some(json!({ "space": team })),
        )
        .await;
    assert_eq!((status, &refused["error"]), (403, &json!("team_pays")));

    world.set(json!({ "slowMs": 8000 })).await;
    let abandoned = || async {
        world.stand_in(json!({})).await["abandoned"]
            .as_u64()
            .unwrap()
    };
    let before = abandoned().await;
    // Taken back on another server, in the middle of the answer.
    let answer = running(&world, &sara_token, &claude).await;
    let path = format!("/api/models/tokens/{id}");
    let (status, _) = world.on(&other, &luca.session, "DELETE", &path, None).await;
    assert_eq!(status, 404, "somebody else's token");
    let taken = Instant::now();
    let (status, _) = world.on(&other, &sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    cut(answer, taken, Duration::from_millis(1500)).await;
    assert_eq!(world.answered(&sara_token, &claude).await.0, 401);
    time::sleep(Duration::from_millis(500)).await;
    assert_eq!(
        abandoned().await - before,
        1,
        "the provider was not told to stop"
    );

    // Over in the middle of the answer.
    let (_, short) = token(world.token(&sara).await);
    let mut admin = world.t.place.connect().await.unwrap();
    sqlx::query("update runner_token set expires_at = now() + interval '3 seconds'")
        .execute(&mut admin)
        .await
        .unwrap();
    let started = Instant::now();
    let answer = running(&world, &short, &claude).await;
    cut(answer, started, Duration::from_millis(4500)).await;
    assert_eq!(world.answered(&short, &claude).await.0, 401);

    // The account removed.
    let (_, fresh) = token(world.token(&sara).await);
    let answer = running(&world, &fresh, &claude).await;
    let account = world.accounts(&sara).await[0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let path = format!("/api/models/accounts/{account}");
    let (status, _) = world.api(&luca.session, "DELETE", &path, None).await;
    assert_eq!(status, 404, "somebody else's account");
    let removed = Instant::now();
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    cut(answer, removed, Duration::from_millis(1500)).await;
    assert_eq!(world.answered(&fresh, &claude).await.0, 401);

    // Signing a device out takes back the tokens of the runners.
    world.connect(&sara, "sara", "anthropic").await;
    let (_, last) = token(world.token(&sara).await);
    world.set(json!({ "slowMs": 8000 })).await;
    let answer = running(&world, &last, &claude).await;
    let signed_out = Instant::now();
    let (status, _) = world
        .api(&sara.session, "DELETE", "/api/session", None)
        .await;
    assert_eq!(status, 200);
    cut(answer, signed_out, Duration::from_millis(1500)).await;
    assert_eq!(world.answered(&last, &claude).await.0, 401);
    drop(other);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_access_that_ended_says_how_to_get_it_back() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let model = world.model(&sara, &account, "haiku").await;
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(world.answered(&token, &model).await.0, 200);

    // The provider takes one access back: it is renewed and asked again, and the job never notices.
    let bearer = world.bearers().await.pop().unwrap();
    world.set(json!({ "refusedBearers": [bearer] })).await;
    let (status, answer) = world.answered(&token, &model).await;
    assert_eq!(status, 200, "{answer}");
    assert_ne!(world.bearers().await.pop().unwrap(), bearer);

    // It ends the sign-in: the renewal is refused.
    let bearer = world.bearers().await.pop().unwrap();
    world
        .set(json!({ "refusedBearers": [bearer], "refuseRefresh": true }))
        .await;
    let (status, answer) = world.answered(&token, &model).await;
    assert_eq!(status, 401, "{answer}");
    assert!(answer.contains("Connect it again"), "{answer}");
    let listed = &world.accounts(&sara).await[0];
    assert_eq!(
        (&listed["state"], &listed["way"]),
        (&json!("expired"), &json!("anthropic"))
    );

    // Signing in again, into the same account: the job goes on with its token.
    world
        .set(json!({ "refusedBearers": [], "refuseRefresh": false }))
        .await;
    let again = world
        .walk(
            &sara,
            "sara",
            "anthropic",
            &[],
            json!({ "replaces": account }),
        )
        .await;
    assert_eq!(again["account"], json!(account), "{again}");
    assert_eq!(world.accounts(&sara).await[0]["state"], "ok");
    assert_eq!(world.answered(&token, &model).await.0, 200);

    // A key the provider refuses is connected again too.
    let key = world.connect(&sara, "sara", "deepseek").await;
    let deepseek = world.model(&sara, &key, "").await;
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    world.set(json!({ "refusedBearers": ["key-sara"] })).await;
    assert_eq!(world.answered(&token, &deepseek).await.0, 401);
    let accounts = world.accounts(&sara).await;
    let listed = accounts.iter().find(|a| a["id"] == json!(key)).unwrap();
    assert_eq!(listed["state"], "expired", "{listed}");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_provider_switched_off_stops_at_once_with_no_restart() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let model = world.model(&sara, &account, "haiku").await;
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    world.set(json!({ "slowMs": 8000 })).await;
    let answer = running(&world, &token, &model).await;

    let off = world.service.folder.join("off");
    std::fs::write(&off, "# Closed until the terms are read.\nanthropic\n").unwrap();
    let switched = Instant::now();
    // The file is looked at every second.
    cut(answer, switched, Duration::from_millis(2500)).await;
    assert_eq!(world.answered(&token, &model).await.0, 403);
    let (status, refused) = world
        .api(
            &sara.session,
            "POST",
            "/api/models/sign-ins",
            Some(json!({ "way": "anthropic" })),
        )
        .await;
    assert_eq!((status, &refused["error"]), (403, &json!("switched_off")));
    assert_eq!(world.accounts(&sara).await[0]["state"], "off");
    assert_eq!(world.token(&sara).await["providers"], json!([]));
    let (_, providers) = world
        .api(&sara.session, "GET", "/api/models/providers", None)
        .await;
    let anthropic = providers
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["provider"] == "anthropic");
    assert_eq!(anthropic.unwrap()["off"], true);

    std::fs::write(&off, "").unwrap();
    world.set(json!({ "slowMs": 0 })).await;
    time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(world.answered(&token, &model).await.0, 200);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_plan_says_what_it_has_left_and_when_its_limit_is_reached() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let path = format!("/api/models/accounts/{account}/usage");
    let (status, usage) = world.api(&sara.session, "GET", &path, None).await;
    assert_eq!(status, 200, "{usage}");
    let window = &usage["limits"][0];
    assert_eq!(window["used"], 0.42, "{usage}");
    assert!(window["resets_at"].as_f64().unwrap() > 0.0, "{usage}");

    let model = world.model(&sara, &account, "haiku").await;
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    // Sixteen answers at once on one account, and no seventeenth.
    world.set(json!({ "slowMs": 8000 })).await;
    let sixteen = (0..16).map(|_| world.ask(&world.server, &token, &model));
    let mut running = Vec::new();
    for answer in futures_util::future::join_all(sixteen).await {
        assert_eq!(answer.status(), 200);
        running.push(drain(answer));
    }
    let one_more = world.ask(&world.server, &token, &model).await;
    assert_eq!(one_more.status(), 429);
    assert!(one_more.headers().contains_key("retry-after"));
    futures_util::future::join_all(running).await;

    world.set(json!({ "slowMs": 0, "limited": true })).await;
    let answer = world.ask(&world.server, &token, &model).await;
    assert_eq!(answer.status(), 429);
    assert!(answer.headers().contains_key("retry-after"));
    let listed = &world.accounts(&sara).await[0];
    assert_eq!(listed["state"], "limited", "{listed}");
    assert!(listed["limited_until"].is_i64(), "{listed}");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_waits_uses_no_connected_account() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    // A new phone of hers, let in with the mail and not yet let further.
    let phone = world
        .t
        .db
        .enter(
            sara.account,
            "Telefono",
            vera_protocol::DeviceKind::Phone,
            None,
            true,
            &Default::default(),
        )
        .await
        .unwrap()
        .token;
    for (method, path) in [
        ("GET", "/api/models/accounts"),
        ("GET", "/api/models/plans"),
        ("POST", "/api/models/sign-ins"),
        ("GET", "/api/models/sign-ins"),
        ("POST", "/api/models/token"),
        ("DELETE", "/api/models/tokens"),
        // Which account answers each kind of work, and what is paid by use.
        ("GET", "/api/models/choices"),
        ("PUT", "/api/models/choices"),
        ("DELETE", "/api/models/choices"),
        ("PUT", "/api/models/choices/paid"),
        (
            "POST",
            "/api/models/jobs/00000000-0000-0000-0000-000000000001/paid",
        ),
    ] {
        let body = (method != "GET" && method != "DELETE").then(|| json!({}));
        let (status, said) = world.api(&phone, method, path, body).await;
        assert_eq!(
            (status, said),
            (403, json!({ "error": "held" })),
            "{method} {path}"
        );
    }
    let (status, _) = world
        .api(&sara.session, "GET", "/api/models/accounts", None)
        .await;
    assert_eq!(status, 200);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_sign_in_ends_by_itself_or_by_the_person() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let view = world
        .start_sign_in(&sara, json!({ "way": "anthropic" }))
        .await;
    let view = world
        .until(&world.server, &sara, view, |v| v["paste"] == true)
        .await;
    // An app that slept finds it again.
    let (_, open) = world
        .api(&sara.session, "GET", "/api/models/sign-ins", None)
        .await;
    assert_eq!(open[0]["id"], view["id"]);
    assert_eq!(open[0]["show"]["url"], view["show"]["url"]);

    let path = format!("/api/models/sign-ins/{}", view["id"].as_str().unwrap());
    let mut admin = world.t.place.connect().await.unwrap();
    let ten: f64 = sqlx::query_scalar(
        "select extract(epoch from expires_at - now())::float8 from provider_sign_in",
    )
    .fetch_one(&mut admin)
    .await
    .unwrap();
    assert!((590.0..=600.0).contains(&ten), "{ten}");
    sqlx::query("update provider_sign_in set expires_at = now()")
        .execute(&mut admin)
        .await
        .unwrap();
    let (_, ended) = world.api(&sara.session, "GET", &path, None).await;
    assert_eq!(ended["status"], "expired", "{ended}");
    let (status, _) = world
        .api(
            &sara.session,
            "POST",
            &path,
            Some(json!({ "paste": "late" })),
        )
        .await;
    assert_eq!(status, 404);

    let view = world.start_sign_in(&sara, json!({ "way": "cursor" })).await;
    let path = format!("/api/models/sign-ins/{}", view["id"].as_str().unwrap());
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    let (_, ended) = world.api(&sara.session, "GET", &path, None).await;
    assert_eq!(ended["status"], "cancelled", "{ended}");
    assert!(world.accounts(&sara).await.is_empty());
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_risk_to_the_persons_account_is_accepted_first_and_written_down() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let (_, providers) = world
        .api(&sara.session, "GET", "/api/models/providers", None)
        .await;
    let way = providers
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|p| p["ways"].as_array().unwrap())
        .find(|w| w["warning"].is_string())
        .expect("omp marks some sign-in as at the person's own risk");
    let (id, warning) = (way["id"].clone(), way["warning"].clone());
    let (status, refused) = world
        .api(
            &sara.session,
            "POST",
            "/api/models/sign-ins",
            Some(json!({ "way": id })),
        )
        .await;
    assert_eq!(status, 409, "{refused}");
    assert_eq!(refused, json!({ "error": "risk", "warning": warning }));
    let written = "select words from provider_consent";
    let mut admin = world.t.place.connect().await.unwrap();
    assert!(
        sqlx::query_scalar::<_, String>(written)
            .fetch_optional(&mut admin)
            .await
            .unwrap()
            .is_none()
    );
    world
        .start_sign_in(&sara, json!({ "way": id, "accept_risk": true }))
        .await;
    let words: String = sqlx::query_scalar(written)
        .fetch_one(&mut admin)
        .await
        .unwrap();
    assert_eq!(json!(words), warning);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_dump_of_the_database_and_every_log_hold_no_secret() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    // A token that is near its end, so that it is renewed too.
    world.set(json!({ "tokenSeconds": 30 })).await;
    let claude = world.connect(&sara, "sara", "anthropic").await;
    world.set(json!({ "tokenSeconds": 3600 })).await;
    world.connect(&sara, "sara", "deepseek").await;
    let claude = world.model(&sara, &claude, "haiku").await;
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(world.answered(&token, &claude).await.0, 200);
    // A provider that quotes the token back.
    world.set(json!({ "quoteBearer": true })).await;
    let (_, quoted) = world.answered(&token, &claude).await;
    assert!(quoted.contains("rejected"), "{quoted}");
    // A code that was pasted into a sign-in that did not take it.
    let view = world
        .start_sign_in(&sara, json!({ "way": "openai-codex" }))
        .await;
    world
        .until(&world.server, &sara, view.clone(), |v| v["paste"] == true)
        .await;
    world
        .type_in(
            &sara,
            &view["id"],
            json!({ "paste": "code-pasted-by-sara" }),
        )
        .await;
    time::sleep(Duration::from_secs(1)).await;

    let seen = world.stand_in(json!({})).await;
    let mut secrets: Vec<String> = seen["issued"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_owned())
        .collect();
    assert!(secrets.len() >= 4, "{secrets:?}");
    assert!(!quoted.contains(secrets.last().unwrap()));
    secrets.extend([
        "key-sara".into(),
        "code-pasted-by-sara".into(),
        token.clone(),
    ]);
    secrets.push(world.service.secret.clone());
    // As a column of bytes shows them.
    let hex: Vec<String> = secrets
        .iter()
        .map(|s| s.bytes().map(|b| format!("{b:02x}")).collect())
        .collect();

    let mut admin = world.t.place.connect().await.unwrap();
    let tables: Vec<String> = sqlx::query_scalar(
        "select quote_ident(table_name) from information_schema.tables where table_schema = 'public'",
    )
    .fetch_all(&mut admin)
    .await
    .unwrap();
    let mut dump = String::new();
    for table in tables {
        let rows = sqlx::query(sqlx::AssertSqlSafe(format!(
            "select t::text from {table} t"
        )))
        .fetch_all(&mut admin)
        .await
        .unwrap();
        for row in rows {
            dump.push_str(&row.get::<String, _>(0));
            dump.push('\n');
        }
    }
    assert!(dump.contains("sara@example.com"), "the dump is empty");
    let server = world.server.log.lock().unwrap().join("\n");
    let service = world.service.log.lock().unwrap().join("\n");
    assert!(
        service.contains("rejected"),
        "the refusal is in the log, without the token"
    );
    for (what, text) in [
        ("database", &dump),
        ("server's log", &server),
        ("service's log", &service),
    ] {
        for secret in secrets.iter().chain(&hex) {
            assert!(!text.contains(secret.as_str()), "a secret is in the {what}");
        }
    }
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_answer_nobody_reads_is_still_cut_and_gives_its_place_back() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let model = world.model(&sara, &account, "haiku").await;
    let given = world.token(&sara).await;
    let token = given["token"].as_str().unwrap();
    let abandoned = || async {
        world.stand_in(json!({})).await["abandoned"]
            .as_u64()
            .unwrap()
    };
    world.set(json!({ "flood": true })).await;
    let before = abandoned().await;
    // As many as one account serves at once, none of them read: every buffer on the way fills.
    let mut unread = Vec::new();
    for _ in 0..16 {
        let answer = world.ask(&world.server, token, &model).await;
        assert_eq!(answer.status(), 200);
        unread.push(answer);
    }
    time::sleep(Duration::from_secs(1)).await;
    let path = format!("/api/models/tokens/{}", given["id"].as_str().unwrap());
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    let until = Instant::now() + Duration::from_secs(10);
    while abandoned().await - before < 16 {
        assert!(Instant::now() < until, "the provider was not told to stop");
        time::sleep(Duration::from_millis(100)).await;
    }
    world.set(json!({ "flood": false })).await;
    let fresh = world.token(&sara).await;
    let (status, answer) = world
        .answered(fresh["token"].as_str().unwrap(), &model)
        .await;
    assert_eq!(status, 200, "{answer}");

    // A request that stops halfway is let go as soon as its token is taken back.
    let mut halfway = TcpStream::connect(world.server.address.to_string())
        .await
        .unwrap();
    let head = format!(
        "POST /model/anthropic/v1/messages HTTP/1.1\r\nhost: vera\r\nauthorization: Bearer {}\r\n\
         content-type: application/json\r\ncontent-length: 1000\r\n\r\n{{",
        fresh["token"].as_str().unwrap()
    );
    halfway.write_all(head.as_bytes()).await.unwrap();
    time::sleep(Duration::from_millis(300)).await;
    let path = format!("/api/models/tokens/{}", fresh["id"].as_str().unwrap());
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    let mut said = [0; 12];
    time::timeout(Duration::from_secs(3), halfway.read_exact(&mut said))
        .await
        .expect("the request is still waited for")
        .unwrap();
    assert_eq!(&said, b"HTTP/1.1 401");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_renewed_sign_in_is_written_before_anything_else_however_long_it_takes() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let model = world.model(&sara, &account, "haiku").await;
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let renewals = || async {
        world.stand_in(json!({})).await["renewals"]
            .as_array()
            .unwrap()
            .len()
    };
    let before = renewals().await;
    let mut admin = world.t.place.connect().await.unwrap();
    for statement in [
        "create function not_now() returns trigger language plpgsql as \
         $$ begin raise exception 'not now'; end $$",
        "create trigger not_now before update of version on provider_account \
         for each row execute function not_now()",
        "update provider_account set renew_at = now()",
    ] {
        sqlx::query(statement).execute(&mut admin).await.unwrap();
    }
    let asked = world.ask(&world.server, &token, &model);
    let later = async {
        time::sleep(Duration::from_secs(2)).await;
        let mut admin = world.t.place.connect().await.unwrap();
        sqlx::query("drop trigger not_now on provider_account")
            .execute(&mut admin)
            .await
            .unwrap();
    };
    let (answer, ()) = tokio::join!(asked, later);
    assert_eq!(answer.status(), 200);
    assert!(answer.text().await.unwrap().contains("hello from sara"));
    assert_eq!(renewals().await - before, 1, "the old token is spent once");
    assert_eq!(world.accounts(&sara).await[0]["state"], "ok");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_app_asks_about_a_sign_in_as_often_as_it_likes() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let view = world
        .start_sign_in(&sara, json!({ "way": "anthropic" }))
        .await;
    // Only starting one is limited. A phone and a desktop that look every second for all its ten minutes ask 1200
    // times.
    let path = format!("/api/models/sign-ins/{}", view["id"].as_str().unwrap());
    for _ in 0..1200 {
        let (status, said) = world.api(&sara.session, "GET", &path, None).await;
        assert_eq!(status, 200, "{said}");
    }
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_person_has_two_sign_ins_open_at_most() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let first = world
        .start_sign_in(&sara, json!({ "way": "anthropic" }))
        .await;
    world
        .start_sign_in(&sara, json!({ "way": "openai-codex" }))
        .await;
    let third = json!({ "way": "zai" });
    let (status, refused) = world
        .api(
            &sara.session,
            "POST",
            "/api/models/sign-ins",
            Some(third.clone()),
        )
        .await;
    assert_eq!(
        (status, &refused["error"]),
        (409, &json!("sign_ins_open")),
        "{refused}"
    );
    let path = format!("/api/models/sign-ins/{}", first["id"].as_str().unwrap());
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    world.start_sign_in(&sara, third).await;
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn requests_announced_and_never_sent_hold_nobody_up() {
    let world = World::new().await;
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    world.connect(&sara, "sara", "anthropic").await;
    let lucas = world.connect(&luca, "luca", "anthropic").await;
    let lucas = world.model(&luca, &lucas, "haiku").await;
    let sara_token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let luca_token = world.token(&luca).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    // As many as one account takes at once, each as large as a request may be, and not a byte of any.
    let head = format!(
        "POST /model/anthropic/v1/messages HTTP/1.1\r\nhost: vera\r\nauthorization: Bearer {sara_token}\r\n\
         content-type: application/json\r\ncontent-length: {}\r\n\r\n",
        32 * 1024 * 1024
    );
    let mut announced = Vec::new();
    for _ in 0..16 {
        let mut one = TcpStream::connect(world.server.address.to_string())
            .await
            .unwrap();
        one.write_all(head.as_bytes()).await.unwrap();
        announced.push(one);
    }
    // Until each has got as far as it goes: nothing of the server says when, and the database is asked first.
    time::sleep(Duration::from_secs(5)).await;
    let (status, answer) =
        time::timeout(Duration::from_secs(10), world.answered(&luca_token, &lucas))
            .await
            .expect("somebody else's request waits behind them");
    assert_eq!(status, 200, "{answer}");
    drop(announced);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_renewal_runs_to_its_end_when_whoever_asked_has_left() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    let account = world.connect(&sara, "sara", "anthropic").await;
    let model = world.model(&sara, &account, "haiku").await;
    let token = world.token(&sara).await["token"]
        .as_str()
        .unwrap()
        .to_owned();
    let renewals = || async {
        let seen = world.stand_in(json!({})).await;
        (
            seen["renewals"].as_array().unwrap().len(),
            seen["renewalsLost"].as_u64().unwrap(),
        )
    };
    let (before, _) = renewals().await;
    world.set(json!({ "slowRefreshMs": 3000 })).await;
    let mut admin = world.t.place.connect().await.unwrap();
    sqlx::query("update provider_account set renew_at = now()")
        .execute(&mut admin)
        .await
        .unwrap();
    // The runner gives up while the provider is still answering.
    let left = time::timeout(
        Duration::from_secs(1),
        world.ask(&world.server, &token, &model),
    )
    .await;
    assert!(left.is_err(), "answered before the runner left");
    time::sleep(Duration::from_secs(3)).await;
    assert_eq!(renewals().await, (before + 1, 0));
    let (status, answer) = world.answered(&token, &model).await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        renewals().await,
        (before + 1, 0),
        "the new token was not written"
    );
    assert_eq!(world.accounts(&sara).await[0]["state"], "ok");
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_job_whose_account_cannot_answer_says_so_in_its_conversation() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    // Two accounts of one provider, both in the chain of the job.
    let first = world.connect(&sara, "sara", "anthropic").await;
    let second = world.connect(&sara, "sara-work", "anthropic").await;
    let model = world.model(&sara, &first, "haiku").await;
    // As omp names the second, which asks by that name for it.
    let also = model.replacen(
        "anthropic",
        &format!("anthropic~{}", &second.replace('-', "")[20..]),
        1,
    );
    let accounts = [&first, &second].map(|id| SecretId(id.parse().unwrap()));

    let db = &world.t.db;
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent = db
        .add_agent(sara.account, "Elia", Some(&look), None)
        .await
        .unwrap();
    let spaces = db.spaces(sara.account).await.unwrap();
    let own = spaces
        .iter()
        .find(|s| s.kind == SpaceKind::Personal)
        .unwrap();
    let conversation = ConversationId::new();
    db.start_with(
        sara.account,
        conversation,
        own.id,
        "",
        Reach::Private,
        Some(agent),
    )
    .await
    .unwrap();
    let (computer, _) = db.add_computer(sara.account, "Portatile").await.unwrap();
    db.give(sara.account, conversation, computer).await.unwrap();
    let (_, token) = db
        .give_job_token(
            sara.account,
            computer,
            conversation,
            1,
            &Opens {
                accounts: accounts.to_vec(),
                own: accounts.to_vec(),
            },
            Duration::from_secs(600),
        )
        .await
        .unwrap()
        .unwrap();
    let token = token.expose();
    let notices = || async {
        let page = db.read(sara.account, conversation, 0).await.unwrap();
        page.events
            .into_iter()
            .filter_map(|event| match event.what {
                What::Notice { notice } => Some(notice),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    let limited = |notice: &Notice| {
        matches!(
            notice,
            Notice::Account {
                provider,
                fault: Fault::Limited { back_at: Some(_) },
                ..
            } if provider == "anthropic"
        )
    };

    // The first reaches its limit: the other one of hers takes over, and who moves to it says so.
    world.set(json!({ "limited": true })).await;
    assert_eq!(world.answered(token, &model).await.0, 429);
    assert_eq!(notices().await, []);
    // And then that one too: nobody is left.
    assert_eq!(world.answered(token, &also).await.0, 429);
    assert!(limited(&notices().await[0]), "{:?}", notices().await);
    // Refused again before either is back: said already.
    assert_eq!(world.answered(token, &also).await.0, 429);
    assert_eq!(notices().await.len(), 1, "{:?}", notices().await);

    // Removed in the middle of an answer.
    world.set(json!({ "limited": false, "slowMs": 8000 })).await;
    sqlx::query("update provider_account set limited_until = null")
        .execute(&mut world.t.place.connect().await.unwrap())
        .await
        .unwrap();
    let answer = running(&world, token, &model).await;
    let removed = Instant::now();
    let path = format!("/api/models/accounts/{first}");
    let (status, _) = world.api(&sara.session, "DELETE", &path, None).await;
    assert_eq!(status, 204);
    cut(answer, removed, Duration::from_millis(1500)).await;
    // The second is free to take over, and the removed one answers nobody.
    time::sleep(Duration::from_secs(1)).await;
    assert_eq!(notices().await.len(), 1, "{:?}", notices().await);
    assert_eq!(world.answered(token, &model).await.0, 200);
    world.end().await;
}
