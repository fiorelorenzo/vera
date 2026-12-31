//! Conversations and their events, as a person starts, reads and writes them.

use crate::{Database, Error, Result, may, words::Word};
use sqlx::{PgConnection, types::Uuid};
use vera_domain::access::{Action, Who};
use vera_protocol::{
    AccountId, AgentId, Author, ConversationId, Ending, Event, LONGEST_MESSAGE, LONGEST_TITLE,
    MessageId, Piece, Reach, Refusal, Role, SpaceId, Summary, What,
};

/// One page of a conversation holds this many events at most, and stops after this much text.
const PAGE_EVENTS: i64 = 200;
const PAGE_BYTES: i64 = 512 * 1024;

/// What comes after an event of a conversation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Page {
    pub events: Vec<Event>,
    /// The text so far of the answer being written, with the last events only.
    pub draft: Option<Piece>,
    pub more: bool,
}

/// A conversation as the account of a transaction stands to it.
pub(crate) struct Standing {
    who: Who,
    reach: Reach,
    last: i64,
    writing: Option<Uuid>,
}

impl Standing {
    pub(crate) fn may(&self, action: Action) -> bool {
        may(self.who, self.reach, action)
    }
}

#[derive(sqlx::FromRow)]
struct StandingRow {
    role: Option<String>,
    author: bool,
    opened: bool,
    reach: String,
    last: i64,
    writing: Option<Uuid>,
}

/// Fails with `Unknown` for what is not there and for what the person may not see, which are not told apart.
pub(crate) async fn standing(
    tx: &mut PgConnection,
    conversation: ConversationId,
) -> Result<Standing> {
    let found: Option<StandingRow> = sqlx::query_as(
        "select my_role(space_id) as role, coalesce(author_id = me(), false) as author, opened_to_me(id) as opened,
             reach, last, writing
         from conversation where id = $1",
    )
    .bind(conversation.0)
    .fetch_optional(tx)
    .await?;
    let found = found.ok_or(Error::No(Refusal::Unknown))?;
    let standing = Standing {
        who: Who {
            role: found.role.as_deref().map(Role::read).transpose()?,
            author: found.author,
            opened: found.opened,
        },
        reach: Reach::read(&found.reach)?,
        last: found.last,
        writing: found.writing,
    };
    if !standing.may(Action::Read) {
        return Err(Error::No(Refusal::Unknown));
    }
    Ok(standing)
}

/// Takes the conversation for one writer at a time until the transaction ends, so that numbers have no gap and nothing
/// is added twice. Others wait. Gives the answer being written, as it is once the conversation is taken.
pub(crate) async fn hold(
    tx: &mut PgConnection,
    conversation: ConversationId,
) -> Result<Option<MessageId>> {
    // Taking a row is an update to the database: its rules give none to somebody who may not write.
    let held: Option<Option<Uuid>> =
        sqlx::query_scalar("select writing from conversation where id = $1 for update")
            .bind(conversation.0)
            .fetch_optional(tx)
            .await?;
    Ok(held.ok_or(Error::Refused)?.map(MessageId))
}

