use crate::Fresh;
use sqlx::{AssertSqlSafe, ConnectOptions};
use vera_database::{Database, Error};
use vera_domain::access::Limit;
use vera_protocol::{
    AccountId, ActionId, AgentId, Author, Character, Colour, ConversationId, DeviceKind, Ending,
    Figure, LONGEST_MESSAGE, LONGEST_TITLE, Look, MessageId, Mode, Piece, Reach, Refusal, Role,
    SpaceId, What, Without,
};

struct Team {
    luca: AccountId,
    sara: AccountId,
    space: SpaceId,
}

async fn team(db: &Database) -> Team {
    let (luca, _) = db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = db.open_account("Sara", "sara@example.com").await.unwrap();
    let space = db.make_team(luca, "Studio Nord").await.unwrap();
    db.join(space, sara, Role::Member).await.unwrap();
    Team { luca, sara, space }
}

async fn talk(db: &Database, who: AccountId, space: SpaceId, reach: Reach) -> ConversationId {
    let id = ConversationId::new();
    db.start(who, id, space, "Catalogo", reach).await.unwrap();
    id
}

fn why<T>(result: Result<T, Error>) -> Option<Refusal> {
    match result {
        Err(Error::No(why)) => Some(why),
        _ => None,
    }
}

#[tokio::test]
async fn fifty_at_once_leave_no_gap_and_no_double() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let chat = talk(&t.db, s.luca, s.space, Reach::Space).await;
    let messages: Vec<_> = (0..50).map(|_| MessageId::new()).collect();
    let mut given = std::collections::HashMap::new();
    // Ten at a time, each twice, as a device that did not hear the answer does: as many as there are connections to
    // the database.
    for ten in messages.chunks(10) {
        let sends: Vec<_> = ten
            .iter()
            .flat_map(|&message| [message, message])
            .map(|message| {
                let db = t.db.clone();
                let who = s.luca;
                tokio::spawn(
                    async move { (message, db.say(who, chat, message, "Ciao").await.unwrap()) },
                )
            })
            .collect();
        for send in sends {
            let (message, n) = send.await.unwrap();
            assert_eq!(*given.entry(message).or_insert(n), n);
        }
    }
    // The same new conversation asked for on many connections at once, and again with others: they have to meet.
    for _ in 0..12 {
        let id = ConversationId::new();
        let starts: Vec<_> = (0..10)
            .map(|_| {
                let db = t.db.clone();
                let (who, space) = (s.luca, s.space);
                tokio::spawn(async move { db.start(who, id, space, "Listino", Reach::Space).await })
            })
            .collect();
        for start in starts {
            start.await.unwrap().unwrap();
        }
    }
    let mut numbers: Vec<_> = given.into_values().collect();
    numbers.sort();
    assert_eq!(numbers, (1..=50).collect::<Vec<_>>());
    let page = t.db.read(s.sara, chat, 0).await.unwrap();
    let read: Vec<_> = page.events.iter().map(|e| e.n).collect();
    assert_eq!(read, numbers);
    t.end().await;
}

#[tokio::test]
async fn an_id_of_somebody_else_is_refused_and_tells_nothing() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let private = talk(&t.db, s.luca, s.space, Reach::Private).await;
    let shared = talk(&t.db, s.luca, s.space, Reach::Space).await;
    let secret = MessageId::new();
    t.db.say(s.luca, private, secret, "Segreto").await.unwrap();
    let open = MessageId::new();
    assert_eq!(t.db.say(s.luca, shared, open, "Ciao").await.unwrap(), 1);
    assert_eq!(
        why(t.db.say(s.sara, shared, open, "Ciao").await),
        Some(Refusal::Unknown)
    );
    // A message id is of its conversation: the same one elsewhere is another message, and tells Sara nothing.
    let hers = talk(&t.db, s.sara, s.space, Reach::Space).await;
    assert_eq!(t.db.say(s.sara, hers, secret, "Mio").await.unwrap(), 1);
    // A conversation's id is one in the whole of Vera. One she cannot see and one she can answer the same.
    for id in [private, shared] {
        let answer = t.db.start(s.sara, id, s.space, "Mia", Reach::Space).await;
        assert_eq!(why(answer), Some(Refusal::Unknown));
    }
    t.db.start(s.luca, shared, s.space, "Catalogo", Reach::Space)
        .await
        .unwrap();
    assert_eq!(t.db.summaries(s.luca).await.unwrap().len(), 3);
    assert_eq!(t.db.read(s.luca, shared, 0).await.unwrap().events.len(), 1);
    t.end().await;
}

