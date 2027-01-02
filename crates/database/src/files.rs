//! The files of conversations: taken in parts, read by who reads the conversation, and held by one event of it.

use crate::{Database, Error, Result, Runner, conversations::standing, words::Word};
use sqlx::PgConnection;
use vera_domain::{access::Action, files};
use vera_protocol::{
    AccountId, ConversationId, FILE_PART, FileId, FileRef, LARGEST_FILE, MOST_FILES, Media,
    Refusal, Uploaded,
};

/// What an account may keep in files, in bytes.
/// And so many of them, however small.
const MOST_FILES_HELD: i64 = 10_000;

pub const MOST_FILES_KEPT: u64 = 2 * 1024 * 1024 * 1024;

/// One part of a file on its way in.
#[derive(Debug, Clone, Copy)]
pub struct Part<'a> {
    pub file: FileId,
    pub name: &'a str,
    /// How many bytes the whole file is.
    pub total: u64,
    /// How many of them come before these.
    pub from: u64,
    pub bytes: &'a [u8],
}

#[derive(sqlx::FromRow)]
struct Row {
    name: String,
    bytes: i64,
    media: Option<String>,
    mine: bool,
    agent: bool,
}

fn made(id: FileId, name: String, bytes: i64, media: &str) -> Result<FileRef> {
    Ok(FileRef {
        id,
        name,
        bytes: bytes.unsigned_abs(),
        media: Media::read(media)?,
    })
}

impl Database {
    /// Takes a part of a file of the person, for a message of theirs to come.
    pub async fn upload(
        &self,
        me: AccountId,
        conversation: ConversationId,
        part: Part<'_>,
    ) -> Result<Uploaded> {
        let mut tx = self.seen_by(me).await?;
        if !standing(&mut tx, conversation).await?.may(Action::Write) {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let uploaded = take_part(&mut tx, conversation, part, false).await?;
        tx.commit().await?;
        Ok(uploaded)
    }

    /// The same for a file an agent made, from the computer that has the conversation.
    pub async fn runner_upload(
        &self,
        runner: Runner,
        conversation: ConversationId,
        lease: i64,
        part: Part<'_>,
    ) -> Result<Uploaded> {
        let Some((mut tx, _)) = self.of_runner(runner, conversation, lease).await? else {
            return Err(Error::No(Refusal::Unknown));
        };
        let uploaded = take_part(&mut tx, conversation, part, true).await?;
        tx.commit().await?;
        Ok(uploaded)
    }

    /// A whole file of a conversation the person reads. `Unknown` for any other.
    pub async fn file(
        &self,
        me: AccountId,
        conversation: ConversationId,
        file: FileId,
    ) -> Result<(FileRef, Vec<u8>)> {
        let mut tx = self.seen_by(me).await?;
        standing(&mut tx, conversation).await?;
        whole(&mut tx, conversation, file).await
    }

    /// Whether the person has sent a picture in the conversation.
    pub async fn has_picture(&self, me: AccountId, conversation: ConversationId) -> Result<bool> {
        let mut tx = self.seen_by(me).await?;
        let held = sqlx::query_scalar(
            "select exists (select from file where conversation_id = $1 and shown and not agent
                 and media not in ('pdf', 'other'))",
        )
        .bind(conversation.0)
        .fetch_one(&mut *tx)
        .await?;
        Ok(held)
    }

    /// A file of a conversation this computer has, for the agent that works in it.
    pub async fn runner_file(
        &self,
        runner: Runner,
        conversation: ConversationId,
        file: FileId,
    ) -> Result<(FileRef, Vec<u8>)> {
        let mut tx = self.seen_by(runner.account).await?;
        let has: bool = sqlx::query_scalar(
            "select exists (select from conversation where id = $1 and computer_id = $2 and author_id = me())",
        )
        .bind(conversation.0)
        .bind(runner.computer.0)
        .fetch_one(&mut *tx)
        .await?;
        if !has {
            return Err(Error::No(Refusal::Unknown));
        }
        whole(&mut tx, conversation, file).await
    }
}