/// Adds the next event of a conversation that is held.
pub(crate) async fn append(
    tx: &mut PgConnection,
    conversation: ConversationId,
    what: &What,
) -> Result<i64> {
    // No row when the person was removed since the conversation was held: the rules of the database see it at once.
    let n: Option<i64> = sqlx::query_scalar(
        "update conversation set last = last + 1, at = clock_timestamp() where id = $1 returning last",
    )
    .bind(conversation.0)
    .fetch_optional(&mut *tx)
    .await?;
    let n = n.ok_or(Error::Refused)?;
    let (word, message, author, text, how) = match what {
        What::Said {
            message,
            author,
            text,
        } => ("said", message, Some(author), Some(text), None),
        What::Began { message, author } => ("began", message, Some(author), None, None),
        What::Ended { message, text, how } => {
            ("ended", message, None, Some(text), Some(how.word()))
        }
        // Only an app that is too old reads this. There is nothing to keep.
        What::Unknown => return Err(Error::No(Refusal::NotAllowed)),
    };
    let (kind, by) = match author {
        Some(Author::Person(account)) => (Some("person"), Some(account.0)),
        Some(Author::Agent(agent)) => (Some("agent"), Some(agent.0)),
        None => (None, None),
    };
    sqlx::query(
        "insert into event (conversation_id, n, what, message_id, author_kind, author_id, text, how)
         values ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(conversation.0)
    .bind(n)
    .bind(word)
    .bind(message.0)
    .bind(kind)
    .bind(by)
    .bind(text)
    .bind(how)
    .execute(tx)
    .await?;
    Ok(n)
}

/// Where a message entered its conversation.
pub(crate) struct First {
    pub n: i64,
    pub author: Author,
}

pub(crate) async fn first_of(
    tx: &mut PgConnection,
    conversation: ConversationId,
    message: MessageId,
) -> Result<Option<First>> {
    let found: Option<(i64, String, Uuid)> = sqlx::query_as(
        "select n, author_kind, author_id from event
         where conversation_id = $1 and message_id = $2 and what <> 'ended'",
    )
    .bind(conversation.0)
    .bind(message.0)
    .fetch_optional(tx)
    .await?;
    Ok(found.map(|(n, kind, by)| First {
        n,
        author: author(&kind, by),
    }))
}

fn author(kind: &str, id: Uuid) -> Author {
    match kind {
        "person" => Author::Person(AccountId(id)),
        _ => Author::Agent(AgentId(id)),
    }
}

/// The text so far of the answer being written.
pub(crate) async fn draft(tx: &mut PgConnection, conversation: ConversationId) -> Result<String> {
    let text = sqlx::query_scalar(
        "select coalesce(string_agg(text, '' order by from_byte), '') from draft where conversation_id = $1",
    )
    .bind(conversation.0)
    .fetch_one(tx)
    .await?;
    Ok(text)
}

/// The database cannot keep a zero byte, and no person writes one.
pub(crate) fn fits(text: &str) -> Result<()> {
    if text.len() > LONGEST_MESSAGE {
        Err(Error::No(Refusal::TooLong))
    } else if text.contains('\0') {
        Err(Error::No(Refusal::NotAllowed))
    } else {
        Ok(())
    }
}

/// Whether the person has started this conversation in this space and still sees it. An id that is somebody else's,
/// or that is theirs somewhere else, is refused; one that they cannot see looks free.
async fn started(
    tx: &mut PgConnection,
    conversation: ConversationId,
    space: SpaceId,
) -> Result<bool> {
    let found: Option<(String, bool, bool, String)> = sqlx::query_as(
        "select m.role, coalesce(c.author_id = me(), false), c.space_id = $2, c.reach
         from conversation c join membership m on m.space_id = c.space_id and m.account_id = me()
         where c.id = $1",
    )
    .bind(conversation.0)
    .bind(space.0)
    .fetch_optional(tx)
    .await?;
    let Some((role, author, here, reach)) = found else {
        return Ok(false);
    };
    let who = Who {
        role: Some(Role::read(&role)?),
        author,
        opened: false,
    };
    if !may(who, Reach::read(&reach)?, Action::Read) {
        return Ok(false);
    }
    if author && here {
        Ok(true)
    } else {
        Err(Error::No(Refusal::Unknown))
    }
}

#[derive(sqlx::FromRow)]
struct EventRow {
    n: i64,
    at_ms: i64,
    what: String,
    message_id: Uuid,
    author_kind: Option<String>,
    author_id: Option<Uuid>,
    text: Option<String>,
    how: Option<String>,
}

impl EventRow {
    fn event(self) -> Result<Event> {
        let message = MessageId(self.message_id);
        let by = self.author_kind.zip(self.author_id);
        let by = by.map(|(kind, id)| author(&kind, id));
        // The table's own check says which columns each kind has.
        let what = match (self.what.as_str(), by, self.text, self.how) {
            ("said", Some(author), Some(text), _) => What::Said {
                message,
                author,
                text,
            },
            ("began", Some(author), ..) => What::Began { message, author },
            ("ended", _, Some(text), Some(how)) => What::Ended {
                message,
                text,
                how: Ending::read(&how)?,
            },
            _ => {
                let unknown = format!("event {} is of no known kind", self.n);
                return Err(Error::Database(sqlx::Error::Decode(unknown.into())));
            }
        };
        Ok(Event {
            n: self.n,
            at: self.at_ms,
            what,
        })
    }
}

#[derive(sqlx::FromRow)]
struct SummaryRow {
    id: Uuid,
    space_id: Uuid,
    title: String,
    reach: String,
    last: i64,
    at_ms: i64,
    author: bool,
    opened: bool,
    role: String,
}

impl SummaryRow {
    /// The summary, when the person may see it.
    fn summary(self) -> Result<Option<Summary>> {
        let reach = Reach::read(&self.reach)?;
        let who = Who {
            role: Some(Role::read(&self.role)?),
            author: self.author,
            opened: self.opened,
        };
        if !may(who, reach, Action::Read) {
            return Ok(None);
        }
        Ok(Some(Summary {
            id: ConversationId(self.id),
            space: SpaceId(self.space_id),
            title: self.title,
            reach,
            last: self.last,
            at: self.at_ms,
        }))
    }
}

macro_rules! summaries {
    ($rest:literal) => {
        concat!(
            "select c.id, c.space_id, c.title, c.reach, c.last, (extract(epoch from c.at) * 1000)::bigint as at_ms,
                 coalesce(c.author_id = me(), false) as author,
                 case when m.role = 'guest' then opened_to_me(c.id) else false end as opened, m.role
             from conversation c join membership m on m.space_id = c.space_id and m.account_id = me() ",
            $rest
        )
    };
}

impl Database {
    /// Sending it again answers the same and changes nothing.
    pub async fn start(
        &self,
        me: AccountId,
        conversation: ConversationId,
        space: SpaceId,
        title: &str,
        reach: Reach,
    ) -> Result<()> {
        if title.chars().count() > LONGEST_TITLE {
            return Err(Error::No(Refusal::TooLong));
        }
        fits(title)?;
        let mut tx = self.seen_by(me).await?;
        // The first answer again, whatever changed since.
        if started(&mut tx, conversation, space).await? {
            return Ok(());
        }
        let role: Option<String> = sqlx::query_scalar("select my_role($1)")
            .bind(space.0)
            .fetch_one(&mut *tx)
            .await?;
        let role = role.as_deref().map(Role::read).transpose()?;
        // Its author may write in it whatever its reach, so this is the question of who may start one here.
        let who = Who {
            role,
            author: true,
            opened: false,
        };
        if !may(who, reach, Action::Write) {
            let why = match role {
                Some(_) => Refusal::NotAllowed,
                None => Refusal::Unknown,
            };
            return Err(Error::No(why));
        }
        let added = sqlx::query(
            "insert into conversation (id, space_id, author_id, title, reach) values ($1, $2, me(), $3, $4)
             on conflict (id) do nothing",
        )
        .bind(conversation.0)
        .bind(space.0)
        .bind(title)
        .bind(reach.word())
        .execute(&mut *tx)
        .await?;
        // Somebody took the id in between: the same request from another connection, or somebody else.
        if added.rows_affected() == 0 && !started(&mut tx, conversation, space).await? {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }

    /// Adds a message of the person and gives its number. The same message again gives the same number.
    pub async fn say(
        &self,
        me: AccountId,
        conversation: ConversationId,
        message: MessageId,
        text: &str,
    ) -> Result<i64> {
        fits(text)?;
        let mut tx = self.seen_by(me).await?;
        let writes = standing(&mut tx, conversation).await?.may(Action::Write);
        if writes {
            hold(&mut tx, conversation).await?;
        }
        // The first answer again, whatever changed since.
        if let Some(first) = first_of(&mut tx, conversation, message).await? {
            return if first.author == Author::Person(me) {
                Ok(first.n)
            } else {
                Err(Error::No(Refusal::Unknown))
            };
        }
        if !writes {
            return Err(Error::No(Refusal::NotAllowed));
        }
        let said = What::Said {
            message,
            author: Author::Person(me),
            text: text.into(),
        };
        let n = append(&mut tx, conversation, &said).await?;
        tx.commit().await?;
        Ok(n)
    }

    /// What comes after event `after`, one page of it.
    pub async fn read(
        &self,
        me: AccountId,
        conversation: ConversationId,
        after: i64,
    ) -> Result<Page> {
        // One moment for the events and the text so far, or an answer could fall between the two.
        let mut tx = self
            .seen_in("begin isolation level repeatable read read only", me)
            .await?;
        let talk = standing(&mut tx, conversation).await?;
        let rows: Vec<EventRow> = sqlx::query_as(
            "select n, at_ms, what, message_id, author_kind, author_id, text, how from (
                 select *, sum(octet_length(coalesce(text, ''))) over (order by n)
                     - octet_length(coalesce(text, '')) as before
                 from (
                     select n, (extract(epoch from at) * 1000)::bigint as at_ms, what, message_id, author_kind,
                         author_id, text, how
                     from event where conversation_id = $1 and n > $2 order by n limit $3
                 ) page
             ) sized where before < $4 order by n",
        )
        .bind(conversation.0)
        .bind(after)
        .bind(PAGE_EVENTS)
        .bind(PAGE_BYTES)
        .fetch_all(&mut *tx)
        .await?;
        let more = rows.last().is_some_and(|row| row.n < talk.last);
        // There whenever an answer is being written, also before its first piece.
        let draft = match talk.writing {
            Some(message) if !more => Some(Piece {
                message: MessageId(message),
                from: 0,
                text: draft(&mut tx, conversation).await?,
            }),
            _ => None,
        };
        let events = rows
            .into_iter()
            .map(EventRow::event)
            .collect::<Result<_>>()?;
        Ok(Page {
            events,
            draft,
            more,
        })
    }

    /// Every conversation the person may see, the latest first.
    pub async fn summaries(&self, me: AccountId) -> Result<Vec<Summary>> {
        let mut tx = self.seen_by(me).await?;
        let rows: Vec<SummaryRow> = sqlx::query_as(summaries!("order by c.at desc, c.id"))
            .fetch_all(&mut *tx)
            .await?;
        rows.into_iter()
            .filter_map(|row| row.summary().transpose())
            .collect()
    }

    /// `None` when it is not there or the person may not see it.
    pub async fn summary(
        &self,
        me: AccountId,
        conversation: ConversationId,
    ) -> Result<Option<Summary>> {
        let mut tx = self.seen_by(me).await?;
        let row: Option<SummaryRow> = sqlx::query_as(summaries!("where c.id = $1"))
            .bind(conversation.0)
            .fetch_optional(&mut *tx)
            .await?;
        row.map_or(Ok(None), SummaryRow::summary)
    }
}
