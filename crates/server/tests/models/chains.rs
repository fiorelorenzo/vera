//! What a job is given to run on: while a list of models is on its way, and when what is paid by use may join. The
//! computer only says hello and listens.

use crate::look::{Computer, asked, notices, own, sql};
use crate::world::{Person, World};
use serde_json::{Value, json};
use sqlx::ConnectOptions;
use std::time::{Duration, Instant};
use vera_protocol::{ComputerId, ConversationId, Fault, Notice, runner::Models};

/// A conversation of the person with words waiting, on a computer of theirs that now says hello, and when it did.
async fn waiting(world: &World, person: &Person) -> (Computer, ConversationId, Instant) {
    let db = &world.t.db;
    let (id, secret): (ComputerId, String) =
        db.add_computer(person.account, "Portatile").await.unwrap();
    let conversation = asked(world, person, own(world, person).await, id).await;
    let said = Instant::now();
    (
        Computer::connect(world, id, &secret).await,
        conversation,
        said,
    )
}

/// An account whose models are listed at once: the account service has them already.
async fn listed(world: &World, person: &Person, name: &str) {
    let account = world.connect(person, name, "anthropic").await;
    world.model(person, &account, "sonnet").await;
}

/// The account's models are asked only after a renewal that the provider never ends.
async fn never_listed(world: &World, person: &Person, name: &str) {
    let account = world.connect(person, name, "anthropic").await;
    let due = format!("update provider_account set renew_at = now() where id = '{account}'");
    sql(world, due).await;
    world.set(json!({ "slowRefreshMs": 55_000 })).await;
}