#[tokio::test]
async fn a_message_and_an_answer_never_share_an_id() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let chat = talk(&t.db, s.luca, s.space, Reach::Space).await;
    let (said, answer, agent) = (MessageId::new(), MessageId::new(), AgentId::new());
    t.db.say(s.luca, chat, said, "Ciao").await.unwrap();
    t.db.begin(s.luca, chat, answer, agent).await.unwrap();
    // Neither takes the other's id, and only what is being written can end.
    for who in [s.luca, s.sara] {
        let taken = t.db.say(who, chat, answer, "Io").await;
        assert_eq!(why(taken), Some(Refusal::Unknown));
    }
    let taken = t.db.begin(s.luca, chat, said, agent).await;
    assert_eq!(why(taken), Some(Refusal::Unknown));
    let ended = t.db.end(s.luca, chat, said, "Altro", Ending::Done).await;
    assert_eq!(why(ended), Some(Refusal::Unknown));
    // The table says it too, to a write that skips the program.
    let mut tx = t.db.seen_by(s.luca).await.unwrap();
    let write = format!(
        "insert into event (conversation_id, n, what, message_id, text, how)
         values ('{}', 9, 'ended', '{}', 'Altro', 'done')",
        chat.0, said.0
    );
    let answer = sqlx::query(AssertSqlSafe(write)).execute(&mut *tx).await;
    assert!(matches!(answer.map_err(Error::from), Err(Error::Refused)));
    drop(tx);
    assert_eq!(t.db.read(s.luca, chat, 0).await.unwrap().events.len(), 2);
    t.end().await;
}

#[tokio::test]
async fn an_answer_grows_and_then_is_whole() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let chat = talk(&t.db, s.luca, s.space, Reach::Space).await;
    let (message, agent) = (MessageId::new(), AgentId::new());
    assert_eq!(t.db.begin(s.luca, chat, message, agent).await.unwrap(), 1);
    assert_eq!(t.db.begin(s.luca, chat, message, agent).await.unwrap(), 1);
    let piece = |from, text: &str| Piece {
        message,
        from,
        text: text.into(),
    };
    t.db.piece(s.luca, chat, &piece(0, "Perché")).await.unwrap();
    // A second time, one that overlaps, and one that would leave a hole.
    t.db.piece(s.luca, chat, &piece(0, "Perché")).await.unwrap();
    t.db.piece(s.luca, chat, &piece(0, "Perché no"))
        .await
        .unwrap();
    assert_eq!(
        why(t.db.piece(s.luca, chat, &piece(20, "?")).await),
        Some(Refusal::NotAllowed)
    );
    // In the middle of a character: what the sender holds is not what is here.
    assert_eq!(
        why(t.db.piece(s.luca, chat, &piece(9, "é!")).await),
        Some(Refusal::NotAllowed)
    );
    let page = t.db.read(s.sara, chat, 1).await.unwrap();
    assert!(page.events.is_empty());
    assert_eq!(page.draft, Some(piece(0, "Perché no")));
    // "Perché" is 7 bytes.
    assert_eq!(
        t.db.pieces(s.sara, chat, message, 7, 7).await.unwrap(),
        Some(piece(7, " no"))
    );

    let n =
        t.db.end(s.luca, chat, message, "Perché no.", Ending::Done)
            .await;
    assert_eq!(n.unwrap(), 2);
    let again = t.db.end(s.luca, chat, message, "Altro", Ending::Done).await;
    assert_eq!(again.unwrap(), 2);
    t.db.piece(s.luca, chat, &piece(10, " tardi"))
        .await
        .unwrap();
    let page = t.db.read(s.sara, chat, 0).await.unwrap();
    assert_eq!(page.draft, None);
    assert_eq!(
        page.events[1].what,
        What::Ended {
            message,
            text: "Perché no.".into(),
            how: Ending::Done
        }
    );
    assert_eq!(left_in_draft(&t).await, 0);

    // An answer that was left open ends as failed, with what it had, when another begins.
    let (left, next) = (MessageId::new(), MessageId::new());
    t.db.begin(s.luca, chat, left, agent).await.unwrap();
    let half = Piece {
        message: left,
        from: 0,
        text: "A metà".into(),
    };
    t.db.piece(s.luca, chat, &half).await.unwrap();
    assert_eq!(t.db.begin(s.luca, chat, next, agent).await.unwrap(), 5);
    let page = t.db.read(s.luca, chat, 3).await.unwrap();
    assert_eq!(
        page.events[0].what,
        What::Ended {
            message: left,
            text: "A metà".into(),
            how: Ending::Failed
        }
    );
    assert_eq!(
        page.events[1].what,
        What::Began {
            message: next,
            author: Author::Agent(agent)
        }
    );
    // Also with nothing new and nothing written yet, the answer being written is said.
    let page = t.db.read(s.luca, chat, 5).await.unwrap();
    assert!(page.events.is_empty());
    let empty = Piece {
        message: next,
        from: 0,
        text: String::new(),
    };
    assert_eq!(page.draft, Some(empty));
    t.end().await;
}