async fn take_part(
    tx: &mut PgConnection,
    conversation: ConversationId,
    part: Part<'_>,
    agent: bool,
) -> Result<Uploaded> {
    if part.total > LARGEST_FILE {
        return Err(Error::No(Refusal::TooLong));
    }
    let length = part.bytes.len() as u64;
    if part.bytes.len() > FILE_PART || part.from.saturating_add(length) > part.total {
        return Err(Error::No(Refusal::NotAllowed));
    }
    let found: Option<Row> = sqlx::query_as(
        "select name, bytes, media, by = me() as mine, agent from file
         where conversation_id = $1 and id = $2 for update",
    )
    .bind(conversation.0)
    .bind(part.file.0)
    .fetch_optional(&mut *tx)
    .await?;
    let name = match found {
        Some(found) => {
            if !found.mine || found.agent != agent {
                return Err(Error::No(Refusal::Unknown));
            }
            if found.bytes.unsigned_abs() != part.total {
                return Err(Error::No(Refusal::NotAllowed));
            }
            if let Some(media) = &found.media {
                let file = made(part.file, found.name, found.bytes, media)?;
                return Ok(Uploaded {
                    held: part.total,
                    file: Some(file),
                });
            }
            found.name
        }
        // Only asked how far it is: nothing is made until something of it arrives.
        None if length == 0 && part.total > 0 => {
            return Ok(Uploaded {
                held: 0,
                file: None,
            });
        }
        None => {
            // One new file at a time for a person, or several would each find room under the same limit.
            sqlx::query("select pg_advisory_xact_lock(hashtextextended(me()::text, 1289))")
                .execute(&mut *tx)
                .await?;
            // What was sent long ago for a message that never came.
            sqlx::query(
                "delete from file where by = me() and not shown and made_at < now() - interval '7 days'",
            )
            .execute(&mut *tx)
            .await?;
            let kept: i64 = sqlx::query_scalar("select files_kept()")
                .fetch_one(&mut *tx)
                .await?;
            let many: i64 = sqlx::query_scalar("select count(*) from file where by = me()")
                .fetch_one(&mut *tx)
                .await?;
            if kept.unsigned_abs().saturating_add(part.total) > MOST_FILES_KEPT
                || many >= MOST_FILES_HELD
            {
                return Err(Error::No(Refusal::NoRoom));
            }
            let name = files::name(part.name, Media::Other);
            sqlx::query(
                "insert into file (conversation_id, id, name, bytes, by, agent)
                 values ($1, $2, $3, $4, me(), $5)",
            )
            .bind(conversation.0)
            .bind(part.file.0)
            .bind(&name)
            .bind(part.total.cast_signed())
            .bind(agent)
            .execute(&mut *tx)
            .await?;
            name
        }
    };
    let mut held: i64 = sqlx::query_scalar(
        "select coalesce(sum(octet_length(bytes)), 0)::bigint from file_part
         where conversation_id = $1 and file_id = $2",
    )
    .bind(conversation.0)
    .bind(part.file.0)
    .fetch_one(&mut *tx)
    .await?;
    // A part that is there already, or one that would leave a hole: the sender goes on from what is held.
    if part.from == held.unsigned_abs() && length > 0 {
        sqlx::query(
            "insert into file_part (conversation_id, file_id, from_byte, bytes) values ($1, $2, $3, $4)",
        )
        .bind(conversation.0)
        .bind(part.file.0)
        .bind(held)
        .bind(part.bytes)
        .execute(&mut *tx)
        .await?;
        held += length.cast_signed();
    }
    let held = held.unsigned_abs();
    if held < part.total {
        return Ok(Uploaded { held, file: None });
    }
    let media = files::media(&content(tx, conversation, part.file).await?);
    let name = files::name(&name, media);
    sqlx::query("update file set name = $3, media = $4 where conversation_id = $1 and id = $2")
        .bind(conversation.0)
        .bind(part.file.0)
        .bind(&name)
        .bind(media.word())
        .execute(&mut *tx)
        .await?;
    let file = FileRef {
        id: part.file,
        name,
        bytes: part.total,
        media,
    };
    Ok(Uploaded {
        held,
        file: Some(file),
    })
}

async fn content(
    tx: &mut PgConnection,
    conversation: ConversationId,
    file: FileId,
) -> Result<Vec<u8>> {
    let all = sqlx::query_scalar(
        "select coalesce(string_agg(bytes, ''::bytea order by from_byte), ''::bytea) from file_part
         where conversation_id = $1 and file_id = $2",
    )
    .bind(conversation.0)
    .bind(file.0)
    .fetch_one(tx)
    .await?;
    Ok(all)
}

async fn whole(
    tx: &mut PgConnection,
    conversation: ConversationId,
    file: FileId,
) -> Result<(FileRef, Vec<u8>)> {
    let found: Option<(String, i64, String)> = sqlx::query_as(
        "select name, bytes, media from file
         where conversation_id = $1 and id = $2 and media is not null",
    )
    .bind(conversation.0)
    .bind(file.0)
    .fetch_optional(&mut *tx)
    .await?;
    let (name, bytes, media) = found.ok_or(Error::No(Refusal::Unknown))?;
    let content = content(tx, conversation, file).await?;
    Ok((made(file, name, bytes, &media)?, content))
}

/// Gives the files to the event being added, each whole, of the person of the transaction and held by no other, and
/// says of them what the server knows.
pub(crate) async fn hold_files(
    tx: &mut PgConnection,
    conversation: ConversationId,
    ids: impl ExactSizeIterator<Item = FileId>,
    agent: bool,
) -> Result<Vec<FileRef>> {
    if ids.len() > MOST_FILES {
        return Err(Error::No(Refusal::TooLong));
    }
    let mut held = Vec::with_capacity(ids.len());
    for id in ids {
        let found: Option<(String, i64, String)> = sqlx::query_as(
            "update file set shown = true
             where conversation_id = $1 and id = $2 and by = me() and agent = $3 and not shown
                 and media is not null
             returning name, bytes, media",
        )
        .bind(conversation.0)
        .bind(id.0)
        .bind(agent)
        .fetch_optional(&mut *tx)
        .await?;
        let (name, bytes, media) = found.ok_or(Error::No(Refusal::Unknown))?;
        held.push(made(id, name, bytes, &media)?);
    }
    Ok(held)
}
