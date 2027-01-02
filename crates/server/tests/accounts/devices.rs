//! The devices of a person: a new one and the yes of one from before, signing them out, and the code of a computer
//! with no browser.

use crate::{
    kit,
    world::{World, secret, signed_in},
};
use futures_util::future::join_all;
use serde_json::{Value, json};
use sqlx::ConnectOptions;
use std::time::Duration;
use tokio::time;
use vera_protocol::{ActionId, FromDevice, Mode, Reach, Refusal};

/// The status `/live` answers this token with.
async fn refused_live(world: &World, token: &str) -> Option<u16> {
    kit::open(&world.server, Some(token)).await.err()
}

async fn account(world: &World, token: &str) -> Value {
    let (status, account) = world.api("GET", "/api/account", Some(token), None).await;
    assert_eq!(status, 200);
    account
}

async fn devices(world: &World, token: &str) -> Vec<Value> {
    let (status, devices) = world.api("GET", "/api/devices", Some(token), None).await;
    assert_eq!(status, 200);
    devices.as_array().unwrap().clone()
}

/// The id, in the list of `token`, of the device called `name`.
async fn id_of(world: &World, token: &str, name: &str) -> String {
    let devices = devices(world, token).await;
    let found = devices.iter().find(|d| d["name"] == name).unwrap();
    found["id"].as_str().unwrap().into()
}

/// Everything that uses passwords or connected accounts, lets a computer in or changes who gets in.
fn delicate(other: &str) -> Vec<(&'static str, String)> {
    let any = "00000000-0000-0000-0000-000000000001";
    let invite = "a".repeat(64);
    [
        ("DELETE", format!("/api/devices/{other}")),
        ("DELETE", "/api/devices".into()),
        ("POST", format!("/api/devices/{other}/admit")),
        ("POST", "/api/finger".into()),
        ("POST", "/api/finger/save".into()),
        ("DELETE", "/api/passkeys/AAAA".into()),
        ("POST", "/api/codes/numbers".into()),
        ("POST", "/api/codes".into()),
        ("PUT", "/api/permissions".into()),
        ("POST", "/api/join/look".into()),
        ("POST", "/api/join/approve".into()),
        ("POST", "/api/join/refuse".into()),
        ("DELETE", format!("/api/computers/{any}")),
        ("POST", format!("/api/computers/{any}/unshare")),
        ("POST", format!("/api/spaces/{any}/invites")),
        ("DELETE", format!("/api/invites/{any}")),
        ("POST", format!("/api/invitation/{invite}")),
        // Agents work with the person's accounts on their computers.
        ("POST", "/api/agents".into()),
        ("PUT", format!("/api/agents/{any}/look")),
    ]
    .into()
}