async fn left_in_draft(t: &Fresh) -> i64 {
    let mut db = t.place.connect().await.unwrap();
    sqlx::query_scalar("select count(*) from draft")
        .fetch_one(&mut db)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_long_conversation_comes_in_pages() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let chat = talk(&t.db, s.luca, s.space, Reach::Space).await;
    // Four long ones first, then many short ones, written straight into the tables to be quick.
    let long = "à".repeat(LONGEST_MESSAGE / 2);
    let mut db = t.place.connect().await.unwrap();
    sqlx::query(
        "insert into event (conversation_id, n, what, message_id, author_kind, author_id, text)
         select $1, n, 'said', gen_random_uuid(), 'person', $2, case when n <= 4 then $3 else 'breve' end
         from generate_series(1, 250) n",
    )
    .bind(chat.0)
    .bind(s.luca.0)
    .bind(&long)
    .execute(&mut db)
    .await
    .unwrap();
    sqlx::query("update conversation set last = 250 where id = $1")
        .bind(chat.0)
        .execute(&mut db)
        .await
        .unwrap();
    let mut after = 0;
    let mut pages = Vec::new();
    loop {
        let page = t.db.read(s.sara, chat, after).await.unwrap();
        pages.push(page.events.len());
        for event in &page.events {
            assert_eq!(event.n, after + 1);
            after = event.n;
        }
        if !page.more {
            break;
        }
    }
    assert_eq!(after, 250);
    // Two long messages fill a page; then 200 events do.
    assert_eq!(pages, [2, 2, 200, 46]);
    t.end().await;
}

/// Erasing an account is another part's work: nothing here may stand in its way, or take the team's things with it.
#[tokio::test]
async fn an_erased_author_leaves_the_team_its_conversations() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let shared = talk(&t.db, s.luca, s.space, Reach::Space).await;
    let private = talk(&t.db, s.luca, s.space, Reach::Private).await;
    for chat in [shared, private] {
        t.db.say(s.luca, chat, MessageId::new(), "Ciao")
            .await
            .unwrap();
    }
    let mut db = t.place.connect().await.unwrap();
    sqlx::query("delete from account where id = $1")
        .bind(s.luca.0)
        .execute(&mut db)
        .await
        .unwrap();
    let listed = t.db.summaries(s.sara).await.unwrap();
    assert_eq!(listed.iter().map(|c| c.id).collect::<Vec<_>>(), [shared]);
    assert_eq!(t.db.read(s.sara, shared, 0).await.unwrap().events.len(), 1);
    let hidden = t.db.read(s.sara, private, 0).await;
    assert_eq!(why(hidden), Some(Refusal::Unknown));
    t.db.say(s.sara, shared, MessageId::new(), "Avanti")
        .await
        .unwrap();
    // Both are still there, of nobody.
    let kept: i64 = sqlx::query_scalar("select count(*) from conversation where author_id is null")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(kept, 2);
    t.end().await;
}

