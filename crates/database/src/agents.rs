//! Agents, the computers that run them, and which computer has each conversation.

use crate::{
    Database, Error, Result,
    conversations::{append, hold, json, looked},
    requests::in_order,
    runner::{close_work, ended},
    secret,
};
use sqlx::{PgConnection, types::Uuid};
use vera_domain::{access::Limit, look, person};
use vera_protocol::{
    AccountId, Agent, AgentId, Computer, ComputerId, ConversationId, Ending, How, Look, Refusal,
    RequestId, SpaceId, What,
};

/// An agent and a computer are named as a person and their devices are.
fn named(name: &str) -> Result<&str> {
    person::name(name).ok_or(Error::No(Refusal::NotAllowed))
}

/// A look as the database keeps it, if an agent may have it.
fn kept(look: &Look) -> Result<String> {
    if !look::fits(look) {
        return Err(Error::No(Refusal::NotAllowed));
    }
    let written = json(look)?;
    // What surrounds a picture counts too: refused here, and not by the database with a fault.
    if written.len() > look::LARGEST {
        return Err(Error::No(Refusal::NotAllowed));
    }
    Ok(written)
}

impl Database {
    /// Makes an agent: the person's own, or one of a space they run.
    pub async fn add_agent(
        &self,
        me: AccountId,
        name: &str,
        look: Option<&Look>,
        space: Option<SpaceId>,
    ) -> Result<AgentId> {
        let name = named(name)?;
        let id = AgentId::new();
        let look = kept(&look.cloned().unwrap_or_else(|| Look::of(id)))?;
        let mut tx = self.seen_by(me).await?;
        sqlx::query(
            "insert into agent (id, name, look, account_id, space_id)
             values ($1, $2, $3, case when $4::uuid is null then me() end, $4)",
        )
        .bind(id.0)
        .bind(name)
        .bind(look)
        .bind(space.map(|space| space.0))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(id)
    }

    /// Changes how an agent looks, by whoever may make it. False when there is no such agent of theirs.
    pub async fn set_look(&self, me: AccountId, agent: AgentId, look: &Look) -> Result<bool> {
        let look = kept(look)?;
        let mut tx = self.seen_by(me).await?;
        let changed = sqlx::query("update agent set look = $2 where id = $1")
            .bind(agent.0)
            .bind(look)
            .execute(&mut *tx)
            .await?
            .rows_affected();
        tx.commit().await?;
        Ok(changed > 0)
    }

    /// Lets the agent only read in a space, or do nothing there. [`Limit::AsPerson`] takes the limit away.
    pub async fn limit_agent(
        &self,
        me: AccountId,
        agent: AgentId,
        space: SpaceId,
        limit: Limit,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        sqlx::query("delete from agent_limit where agent_id = $1 and space_id = $2")
            .bind(agent.0)
            .bind(space.0)
            .execute(&mut *tx)
            .await?;
        let word = match limit {
            Limit::AsPerson => None,
            Limit::Read => Some("read"),
            Limit::Nothing => Some("nothing"),
        };
        if let Some(word) = word {
            sqlx::query("insert into agent_limit (agent_id, space_id, may) values ($1, $2, $3)")
                .bind(agent.0)
                .bind(space.0)
                .bind(word)
                .execute(&mut *tx)
                .await?;
        }
        let authors: Vec<Uuid> = match word {
            None => Vec::new(),
            Some(_) => {
                sqlx::query_scalar("select worked_by($1, $2)")
                    .bind(agent.0)
                    .bind(space.0)
                    .fetch_all(&mut *tx)
                    .await?
            }
        };
        tx.commit().await?;
        // The limit holds from here: what the agent had begun on each person's computer ends in the log, as them.
        for author in authors {
            let mut tx = self.seen_by(AccountId(author)).await?;
            leave(&mut tx, space, Some(agent)).await?;
            tx.commit().await?;
        }
        Ok(())
    }