/// How many models the conversation's own chain has.
fn own_chain(computer: &Computer, conversation: ConversationId) -> usize {
    computer.models(conversation).chains.own.len()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_list_that_is_late_holds_a_job_only_for_a_while_and_joins_its_chain_when_it_comes() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    listed(&world, &sara, "sara").await;
    world.connect(&sara, "sara-work", "anthropic").await;
    world
        .set(json!({ "slowLists": { "sara-work": 9000 } }))
        .await;

    let (computer, conversation, said) = waiting(&world, &sara).await;
    computer.new_token(conversation, None).await;
    let waited = said.elapsed();
    // Held for the reserve that was about to be known, then started without it, before the next look at the jobs.
    assert!(
        waited > Duration::from_secs(4) && waited < Duration::from_secs(10),
        "{waited:?}"
    );
    assert_eq!(own_chain(&computer, conversation), 1);
    assert_eq!(
        notices(&world, &sara, conversation).await,
        Vec::<Notice>::new()
    );

    let end = Instant::now() + Duration::from_secs(20);
    while own_chain(&computer, conversation) != 2 {
        assert!(Instant::now() < end, "the reserve never joined");
        computer.listen(Duration::from_millis(200)).await;
    }
    assert_eq!(
        notices(&world, &sara, conversation).await,
        Vec::<Notice>::new()
    );
    world.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_list_that_never_comes_says_nothing_wrong_and_holds_no_job_with_a_first_choice() {
    let world = World::new().await;
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    listed(&world, &sara, "sara").await;
    never_listed(&world, &sara, "sara-work").await;
    never_listed(&world, &luca, "luca").await;

    let (hers, with_a_first, _) = waiting(&world, &sara).await;
    let (his, with_none, _) = waiting(&world, &luca).await;
    hers.new_token(with_a_first, None).await;
    // Past the wait and past the next look at the jobs.
    hers.listen(Duration::from_secs(12)).await;
    assert_eq!(own_chain(&hers, with_a_first), 1);
    // Nothing is known of the only account he has: his words wait, with no line that says it does not answer.
    assert!(
        his.token(with_none).is_none(),
        "{:?}",
        his.models(with_none)
    );
    assert_eq!(
        notices(&world, &sara, with_a_first).await,
        Vec::<Notice>::new()
    );
    assert_eq!(
        notices(&world, &luca, with_none).await,
        Vec::<Notice>::new()
    );
    world.end().await;
}

/// Waits until what the conversation was given is `wanted`.
async fn until(
    computer: &Computer,
    conversation: ConversationId,
    wanted: impl Fn(&Models) -> bool,
) -> Models {
    let end = Instant::now() + Duration::from_secs(30);
    loop {
        computer.listen(Duration::from_millis(200)).await;
        let given = computer.models(conversation);
        if wanted(&given) {
            return given;
        }
        assert!(Instant::now() < end, "never: {given:?}");
    }
}

/// Every model each kind of work of the job is given.
fn kinds(given: &Models) -> [&Vec<String>; 5] {
    let chains = &given.chains;
    [
        &chains.own,
        &chains.complex,
        &chains.simple,
        &chains.reviewer,
        &chains.check,
    ]
}

fn pays_by_use(models: &[String]) -> bool {
    models.iter().any(|model| model.starts_with("deepseek"))
}

async fn choices(world: &World, person: &Person) -> Value {
    let (status, shown) = world
        .api(&person.session, "GET", "/api/models/choices", None)
        .await;
    assert_eq!(status, 200, "{shown}");
    shown
}

/// Whether some chain of the page has a model of the key.
fn page_pays(shown: &Value) -> bool {
    let mut places = shown["rows"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|row| row["chain"].as_array().unwrap());
    places.any(|place| place["provider"] == "deepseek")
}

async fn chain_by_hand(world: &World, person: &Person, kind: &str, picks: &[&Value]) {
    let choice = json!({ "profile": "balanced", "chains": { kind: picks } });
    let (status, said) = world
        .api(&person.session, "PUT", "/api/models/choices", Some(choice))
        .await;
    assert_eq!(status, 200, "{said}");
}

/// The person's yes or no, and what the page shows of it then.
async fn goes_on(world: &World, person: &Person, on: bool) -> Value {
    let path = "/api/models/choices/paid";
    let (status, said) = world
        .api(&person.session, "PUT", path, Some(json!({ "on": on })))
        .await;
    assert_eq!(status, 200, "{said}");
    said["paid_goes_on"].clone()
}

#[tokio::test(flavor = "multi_thread")]
async fn money_is_spent_by_no_reserve_the_person_did_not_choose() {
    let world = World::new().await;
    let (sara, luca) = (world.person("Sara").await, world.person("Luca").await);
    let claude = world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sara", "deepseek").await;
    world.connect(&luca, "luca", "deepseek").await;

    // With a plan, the key joins no chain of a profile, for any kind of work.
    let (hers, conversation, _) = waiting(&world, &sara).await;
    hers.new_token(conversation, None).await;
    let given = until(&hers, conversation, |g| !g.providers.is_empty()).await;
    assert_eq!(given.providers, ["anthropic"]);
    assert!(kinds(&given).iter().all(|k| !k.is_empty()), "{given:?}");
    assert!(kinds(&given).iter().all(|k| !pays_by_use(k)), "{given:?}");
    let shown = choices(&world, &sara).await;
    assert!(!page_pays(&shown), "{shown}");
    assert_eq!(shown["paid_goes_on"], false);

    // With a key alone nothing changes, and there is nothing to ask.
    let (his, of_his, _) = waiting(&world, &luca).await;
    his.new_token(of_his, None).await;
    assert!(kinds(&his.models(of_his)).iter().all(|k| pays_by_use(k)));
    assert_eq!(choices(&world, &luca).await["paid_goes_on"], Value::Null);

    // By hand it joins the chain it was put in, and no other.
    let offered = shown["offered"].as_array().unwrap();
    let pick = |provider: &str| {
        let found = offered.iter().find(|one| one["provider"] == provider);
        &found.unwrap()["pick"]
    };
    chain_by_hand(
        &world,
        &sara,
        "complex",
        &[pick("anthropic"), pick("deepseek")],
    )
    .await;
    let given = until(&hers, conversation, |g| pays_by_use(&g.chains.own)).await;
    let [own, complex, simple, reviewer, check] = kinds(&given);
    assert_eq!(own, complex);
    assert!(
        [simple, reviewer, check].iter().all(|k| !pays_by_use(k)),
        "{given:?}"
    );

    // A chain of places that can serve no more falls back to the profile, which takes no key either.
    let gone = json!({ "account": uuid::Uuid::new_v4(), "model": "claude-opus-5-6" });
    chain_by_hand(&world, &sara, "complex", &[&gone]).await;
    let given = until(&hers, conversation, |g| !pays_by_use(&g.chains.own)).await;
    assert!(kinds(&given).iter().all(|k| !pays_by_use(k)), "{given:?}");

    // Her yes puts it in every kind of work, after the plan; his says nothing of hers.
    assert_eq!(goes_on(&world, &sara, true).await, true);
    let given = until(&hers, conversation, |g| pays_by_use(&g.chains.own)).await;
    for kind in kinds(&given) {
        assert!(pays_by_use(kind) && !pays_by_use(&kind[..1]), "{given:?}");
    }
    assert!(page_pays(&choices(&world, &sara).await));
    assert_eq!(goes_on(&world, &sara, false).await, false);
    assert_eq!(goes_on(&world, &luca, true).await, Value::Null);
    let given = until(&hers, conversation, |g| !pays_by_use(&g.chains.own)).await;
    assert!(kinds(&given).iter().all(|k| !pays_by_use(k)), "{given:?}");

    // The plan ends: her words wait, and the line says where to let the key go on.
    let ended = format!("update provider_account set ends_at = now() where id = '{claude}'");
    sql(&world, ended).await;
    let given = until(&hers, conversation, |g| g.providers.is_empty()).await;
    assert_eq!(given.token, None);
    let said = notices(&world, &sara, conversation).await;
    assert!(
        matches!(
            said.last(),
            Some(Notice::Account { provider, fault: Fault::Ended, paid_off: true, by_use: false, .. })
                if provider == "anthropic"
        ),
        "{said:?}"
    );

    // A key she put by hand in the job's own chain runs it, and is not spent on the check of permissions: with no model
    // for it, she is asked.
    let shown = choices(&world, &sara).await;
    let key = &shown["offered"].as_array().unwrap()[0];
    assert_eq!(key["provider"], "deepseek", "{shown}");
    chain_by_hand(&world, &sara, "complex", &[&key["pick"]]).await;
    let given = until(&hers, conversation, |g| !g.providers.is_empty()).await;
    assert_eq!(given.providers, ["deepseek"]);
    let [own, complex, simple, reviewer, check] = kinds(&given);
    assert_eq!([complex, simple, reviewer], [own, own, own]);
    assert!(check.is_empty(), "{given:?}");

    // With her yes, money that begins to be spent is said, on a job that had nothing before to fall back from.
    let choice = json!({ "profile": "balanced", "chains": {} });
    let (status, _) = world
        .api(&sara.session, "PUT", "/api/models/choices", Some(choice))
        .await;
    assert_eq!(status, 200);
    goes_on(&world, &sara, true).await;
    let (on_the_key, new, _) = waiting(&world, &sara).await;
    on_the_key.new_token(new, None).await;
    let said = notices(&world, &sara, new).await;
    assert!(
        matches!(said.as_slice(), [Notice::PaidNow { .. }]),
        "{said:?}"
    );
    world.end().await;
}

/// A chain made by hand on one account, two of its models: the limit stops both, and the line says until when.
#[tokio::test(flavor = "multi_thread")]
async fn a_chain_on_one_account_is_told_of_its_limit() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    let shown = choices(&world, &sara).await;
    let offered = shown["offered"].as_array().unwrap();
    chain_by_hand(
        &world,
        &sara,
        "complex",
        &[&offered[0]["pick"], &offered[1]["pick"]],
    )
    .await;

    let (computer, conversation, _) = waiting(&world, &sara).await;
    let token = computer.new_token(conversation, None).await;
    let given = until(&computer, conversation, |g| g.chains.own.len() == 2).await;
    world.set(json!({ "limited": true })).await;
    assert_eq!(world.answered(&token, &given.chains.own[0]).await.0, 429);
    let said = notices(&world, &sara, conversation).await;
    assert!(
        matches!(
            said.as_slice(),
            [Notice::Account {
                fault: Fault::Limited { back_at: Some(_) },
                ..
            }]
        ),
        "{said:?}"
    );
    world.end().await;
}