#[tokio::test]
async fn texts_too_long_are_refused() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let chat = talk(&t.db, s.luca, s.space, Reach::Space).await;
    let longest = "a".repeat(LONGEST_MESSAGE);
    let over = "a".repeat(LONGEST_MESSAGE + 1);
    t.db.say(s.luca, chat, MessageId::new(), &longest)
        .await
        .unwrap();
    let said = t.db.say(s.luca, chat, MessageId::new(), &over).await;
    assert_eq!(why(said), Some(Refusal::TooLong));
    let message = MessageId::new();
    t.db.begin(s.luca, chat, message, AgentId::new())
        .await
        .unwrap();
    let piece = |from, text: &str| Piece {
        message,
        from,
        text: text.into(),
    };
    t.db.piece(s.luca, chat, &piece(0, &longest)).await.unwrap();
    let more = piece(LONGEST_MESSAGE as u64, "a");
    assert_eq!(
        why(t.db.piece(s.luca, chat, &more).await),
        Some(Refusal::TooLong)
    );
    let ended = t.db.end(s.luca, chat, message, &over, Ending::Done).await;
    assert_eq!(why(ended), Some(Refusal::TooLong));
    let title = "à".repeat(LONGEST_TITLE);
    let id = ConversationId::new();
    t.db.start(s.luca, id, s.space, &title, Reach::Space)
        .await
        .unwrap();
    let longer = format!("{title}a");
    let id = ConversationId::new();
    let started = t.db.start(s.luca, id, s.space, &longer, Reach::Space).await;
    assert_eq!(why(started), Some(Refusal::TooLong));
    t.end().await;
}

#[tokio::test]
async fn a_session_opens_until_it_is_closed_or_over() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let (id, token) =
        t.db.open_session(s.luca, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    let found = t.db.session(&token).await.unwrap().unwrap();
    assert_eq!((found.id, found.account), (id, s.luca));
    assert!(found.lasts.as_secs() > 29 * 24 * 60 * 60);
    assert!(t.db.session("not a token").await.unwrap().is_none());
    // A copy of the table opens nothing.
    let mut db = t.place.connect().await.unwrap();
    let kept: Vec<u8> = sqlx::query_scalar("select token from session")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(kept.len(), 32);
    assert_ne!(kept, token.as_bytes());

    let (_, over) =
        t.db.open_session(s.sara, "Portatile", DeviceKind::Desktop)
            .await
            .unwrap();
    sqlx::query("update session set expires_at = now() where account_id = $1")
        .bind(s.sara.0)
        .execute(&mut db)
        .await
        .unwrap();
    assert!(t.db.session(&over).await.unwrap().is_none());
    t.db.sign_out(s.luca, id).await.unwrap();
    assert!(t.db.session(&token).await.unwrap().is_none());
    t.end().await;
}

