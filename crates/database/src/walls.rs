//! Each of the two walls alone. Two people in overlapping teams, a guest and a stranger try everything on what is not
//! theirs: once with [`access::allows`](vera_domain::access::allows) taken down, so that only the rules of the
//! database are left, and once with a connection that those rules do not apply to, so that only the function is left.

#![allow(clippy::unwrap_used)]

use crate::{Database, Error, Result, StartWith, fresh::Fresh};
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
    /// Owner, administrator, member and two guests of one team, and somebody of another team where Sara is too.
    luca: AccountId,
    anna: AccountId,
    sara: AccountId,
    giulia: AccountId,
    marco: AccountId,
    paolo: AccountId,
    north: SpaceId,
    /// Luca's in his team: his alone, the team's, shown to Giulia, and shown to Marco.
    private: ConversationId,
    team: ConversationId,
    shown: ConversationId,
    theirs: ConversationId,
    /// Sara's alone, in Luca's team.
    hers: ConversationId,
    /// In Paolo's team.
    other: ConversationId,
    /// Being written in the private one and in the one shown to Giulia.
    hidden: MessageId,
    visible: MessageId,
}

async fn story(db: &Database) -> Story {
    let open = async |name: &str| {
        let email = format!("{}@example.com", name.to_lowercase());
        db.open_account(name, &email).await.unwrap().0
    };
    let luca = open("Luca").await;
    let anna = open("Anna").await;
    let sara = open("Sara").await;
    let giulia = open("Giulia").await;
    let marco = open("Marco").await;
    let paolo = open("Paolo").await;
    let north = db.make_team(luca, "Studio Nord").await.unwrap();
    db.join(north, anna, Role::Admin).await.unwrap();
    db.join(north, sara, Role::Member).await.unwrap();
    db.join(north, giulia, Role::Guest).await.unwrap();
    db.join(north, marco, Role::Guest).await.unwrap();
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
    let shown = start(luca, north, Reach::Space).await;
    let theirs = start(luca, north, Reach::Space).await;
    let hers = start(sara, north, Reach::Private).await;
    let other = start(paolo, riva, Reach::Space).await;
    db.open_to(luca, shown, giulia).await.unwrap();
    db.open_to(luca, theirs, marco).await.unwrap();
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
        anna,
        sara,
        giulia,
        marco,
        paolo,
        north,
        private,
        team,
        shown,
        theirs,
        hers,
        other,
        hidden: answer(private).await,
        visible: answer(shown).await,
    }
}

#[track_caller]
fn refused<T: Debug>(result: Result<T>) {
    assert!(
        matches!(result, Err(Error::No(_) | Error::Refused)),
        "{result:?}"
    );
}

async fn listed(db: &Database, who: AccountId) -> Vec<ConversationId> {
    let mut ids: Vec<_> = db
        .summaries(who)
        .await
        .unwrap()
        .into_iter()
        .map(|c| c.id)
        .collect();
    ids.sort();
    ids
}

fn sorted(mut ids: Vec<ConversationId>) -> Vec<ConversationId> {
    ids.sort();
    ids
}

/// Nothing of it: not read, not written in, not heard of.
async fn shut(db: &Database, who: AccountId, conversation: ConversationId) {
    refused(db.read(who, conversation, 0).await);
    refused(db.pieces(who, conversation, MessageId::new(), 0, 0).await);
    refused(db.say(who, conversation, MessageId::new(), "Io").await);
    assert_eq!(db.summary(who, conversation).await.unwrap(), None);
}