/// The plan's limit, as the provider says it at a request: the line offers the key that waits for a yes, also while the
/// token of the job opens it for another kind of work.
#[tokio::test(flavor = "multi_thread")]
async fn at_the_plans_limit_the_line_says_where_to_let_the_key_go_on() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    world.connect(&sara, "sara", "deepseek").await;
    let shown = choices(&world, &sara).await;
    let mut offered = shown["offered"].as_array().unwrap().iter();
    let key = offered.find(|one| one["provider"] == "deepseek").unwrap();
    chain_by_hand(&world, &sara, "check", &[&key["pick"]]).await;

    let (computer, conversation, _) = waiting(&world, &sara).await;
    let token = computer.new_token(conversation, None).await;
    let given = until(&computer, conversation, |g| !g.providers.is_empty()).await;
    assert!(pays_by_use(&given.chains.check) && !pays_by_use(&given.chains.own));

    world.set(json!({ "limited": true })).await;
    assert_eq!(world.answered(&token, &given.chains.own[0]).await.0, 429);
    let said = notices(&world, &sara, conversation).await;
    assert!(
        matches!(
            said.as_slice(),
            [Notice::Account {
                provider,
                fault: Fault::Limited { back_at: Some(_) },
                paid_off: true,
                ..
            }] if provider == "anthropic"
        ),
        "{said:?}"
    );
    world.end().await;
}