/// The second wall with queries that forget their condition, and writes that skip the program's own checks.
#[tokio::test]
async fn the_tables_refuse_what_the_program_forgets() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let (giulia, _) =
        t.db.open_account("Giulia", "giulia@example.com")
            .await
            .unwrap();
    t.db.join(s.space, giulia, Role::Guest).await.unwrap();
    let private = talk(&t.db, s.luca, s.space, Reach::Private).await;
    let opened = talk(&t.db, s.luca, s.space, Reach::Space).await;
    t.db.open_to(s.luca, opened, giulia).await.unwrap();
    for chat in [private, opened] {
        t.db.say(s.luca, chat, MessageId::new(), "Ciao")
            .await
            .unwrap();
        let message = MessageId::new();
        t.db.begin(s.luca, chat, message, AgentId::new())
            .await
            .unwrap();
        let piece = Piece {
            message,
            from: 0,
            text: "Sì".into(),
        };
        t.db.piece(s.luca, chat, &piece).await.unwrap();
    }
    for (who, seen) in [
        (s.luca, [2, 4, 2, 1]),
        (s.sara, [1, 2, 1, 1]),
        (giulia, [1, 2, 1, 1]),
    ] {
        let mut tx = t.db.seen_by(who).await.unwrap();
        for (table, expected) in ["conversation", "event", "draft", "opening"]
            .into_iter()
            .zip(seen)
        {
            let query = AssertSqlSafe(format!("select count(*) from {table}"));
            let count: i64 = sqlx::query_scalar(query).fetch_one(&mut *tx).await.unwrap();
            assert_eq!(count, expected, "{table}");
        }
    }
    let show = |conversation: ConversationId, guest: AccountId| {
        format!(
            "insert into opening (conversation_id, space_id, account_id) values ('{}', '{}', '{}')",
            conversation.0, s.space.0, guest.0
        )
    };
    let said = |conversation: ConversationId, author: AccountId| {
        format!(
            "insert into event (conversation_id, n, what, message_id, author_kind, author_id, text)
             values ('{}', 9, 'said', gen_random_uuid(), 'person', '{}', 'Io')",
            conversation.0, author.0
        )
    };
    for (who, write) in [
        // A guest, a member on somebody's private one, and a member speaking as somebody else.
        (giulia, said(opened, giulia)),
        (s.sara, said(private, s.sara)),
        (s.sara, said(opened, s.luca)),
        (
            giulia,
            format!(
                "insert into draft (conversation_id, from_byte, text) values ('{}', 9, 'Io')",
                opened.0
            ),
        ),
        (s.sara, "update conversation set reach = 'private'".into()),
        // A guest shows nothing, and a member neither what is not theirs to write nor anything to a member.
        (giulia, show(opened, giulia)),
        (s.sara, show(private, giulia)),
        (s.sara, show(opened, s.luca)),
        (s.sara, "delete from event".into()),
        (s.sara, "select * from session".into()),
    ] {
        let mut tx = t.db.seen_by(who).await.unwrap();
        let answer = sqlx::query(AssertSqlSafe(write.clone()))
            .execute(&mut *tx)
            .await
            .map_err(Error::from);
        assert!(matches!(answer, Err(Error::Refused)), "{write}: {answer:?}");
    }
    let mut tx = t.db.seen_by(giulia).await.unwrap();
    for write in [
        "update conversation set last = 99",
        "delete from draft",
        "delete from opening",
    ] {
        let done = sqlx::query(write).execute(&mut *tx).await.unwrap();
        assert_eq!(done.rows_affected(), 0, "{write}");
    }
    drop(tx);
    // Nobody calls the functions of the rules but who needs them. Who knows who people are has one, which removes from
    // an account what the person's own box beside a code says. The gate's clock also forgets what was shown of files.
    let mut db = t.place.connect().await.unwrap();
    let open: Vec<String> = sqlx::query_scalar(
        "select proname::text from pg_proc
         where pronamespace = 'public'::regnamespace and has_function_privilege('vera_gate', oid, 'execute')
         order by 1",
    )
    .fetch_all(&mut db)
    .await
    .unwrap();
    assert_eq!(open, ["forget_looks", "remove_every_way"]);
    // Who knows who people are cannot read what they write.
    let gate = t.place.clone().username("vera_gate");
    let mut db = gate.password(&t.passwords.gate).connect().await.unwrap();
    for table in ["conversation", "event", "draft", "opening"] {
        let query = AssertSqlSafe(format!("select count(*) from {table}"));
        let answer = sqlx::query(query)
            .execute(&mut db)
            .await
            .map_err(Error::from);
        assert!(matches!(answer, Err(Error::Refused)), "{table}");
    }
    t.end().await;
}

#[tokio::test]
async fn yolo_does_not_come_back_by_itself() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent =
        t.db.add_agent(s.luca, "Elia", Some(&look), None)
            .await
            .unwrap();
    let chat = ConversationId::new();
    t.db.start_with(s.luca, chat, s.space, "Catalogo", Reach::Space, Some(agent))
        .await
        .unwrap();
    // Read past the rules of the database, as its owner.
    let read = async |query: &'static str| {
        let mut direct = t.place.connect().await.unwrap();
        sqlx::query_scalar::<_, String>(query)
            .bind(chat.0)
            .fetch_one(&mut direct)
            .await
            .unwrap()
    };
    let mode = async || read("select mode from conversation where id = $1").await;
    let set = async |action, new, after| {
        t.db.set_mode(s.luca, chat, action, new, after)
            .await
            .unwrap();
    };
    let yolo = ActionId::new();
    set(yolo, Mode::Yolo, 0).await;
    assert_eq!(mode().await, "yolo");
    set(ActionId::new(), Mode::Ask, 0).await;
    // Sent again because its answer was lost.
    set(yolo, Mode::Yolo, 0).await;
    assert_eq!(mode().await, "ask");
    // Chosen on a device that had not seen the ask: it loosens nothing.
    set(ActionId::new(), Mode::Auto, 1).await;
    assert_eq!(mode().await, "ask");
    let seen = read("select last::text from conversation where id = $1").await;
    let seen: i64 = seen.parse().unwrap();
    set(ActionId::new(), Mode::Yolo, seen).await;
    assert_eq!(mode().await, "yolo");
    t.end().await;
}

