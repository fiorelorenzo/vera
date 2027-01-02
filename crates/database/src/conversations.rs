//! Conversations and their events, as a person starts, reads and writes them.

use crate::{Database, Error, Result, files::hold_files, may, words::Word};
use sqlx::{PgConnection, types::Uuid};
use vera_domain::{
    access::{self, Action, Limit, Who},
    conversation::{chat_id, is_chat_id},
};
use vera_protocol::{
    AccountId, ActionId, Agent, AgentId, Author, ComputerId, ConversationId, Ending, Event, FileId,
    JobFolder, LONGEST_MESSAGE, LONGEST_TITLE, Look, MessageId, Piece, Reach, Refusal, Role,
    SpaceId, Summary, Unseen, What, runner::Order,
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
    /// The agent that works in it.
    pub(crate) agent: Option<AgentId>,
}

impl Standing {
    pub(crate) fn may(&self, action: Action) -> bool {
        may(self.who, self.reach, action)
    }

    /// The person of the transaction started it: its agent works on their computer and they answer for it.
    pub(crate) fn author(&self) -> bool {
        self.who.author
    }

    /// See [`access::answered_on_own_account`].
    pub(crate) fn answered(&self) -> bool {
        access::answered_on_own_account(self.who)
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
    agent_id: Option<Uuid>,
    /// What an agent that acts may do here, when one does.
    limit: Option<String>,
}

/// Fails with `Unknown` for what is not there and for what the person may not see, which are not told apart.
pub(crate) async fn standing(
    tx: &mut PgConnection,
    conversation: ConversationId,
) -> Result<Standing> {
    let found: Option<StandingRow> = sqlx::query_as(
        "select my_role(space_id) as role, coalesce(author_id = me(), false) as author, opened_to_me(id) as opened,
             reach, last, writing, agent_id,
             case when acting() is not null then agent_in(space_id) end as limit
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
            agent: found.limit.as_deref().map(|limit| match limit {
                "all" => Limit::AsPerson,
                "read" => Limit::Read,
                _ => Limit::Nothing,
            }),
        },
        reach: Reach::read(&found.reach)?,
        last: found.last,
        writing: found.writing,
        agent: found.agent_id.map(AgentId),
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
    let mut body = None;
    let mut sent = None;
    let (word, message, author, text, how) = match what {
        What::Said {
            message,
            author,
            text,
            files,
        } => {
            if !files.is_empty() {
                sent = Some(json(files)?);
            }
            ("said", Some(message), Some(author), Some(text), None)
        }
        What::Began { message, author } => ("began", Some(message), Some(author), None, None),
        What::Ended { message, text, how } => {
            ("ended", Some(message), None, Some(text), Some(how.word()))
        }
        // Only an app that is too old reads this. There is nothing to keep.
        What::Unknown => return Err(Error::No(Refusal::NotAllowed)),
        work => {
            body = Some(json(work)?);
            ("work", None, None, None, None)
        }
    };
    let (kind, by) = match author {
        Some(Author::Person(account)) => (Some("person"), Some(account.0)),
        Some(Author::Agent(agent)) => (Some("agent"), Some(agent.0)),
        None => (None, None),
    };
    sqlx::query(
        "insert into event (conversation_id, n, what, message_id, author_kind, author_id, text, how, body, files)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    )
    .bind(conversation.0)
    .bind(n)
    .bind(word)
    .bind(message.map(|message| message.0))
    .bind(kind)
    .bind(by)
    .bind(text)
    .bind(how)
    .bind(body)
    .bind(sent)
    .execute(tx)
    .await?;
    Ok(n)
}

/// As a column keeps a value of the protocol.
pub(crate) fn json(value: &impl serde::Serialize) -> Result<String> {
    serde_json::to_string(value).map_err(|error| Error::Database(sqlx::Error::Encode(error.into())))
}

/// The stored look of an agent, or the one of an agent nobody chose for when it cannot be drawn any more.
pub(crate) fn looked(stored: &str, id: AgentId) -> Look {
    parsed(stored).unwrap_or_else(|_| Look::of(id))
}

pub(crate) fn parsed<T: serde::de::DeserializeOwned>(json: &str) -> Result<T> {
    serde_json::from_str(json).map_err(|error| Error::Database(sqlx::Error::Decode(error.into())))
}

/// Keeps what a person asked for, for the computer of the conversation when `order` is given. False when the same was
/// asked before: then it is not done again.
pub(crate) async fn remember(
    tx: &mut PgConnection,
    conversation: ConversationId,
    id: ActionId,
    order: Option<&Order>,
) -> Result<bool> {
    let words = matches!(order, Some(Order::Say { .. } | Order::Queue { .. }));
    let what = order.map(json).transpose()?;
    let added = sqlx::query(
        "insert into command (conversation_id, id, what, words, by, done)
         values ($1, $2, $3, $4, me(), $3 is null)
         on conflict (conversation_id, id) do nothing",
    )
    .bind(conversation.0)
    .bind(id.0)
    .bind(what)
    .bind(words)
    .execute(tx)
    .await?;
    Ok(added.rows_affected() == 1)
}

/// Gives the conversation to a computer when it has an agent and none has it yet.
pub(crate) async fn place(tx: &mut PgConnection, conversation: ConversationId) -> Result<()> {
    sqlx::query("select place($1)")
        .bind(conversation.0)
        .execute(tx)
        .await?;
    Ok(())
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
        agent: None,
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
    message_id: Option<Uuid>,
    author_kind: Option<String>,
    author_id: Option<Uuid>,
    text: Option<String>,
    how: Option<String>,
    body: Option<String>,
    files: Option<String>,
}

impl EventRow {
    fn event(self) -> Result<Event> {
        if let Some(body) = self.body {
            return Ok(Event {
                n: self.n,
                at: self.at_ms,
                what: parsed(&body)?,
            });
        }
        let Some(message) = self.message_id.map(MessageId) else {
            return Err(unknown(self.n));
        };
        let by = self.author_kind.zip(self.author_id);
        let by = by.map(|(kind, id)| author(&kind, id));
        // The table's own check says which columns each kind has.
        let what = match (self.what.as_str(), by, self.text, self.how) {
            ("said", Some(author), Some(text), _) => What::Said {
                message,
                author,
                text,
                files: self
                    .files
                    .as_deref()
                    .map(parsed)
                    .transpose()?
                    .unwrap_or_default(),
            },
            ("began", Some(author), ..) => What::Began { message, author },
            ("ended", _, Some(text), Some(how)) => What::Ended {
                message,
                text,
                how: Ending::read(&how)?,
            },
            _ => return Err(unknown(self.n)),
        };
        Ok(Event {
            n: self.n,
            at: self.at_ms,
            what,
        })
    }
}

fn unknown(n: i64) -> Error {
    let unknown = format!("event {n} is of no known kind");
    Error::Database(sqlx::Error::Decode(unknown.into()))
}

/// What a conversation is started with, besides its title and who sees it. An agent alone is a job.
#[derive(Debug, Clone, Default)]
pub struct StartWith {
    /// The agent that works in it.
    pub agent: Option<AgentId>,
    /// It is the person's chat with that agent, whose id is [`chat_id`].
    pub chat: bool,
    /// The conversation it is started from. Kept when the person reads that one.
    pub origin: Option<ConversationId>,
    /// The folder a job works in, on a computer of the person's.
    pub folder: Option<JobFolder>,
}

impl From<Option<AgentId>> for StartWith {
    fn from(agent: Option<AgentId>) -> Self {
        Self {
            agent,
            ..Self::default()
        }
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
    agent_id: Option<Uuid>,
    mode: String,
    chat: bool,
    /// How work ended here, when no device of the person has shown it.
    ending: Option<String>,
    ended: i64,
    origin: Option<Uuid>,
    origin_reach: Option<String>,
    origin_author: Option<bool>,
    origin_opened: Option<bool>,
    origin_role: Option<String>,
    folder_computer: Option<Uuid>,
    folder_path: Option<String>,
    resumes_at: Option<i64>,
    paying: bool,
    worker_name: Option<String>,
    worker_look: Option<String>,
    worker_space: Option<Uuid>,
}

/// Whether a person who stands so to a conversation reads it.
fn reads(role: &str, author: bool, opened: bool, reach: Reach) -> Result<bool> {
    let who = Who {
        role: Some(Role::read(role)?),
        author,
        opened,
        agent: None,
    };
    Ok(may(who, reach, Action::Read))
}

impl SummaryRow {
    /// The summary, when the person may see it.
    fn summary(self) -> Result<Option<Summary>> {
        let reach = Reach::read(&self.reach)?;
        if !reads(&self.role, self.author, self.opened, reach)? {
            return Ok(None);
        }
        let origin = match (self.origin, self.origin_reach, self.origin_role) {
            (Some(origin), Some(reach), Some(role)) => reads(
                &role,
                self.origin_author == Some(true),
                self.origin_opened == Some(true),
                Reach::read(&reach)?,
            )?
            .then_some(ConversationId(origin)),
            _ => None,
        };
        let unseen = match self.ending {
            Some(ending) => Some(Unseen {
                ending: Ending::read(&ending)?,
                n: self.ended,
            }),
            None => None,
        };
        let worker = match (self.agent_id, self.worker_name, self.worker_look) {
            (Some(id), Some(name), Some(look)) => Some(Box::new(Agent {
                id: AgentId(id),
                name,
                look: looked(&look, AgentId(id)),
                space: self.worker_space.map(SpaceId),
            })),
            _ => None,
        };
        Ok(Some(Summary {
            id: ConversationId(self.id),
            space: SpaceId(self.space_id),
            title: self.title,
            reach,
            last: self.last,
            at: self.at_ms,
            agent: self.agent_id.map(AgentId),
            mode: crate::permissions::mode(&self.mode)?,
            chat: self.chat,
            origin,
            folder: self
                .folder_computer
                .zip(self.folder_path)
                .map(|(computer, path)| JobFolder {
                    computer: ComputerId(computer),
                    path,
                }),
            unseen,
            yours: self.author,
            worker,
            resumes_at: self.resumes_at.filter(|_| self.author),
            paying: self.author && self.paying,
        }))
    }
}

macro_rules! summaries {
    ($rest:literal) => {
        concat!(
            "select c.id, c.space_id, c.title, c.reach, c.last, (extract(epoch from c.at) * 1000)::bigint as at_ms,
                 coalesce(c.author_id = me(), false) as author,
                 case when m.role = 'guest' then opened_to_me(c.id) else false end as opened, m.role, c.agent_id,
                 c.mode, c.chat and c.agent_id is not null as chat,
                 case when c.ended > coalesce(seen.n, 0) then c.ending end as ending, c.ended,
                 o.id as origin, o.reach as origin_reach, o.author as origin_author, o.opened as origin_opened,
                 o.role as origin_role, w.name as worker_name, w.look as worker_look, w.space_id as worker_space,
                 f.computer_id as folder_computer, f.path as folder_path,
                 (extract(epoch from c.resumes_at) * 1000)::bigint as resumes_at,
                 coalesce(c.paid_until > now(), false) as paying
             from conversation c join membership m on m.space_id = c.space_id and m.account_id = me()
             left join lateral worker(c.id) w on c.author_id is distinct from me()
             left join seen on seen.conversation_id = c.id and seen.account_id = me()
             left join job_folder f on f.conversation_id = c.id
             left join lateral (
                 select s.id, s.reach, coalesce(s.author_id = me(), false) as author, sm.role,
                     case when sm.role = 'guest' then opened_to_me(s.id) else false end as opened
                 from origin f join conversation s on s.id = f.from_id
                     join membership sm on sm.space_id = s.space_id and sm.account_id = me()
                 where f.conversation_id = c.id
             ) o on true ",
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
        self.start_with(me, conversation, space, title, reach, None)
            .await
    }

    /// Starts a conversation in which an agent works: the person's own, or one of the space. A job, or the chat of the
    /// person with it, which two devices may both start: there is one.
    pub async fn start_with(
        &self,
        me: AccountId,
        conversation: ConversationId,
        space: SpaceId,
        title: &str,
        reach: Reach,
        with: impl Into<StartWith>,
    ) -> Result<()> {
        /// The longest path of a folder kept.
        const LONGEST_PATH: usize = 4096;
        let StartWith {
            agent,
            chat,
            origin,
            folder,
        } = with.into();
        if title.chars().count() > LONGEST_TITLE {
            return Err(Error::No(Refusal::TooLong));
        }
        fits(title)?;
        if let Some(folder) = &folder {
            if folder.path.chars().count() > LONGEST_PATH {
                return Err(Error::No(Refusal::TooLong));
            }
            fits(&folder.path)?;
        }
        let formed = match chat {
            true => {
                reach == Reach::Private
                    && agent.is_some_and(|agent| conversation == chat_id(me, agent))
            }
            // Or somebody could start a conversation with the id of another's chat.
            false => !is_chat_id(conversation),
        };
        if !formed {
            return Err(Error::No(Refusal::NotAllowed));
        }
        // A chat goes by the name of its agent.
        let title = if chat { "" } else { title };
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
            agent: None,
        };
        if !may(who, reach, Action::Write) {
            let why = match role {
                Some(_) => Refusal::NotAllowed,
                None => Refusal::Unknown,
            };
            return Err(Error::No(why));
        }
        if let Some(agent) = agent {
            // A chat is in the agent's space, or in the person's own when the agent is theirs.
            let usable: bool = sqlx::query_scalar(
                "select exists (select from agent a, space s where a.id = $1 and s.id = $2
                     and (a.account_id = me() or a.space_id = s.id)
                     and (not $3 or a.space_id = s.id or a.space_id is null and s.kind = 'personal'))",
            )
            .bind(agent.0)
            .bind(space.0)
            .bind(chat)
            .fetch_one(&mut *tx)
            .await?;
            if !usable {
                return Err(Error::No(Refusal::Unknown));
            }
        }
        // No rule is named: the id is in two of them, and of two at once either can be the one that is met.
        let added = sqlx::query(
            "insert into conversation (id, space_id, author_id, title, reach, agent_id, chat)
             values ($1, $2, me(), $3, $4, $5, $6)
             on conflict do nothing",
        )
        .bind(conversation.0)
        .bind(space.0)
        .bind(title)
        .bind(reach.word())
        .bind(agent.map(|agent| agent.0))
        .bind(chat)
        .execute(&mut *tx)
        .await?;
        if added.rows_affected() == 0 {
            // Somebody took the id in between: the same request from another connection, or somebody else. Or the
            // person has a chat with this agent under another id.
            if !started(&mut tx, conversation, space).await? {
                return Err(Error::No(Refusal::Unknown));
            }
        } else {
            // A folder is of a job: a chat works in the computer's own.
            if let Some(folder) = folder.filter(|_| !chat && agent.is_some()) {
                let kept = sqlx::query(
                    "insert into job_folder (conversation_id, account_id, computer_id, path)
                     select $1, me(), id, $3 from computer where id = $2 and account_id = me()",
                )
                .bind(conversation.0)
                .bind(folder.computer.0)
                .bind(folder.path)
                .execute(&mut *tx)
                .await?;
                // The computer is gone, or was never theirs: the words come back to them.
                if kept.rows_affected() == 0 {
                    return Err(Error::No(Refusal::Unknown));
                }
            }
            if let Some(origin) = origin.filter(|&origin| !chat && origin != conversation) {
                // One the person cannot read is not kept, and they are told nothing of it: the words still have their job.
                match standing(&mut tx, origin).await {
                    Ok(_) => {
                        sqlx::query(
                            "insert into origin (conversation_id, from_id) values ($1, $2)",
                        )
                        .bind(conversation.0)
                        .bind(origin.0)
                        .execute(&mut *tx)
                        .await?;
                    }
                    Err(Error::No(_)) => {}
                    Err(error) => return Err(error),
                }
            }
        }
        tx.commit().await?;
        Ok(())
    }

    /// A device of the person has shown the conversation up to event `upto`: work that ended by then is no longer in
    /// front of them, on any of their devices.
    pub async fn mark_seen(
        &self,
        me: AccountId,
        conversation: ConversationId,
        upto: i64,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        standing(&mut tx, conversation).await?;
        // Never past what there is, and never back: an end that comes later is news again.
        sqlx::query(
            "insert into seen (conversation_id, account_id, n)
             select id, me(), least(greatest($2, 0), last) from conversation where id = $1
             on conflict (conversation_id, account_id) do update set n = excluded.n where seen.n < excluded.n",
        )
        .bind(conversation.0)
        .bind(upto)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Adds a message of the person and gives its number. The same message again gives the same number. In a
    /// conversation with an agent it goes to the agent at once, when it is of the person the agent works for: what
    /// others say is for the people.
    pub async fn say(
        &self,
        me: AccountId,
        conversation: ConversationId,
        message: MessageId,
        text: &str,
    ) -> Result<i64> {
        self.words(me, conversation, message, text, &[], false)
            .await
    }

    /// The same, for words that wait until the agent's work in hand is done.
    pub async fn queue(
        &self,
        me: AccountId,
        conversation: ConversationId,
        message: MessageId,
        text: &str,
    ) -> Result<i64> {
        self.words(me, conversation, message, text, &[], true).await
    }

    /// The same as [`Database::say`], or with `later` as [`Database::queue`], with files the person has sent before:
    /// they are the message's from now on, and no other's.
    pub async fn words(
        &self,
        me: AccountId,
        conversation: ConversationId,
        message: MessageId,
        text: &str,
        files: &[FileId],
        later: bool,
    ) -> Result<i64> {
        fits(text)?;
        let mut tx = self.seen_by(me).await?;
        let talk = standing(&mut tx, conversation).await?;
        let writes = talk.may(Action::Write);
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
        let files = hold_files(&mut tx, conversation, files.iter().copied(), false).await?;
        let said = What::Said {
            message,
            author: Author::Person(me),
            text: text.into(),
            files: files.clone(),
        };
        let n = append(&mut tx, conversation, &said).await?;
        // The agent works with its author's computer and accounts: nobody else's words reach it.
        if talk.agent.is_some() {
            if talk.answered() {
                let text = text.into();
                let order = match later {
                    true => Order::Queue {
                        message,
                        text,
                        files,
                    },
                    false => Order::Say {
                        message,
                        text,
                        files,
                    },
                };
                append(&mut tx, conversation, &What::Pending { message, later }).await?;
                place(&mut tx, conversation).await?;
                remember(&mut tx, conversation, ActionId(message.0), Some(&order)).await?;
            } else {
                append(&mut tx, conversation, &What::Aside { message }).await?;
            }
        }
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
            "select n, at_ms, what, message_id, author_kind, author_id, text, how, body, files from (
                 select *, sum(octet_length(coalesce(text, body, ''))) over (order by n)
                     - octet_length(coalesce(text, body, '')) as before
                 from (
                     select n, (extract(epoch from at) * 1000)::bigint as at_ms, what, message_id, author_kind,
                         author_id, text, how, body, files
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
