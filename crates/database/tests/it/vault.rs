use crate::{Fresh, give_token};
use sqlx::{AssertSqlSafe, ConnectOptions, Connection, PgConnection, types::Uuid};
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    time::Duration,
};
use vera_database::{Database, Deed, Error, LONGEST_TOKEN, RECORD_PAGE, Secret, SecretId, Thing};
use vera_protocol::{AccountId, Refusal, Role};
use vera_vault::{Keyring, Kind, Owner};

const FIRST: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const SECOND: &str = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";

fn ring(lines: &[&str]) -> Keyring {
    Keyring::parse(&lines.join("\n")).unwrap()
}

fn provider(id: &str) -> Thing {
    Thing::Provider(id.into())
}

fn new_secret(owner: Owner, kind: Kind, name: &str) -> Secret {
    Secret {
        id: SecretId(Uuid::new_v4()),
        owner,
        kind,
        name: name.into(),
    }
}

async fn add(
    db: &Database,
    keys: &Keyring,
    actor: AccountId,
    owner: Owner,
    value: &str,
) -> SecretId {
    let secret = new_secret(owner, Kind::Key, "Posta");
    db.add_secret(keys, actor, &secret, value.as_bytes())
        .await
        .unwrap();
    secret.id
}

async fn open(
    db: &Database,
    keys: &Keyring,
    actor: AccountId,
    id: SecretId,
) -> Result<String, Error> {
    let value = db.use_secret(keys, actor, id).await?;
    Ok(String::from_utf8(value.expose().to_vec()).unwrap())
}

#[track_caller]
fn damaged(result: Result<String, Error>) {
    assert!(
        matches!(result, Err(Error::Vault(vera_vault::Error::Damaged))),
        "{result:?}"
    );
}

async fn another(t: &Fresh) -> Database {
    Database::connect(&t.place, &t.passwords).await.unwrap()
}

/// An administrator of Postgres, who is stopped by no rule of the tables: whoever got hold of the database.
async fn admin(t: &Fresh) -> PgConnection {
    t.place.connect().await.unwrap()
}

async fn run(db: &mut PgConnection, sql: String, ids: &[Uuid]) {
    let mut query = sqlx::query(AssertSqlSafe(sql));
    for id in ids {
        query = query.bind(*id);
    }
    assert_eq!(query.execute(db).await.unwrap().rows_affected(), 1);
}

async fn count(db: &mut PgConnection, sql: &'static str) -> i64 {
    sqlx::query_scalar(sql).fetch_one(db).await.unwrap()
}

/// From now, the connection that makes the `at`th update of `table` dies in the middle of it, as a server does that
/// is switched off halfway through a step.
async fn cut(db: &mut PgConnection, table: &str, at: i64) {
    for command in [
        format!("create sequence cut_{table}"),
        format!(
            "create function cut_{table}() returns trigger language plpgsql security definer as $$ begin
                 if nextval('cut_{table}') = {at} then
                     perform pg_terminate_backend(pg_backend_pid());
                     perform pg_sleep(5);
                 end if;
                 return new;
             end $$"
        ),
        format!(
            "create trigger cut before update on {table} for each row execute function cut_{table}()"
        ),
    ] {
        sqlx::query(AssertSqlSafe(command))
            .execute(&mut *db)
            .await
            .unwrap();
    }
}

/// Somebody who uses secrets over and over, each time checking what comes out, until told to stop.
struct Reader {
    reads: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}

impl Reader {
    async fn start(t: &Fresh, keys: Keyring, wanted: Vec<(AccountId, SecretId, String)>) -> Self {
        let db = another(t).await;
        let reads = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (seen, over) = (reads.clone(), stop.clone());
        let task = tokio::spawn(async move {
            while !over.load(Ordering::Relaxed) {
                for (actor, id, value) in &wanted {
                    let got = open(&db, &keys, *actor, *id).await.unwrap();
                    assert!(got.starts_with(value), "{got} is not {value}");
                    seen.fetch_add(1, Ordering::Relaxed);
                }
            }
        });
        Self { reads, stop, task }
    }

