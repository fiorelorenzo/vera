//! What a job is given to run on while a list of models is on its way. The computer only says hello and listens.

use crate::look::{Computer, asked, notices, own, sql};
use crate::world::{Person, World};
use serde_json::json;
use std::time::{Duration, Instant};
use vera_protocol::{ComputerId, ConversationId, Notice};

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