    /// The agents the person can give work to: their own and those of their spaces.
    pub async fn agents(&self, me: AccountId) -> Result<Vec<Agent>> {
        let mut tx = self.seen_by(me).await?;
        let rows: Vec<(Uuid, String, String, Option<Uuid>)> = sqlx::query_as(
            "select id, name, look, space_id from agent
             where account_id = me() or my_role(space_id) in ('owner', 'admin', 'member')
             order by name, id",
        )
        .fetch_all(&mut *tx)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, name, look, space)| Agent {
                id: AgentId(id),
                name,
                look: looked(&look, AgentId(id)),
                space: space.map(SpaceId),
            })
            .collect())
    }

    /// The account of this address, for whoever administers the server.
    pub async fn account_of(&self, email: &str) -> Result<Option<AccountId>> {
        // ASCII letters alone have two cases here, as wherever a proof of a mailbox says who somebody is: other
        // writings that Unicode folds to the same letters may be another mailbox.
        let found: Option<Uuid> = sqlx::query_scalar(
            r#"select id from account where lower(email collate "C") = lower($1 collate "C")"#,
        )
        .bind(email)
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(AccountId))
    }

    /// Lets in a computer of `account`. Its token is given here once and only its hash is kept. Whoever calls it has
    /// already decided that the person asked for it.
    pub async fn add_computer(
        &self,
        account: AccountId,
        name: &str,
    ) -> Result<(ComputerId, String)> {
        computer(&self.gate, account, named(name)?, None).await
    }

    /// Takes back a folder one of the person's computers shares. The computer is told, and until it has dropped it the
    /// app no longer shows it. False when the computer is not theirs.
    pub async fn unshare(&self, me: AccountId, computer: ComputerId, folder: &str) -> Result<bool> {
        let mut tx = self.seen_by(me).await?;
        let mine: bool = sqlx::query_scalar(
            "select exists (select from computer where id = $1 and account_id = me())",
        )
        .bind(computer.0)
        .fetch_one(&mut *tx)
        .await?;
        if !mine {
            return Ok(false);
        }
        sqlx::query(
            "insert into computer_unshare (computer_id, path) values ($1, $2)
             on conflict do nothing",
        )
        .bind(computer.0)
        .bind(folder)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(true)
    }

    /// The person's own computers.
    pub async fn computers(&self, me: AccountId) -> Result<Vec<Computer>> {
        let mut tx = self.seen_by(me).await?;
        type Row = (Uuid, String, bool, i64, Option<String>, Option<String>);
        let rows: Vec<Row> = sqlx::query_as(
            "select id, name, line is not null, (extract(epoch from since) * 1000)::bigint, missing, machine
             from computer where account_id = me() order by name, id",
        )
        .fetch_all(&mut *tx)
        .await?;
        let taken: Vec<(Uuid, String)> =
            sqlx::query_as("select computer_id, path from computer_unshare")
                .fetch_all(&mut *tx)
                .await?;
        // A runner that lacks something has no line, and says so again every minute while it waits.
        let heard: Vec<Uuid> = sqlx::query_scalar(
            "select id from computer where account_id = $1 and line is null
               and seen_at > now() - interval '3 minutes'",
        )
        .bind(me.0)
        .fetch_all(&self.gate)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, name, on, since, missing, machine)| {
                (
                    id,
                    name,
                    on,
                    since,
                    missing,
                    machine
                        .and_then(|m| serde_json::from_str::<Box<vera_protocol::Machine>>(&m).ok())
                        .map(|mut machine| {
                            machine.folders.retain(|folder| {
                                !taken
                                    .iter()
                                    .any(|(computer, path)| *computer == id && *path == folder.path)
                            });
                            machine
                        }),
                )
            })
            .map(|(id, name, on, since, missing, machine)| Computer {
                id: ComputerId(id),
                name,
                on,
                waiting: heard.contains(&id)
                    && machine.as_ref().is_some_and(|m| m.engine_missing.is_some()),
                since,
                missing: missing.and_then(|m| serde_json::from_str(&m).ok()),
                machine,
            })
            .collect())
    }

    /// Takes a computer away, at once: its line is cut and nothing it says is taken any more. What waited for it
    /// waits for another one. False when it was not this person's.
    pub async fn remove_computer(&self, account: AccountId, computer: ComputerId) -> Result<bool> {
        let mine: bool = sqlx::query_scalar(
            "select exists (select from computer where id = $1 and account_id = $2)",
        )
        .bind(computer.0)
        .bind(account.0)
        .fetch_one(&self.gate)
        .await?;
        if !mine {
            return Ok(false);
        }
        let mut tx = self.seen_by(account).await?;
        let held: Vec<Uuid> =
            sqlx::query_scalar("select id from conversation where computer_id = $1 order by id")
                .bind(computer.0)
                .fetch_all(&mut *tx)
                .await?;
        for conversation in held.into_iter().map(ConversationId) {
            let_go(&mut tx, conversation).await?;
        }
        tx.commit().await?;
        sqlx::query("delete from computer where id = $1 and account_id = $2")
            .bind(computer.0)
            .bind(account.0)
            .execute(&self.gate)
            .await?;
        Ok(true)
    }

    /// Moves a conversation of the person to another of their computers: with a new lease, so that the one that had
    /// it is refused from now on.
    pub async fn give(
        &self,
        me: AccountId,
        conversation: ConversationId,
        computer: ComputerId,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        let movable: bool = sqlx::query_scalar(
            "select exists (select from conversation c join computer m on m.account_id = c.author_id
             where c.id = $1 and m.id = $2 and c.author_id = me() and c.agent_id is not null
                 and not limited(c.agent_id, c.space_id))",
        )
        .bind(conversation.0)
        .bind(computer.0)
        .fetch_one(&mut *tx)
        .await?;
        if !movable {
            return Err(Error::No(Refusal::Unknown));
        }
        let_go(&mut tx, conversation).await?;
        sqlx::query(
            "update conversation set computer_id = $2, lease = lease + 1, reported = 0, progress = null
             where id = $1",
        )
        .bind(conversation.0)
        .bind(computer.0)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }
}