#[tokio::test]
async fn a_new_phone_reads_at_once_and_opens_the_rest_after_the_yes_of_the_old_one() {
    let mut world = World::new().await;
    let desk = world.newcomer("Luca").await;
    let now = account(&world, &desk.token).await;
    assert_eq!(
        (&now["held_until"], &now["waiting"]),
        (&Value::Null, &json!([]))
    );

    // Whoever reads the mailbox gets this far and no further.
    let phone = world
        .get_in("luca@example.com", "Telefono di Luca", "phone", json!({}))
        .await;
    assert_eq!(desk.account, phone.account);
    // Said to the mailbox, and on the device of before.
    world
        .mail
        .with(
            "luca@example.com",
            &["Telefono di Luca", "got into your account with your mail"],
        )
        .await;
    let mine = account(&world, &phone.token).await;
    assert!(mine["held_until"].is_i64(), "{mine}");
    assert_eq!(
        (&mine["another"], &mine["waiting"]),
        (&json!(true), &json!([]))
    );
    let theirs = account(&world, &desk.token).await;
    assert_eq!(theirs["waiting"][0]["name"], "Telefono di Luca", "{theirs}");
    // Conversations are read at once.
    let mut handset = kit::Device::connect(&world.server, &phone.token).await;
    handset.ping("reading").await;
    // What it writes to others is ordinary writing, and the person's other devices show it.
    let mut beside = kit::Device::connect(&world.server, &desk.token).await;
    let own = handset.spaces[0].id;
    let written = handset.start(own, Reach::Private).await;
    handset.say(written, "Preventivo per Paolo Greco").await;
    let mut shown = kit::Held::default();
    shown.follow(&mut beside, written, |c| c.last() >= 1).await;
    assert_eq!(shown.texts(), ["Preventivo per Paolo Greco"]);
    // What it has read stays new elsewhere: it marks nothing as read, and is not told off for trying.
    let seen = || FromDevice::Seen {
        conversation: written,
        action: ActionId::new(),
        n: i64::MAX,
    };
    handset.send(&seen()).await;
    // The line refuses it what only a trusted device does. Said after what it sent before was dealt with.
    handset
        .send(&FromDevice::SetMode {
            conversation: written,
            action: ActionId::new(),
            mode: Mode::Yolo,
            after: i64::MAX,
        })
        .await;
    assert_eq!(handset.refusal().await, Refusal::Held);
    let mut db = world.t.place.connect().await.unwrap();
    let read = "select count(*) from seen";
    let marked: i64 = sqlx::query_scalar(read).fetch_one(&mut db).await.unwrap();
    assert_eq!(marked, 0, "a held device marked it as read");
    // The device of before does.
    beside.send(&seen()).await;
    time::timeout(Duration::from_secs(5), async {
        while sqlx::query_scalar::<_, i64>(read)
            .fetch_one(&mut db)
            .await
            .unwrap()
            == 0
        {
            time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("nothing is marked as read by anybody");
    // A fingerprint added on the computer is said on the phone, and not on the computer that added it.
    let browser = world.browser.person().await;
    world.finger(&desk.token, &browser).await;
    assert!(account(&world, &phone.token).await["finger_added_at"].is_i64());
    assert_eq!(
        account(&world, &desk.token).await["finger_added_at"],
        Value::Null
    );

    let old = id_of(&world, &phone.token, "Portatile").await;
    let new = id_of(&world, &desk.token, "Telefono di Luca").await;
    for (method, path) in delicate(&old) {
        let body = (method != "GET").then(|| json!({}));
        let (status, said) = world.api(method, &path, Some(&phone.token), body).await;
        assert_eq!(
            (status, &said),
            (403, &json!({ "error": "held" })),
            "{method} {path}"
        );
    }
    // Nor does it say yes to itself by signing out and in again.
    let (status, left) = world
        .api("DELETE", "/api/session", Some(&phone.token), None)
        .await;
    assert_eq!(status, 200);
    let more = json!({ "known": left["device"] });
    let phone = world
        .get_in("luca@example.com", "Telefono di Luca", "phone", more)
        .await;
    assert!(account(&world, &phone.token).await["held_until"].is_i64());
    let new = {
        let again = id_of(&world, &desk.token, "Telefono di Luca").await;
        assert_ne!(again, new);
        again
    };

    let admit = format!("/api/devices/{new}/admit");
    let (status, _) = world.api("POST", &admit, Some(&desk.token), None).await;
    assert_eq!(status, 204);
    world
        .mail
        .with("luca@example.com", &["You opened", "Telefono di Luca"])
        .await;
    assert_eq!(
        account(&world, &phone.token).await["held_until"],
        Value::Null
    );
    let look = json!({ "code": "AAAAAAAA" });
    let (status, _) = world
        .api("POST", "/api/join/look", Some(&phone.token), Some(look))
        .await;
    assert_eq!(status, 410, "a wrong code, and no longer a held device");

    // The phone let a computer in. Signing the phone out names it: it stays until its person says otherwise.
    let (_, asked) = world
        .api(
            "POST",
            "/api/join",
            None,
            Some(json!({ "name": "Server dello studio" })),
        )
        .await;
    world.let_in(&phone.token, &asked["code"]).await;
    let joining = json!({ "secret": asked["secret"] });
    let (status, _) = world
        .api("POST", "/api/join/session", None, Some(joining))
        .await;
    assert_eq!(status, 200);
    let mut desktop = kit::Device::connect(&world.server, &desk.token).await;
    let mut handset = kit::Device::connect(&world.server, &phone.token).await;
    let path = format!("/api/devices/{new}");
    let (status, left) = world.api("DELETE", &path, Some(&desk.token), None).await;
    assert_eq!(status, 200);
    assert_eq!(
        left["computers"][0]["name"], "Server dello studio",
        "{left}"
    );
    // Its live connection ends at once, and its token opens nothing any more.
    time::timeout(Duration::from_secs(3), handset.closed())
        .await
        .expect("the signed-out device is still connected");
    assert_eq!(refused_live(&world, &phone.token).await, Some(401));
    for path in ["/api/devices", "/api/account"] {
        assert_eq!(
            world.api("GET", path, Some(&phone.token), None).await.0,
            401
        );
    }
    // And only its: the one that stays is still connected.
    desktop.ping("still here").await;

    // All the others at once.
    let again = world
        .get_in("luca@example.com", "Telefono di Luca", "phone", json!({}))
        .await;
    let mut handset = kit::Device::connect(&world.server, &again.token).await;
    let (status, left) = world
        .api("DELETE", "/api/devices", Some(&desk.token), None)
        .await;
    assert_eq!((status, left), (200, json!({ "computers": [] })));
    handset.closed().await;
    assert_eq!(devices(&world, &desk.token).await.len(), 1);
    // And itself.
    let (status, _) = world
        .api("DELETE", "/api/session", Some(&desk.token), None)
        .await;
    assert_eq!(status, 200);
    assert_eq!(refused_live(&world, &desk.token).await, Some(401));
    world.end().await;
}

#[tokio::test]
async fn the_question_says_the_system_and_whether_it_is_the_same_network_and_keeps_neither_after() {
    let mut world = World::with(&[("VERA_BEHIND_PROXY", "true")]).await;
    let desk = world.newcomer("Luca").await;
    let verifier = secret();
    let proof = json!({ "numbers": world.numbers("luca@example.com", &verifier).await });
    let body = json!({
        "proof": proof, "verifier": verifier, "device": "Telefono", "kind": "phone",
        "system": "iphone", "language": "en",
    });
    let home = [("x-forwarded-for", "203.0.113.5")];
    let (status, _, said) = world.request("POST", "/api/entry", &home, Some(body)).await;
    assert_eq!(status, 200, "{said}");
    let authorization = format!("Bearer {}", desk.token);
    let seen_from = async |from: &str| {
        let headers = [
            ("authorization", authorization.as_str()),
            ("x-forwarded-for", from),
        ];
        let (status, _, said) = world.request("GET", "/api/account", &headers, None).await;
        assert_eq!(status, 200, "{said}");
        let account: Value = serde_json::from_str(&said).unwrap();
        let new = &account["waiting"][0];
        (new["system"].clone(), new["same_network"].clone())
    };
    let iphone = json!("iphone");
    assert_eq!(
        seen_from("203.0.113.5").await,
        (iphone.clone(), json!(true))
    );
    assert_eq!(
        seen_from("198.51.100.7").await,
        (iphone.clone(), json!(false))
    );
    // From a local network, or from the other family of addresses, nothing can be told.
    for unknown in ["192.168.1.4", "2001:db8::1"] {
        assert_eq!(seen_from(unknown).await, (iphone.clone(), Value::Null));
    }
    // After the yes nothing of it is kept.
    let mut db = world.t.place.connect().await.unwrap();
    let kept = "select count(*) from session where system is not null or entered_from is not null";
    let count: i64 = sqlx::query_scalar(kept).fetch_one(&mut db).await.unwrap();
    assert_eq!(count, 1, "kept of the held one alone");
    let new = id_of(&world, &desk.token, "Telefono").await;
    let admit = format!("/api/devices/{new}/admit");
    let (status, _) = world.api("POST", &admit, Some(&desk.token), None).await;
    assert_eq!(status, 204);
    let count: i64 = sqlx::query_scalar(kept).fetch_one(&mut db).await.unwrap();
    assert_eq!(count, 0);
    world.end().await;
}

#[tokio::test]
async fn whoever_lost_every_device_gets_in_and_waits_the_week() {
    let mut world = World::new().await;
    let first = world.newcomer("Sara").await;
    let (status, _) = world
        .api("DELETE", "/api/session", Some(&first.token), None)
        .await;
    assert_eq!(status, 200);
    let new = world
        .get_in("sara@example.com", "Telefono nuovo", "phone", json!({}))
        .await;
    assert_eq!(new.account, first.account);
    let mine = account(&world, &new.token).await;
    // No device is left to say yes: it is a week.
    assert!(mine["held_until"].is_i64(), "{mine}");
    assert_eq!(mine["another"], false, "{mine}");
    let mut db = world.t.place.connect().await.unwrap();
    sqlx::query("update session set held_until = held_until - interval '7 days'")
        .execute(&mut db)
        .await
        .unwrap();
    assert_eq!(account(&world, &new.token).await["held_until"], Value::Null);
    world.end().await;
}

#[tokio::test]
async fn six_numbers_are_not_guessed_and_open_only_the_app_that_asked() {
    let mut world = World::new().await;
    world.newcomer("Luca").await;
    let (mine, stranger) = (secret(), secret());

    // Numbers a stranger asked for, read by the person whose mailbox they reach, open nothing of theirs.
    let code = world.numbers("luca@example.com", &stranger).await;
    let proof = json!({ "numbers": code });
    let (status, said) = world
        .enter(proof.clone(), &mine, "Mio", "desktop", json!({}))
        .await;
    assert_eq!((status, &said["error"]), (410, &json!("numbers_over")));

    // Two apps that ask for one address: each opens with its own, and with its own alone.
    let own = world.numbers("luca@example.com", &mine).await;
    if own != code {
        let proof = json!({ "numbers": code });
        let (status, said) = world.enter(proof, &mine, "Mio", "desktop", json!({})).await;
        assert_eq!((status, &said["error"]), (401, &json!("wrong_numbers")));
    }
    let proof = json!({ "numbers": own });
    let (status, said) = world.enter(proof, &mine, "Mio", "desktop", json!({})).await;
    signed_in(status, &said);

    // Five wrong ones and they are gone, the right ones with them.
    let proof = json!({ "numbers": code });
    let wrong = if code == "000000" { "000001" } else { "000000" };
    let mut answers = Vec::new();
    // One may have been typed above already.
    for _ in 0..5 {
        let proof = json!({ "numbers": wrong });
        let (status, _) = world
            .enter(proof, &stranger, "Altro", "desktop", json!({}))
            .await;
        answers.push(status);
    }
    assert_eq!(answers.last(), Some(&410), "{answers:?}");
    let (status, _) = world
        .enter(proof, &stranger, "Altro", "desktop", json!({}))
        .await;
    assert_eq!(status, 410);
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn one_mailbox_is_sent_ten_sets_of_numbers_a_day_whichever_server_is_asked() {
    let behind = [("VERA_BEHIND_PROXY", "true")];
    let world = World::with(&behind).await;
    let beside = world.another_server(&behind);
    // From a place of its own each time: only the mailbox is the same.
    let ask = async |server: &str, n: usize| {
        let from = format!("198.51.100.{n}");
        let body = json!({
            "email": "paolo@example.com", "challenge": crate::world::challenge("x"), "language": "en",
        });
        let headers = [("x-forwarded-for", from.as_str())];
        let path = "/api/entry/numbers";
        world
            .request_at(server, "POST", path, &headers, Some(body))
            .await
            .0
    };
    let servers = [&*world.server.address, &*beside.address];
    let statuses = join_all((0..24).map(|n| ask(servers[n % 2], n))).await;
    let sent = statuses.iter().filter(|status| **status == 202).count();
    assert_eq!(sent, 10, "{statuses:?}");
    assert!(
        statuses.iter().all(|status| [202, 429].contains(status)),
        "{statuses:?}"
    );
    // One started since knows it: a restart gives nothing back.
    let since = world.another_server(&behind);
    assert_eq!(ask(&since.address, 99).await, 429);
    // However the address is written.
    let body = json!({
        "email": "PAOLO@Example.com", "challenge": crate::world::challenge("x"), "language": "en",
    });
    let headers = [("x-forwarded-for", "203.0.113.9")];
    let (status, ..) = world
        .request("POST", "/api/entry/numbers", &headers, Some(body))
        .await;
    assert_eq!(status, 429);
    drop((beside, since));
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn six_numbers_do_their_one_thing_once_however_many_requests_use_them_at_once() {
    let mut world = World::new().await;
    let luca = world.newcomer("Luca").await;
    let once = |answers: Vec<(u16, Value)>| {
        let done = answers.iter().filter(|(status, _)| *status == 200).count();
        assert_eq!(done, 1, "{answers:?}");
        assert!(
            answers
                .iter()
                .all(|(status, said)| *status == 200 || said["error"] == "numbers_over"),
            "{answers:?}"
        );
    };
    let verifier = secret();
    let proof = json!({ "numbers": world.numbers("luca@example.com", &verifier).await });
    once(
        join_all(
            (0..8).map(|_| world.enter(proof.clone(), &verifier, "Telefono", "phone", json!({}))),
        )
        .await,
    );
    assert_eq!(devices(&world, &luca.token).await.len(), 2);
    let (status, _) = world
        .api("POST", "/api/codes/numbers", Some(&luca.token), None)
        .await;
    assert_eq!(status, 202);
    let mail = world
        .mail
        .with("luca@example.com", &["code to get into Vera"])
        .await;
    let code = json!({ "code": mail.numbers() });
    once(
        join_all(
            (0..8).map(|_| world.api("POST", "/api/codes", Some(&luca.token), Some(code.clone()))),
        )
        .await,
    );
    world.end().await;
}

#[tokio::test]
async fn an_address_written_with_other_letters_of_unicode_is_mailed_as_it_is_kept() {
    let mut world = World::new().await;
    let kevin = world.newcomer("Kevin").await;
    // The Kelvin sign folds to a k, and may be the mailbox of somebody else.
    let verifier = secret();
    let (status, said) = world
        .ask_numbers("\u{212a}evin@example.com", &verifier)
        .await;
    assert_eq!(status, 202, "{said}");
    let mail = world
        .mail
        .with("kevin@example.com", &["code to get into Vera"])
        .await;
    let proof = json!({ "numbers": mail.numbers() });
    let (status, said) = world
        .enter(proof, &verifier, "Telefono", "phone", json!({}))
        .await;
    assert_eq!(signed_in(status, &said).account, kevin.account);
    // And what only an outside provider vouches for, written so, names nobody and claims nothing.
    let other = "\u{212a}evin@example.com";
    assert_eq!(world.t.db.account_of(other).await.unwrap(), None);
    assert!(
        world
            .t
            .db
            .account_of("KEVIN@Example.com")
            .await
            .unwrap()
            .is_some()
    );
    world.invitation("kim@example.com").await;
    assert!(!world.t.db.invited("\u{212a}im@example.com").await.unwrap());
    assert!(world.t.db.invited("Kim@example.com").await.unwrap());
    world.end().await;
}

#[tokio::test]
async fn a_stranger_who_uses_up_a_mailbox_keeps_nobody_who_is_in_from_their_codes() {
    let behind = [("VERA_BEHIND_PROXY", "true")];
    let mut world = World::with(&behind).await;
    let luca = world.newcomer("Luca").await;
    // Somebody else asks for the rest of the day's mails of that address, from wherever they like.
    let mut statuses = Vec::new();
    for n in 0..10 {
        let from = format!("198.51.100.{n}");
        let body = json!({
            "email": "luca@example.com", "challenge": crate::world::challenge("x"), "language": "en",
        });
        let headers = [("x-forwarded-for", from.as_str())];
        let (status, ..) = world
            .request("POST", "/api/entry/numbers", &headers, Some(body))
            .await;
        statuses.push(status);
    }
    assert_eq!(statuses[..9], [202; 9], "{statuses:?}");
    assert_eq!(statuses[9], 429, "{statuses:?}");
    // He is in: his own are counted apart, and he makes his codes.
    let ask = async || {
        world
            .api("POST", "/api/codes/numbers", Some(&luca.token), None)
            .await
            .0
    };
    assert_eq!(ask().await, 202);
    let mail = world
        .mail
        .with("luca@example.com", &["code to get into Vera"])
        .await;
    let code = json!({ "code": mail.numbers() });
    let (status, said) = world
        .api("POST", "/api/codes", Some(&luca.token), Some(code))
        .await;
    assert_eq!(status, 200, "{said}");
    // And they end too.
    for _ in 1..5 {
        assert_eq!(ask().await, 202);
    }
    assert_eq!(ask().await, 429);
    world.end().await;
}

#[tokio::test]
async fn numbers_are_sent_so_often_and_no_more_to_any_address_or_from_anywhere() {
    // Behind a proxy, which writes who is asking.
    let world = World::with(&[("VERA_BEHIND_PROXY", "true")]).await;
    let ask = async |email: &str, from: &str| {
        let headers = [("x-forwarded-for", from)];
        let body = json!({
            "email": email, "challenge": crate::world::challenge("x"), "language": "en",
        });
        let (status, _, said) = world
            .request("POST", "/api/entry/numbers", &headers, Some(body))
            .await;
        (status, said)
    };
    // The same answer for an address with an account and one without: nothing is said of either.
    let invited = world
        .administrator(&["invite", "--email", "sara@example.com"])
        .await;
    assert!(invited.status.success(), "{invited:?}");
    let known = ask("sara@example.com", "203.0.113.1").await;
    let unknown = ask("nobody@example.com", "203.0.113.2").await;
    assert_eq!(known, unknown);
    assert_eq!(known.0, 202);
    let sent = world
        .mail
        .with("nobody@example.com", &["code to get into Vera"])
        .await;
    sent.numbers();

    // One place, many mailboxes.
    let mut statuses = Vec::new();
    for n in 0..14 {
        statuses.push(ask(&format!("p{n}@example.com"), "203.0.113.7").await.0);
    }
    assert_eq!(statuses.last(), Some(&429), "{statuses:?}");
    assert_eq!(ask("p99@example.com", "203.0.113.8").await.0, 202);
    world.end().await;
}

#[tokio::test]
async fn a_computer_with_no_browser_is_looked_at_before_it_is_let_in() {
    let mut world = World::new().await;
    let me = world.newcomer("Luca").await;
    let (status, asked) = world
        .api(
            "POST",
            "/api/join",
            None,
            Some(json!({ "name": "Server dello studio" })),
        )
        .await;
    assert_eq!(status, 200);
    let joining = json!({ "secret": asked["secret"] });
    let poll = async |world: &World| {
        world
            .api("POST", "/api/join/session", None, Some(joining.clone()))
            .await
    };
    assert_eq!(poll(&world).await.0, 202);
    let code = json!({ "code": asked["code"] });
    // Nobody looks or says yes without being signed in.
    assert_eq!(
        world
            .api("POST", "/api/join/look", None, Some(code.clone()))
            .await
            .0,
        401
    );
    // The code alone lets nothing in: what is let in is what was looked at.
    assert_eq!(
        world
            .api(
                "POST",
                "/api/join/approve",
                Some(&me.token),
                Some(code.clone())
            )
            .await
            .0,
        422
    );
    let (status, seen) = world
        .api(
            "POST",
            "/api/join/look",
            Some(&me.token),
            Some(code.clone()),
        )
        .await;
    assert_eq!(
        (status, seen["name"].as_str(), seen["address"].as_str()),
        (200, Some("Server dello studio"), Some("127.0.0.1"))
    );
    assert!(seen["asked_at"].as_i64().unwrap() > 0);
    assert_eq!(poll(&world).await.0, 202, "looking let it in");
    let request = json!({ "request": seen["request"] });
    assert_eq!(
        world
            .api("POST", "/api/join/approve", None, Some(request.clone()))
            .await
            .0,
        401
    );
    let (status, approved) = world
        .api(
            "POST",
            "/api/join/approve",
            Some(&me.token),
            Some(request.clone()),
        )
        .await;
    assert_eq!(
        (status, approved["name"].as_str()),
        (200, Some("Server dello studio"))
    );
    world
        .mail
        .with("luca@example.com", &["Server dello studio", "was let into"])
        .await;
    assert_eq!(
        world
            .api("POST", "/api/join/approve", Some(&me.token), Some(request))
            .await
            .0,
        410
    );
    let (status, session) = poll(&world).await;
    assert_eq!(status, 200);
    assert_eq!(poll(&world).await.0, 410);
    // It is a computer and no sign-in: its token opens the runner's line only, and nothing of the account.
    let token = session["token"].as_str().unwrap();
    let computer = world.t.db.runner(token).await.unwrap().unwrap();
    assert_eq!(computer.account, me.account);
    assert_eq!(refused_live(&world, token).await, Some(401));
    for (method, path, body) in [
        ("GET", "/api/devices", None),
        ("DELETE", "/api/devices", None),
        ("GET", "/api/account", None),
        ("POST", "/api/finger", None),
        (
            "POST",
            "/api/join/look",
            Some(json!({ "code": "AAAAAAAA" })),
        ),
        (
            "POST",
            "/api/join/approve",
            Some(json!({ "request": seen["request"] })),
        ),
    ] {
        let status = world.api(method, path, Some(token), body).await.0;
        assert_eq!(status, 401, "{method} {path}");
    }

    // Codes are not to be guessed: after a few wrong ones that account waits.
    let wrong = json!({ "code": "AAAAAAAA" });
    let mut statuses = Vec::new();
    for _ in 0..12 {
        let (status, _) = world
            .api(
                "POST",
                "/api/join/look",
                Some(&me.token),
                Some(wrong.clone()),
            )
            .await;
        statuses.push(status);
    }
    assert_eq!(statuses.last(), Some(&429), "{statuses:?}");
    world.end().await;
}