    /// Waits until it has read this many more, and fails at once if a read failed.
    async fn goes_on(&self, more: usize) {
        let wanted = self.reads.load(Ordering::Relaxed) + more;
        while self.reads.load(Ordering::Relaxed) < wanted {
            assert!(!self.task.is_finished(), "a read failed");
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    async fn end(self) {
        self.stop.store(true, Ordering::Relaxed);
        self.task.await.unwrap();
    }
}

#[tokio::test]
async fn a_dump_of_the_database_holds_no_value_and_no_key() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST, SECOND]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let values = [
        "password-di-luca-7Qk2",
        "password-del-team-9Zp4",
        "accesso-al-modello-3Lm8",
    ];
    let own = add(&t.db, &keys, luca, Owner::Person(luca), values[0]).await;
    add(&t.db, &keys, luca, Owner::Space(north), values[1]).await;
    let account = new_secret(Owner::Person(luca), Kind::ProviderAccount, "Modello");
    t.db.add_secret(&keys, luca, &account, values[2].as_bytes())
        .await
        .unwrap();
    open(&t.db, &keys, luca, own).await.unwrap();
    let (_, token) = give_token(
        &t.db,
        luca,
        &[provider("anthropic")],
        Duration::from_secs(60),
    )
    .await
    .unwrap();

    let mut db = admin(&t).await;
    let tables: Vec<(String, String)> = sqlx::query_as(
        "select table_schema::text, table_name::text from information_schema.tables
         where table_schema not in ('pg_catalog', 'information_schema')",
    )
    .fetch_all(&mut db)
    .await
    .unwrap();
    let mut dump = String::new();
    for (schema, table) in tables {
        let query = format!(
            "select coalesce(string_agg(t::text, chr(10)), '') from {schema}.\"{table}\" t"
        );
        let rows: String = sqlx::query_scalar(AssertSqlSafe(query))
            .fetch_one(&mut db)
            .await
            .unwrap();
        dump.push_str(&rows);
    }
    // It is a dump: what is meant to be readable is in it.
    for there in ["Studio Nord", "Modello", "provider_account", "anthropic"] {
        assert!(dump.contains(there), "{there}");
    }
    let hex = |bytes: &[u8]| {
        bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    let mut hidden = vec![
        FIRST.to_owned(),
        SECOND.to_owned(),
        hex(&[1; 32]),
        hex(&[2; 32]),
        token.expose().to_owned(),
        hex(token.expose().as_bytes()),
    ];
    for value in values {
        hidden.push(value.to_owned());
        hidden.push(hex(value.as_bytes()));
    }
    for secret in hidden {
        assert!(!dump.contains(&secret), "{secret}");
    }
    t.end().await;
}

#[tokio::test]
async fn a_value_moved_to_another_row_space_or_person_does_not_open() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let riva = t.db.make_team(luca, "Officina Riva").await.unwrap();
    let mine = |value: &'static str| add(&t.db, &keys, luca, Owner::Person(luca), value);
    let (first, second) = (mine("prima").await, mine("seconda").await);
    let (to_sara, to_team) = (mine("terza").await, mine("quarta").await);
    let hers = add(&t.db, &keys, sara, Owner::Person(sara), "di-sara").await;
    let shared = add(&t.db, &keys, luca, Owner::Space(north), "del-team").await;
    let elsewhere = add(&t.db, &keys, luca, Owner::Space(riva), "dell-altro-team").await;
    let account = new_secret(Owner::Person(luca), Kind::ProviderAccount, "Modello");
    t.db.add_secret(&keys, luca, &account, b"accesso")
        .await
        .unwrap();
    let mut db = admin(&t).await;
    let copy = "update secret set sealed = (select sealed from secret where id = $1) where id = $2";