/// Writes the record of a new computer and gives its token. `let_in_by` is the sign-in of the device whose person
/// let it in by its code, kept after that one is gone.
pub(crate) async fn computer(
    db: impl sqlx::PgExecutor<'_>,
    account: AccountId,
    name: &str,
    let_in_by: Option<Uuid>,
) -> Result<(ComputerId, String)> {
    let id = ComputerId::new();
    let token = secret::new();
    sqlx::query(
        "insert into computer (id, account_id, name, token, let_in_by) values ($1, $2, $3, $4, $5)",
    )
    .bind(id.0)
    .bind(account.0)
    .bind(name)
    .bind(secret::hash(&token).as_slice())
    .bind(let_in_by)
    .execute(db)
    .await?;
    Ok((id, token))
}

/// The conversations of somebody who leaves a team, or those an agent limited there works in, stop being their computer's: what it asked is withdrawn, and words
/// not read will not be, also if they come back.
pub(crate) async fn leave(
    tx: &mut PgConnection,
    space: SpaceId,
    agent: Option<AgentId>,
) -> Result<()> {
    let theirs: Vec<Uuid> = sqlx::query_scalar(
        "select c.id from conversation c join space s on s.id = c.space_id
         where c.space_id = $1 and c.author_id = me() and c.agent_id is not null
             and case when $2::uuid is null then s.kind = 'team' else c.agent_id = $2 end
         order by c.id",
    )
    .bind(space.0)
    .bind(agent.map(|agent| agent.0))
    .fetch_all(&mut *tx)
    .await?;
    for conversation in theirs.into_iter().map(ConversationId) {
        let_go(tx, conversation).await?;
        let unread: Vec<(i64, Uuid)> = sqlx::query_as(
            "update command set fate = 'unread', done = true, held = false, what = null
             where conversation_id = $1 and words and fate is null returning seq, id",
        )
        .bind(conversation.0)
        .fetch_all(&mut *tx)
        .await?;
        for message in in_order(unread) {
            append(tx, conversation, &What::Unread { message }).await?;
        }
        sqlx::query(
            "update conversation set computer_id = null, reported = 0, progress = null where id = $1",
        )
        .bind(conversation.0)
        .execute(&mut *tx)
        .await?;
    }
    Ok(())
}