/// A provider that refuses for the limit and states no time: the line promises no hour, and nothing starts by itself.
#[tokio::test(flavor = "multi_thread")]
async fn a_limit_with_no_stated_end_starts_nothing_again() {
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    let (computer, conversation, _) = waiting(&world, &sara).await;
    let token = computer.new_token(conversation, None).await;
    let given = until(&computer, conversation, |g| !g.providers.is_empty()).await;
    world
        .set(json!({ "failing": { "sara": { "status": 429, "retryAfter": -1 } } }))
        .await;
    assert_eq!(world.answered(&token, &given.chains.own[0]).await.0, 429);
    let said = notices(&world, &sara, conversation).await;
    assert!(
        matches!(
            said.as_slice(),
            [Notice::Account {
                fault: Fault::Limited { back_at: None },
                ..
            }]
        ),
        "{said:?}"
    );
    let waits: bool = sqlx::query_scalar(
        "select limit_back is not null or resumes_at is not null from conversation where id = $1",
    )
    .bind(conversation.0)
    .fetch_one(&mut world.t.place.connect().await.unwrap())
    .await
    .unwrap();
    assert!(!waits);
    world.end().await;
}

/// Whether the job waits for its hour.
async fn waits(world: &World, person: &Person, conversation: ConversationId) -> bool {
    let summary = world.t.db.summary(person.account, conversation).await;
    summary.unwrap().unwrap().resumes_at.is_some()
}

/// A limit of a few seconds, met again at every start: the job starts again no sooner than a few minutes however soon
/// the account reads as free, and after three starts it says so and waits for its person.
#[tokio::test(flavor = "multi_thread")]
async fn a_short_limit_that_comes_back_starts_a_job_no_sooner_than_the_floor_and_only_three_times()
{
    let world = World::new().await;
    let sara = world.person("Sara").await;
    world.connect(&sara, "sara", "anthropic").await;
    let (computer, conversation, _) = waiting(&world, &sara).await;
    computer.new_token(conversation, None).await;
    let given = until(&computer, conversation, |g| !g.providers.is_empty()).await;
    world
        .set(json!({ "failing": { "sara": { "status": 429, "retryAfter": 5 } } }))
        .await;

    for stop in 1..=4 {
        // Once the account reads as free again, omp's next request finds it still at its limit.
        let end = Instant::now() + Duration::from_secs(30);
        while world
            .answered(&computer.token(conversation).unwrap(), &given.chains.own[0])
            .await
            .0
            != 429
        {
            assert!(Instant::now() < end, "stop {stop} never came");
            computer.listen(Duration::from_millis(500)).await;
        }
        computer.failed(conversation);
        if stop == 4 {
            break;
        }
        let end = Instant::now() + Duration::from_secs(30);
        while !waits(&world, &sara, conversation).await {
            assert!(Instant::now() < end, "stop {stop} waits for no hour");
            computer.listen(Duration::from_millis(200)).await;
        }
        // Past the provider's hour and a look at the jobs: not yet.
        computer.listen(Duration::from_secs(16)).await;
        assert!(
            waits(&world, &sara, conversation).await,
            "stop {stop} started again at the provider's own hour"
        );
        let due = format!(
            "update conversation set resumes_at = now() - interval '2 minutes' where id = '{}'",
            conversation.0
        );
        sql(&world, due).await;
        let end = Instant::now() + Duration::from_secs(30);
        while waits(&world, &sara, conversation).await {
            assert!(Instant::now() < end, "stop {stop} never started again");
            computer.listen(Duration::from_millis(200)).await;
        }
    }

    let end = Instant::now() + Duration::from_secs(30);
    while !notices(&world, &sara, conversation)
        .await
        .contains(&Notice::StillLimited { tries: 3 })
    {
        assert!(
            Instant::now() < end,
            "{:?}",
            notices(&world, &sara, conversation).await
        );
        computer.listen(Duration::from_millis(200)).await;
    }
    assert!(!waits(&world, &sara, conversation).await);
    world.end().await;
}