    // To another row of the same person.
    run(&mut db, copy.into(), &[first.0, second.0]).await;
    damaged(open(&t.db, &keys, luca, second).await);
    // To the row of another person.
    run(&mut db, copy.into(), &[first.0, hers.0]).await;
    damaged(open(&t.db, &keys, sara, hers).await);
    // The whole row given to another person, or to a space.
    run(
        &mut db,
        "update secret set account_id = $1 where id = $2".into(),
        &[sara.0, to_sara.0],
    )
    .await;
    damaged(open(&t.db, &keys, sara, to_sara).await);
    run(
        &mut db,
        "update secret set account_id = null, space_id = $1 where id = $2".into(),
        &[north.0, to_team.0],
    )
    .await;
    damaged(open(&t.db, &keys, luca, to_team).await);
    // Her key replaced by the one that opens his.
    run(
        &mut db,
        "update data_key set wrapped = (select wrapped from data_key where owner = $1) where owner = $2"
            .into(),
        &[luca.0, sara.0],
    )
    .await;
    damaged(open(&t.db, &keys, sara, hers).await);
    // To another space.
    run(&mut db, copy.into(), &[shared.0, elsewhere.0]).await;
    damaged(open(&t.db, &keys, luca, elsewhere).await);
    // Said to be of another kind.
    run(
        &mut db,
        "update secret set kind = 'key' where id = $1".into(),
        &[account.id.0],
    )
    .await;
    damaged(open(&t.db, &keys, luca, account.id).await);
    // And what nobody moved still opens.
    assert_eq!(open(&t.db, &keys, luca, first).await.unwrap(), "prima");
    assert_eq!(open(&t.db, &keys, luca, shared).await.unwrap(), "del-team");
    t.end().await;
}

