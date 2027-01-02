use crate::Fresh;
use sqlx::ConnectOptions;
use vera_database::{Error, FilePart};
use vera_protocol::{ConversationId, FileId, Reach, Refusal};

/// A person keeps so many files, however small: the next is refused, and the others are still theirs to send.
#[tokio::test]
async fn the_ten_thousand_and_first_file_has_no_room() {
    let t = Fresh::new().await;
    let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
    let space = t.db.make_team(luca, "Studio Nord").await.unwrap();
    let conversation = ConversationId::new();
    t.db.start(luca, conversation, space, "Catalogo", Reach::Private)
        .await
        .unwrap();
    sqlx::query(
        "insert into file (conversation_id, id, name, bytes, by, agent)
         select $1, gen_random_uuid(), 'nota.txt', 1, $2, false from generate_series(1, 9999)",
    )
    .bind(conversation.0)
    .bind(luca.0)
    .execute(&mut t.place.connect().await.unwrap())
    .await
    .unwrap();

    let send = |file| FilePart {
        file,
        name: "nota.txt",
        total: 1,
        from: 0,
        bytes: b"x",
    };
    let last = FileId::new();
    t.db.upload(luca, conversation, send(last)).await.unwrap();
    let refused = t.db.upload(luca, conversation, send(FileId::new())).await;
    assert!(
        matches!(refused, Err(Error::No(Refusal::NoRoom))),
        "{refused:?}"
    );
    // The one that fitted is still taken as it is.
    let again = t.db.upload(luca, conversation, send(last)).await.unwrap();
    assert_eq!(again.held, 1);
    t.end().await;
}