/// The work of a computer in a conversation ends here, because the computer loses it: everything it had begun is
/// ended, what it asked is withdrawn, words it had taken are said to be unread, as nobody can tell any more, and words
/// it had not taken wait for the next one.
pub(crate) async fn let_go(tx: &mut PgConnection, conversation: ConversationId) -> Result<()> {
    let writing = hold(tx, conversation).await?;
    // Whether something was under way, which stops here: a computer also loses conversations at rest.
    let at_work: bool = sqlx::query_scalar(
        "select writing is not null or coalesce((progress::jsonb ->> 'working')::boolean, false)
             or exists (select from step where conversation_id = $1 and not ended)
             or exists (select from helper where conversation_id = $1)
             or exists (select from request where conversation_id = $1 and not closed)
         from conversation where id = $1",
    )
    .bind(conversation.0)
    .fetch_one(&mut *tx)
    .await?;
    close_work(tx, conversation, writing, Ending::Stopped).await?;
    let open: Vec<Uuid> = sqlx::query_scalar(
        "update request set closed = true where conversation_id = $1 and not closed returning id",
    )
    .bind(conversation.0)
    .fetch_all(&mut *tx)
    .await?;
    for request in open.into_iter().map(RequestId) {
        let closed = What::Closed {
            request,
            how: How::Withdrawn,
            by: None,
        };
        append(tx, conversation, &closed).await?;
    }
    let taken: Vec<(i64, Uuid)> = sqlx::query_as(
        "update command set fate = 'unread', what = null
         where conversation_id = $1 and words and fate is null and done and not held returning seq, id",
    )
    .bind(conversation.0)
    .fetch_all(&mut *tx)
    .await?;
    for message in in_order(taken) {
        append(tx, conversation, &What::Unread { message }).await?;
    }
    // A held message whose removal this computer was asked is removed: nobody else can have it.
    let removed: Vec<(i64, Uuid)> = sqlx::query_as(
        r#"update command w set fate = 'removed', held = false, what = null
           where conversation_id = $1 and held and fate is null and exists (
               select from command k where k.conversation_id = w.conversation_id and not k.done
                   and k.what = format('{"do":"take_back","message":"%s"}', w.id))
           returning seq, id"#,
    )
    .bind(conversation.0)
    .fetch_all(&mut *tx)
    .await?;
    for message in in_order(removed) {
        append(tx, conversation, &What::Removed { message }).await?;
    }
    // Nobody can be asked any more about the words held: they are the server's alone.
    sqlx::query("update command set sent = false where conversation_id = $1 and held")
        .bind(conversation.0)
        .execute(&mut *tx)
        .await?;
    // Decisions and stops were for the work that ends; words not read are for the next computer.
    sqlx::query(
        "update command set
             done = done or not words or fate is not null,
             what = case when words and fate is null then what end,
             sent = false
         where conversation_id = $1 and not done",
    )
    .bind(conversation.0)
    .execute(&mut *tx)
    .await?;
    sqlx::query("update conversation set turned = last where id = $1")
        .bind(conversation.0)
        .execute(&mut *tx)
        .await?;
    if at_work {
        ended(tx, conversation, Ending::Stopped).await?;
    }
    Ok(())
}