#[tokio::test]
async fn a_changed_byte_of_a_row_does_not_open() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let id = add(&t.db, &keys, luca, Owner::Person(luca), "una-password").await;
    let mut db = admin(&t).await;
    for (table, column, row, its) in [
        ("secret", "sealed", "id", id.0),
        ("data_key", "wrapped", "owner", luca.0),
    ] {
        let read = format!("select octet_length({column}) from {table} where {row} = $1");
        let length: i32 = sqlx::query_scalar(AssertSqlSafe(read))
            .bind(its)
            .fetch_one(&mut db)
            .await
            .unwrap();
        // The nonce, the text and the tag.
        for at in [0, 23, 24, length - 1] {
            let flip = format!(
                "update {table} set {column} = set_byte({column}, {at}, get_byte({column}, {at}) # 1) where {row} = $1"
            );
            run(&mut db, flip.clone(), &[its]).await;
            damaged(open(&t.db, &keys, luca, id).await);
            run(&mut db, flip, &[its]).await;
            assert_eq!(open(&t.db, &keys, luca, id).await.unwrap(), "una-password");
        }
    }
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_master_key_is_replaced_halfway_by_one_server_and_the_rest_by_another() {
    let t = Fresh::new().await;
    let old = ring(&[FIRST]);
    let mut wanted = Vec::new();
    for n in 0..6 {
        let email = format!("person{n}@example.com");
        let (person, _) = t.db.open_account("Luca", &email).await.unwrap();
        let value = format!("password-{n}");
        let id = add(&t.db, &old, person, Owner::Person(person), &value).await;
        wanted.push((person, id, value));
    }
    let mut db = admin(&t).await;
    // Everybody has both keys. Who reads still seals with the old one, who rotates seals with the new one.
    let reader = Reader::start(&t, ring(&[FIRST, SECOND]), wanted.clone()).await;
    let new_first = ring(&[SECOND, FIRST]);
    let old_master: Vec<u8> = sqlx::query_scalar("select master from data_key limit 1")
        .fetch_one(&mut db)
        .await
        .unwrap();

    let one = another(&t).await;
    assert_eq!(one.rewrap(&new_first, 2).await.unwrap().left, 4);
    reader.goes_on(10).await;
    cut(&mut db, "data_key", 3).await;
    one.rewrap(&new_first, 10).await.unwrap_err();
    drop(one);
    // The step that was cut left nothing of itself.
    let left: i64 = sqlx::query_scalar("select count(*) from data_key where master = $1")
        .bind(&old_master)
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(left, 4);
    reader.goes_on(10).await;

    let two = another(&t).await;
    let mut steps = 0;
    while !two.rewrap(&new_first, 1).await.unwrap().is_over() {
        steps += 1;
        assert!(steps < 10, "the rotation does not end");
        reader.goes_on(3).await;
    }
    reader.goes_on(10).await;
    reader.end().await;

    let new = ring(&[SECOND]);
    for (person, id, value) in wanted {
        assert_eq!(open(&two, &new, person, id).await.unwrap(), value);
        let gone = open(&two, &old, person, id).await;
        assert!(
            matches!(gone, Err(Error::Vault(vera_vault::Error::MasterNotOpen(_)))),
            "{gone:?}"
        );
    }
    t.end().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_space_key_is_replaced_halfway_by_one_server_and_the_rest_by_two() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let space = Owner::Space(north);
    let mut wanted = Vec::new();
    for n in 0..10 {
        let value = format!("password-{n}.");
        let id = add(&t.db, &keys, luca, space, &value).await;
        wanted.push((sara, id, value));
    }
    let mut db = admin(&t).await;
    let old = "select count(*) from secret where key_version = 1";
    let versions = "select count(*) from data_key where space_id is not null";
    let reader = Reader::start(&t, ring(&[FIRST]), wanted.clone()).await;

    // Two servers that start at once make one new key.
    let one = another(&t).await;
    one.rotate_key(&keys, space).await.unwrap();
    another(&t).await.rotate_key(&keys, space).await.unwrap();
    assert_eq!(count(&mut db, versions).await, 2);
    reader.goes_on(10).await;
    assert_eq!(one.reseal(&keys, space, 3).await.unwrap().left, 7);
    assert_eq!(count(&mut db, old).await, 7);
    cut(&mut db, "secret", 3).await;
    one.reseal(&keys, space, 10).await.unwrap_err();
    drop(one);
    // The step that was cut left nothing of itself.
    assert_eq!(count(&mut db, old).await, 7);
    reader.goes_on(10).await;

    // What is written in the middle is under the new key.
    let added = add(&t.db, &keys, luca, space, "password-10.").await;
    t.db.change_secret(&keys, luca, wanted[9].1, b"password-9.changed")
        .await
        .unwrap();
    for id in [added, wanted[9].1] {
        let version: i32 = sqlx::query_scalar("select key_version from secret where id = $1")
            .bind(id.0)
            .fetch_one(&mut db)
            .await
            .unwrap();
        assert_eq!(version, 2);
    }
    let (two, three) = (another(&t).await, another(&t).await);

    let finish = async |server: &Database| {
        let mut steps = 0;
        while !server.reseal(&keys, space, 2).await.unwrap().is_over() {
            steps += 1;
            assert!(steps < 100, "the rotation does not end");
            tokio::task::yield_now().await;
        }
    };
    tokio::join!(finish(&two), finish(&three));
    reader.goes_on(20).await;
    reader.end().await;

    assert_eq!(count(&mut db, old).await, 0);
    assert_eq!(count(&mut db, versions).await, 1);
    for (actor, id, value) in &wanted[..9] {
        assert_eq!(&open(&two, &keys, *actor, *id).await.unwrap(), value);
    }
    assert_eq!(
        open(&two, &keys, sara, wanted[9].1).await.unwrap(),
        "password-9.changed"
    );
    assert_eq!(
        open(&two, &keys, sara, added).await.unwrap(),
        "password-10."
    );
    // With the rotation over, the next one can start.
    two.rotate_key(&keys, space).await.unwrap();
    assert!(two.reseal(&keys, space, 100).await.unwrap().is_over());
    assert_eq!(
        count(&mut db, "select count(*) from secret where key_version = 3").await,
        11
    );
    t.end().await;
}