#[tokio::test]
async fn a_conversation_shown_to_a_guest_leaves_yolo_and_says_so() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let (guest, _) = t.db.open_account("Gino", "gino@example.com").await.unwrap();
    t.db.join(s.space, guest, Role::Guest).await.unwrap();
    let chat = talk(&t.db, s.luca, s.space, Reach::Private).await;
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent =
        t.db.add_agent(s.luca, "Elia", Some(&look), None)
            .await
            .unwrap();
    let worked = ConversationId::new();
    t.db.start_with(
        s.luca,
        worked,
        s.space,
        "Listino",
        Reach::Private,
        Some(agent),
    )
    .await
    .unwrap();
    t.db.set_mode(s.luca, worked, ActionId::new(), Mode::Yolo, 0)
        .await
        .unwrap();
    // One that was never in yolo says nothing.
    t.db.open_to(s.luca, chat, guest).await.unwrap();
    t.db.open_to(s.luca, worked, guest).await.unwrap();
    let said = async |id| {
        let page = t.db.read(s.luca, id, 0).await.unwrap();
        page.events
            .into_iter()
            .filter_map(|event| match event.what {
                What::Mode { mode, .. } => Some(mode),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(said(worked).await, [Mode::Yolo, Mode::Auto]);
    assert_eq!(said(chat).await, []);
    t.end().await;
}

#[tokio::test]
async fn why_there_is_no_computer_is_told_to_who_the_agent_works_for() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    let agent =
        t.db.add_agent(s.luca, "Elia", Some(&look), None)
            .await
            .unwrap();
    let chat = ConversationId::new();
    t.db.start_with(s.luca, chat, s.space, "Catalogo", Reach::Space, Some(agent))
        .await
        .unwrap();
    let without = async |who| t.db.now(who, chat).await.unwrap().unwrap().without;

    t.db.say(s.luca, chat, MessageId::new(), "Ciao")
        .await
        .unwrap();
    assert_eq!(without(s.luca).await, Some(Without::NoneYet));
    // A colleague is told nothing of the computers of another.
    assert_eq!(without(s.sara).await, None);

    let (computer, _) = t.db.add_computer(s.luca, "Portatile").await.unwrap();
    // The next words give it the conversation.
    assert_eq!(without(s.luca).await, None);
    t.db.say(s.luca, chat, MessageId::new(), "Ci sei?")
        .await
        .unwrap();
    assert!(
        t.db.now(s.luca, chat)
            .await
            .unwrap()
            .unwrap()
            .computer
            .is_some()
    );

    assert!(t.db.remove_computer(s.luca, computer).await.unwrap());
    assert_eq!(without(s.luca).await, Some(Without::Removed));

    t.db.limit_agent(s.luca, agent, s.space, Limit::Nothing)
        .await
        .unwrap();
    assert_eq!(without(s.luca).await, Some(Without::Limited));
    t.end().await;
}

#[tokio::test]
async fn who_works_in_a_conversation_is_told_to_whoever_may_read_it_and_to_nobody_else() {
    let t = Fresh::new().await;
    let s = team(&t.db).await;
    let (guest, _) = t.db.open_account("Gino", "gino@example.com").await.unwrap();
    let (gone, _) = t.db.open_account("Rita", "rita@example.com").await.unwrap();
    let (stranger, _) =
        t.db.open_account("Paolo", "paolo@example.com")
            .await
            .unwrap();
    t.db.join(s.space, guest, Role::Guest).await.unwrap();
    t.db.join(s.space, gone, Role::Member).await.unwrap();
    let look = Look {
        colour: Colour::Coral,
        figure: Figure::Character(Character::Pebble),
    };
    // Luca's own, which nobody else has in their team.
    let agent =
        t.db.add_agent(s.luca, "Elia", Some(&look), None)
            .await
            .unwrap();
    let chat = ConversationId::new();
    t.db.start_with(s.luca, chat, s.space, "Catalogo", Reach::Space, Some(agent))
        .await
        .unwrap();
    t.db.remove(s.space, gone).await.unwrap();
    for (who, told) in [
        (s.luca, true),
        (s.sara, true),
        (guest, false),
        (gone, false),
        (stranger, false),
    ] {
        let mut tx = t.db.seen_by(who).await.unwrap();
        let names: Vec<String> = sqlx::query_scalar("select name from worker($1)")
            .bind(chat.0)
            .fetch_all(&mut *tx)
            .await
            .unwrap();
        assert_eq!(names, if told { vec!["Elia"] } else { Vec::new() });
    }
    let theirs = t.db.summaries(s.sara).await.unwrap();
    assert_eq!(theirs[0].worker.as_ref().unwrap().name, "Elia");
    assert!(t.db.summaries(s.luca).await.unwrap()[0].worker.is_none());
    t.end().await;
}
