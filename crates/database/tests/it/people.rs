use crate::{Fresh, alone_with_roles};
use sqlx::ConnectOptions;
use vera_database::{Error, migrate};
use vera_protocol::{Refusal, Role, Space, SpaceId, SpaceKind};

#[tokio::test]
async fn an_account_sees_its_spaces_and_no_other() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let north = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let names = |spaces: Vec<Space>| {
        spaces
            .into_iter()
            .map(|s| (s.kind, s.name, s.role))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        names(t.db.spaces(sara).await.unwrap()),
        [(SpaceKind::Personal, "Sara".into(), Role::Owner)]
    );
    t.db.join(north, sara, Role::Member).await.unwrap();
    // A second invitation does not change what she already is.
    t.db.join(north, sara, Role::Admin).await.unwrap();
    assert_eq!(
        names(t.db.spaces(sara).await.unwrap()),
        [
            (SpaceKind::Personal, "Sara".into(), Role::Owner),
            (SpaceKind::Team, "Studio Nord".into(), Role::Member)
        ]
    );
    t.end().await;
}

#[tokio::test]
async fn nobody_enters_a_personal_space() {
    let t = Fresh::new().await;
    let (_, own) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    for role in [Role::Owner, Role::Admin, Role::Member, Role::Guest] {
        let refused = t.db.join(own, sara, role).await;
        assert!(matches!(refused, Err(Error::Conflict(_))), "{role:?}");
    }
    t.end().await;
}

#[tokio::test]
async fn nobody_enters_a_space_that_is_not_there() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let joined = t.db.join(SpaceId::new(), luca, Role::Member).await;
    assert!(matches!(joined, Err(Error::No(Refusal::Unknown))));
    t.end().await;
}

#[tokio::test]
async fn one_address_has_one_account() {
    let t = Fresh::new().await;
    t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let again = t.db.open_account("Other", "LUCA@example.com").await;
    assert!(matches!(again, Err(Error::Conflict(_))));
    t.end().await;
}

/// The second wall alone: queries with no condition, as if whoever wrote them had forgotten it.
#[tokio::test]
async fn the_database_hides_what_a_query_forgets() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    t.db.make_team(luca, "Studio Nord").await.unwrap();
    let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
    let mut tx = t.db.seen_by(sara).await.unwrap();
    for table in ["space", "membership"] {
        let query = sqlx::AssertSqlSafe(format!("select count(*) from {table}"));
        let seen: i64 = sqlx::query_scalar(query).fetch_one(&mut *tx).await.unwrap();
        assert_eq!(seen, 1, "{table}");
    }
    // Names and addresses are not for this role at all.
    let people = sqlx::query("select * from account").execute(&mut *tx).await;
    assert!(matches!(people.map_err(Error::from), Err(Error::Refused)));
    drop(tx);
    // Without an account there is nothing to see.
    let nobody = t.place.clone().username("vera_app").password("app");
    let mut db = nobody.connect().await.unwrap();
    let seen: i64 = sqlx::query_scalar("select count(*) from space")
        .fetch_one(&mut db)
        .await
        .unwrap();
    assert_eq!(seen, 0);
    t.end().await;
}

#[tokio::test]
async fn migrating_twice_changes_nothing() {
    let t = Fresh::new().await;
    let alone = alone_with_roles().await;
    migrate(&t.place, &t.passwords).await.unwrap();
    drop(alone);
    t.db.ping().await.unwrap();
    t.end().await;
}