/// The record is written after the value is read: whatever happens in between, there is either a line or nothing.
#[tokio::test(flavor = "multi_thread")]
async fn a_use_or_a_change_that_writes_no_line_does_not_happen() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, sara, Role::Member).await.unwrap();
    let id = add(&t.db, &keys, sara, Owner::Space(north), "del-team").await;
    let mut db = admin(&t).await;
    let out = "delete from membership where account_id = $1 and space_kind = 'team'";
    let gone = "delete from secret where id = $1";
    for (changes, meanwhile, what) in [
        (false, out, sara.0),
        (true, out, sara.0),
        (false, gone, id.0),
    ] {
        // While the table of the record is held, whoever writes a line waits.
        let mut holding = db.begin().await.unwrap();
        sqlx::query("lock table secret_use in access exclusive mode")
            .execute(&mut *holding)
            .await
            .unwrap();
        let server = another(&t).await;
        let asked = tokio::spawn(async move {
            let keys = ring(&[FIRST]);
            if changes {
                server
                    .change_secret(&keys, sara, id, b"nuova")
                    .await
                    .map(|()| String::new())
            } else {
                open(&server, &keys, sara, id).await
            }
        });
        let mut watching = admin(&t).await;
        let waiting = "select exists (select from pg_locks
                       where relation = 'secret_use'::regclass and not granted)";
        while !sqlx::query_scalar::<_, bool>(waiting)
            .fetch_one(&mut watching)
            .await
            .unwrap()
        {
            assert!(!asked.is_finished());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        run(&mut holding, meanwhile.into(), &[what]).await;
        holding.commit().await.unwrap();

        let answer = asked.await.unwrap();
        assert!(
            matches!(answer, Err(Error::No(Refusal::Unknown))),
            "{meanwhile}: {answer:?}"
        );
        t.db.join(north, sara, Role::Member).await.unwrap();
    }
    let lines: i64 = count(
        &mut db,
        "select count(*) from secret_use where what <> 'added'",
    )
    .await;
    assert_eq!(lines, 0);
    t.end().await;
}

#[tokio::test]
async fn a_token_is_refused_at_once_when_it_is_taken_back_or_over() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let hour = Duration::from_secs(3600);
    let (id, token) = give_token(
        &t.db,
        luca,
        &[provider("anthropic"), provider("openai")],
        hour,
    )
    .await
    .unwrap();
    // As another server, which was told nothing.
    let other = another(&t).await;
    let grant = async |id| {
        let thing = provider(id);
        other.token_grant(token.expose(), &thing).await.unwrap()
    };

    let good = grant("anthropic").await.unwrap();
    assert_eq!((good.id, good.account), (id, luca));
    // The end is the database's: an hour from when it was given, by its clock.
    assert!(good.lasts <= hour && good.lasts > hour - Duration::from_secs(60));
    assert!(grant("openai").await.is_some());
    assert_eq!(grant("gemini").await, None);
    assert_eq!(
        other
            .token_grant("vera_run_guessed", &provider("anthropic"))
            .await
            .unwrap(),
        None
    );

    let refused = t.db.revoke_token(sara, id).await;
    assert!(
        matches!(refused, Err(Error::No(Refusal::Unknown))),
        "{refused:?}"
    );
    assert!(grant("anthropic").await.is_some());
    t.db.revoke_token(luca, id).await.unwrap();
    assert_eq!(grant("anthropic").await, None);

    let anthropic = [provider("anthropic")];
    let (_, over) = give_token(&t.db, luca, &anthropic, hour).await.unwrap();
    let mut db = admin(&t).await;
    sqlx::query(
        "update runner_token set made_at = now() - interval '2 hours', expires_at = now() - interval '1 second'",
    )
    .execute(&mut db)
    .await
    .unwrap();
    assert_eq!(
        other
            .token_grant(over.expose(), &anthropic[0])
            .await
            .unwrap(),
        None
    );

    let never = give_token(&t.db, luca, &anthropic, Duration::ZERO).await;
    assert!(matches!(never, Err(Error::Conflict(_))), "{never:?}");
    let nothing = give_token(&t.db, luca, &[], hour).await;
    assert!(
        matches!(nothing, Err(Error::No(Refusal::NotAllowed))),
        "{nothing:?}"
    );
    t.end().await;
}