/// Everything here holds with either wall alone.
async fn nobody_crosses(db: &Database, s: &Story) {
    let lists = async || {
        let expected = [
            (s.luca, vec![s.private, s.team, s.shown, s.theirs]),
            (s.anna, vec![s.team, s.shown, s.theirs]),
            (s.sara, vec![s.team, s.shown, s.theirs, s.hers, s.other]),
            (s.giulia, vec![s.shown]),
            (s.marco, vec![s.theirs]),
            (s.paolo, vec![s.other]),
        ];
        for (who, expected) in expected {
            assert_eq!(listed(db, who).await, sorted(expected));
        }
    };
    lists().await;
    for (who, spaces) in [(s.sara, 3), (s.anna, 2), (s.giulia, 2), (s.paolo, 2)] {
        assert_eq!(db.spaces(who).await.unwrap().len(), spaces);
    }

    for (who, conversation) in [
        (s.sara, s.private),
        (s.paolo, s.private),
        (s.paolo, s.team),
        (s.paolo, s.shown),
        (s.luca, s.other),
        (s.luca, s.hers),
        (s.anna, s.private),
        (s.anna, s.hers),
        (s.giulia, s.private),
        (s.giulia, s.team),
        (s.giulia, s.theirs),
        (s.giulia, s.hers),
        (s.giulia, s.other),
        (s.marco, s.shown),
        (s.marco, s.team),
    ] {
        shut(db, who, conversation).await;
    }
    // A guest reads what was shown to them, and does nothing else there.
    let page = db.read(s.giulia, s.shown, 0).await.unwrap();
    assert_eq!(page.draft.unwrap().text, "Quarantotto");
    for (who, conversation, message) in [
        (s.giulia, s.shown, s.visible),
        (s.paolo, s.shown, s.visible),
        (s.sara, s.private, s.hidden),
        (s.anna, s.private, s.hidden),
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

    // Only who may write shows a conversation to a guest, never somebody else's private one.
    for (who, conversation, guest) in [
        (s.sara, s.private, s.giulia),
        (s.anna, s.private, s.giulia),
        (s.luca, s.hers, s.giulia),
        (s.giulia, s.shown, s.marco),
        (s.paolo, s.shown, s.marco),
    ] {
        refused(db.open_to(who, conversation, guest).await);
    }
    // Nor does anybody else take it back.
    for who in [s.marco, s.giulia, s.paolo] {
        // Refused by the function, or nothing to delete for the database.
        let _ = db.close_to(who, s.shown, s.giulia).await;
    }
    lists().await;

    // Nothing got in, and what is allowed still works.
    for conversation in [s.private, s.shown] {
        let page = db.read(s.luca, conversation, 0).await.unwrap();
        assert_eq!(page.events.len(), 2);
        assert_eq!(page.draft.unwrap().text, "Quarantotto");
    }
    db.say(s.sara, s.team, MessageId::new(), "Ci sono")
        .await
        .unwrap();
    // His own private one he may show; taken back, it is shut again.
    db.open_to(s.luca, s.private, s.giulia).await.unwrap();
    db.read(s.giulia, s.private, 0).await.unwrap();
    db.close_to(s.luca, s.private, s.giulia).await.unwrap();
    shut(db, s.giulia, s.private).await;

    // A job says where it comes from only to who reads that conversation too.
    let job = ConversationId::new();
    let with = StartWith {
        origin: Some(s.private),
        ..StartWith::default()
    };
    db.start_with(s.luca, job, s.north, "Dal mio", Reach::Space, with)
        .await
        .unwrap();
    for (who, expected) in [(s.luca, Some(s.private)), (s.sara, None), (s.anna, None)] {
        let summary = db.summary(who, job).await.unwrap().unwrap();
        assert_eq!(summary.origin, expected);
    }

    // A guest who leaves and comes back finds nothing shown to them any more.
    db.remove(s.north, s.giulia).await.unwrap();
    db.join(s.north, s.giulia, Role::Guest).await.unwrap();
    assert_eq!(listed(db, s.giulia).await, []);
    shut(db, s.giulia, s.shown).await;

    // Who leaves sees nothing from that moment, what they wrote included.
    db.remove(s.north, s.sara).await.unwrap();
    assert_eq!(listed(db, s.sara).await, [s.other]);
    for conversation in [s.hers, s.team, s.shown, s.private] {
        shut(db, s.sara, conversation).await;
    }
    // Nor does the same request as before say that it is still there.
    refused(
        db.start(
            s.sara,
            s.hers,
            s.north,
            "Il catalogo di primavera",
            Reach::Private,
        )
        .await,
    );
    for who in [s.luca, s.anna] {
        shut(db, who, s.hers).await;
    }
}

/// Invitations of a team are seen, made and taken back by whoever runs it, with either wall alone.
async fn only_who_runs_the_team_invites(db: &Database, s: &Story) {
    let (id, _) = db
        .invite(s.anna, s.north, "nuova@example.com", Role::Member)
        .await
        .unwrap();
    for who in [s.sara, s.giulia, s.marco, s.paolo] {
        // Refused by the function, or nothing seen for the database.
        match db.invites(who, s.north).await {
            Ok(seen) => assert_eq!(seen, []),
            refusal => refused(refusal),
        }
        refused(db.take_back(who, id).await);
        refused(
            db.invite(who, s.north, "altra@example.com", Role::Admin)
                .await,
        );
        // Nor does asking again for the same address take the other's place.
        refused(
            db.invite(who, s.north, "nuova@example.com", Role::Guest)
                .await,
        );
    }
    let waiting = db.invites(s.luca, s.north).await.unwrap();
    assert_eq!(waiting.len(), 1);
    assert_eq!((waiting[0].id, waiting[0].role), (id, Role::Member));
    db.take_back(s.luca, id).await.unwrap();
    assert_eq!(db.invites(s.anna, s.north).await.unwrap(), []);
}

#[tokio::test]
async fn the_database_holds_alone() {
    let t = Fresh::new().await;
    let s = story(&t.db).await;
    FIRST_IS_DOWN.set(true);
    only_who_runs_the_team_invites(&t.db, &s).await;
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
    only_who_runs_the_team_invites(&open, &s).await;
    nobody_crosses(&open, &s).await;
    open.app.close().await;
    t.end().await;
}
