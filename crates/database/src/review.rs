//! What a job changed, and the differences somebody looks at. Only the author of the conversation sees either.

use crate::{
    Database, Error, Result, Runner,
    conversations::{json, parsed},
};
use sqlx::PgConnection;
use vera_protocol::{AccountId, ConversationId, FileDiff, Refusal, Review};

/// The longest path asked for, in bytes.
const LONGEST_PATH: usize = 4096;

/// What came of asking for the difference of a file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Look {
    /// Somebody asked a moment ago, and it is here.
    Here(Option<Box<FileDiff>>),
    /// The computer is asked: it comes with a note.
    Asked,
    /// The computer is off: nothing of it can be had now.
    Off,
}

/// Puts the list of a computer in the place of the one before. The differences of that one are no longer true.
pub(crate) async fn keep(
    tx: &mut PgConnection,
    conversation: ConversationId,
    review: &Review,
) -> Result<()> {
    sqlx::query(
        "insert into review (conversation_id, what) values ($1, $2)
         on conflict (conversation_id) do update set what = excluded.what, at = now()",
    )
    .bind(conversation.0)
    .bind(json(review)?)
    .execute(&mut *tx)
    .await?;
    sqlx::query("delete from look where conversation_id = $1 and file is not null")
        .bind(conversation.0)
        .execute(tx)
        .await?;
    Ok(())
}

/// Refused as unknown to whoever is not the author.
async fn author(tx: &mut PgConnection, conversation: ConversationId) -> Result<()> {
    let mine: bool = sqlx::query_scalar("select works_for_me($1)")
        .bind(conversation.0)
        .fetch_one(tx)
        .await?;
    match mine {
        true => Ok(()),
        false => Err(Error::No(Refusal::Unknown)),
    }
}

impl Database {
    /// The list of what the job of a conversation changed, and when its computer said it, in milliseconds since 1970.
    pub async fn review(
        &self,
        me: AccountId,
        conversation: ConversationId,
    ) -> Result<Option<(Review, i64)>> {
        let mut tx = self.seen_by(me).await?;
        author(&mut tx, conversation).await?;
        let found: Option<(String, i64)> = sqlx::query_as(
            "select what, (extract(epoch from at) * 1000)::bigint from review where conversation_id = $1",
        )
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        found.map(|(what, at)| Ok((parsed(&what)?, at))).transpose()
    }

    /// Asks the computer of a conversation for the difference of one file, unless it is here or it cannot answer.
    pub async fn ask_diff(
        &self,
        me: AccountId,
        conversation: ConversationId,
        path: &str,
        whole: bool,
        unsaved: bool,
    ) -> Result<Look> {
        if path.len() > LONGEST_PATH || path.contains('\0') {
            return Err(Error::No(Refusal::TooLong));
        }
        let mut tx = self.seen_by(me).await?;
        author(&mut tx, conversation).await?;
        if let Some(file) = held(&mut tx, conversation, path, whole, unsaved).await? {
            return Ok(Look::Here(file));
        }
        let on: Option<bool> = sqlx::query_scalar("select there from computer_of($1)")
            .bind(conversation.0)
            .fetch_optional(&mut *tx)
            .await?;
        if on != Some(true) {
            return Ok(Look::Off);
        }
        // Asked again when it was not answered: the computer may have lost its line.
        sqlx::query("delete from look where conversation_id = $1 and path = $2 and whole = $3 and unsaved = $4")
            .bind(conversation.0)
            .bind(path)
            .bind(whole)
            .bind(unsaved)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "insert into look (conversation_id, path, whole, unsaved) values ($1, $2, $3, $4)",
        )
        .bind(conversation.0)
        .bind(path)
        .bind(whole)
        .bind(unsaved)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Look::Asked)
    }

    /// The difference asked for, once the computer gave it. Nothing while it has not.
    pub async fn diff_shown(
        &self,
        me: AccountId,
        conversation: ConversationId,
        path: &str,
        whole: bool,
        unsaved: bool,
    ) -> Result<Option<Option<Box<FileDiff>>>> {
        let mut tx = self.seen_by(me).await?;
        author(&mut tx, conversation).await?;
        held(&mut tx, conversation, path, whole, unsaved).await
    }

    /// What the computer is asked to show and has not, with the lease each is asked under.
    pub async fn diffs_wanted(
        &self,
        runner: Runner,
        conversation: ConversationId,
    ) -> Result<Vec<(i64, String, bool, bool)>> {
        let mut tx = self.seen_by(runner.account).await?;
        let wanted = sqlx::query_as(
            "select c.lease, l.path, l.whole, l.unsaved from look l join conversation c on c.id = l.conversation_id
             where c.id = $1 and c.computer_id = $2 and c.author_id = me() and l.file is null
             order by l.asked_at limit 100",
        )
        .bind(conversation.0)
        .bind(runner.computer.0)
        .fetch_all(&mut *tx)
        .await?;
        Ok(wanted)
    }

    /// The computer's answer. One that was not asked for, or under another lease, is dropped.
    pub async fn show_diff(
        &self,
        runner: Runner,
        conversation: ConversationId,
        lease: i64,
        (path, whole, unsaved): (&str, bool, bool),
        file: Option<&FileDiff>,
    ) -> Result<()> {
        let mut tx = self.seen_by(runner.account).await?;
        let file = json(&file)?;
        if file.len() > 8 * 1024 * 1024 || file.contains("\\u0000") {
            return Ok(());
        }
        sqlx::query(
            "update look set file = $5
             where conversation_id = $1 and path = $3 and whole = $4 and unsaved = $7 and file is null and exists (
                 select from conversation c where c.id = $1 and c.computer_id = $2 and c.lease = $6
                     and c.author_id = me()
             )",
        )
        .bind(conversation.0)
        .bind(runner.computer.0)
        .bind(path)
        .bind(whole)
        .bind(file)
        .bind(lease)
        .bind(unsaved)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Forgets the differences held past their time.
    pub async fn forget_looks(&self) -> Result<()> {
        sqlx::query("select forget_looks()")
            .execute(&self.gate)
            .await?;
        Ok(())
    }
}

/// A difference that is here, of a computer or of nothing to give.
async fn held(
    tx: &mut PgConnection,
    conversation: ConversationId,
    path: &str,
    whole: bool,
    unsaved: bool,
) -> Result<Option<Option<Box<FileDiff>>>> {
    let found: Option<String> = sqlx::query_scalar(
        "select file from look where conversation_id = $1 and path = $2 and whole = $3 and unsaved = $4 and file is not null",
    )
    .bind(conversation.0)
    .bind(path)
    .bind(whole)
    .bind(unsaved)
    .fetch_optional(tx)
    .await?;
    found.map(|file| parsed(&file)).transpose()
}