#[tokio::test]
async fn a_token_opens_what_it_names_and_lives_half_a_day_at_most() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let id = add(&t.db, &keys, luca, Owner::Person(luca), "una-chiave").await;
    let other = add(&t.db, &keys, luca, Owner::Person(luca), "un-altra").await;
    // A provider whose name is the id of a secret is not that secret.
    let named = provider(&other.0.to_string());
    let (_, token) = give_token(
        &t.db,
        luca,
        &[Thing::Secret(id), named.clone()],
        LONGEST_TOKEN,
    )
    .await
    .unwrap();
    for (thing, good) in [
        (Thing::Secret(id), true),
        (named, true),
        (Thing::Secret(other), false),
        (provider(&id.0.to_string()), false),
    ] {
        let grant = t.db.token_grant(token.expose(), &thing).await.unwrap();
        assert_eq!(grant.is_some(), good, "{thing:?}");
    }

    let longer = LONGEST_TOKEN + Duration::from_secs(1);
    let refused = give_token(&t.db, luca, &[Thing::Secret(id)], longer).await;
    assert!(
        matches!(refused, Err(Error::No(Refusal::TooLong))),
        "{refused:?}"
    );
    // The table says it too, to whoever writes it some other way.
    let mut db = admin(&t).await;
    let longer =
        sqlx::query("update runner_token set expires_at = made_at + interval '12 hours 1 second'")
            .execute(&mut db)
            .await;
    assert!(
        matches!(longer.map_err(Error::from), Err(Error::Conflict(rule)) if rule == "token_lasts_half_a_day")
    );

    // The person sees their tokens, not the tokens themselves, and takes all of them back at once.
    let (second, _) = give_token(&t.db, luca, &[provider("openai")], Duration::from_secs(600))
        .await
        .unwrap();
    let (_, hers) = give_token(&t.db, sara, &[provider("openai")], Duration::from_secs(600))
        .await
        .unwrap();
    let listed = t.db.tokens(luca).await.unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[1].id, second);
    assert_eq!(listed[1].things, [provider("openai")]);
    assert!(listed[1].ends < listed[0].ends);
    assert_eq!(t.db.revoke_tokens(luca).await.unwrap(), 2);
    assert_eq!(t.db.tokens(luca).await.unwrap(), []);
    let grant = t.db.token_grant(token.expose(), &Thing::Secret(id)).await;
    assert_eq!(grant.unwrap(), None);
    let grant = t.db.token_grant(hers.expose(), &provider("openai")).await;
    assert_eq!(grant.unwrap().map(|g| g.account), Some(sara));
    assert_eq!(t.db.tokens(sara).await.unwrap().len(), 1);
    t.end().await;
}

/// Whoever added a team's secret, and whoever runs the team, change it. The others use it.
#[tokio::test]
async fn a_shared_secret_is_changed_by_who_added_it_or_runs_the_space() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let open_account = async |name: &str| {
        let email = format!("{}@example.com", name.to_lowercase());
        t.db.open_account(name, &email).await.unwrap().0
    };
    let luca = open_account("Luca").await;
    let sara = open_account("Sara").await;
    let paolo = open_account("Paolo").await;
    let marta = open_account("Marta").await;
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    for (who, role) in [
        (sara, Role::Admin),
        (paolo, Role::Member),
        (marta, Role::Member),
    ] {
        t.db.join(north, who, role).await.unwrap();
    }
    let space = Owner::Space(north);
    let id = add(&t.db, &keys, paolo, space, "di-paolo").await;

    assert_eq!(open(&t.db, &keys, marta, id).await.unwrap(), "di-paolo");
    for refused in [
        t.db.change_secret(&keys, marta, id, b"di-marta").await,
        t.db.remove_secret(marta, id).await,
    ] {
        assert!(
            matches!(refused, Err(Error::No(Refusal::NotAllowed))),
            "{refused:?}"
        );
    }
    for (who, value) in [(paolo, "da-paolo"), (sara, "da-sara"), (luca, "da-luca")] {
        t.db.change_secret(&keys, who, id, value.as_bytes())
            .await
            .unwrap();
        assert_eq!(open(&t.db, &keys, marta, id).await.unwrap(), value);
    }

    // Who added it reads its record, and no line of what others added.
    let theirs = add(&t.db, &keys, marta, space, "di-marta").await;
    let record = async |who| t.db.secret_record(who, space, None).await.unwrap();
    let lines = |record: Vec<vera_database::Record>| {
        record
            .into_iter()
            .map(|line| (line.secret, line.who, line.what))
            .collect::<Vec<_>>()
    };
    assert_eq!(lines(record(marta).await), [(theirs, marta, Deed::Added)]);
    let paolos = lines(record(paolo).await);
    assert_eq!(paolos.len(), 8);
    assert!(paolos.iter().all(|line| line.0 == id));
    assert_eq!(record(sara).await.len(), 9);
    // And still after the secret is gone.
    t.db.remove_secret(paolo, id).await.unwrap();
    assert_eq!(lines(record(paolo).await)[0], (id, paolo, Deed::Removed));
    t.end().await;
}

