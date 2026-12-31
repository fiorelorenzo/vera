//! Each of the two walls alone. Two people in overlapping teams, a guest and a stranger try everything on what is not
//! theirs: once with [`access::allows`](vera_domain::access::allows) taken down, so that only the rules of the
//! database are left, and once with a connection that those rules do not apply to, so that only the function is left.

#![allow(clippy::unwrap_used)]

use crate::{Database, Error, Result, fresh::Fresh};
use sqlx::postgres::PgPoolOptions;
use std::{cell::Cell, fmt::Debug};
use vera_protocol::{
    AccountId, AgentId, ConversationId, Ending, MessageId, Piece, Reach, Role, SpaceId,
};

thread_local! {
    /// Read by `may`. A test runs on a thread of its own, so it takes the wall down for itself alone.
    pub static FIRST_IS_DOWN: Cell<bool> = const { Cell::new(false) };
}

struct Story {
    luca: AccountId,
    sara: AccountId,
    paolo: AccountId,
    giulia: AccountId,
    /// Luca's team, with Sara as a member and Giulia as a guest.
    north: SpaceId,
    /// In Luca's team: his alone, the team's, and opened to guests.
    private: ConversationId,
    team: ConversationId,
    opened: ConversationId,
    /// In Paolo's team, where Sara is too.
    other: ConversationId,
    /// Being written in the private and in the opened one.
    hidden: MessageId,
    shown: MessageId,
}

async fn story(db: &Database) -> Story {
    let open = async |name: &str| {
        let email = format!("{}@example.com", name.to_lowercase());
        db.open_account(name, &email).await.unwrap().0
    };
    let luca = open("Luca").await;
    let sara = open("Sara").await;
    let paolo = open("Paolo").await;
    let giulia = open("Giulia").await;
    let north = db.make_team(luca, "Studio Nord").await.unwrap();
    db.join(north, sara, Role::Member).await.unwrap();
    db.join(north, giulia, Role::Guest).await.unwrap();
    let riva = db.make_team(paolo, "Officina Riva").await.unwrap();
    db.join(riva, sara, Role::Member).await.unwrap();

    let start = async |who, space, reach| {
        let id = ConversationId::new();
        db.start(who, id, space, "Il catalogo di primavera", reach)
            .await
            .unwrap();
        db.say(who, id, MessageId::new(), "Quante pagine?")
            .await
            .unwrap();
        id
    };
    let private = start(luca, north, Reach::Private).await;
    let team = start(luca, north, Reach::Space).await;
    let opened = start(luca, north, Reach::Opened).await;
    let other = start(paolo, riva, Reach::Space).await;
    let answer = async |conversation| {
        let message = MessageId::new();
        db.begin(luca, conversation, message, AgentId::new())
            .await
            .unwrap();
        let piece = Piece {
            message,
            from: 0,
            text: "Quarantotto".into(),
        };
        db.piece(luca, conversation, &piece).await.unwrap();
        message
    };
    Story {
        luca,
        sara,
        paolo,
        giulia,
        north,
        private,
        team,
        opened,
        other,
        hidden: answer(private).await,
        shown: answer(opened).await,
    }
}

#[track_caller]
fn refused<T: Debug>(result: Result<T>) {
    assert!(
        matches!(result, Err(Error::No(_) | Error::Refused)),
        "{result:?}"
    );
}

/// Everything here holds with either wall alone.
async fn nobody_crosses(db: &Database, s: &Story) {
    let listed = async |who| {
        let mut ids: Vec<_> = db
            .summaries(who)
            .await
            .unwrap()
            .into_iter()
            .map(|c| c.id)
            .collect();
        ids.sort();
        ids
    };
    let sorted = |mut ids: Vec<ConversationId>| {
        ids.sort();
        ids
    };
    assert_eq!(
        listed(s.luca).await,
        sorted(vec![s.private, s.team, s.opened])
    );
    assert_eq!(
        listed(s.sara).await,
        sorted(vec![s.team, s.opened, s.other])
    );
    assert_eq!(listed(s.paolo).await, [s.other]);
    assert_eq!(listed(s.giulia).await, [s.opened]);

    for (who, conversation) in [
        (s.sara, s.private),
        (s.paolo, s.private),
        (s.paolo, s.team),
        (s.paolo, s.opened),
        (s.luca, s.other),
        (s.giulia, s.private),
        (s.giulia, s.team),
        (s.giulia, s.other),
    ] {
        refused(db.read(who, conversation, 0).await);
        refused(db.piece_at(who, conversation, 0).await);
        refused(db.say(who, conversation, MessageId::new(), "Io").await);
        assert_eq!(db.summary(who, conversation).await.unwrap(), None);
    }
    // The guest reads what was opened and does nothing else there.
    let page = db.read(s.giulia, s.opened, 0).await.unwrap();
    assert_eq!(page.draft.unwrap().text, "Quarantotto");
    for (who, conversation, message) in [
        (s.giulia, s.opened, s.shown),
        (s.paolo, s.opened, s.shown),
        (s.sara, s.private, s.hidden),
    ] {
        let piece = Piece {
            message,
            from: 11,
            text: " pagine".into(),
        };
        refused(db.say(who, conversation, MessageId::new(), "Io").await);
        refused(
            db.begin(who, conversation, MessageId::new(), AgentId::new())
                .await,
        );
        refused(db.piece(who, conversation, &piece).await);
        refused(
            db.end(who, conversation, message, "Basta", Ending::Stopped)
                .await,
        );
    }
    for who in [s.giulia, s.paolo] {
        refused(
            db.start(who, ConversationId::new(), s.north, "Mia", Reach::Private)
                .await,
        );
    }
    // Nothing got in, and what is allowed still works.
    for conversation in [s.private, s.opened] {
        let page = db.read(s.luca, conversation, 0).await.unwrap();
        assert_eq!(page.events.len(), 2);
        assert_eq!(page.draft.unwrap().text, "Quarantotto");
    }
    db.say(s.sara, s.team, MessageId::new(), "Ci sono")
        .await
        .unwrap();
}

#[tokio::test]
async fn the_database_holds_alone() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    FIRST_IS_DOWN.set(true);
    nobody_crosses(&t.db, &s).await;
    FIRST_IS_DOWN.set(false);
    t.end().await;
}

#[tokio::test]
async fn the_function_holds_alone() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    // An administrator of Postgres: no rule of the tables applies to it.
    let open = Database {
        gate: t.db.gate.clone(),
        rotation: t.db.rotation.clone(),
        app: PgPoolOptions::new()
            .connect_with(t.place.clone())
            .await
            .unwrap(),
    };
    nobody_crosses(&open, &s).await;
    open.app.close().await;
    t.end().await;
}