#[tokio::test]
async fn a_long_record_is_read_to_its_end_a_page_at_a_time() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    add(&t.db, &keys, luca, Owner::Person(luca), "una-chiave").await;
    let mut db = admin(&t).await;
    // Two pages and a half of uses, after the line of the adding.
    let more = i64::try_from(RECORD_PAGE * 2 + 99).unwrap();
    sqlx::query(
        "insert into secret_use (secret_id, account_id, space_id, added_by, name, who, what)
         select secret_id, account_id, space_id, added_by, name, who, 'used'
         from secret_use, generate_series(1, $1)",
    )
    .bind(more)
    .execute(&mut db)
    .await
    .unwrap();

    let mut before = None;
    let mut pages = Vec::new();
    let mut seen = Vec::new();
    loop {
        let page =
            t.db.secret_record(luca, Owner::Person(luca), before)
                .await
                .unwrap();
        let Some(last) = page.last() else { break };
        before = Some(last.n);
        pages.push(page.len());
        seen.extend(page.iter().map(|line| line.n));
        assert!(pages.len() <= 3, "the pages do not end");
    }
    assert_eq!(pages, [RECORD_PAGE, RECORD_PAGE, 100]);
    assert!(seen.is_sorted_by(|newer, older| newer > older));
    t.end().await;
}

/// A value that does not open stops no rotation: the others move, and its old key waits for it.
#[tokio::test]
async fn a_damaged_secret_is_named_and_the_others_are_resealed() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let own = Owner::Person(luca);
    let mut ids = Vec::new();
    for n in 0..5 {
        ids.push(add(&t.db, &keys, luca, own, &format!("chiave-{n}")).await);
    }
    ids.sort_by_key(|id| id.0);
    // The first two that a step meets.
    let (damaged_ones, good) = ids.split_at(2);
    let mut db = admin(&t).await;
    for id in damaged_ones {
        let flip = "update secret set sealed = set_byte(sealed, 30, get_byte(sealed, 30) # 1) where id = $1";
        run(&mut db, flip.into(), &[id.0]).await;
    }
    t.db.rotate_key(&keys, own).await.unwrap();

    // One at a time, so that the damaged ones fill a whole step before anything moves.
    let mut steps = 0;
    let done = loop {
        let step = t.db.reseal(&keys, own, 1).await.unwrap();
        if step.is_over() {
            break step;
        }
        steps += 1;
        assert!(steps < 10, "the rotation does not end: {step:?}");
    };
    assert_eq!(done.skipped, damaged_ones);
    assert_eq!(done.left, 2);
    for id in good {
        open(&t.db, &keys, luca, *id).await.unwrap();
    }
    let under = async |db: &mut PgConnection, version: i32| {
        let count: i64 = sqlx::query_scalar("select count(*) from data_key where version = $1")
            .bind(version)
            .fetch_one(db)
            .await
            .unwrap();
        count
    };
    assert_eq!(under(&mut db, 1).await, 1);

    // Another rotation can start, and the old key stays until the last value that needs it is gone.
    t.db.rotate_key(&keys, own).await.unwrap();
    let step = t.db.reseal(&keys, own, 100).await.unwrap();
    assert!(step.is_over() && step.left == 2, "{step:?}");
    assert_eq!(under(&mut db, 2).await, 0);
    t.db.change_secret(&keys, luca, damaged_ones[0], b"rimessa")
        .await
        .unwrap();
    t.db.remove_secret(luca, damaged_ones[1]).await.unwrap();
    let step = t.db.reseal(&keys, own, 100).await.unwrap();
    assert!(step.is_over() && step.left == 0, "{step:?}");
    assert_eq!(under(&mut db, 1).await, 0);
    t.end().await;
}

#[tokio::test]
async fn a_damaged_data_key_is_named_and_the_others_are_wrapped_again() {
    let t = Fresh::new().await;
    let old = ring(&[FIRST]);
    let mut owners = Vec::new();
    for n in 0..5 {
        let email = format!("person{n}@example.com");
        let (person, _) = t.db.open_account("Luca", &email).await.unwrap();
        add(&t.db, &old, person, Owner::Person(person), "una-chiave").await;
        owners.push(person);
    }
    owners.sort_by_key(|person| person.0);
    let (damaged_ones, good) = owners.split_at(2);
    let mut db = admin(&t).await;
    // One changed, one under a master key that nobody has.
    run(
        &mut db,
        "update data_key set wrapped = set_byte(wrapped, 30, get_byte(wrapped, 30) # 1) where owner = $1".into(),
        &[damaged_ones[0].0],
    )
    .await;
    run(
        &mut db,
        "update data_key set master = '\\x0000000000000000' where owner = $1".into(),
        &[damaged_ones[1].0],
    )
    .await;

    let both = ring(&[SECOND, FIRST]);
    let mut steps = 0;
    let done = loop {
        let step = t.db.rewrap(&both, 1).await.unwrap();
        if step.is_over() {
            break step;
        }
        steps += 1;
        assert!(steps < 10, "the rotation does not end: {step:?}");
    };
    assert_eq!(done.left, 2);
    let named: Vec<_> = damaged_ones
        .iter()
        .map(|person| (Owner::Person(*person), 1))
        .collect();
    assert_eq!(done.skipped, named);
    for person in good {
        let listed = t.db.secrets(*person).await.unwrap();
        open(&t.db, &ring(&[SECOND]), *person, listed[0].id)
            .await
            .unwrap();
    }
    t.end().await;
}

#[tokio::test]
async fn what_is_one_persons_goes_with_their_account_and_the_teams_things_stay() {
    let t = Fresh::new().await;
    let keys = ring(&[FIRST]);
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (paolo, _) =
        t.db.open_account("Paolo", "paolo@example.com")
            .await
            .unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    t.db.join(north, paolo, Role::Member).await.unwrap();
    add(&t.db, &keys, paolo, Owner::Person(paolo), "sua").await;
    let shared = add(&t.db, &keys, paolo, Owner::Space(north), "del-team").await;
    give_token(
        &t.db,
        paolo,
        &[provider("anthropic")],
        Duration::from_secs(60),
    )
    .await
    .unwrap();
    let mut db = admin(&t).await;
    run(
        &mut db,
        "delete from account where id = $1".into(),
        &[paolo.0],
    )
    .await;
    for (table, left) in [("secret", 1), ("data_key", 1), ("runner_token", 0)] {
        let query = AssertSqlSafe(format!("select count(*) from {table}"));
        let count: i64 = sqlx::query_scalar(query).fetch_one(&mut db).await.unwrap();
        assert_eq!(count, left, "{table}");
    }
    assert_eq!(open(&t.db, &keys, luca, shared).await.unwrap(), "del-team");
    // And a space takes its own with it.
    run(
        &mut db,
        "delete from space where id = $1".into(),
        &[north.0],
    )
    .await;
    assert_eq!(t.db.secrets(luca).await.unwrap(), []);
    t.end().await;
}
