//! The token a computer is given with each conversation it holds, and what the conversation says when no account of
//! the person can answer. A computer never asks for one: the server gives it, keeps it going while the computer holds
//! the conversation, and takes it back the moment it does not.

use crate::{
    Database, Error, Grant, Result, Runner, SecretId, TokenId,
    conversations::{append, json, parsed},
};
use sqlx::{PgConnection, types::Uuid};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use vera_domain::conversation::is_chat_id;
use vera_protocol::{
    AccountId, AgentId, ComputerId, ConversationId, Fault, Notice, Refusal, SpaceId, What,
};
use vera_vault::Token;

/// Its id, agent, team, whether its author said yes to it, whether something asked is not done, and where its last turn
/// ended.
type LookedRow = (
    Uuid,
    Uuid,
    Option<Uuid>,
    bool,
    bool,
    i64,
    Option<bool>,
    bool,
    Option<Uuid>,
);

/// A conversation of a computer, as far as its token and accounts go.
#[derive(Debug, Clone)]
pub struct Looked {
    /// Whose choice of models it takes, where that agent has one.
    pub agent: AgentId,
    /// The person's one chat with the agent, and not a job.
    pub chat: bool,
    /// The team it is of, when its author has not yet said their own plan may serve it.
    pub asks: Option<SpaceId>,
    /// Something asked is not done: the token is there before the computer hears of it. What the computer has to do
    /// after that it says itself.
    pub ordered: bool,
    /// The event its last turn ended with.
    pub turned: i64,
    /// It waits for a plan to restart: whether that time has come.
    pub waits: Option<bool>,
    /// The account whose limit it waits on.
    pub limit_of: Option<SecretId>,
    /// Its person said what is paid by use may go on with it.
    pub paid: bool,
}

/// What the token of a job opens.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Opens {
    /// The accounts of its chains, and no others.
    pub accounts: Vec<SecretId>,
    /// Those of the conversation's own turns, one for each model of their chain: with one, nothing to pass to.
    pub own: Vec<SecretId>,
}

/// What a good token opens of the model accounts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reach {
    pub grant: Grant,
    /// The accounts of a job's chains.
    pub accounts: Vec<SecretId>,
    /// The providers of a token that names them, as one given to a person's own device.
    pub providers: Vec<String>,
    /// See [`Opens::own`].
    pub own: Vec<SecretId>,
}

/// Whether the conversation already says of a limit of `provider` that has not ended.
async fn limit_said(
    tx: &mut PgConnection,
    conversation: ConversationId,
    provider: &str,
) -> Result<bool> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis());
    for notice in last_notices(tx, conversation).await? {
        if let Notice::Account {
            provider: of,
            fault: Fault::Limited {
                back_at: Some(back_at),
            },
            ..
        } = notice
            && of == provider
            && u128::try_from(back_at).is_ok_and(|back_at| back_at > now)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The last notices of a conversation, the newest first.
async fn last_notices(tx: &mut PgConnection, conversation: ConversationId) -> Result<Vec<Notice>> {
    let bodies: Vec<String> = sqlx::query_scalar(
        "select body from event where conversation_id = $1 and what = 'work' and body like '{\"what\":\"notice\"%'
         order by n desc limit 50",
    )
    .bind(conversation.0)
    .fetch_all(tx)
    .await?;
    let mut notices = Vec::new();
    for body in bodies {
        if let What::Notice { notice } = parsed(&body)? {
            notices.push(notice);
        }
    }
    Ok(notices)
}

/// The last line that said a first choice stopped, or that it answers again.
async fn reserve_said(
    tx: &mut PgConnection,
    conversation: ConversationId,
) -> Result<Option<Notice>> {
    let notices = last_notices(tx, conversation).await?;
    Ok(notices.into_iter().find(|n| {
        matches!(
            n,
            Notice::FellBack { .. } | Notice::Back { .. } | Notice::PaidNow { .. }
        )
    }))
}

/// Whether `notice` only says again that the same model stopped and the same one goes on, with nothing since: each new
/// process of a job finds it so again.
pub(crate) async fn said_before(
    tx: &mut PgConnection,
    conversation: ConversationId,
    notice: &Notice,
) -> Result<bool> {
    match notice {
        Notice::FellBack { from, to, .. } => Ok(matches!(
            reserve_said(tx, conversation).await?,
            Some(Notice::FellBack { from: before, to: then, .. }) if before == *from && then == *to
        )),
        Notice::PaidNow { to } => Ok(matches!(
            reserve_said(tx, conversation).await?,
            Some(Notice::PaidNow { to: then }) if then == *to
        )),
        _ => Ok(false),
    }
}

impl Database {
    /// A token for the job of one conversation the computer holds under `lease`, naming the accounts of its chains.
    /// Nothing when there is no right to it any more, whatever was read before: the conversation went elsewhere, or
    /// it is a team's and the yes was taken back. What gives the right is locked until the token is made, so that
    /// whoever takes the right away waits, and then takes the token too.
    pub async fn give_job_token(
        &self,
        actor: AccountId,
        computer: ComputerId,
        conversation: ConversationId,
        lease: i64,
        opens: &Opens,
        lasts: Duration,
    ) -> Result<Option<(TokenId, Token)>> {
        let token = Token::new()?;
        let id = Uuid::now_v7();
        let mut tx = self.seen_by(actor).await?;
        // Held by that computer, which is there while a conversation names it, for an account that is there while it
        // has one.
        let team: Option<bool> = sqlx::query_scalar(
            "select s.kind = 'team' from conversation c join space s on s.id = c.space_id
             where c.id = $1 and c.computer_id = $2 and c.lease = $3 and c.author_id = me() and c.agent_id is not null
             for share of c",
        )
        .bind(conversation.0)
        .bind(computer.0)
        .bind(lease)
        .fetch_optional(&mut *tx)
        .await?;
        let allowed = match team {
            None => false,
            Some(false) => true,
            // The yes goes with the membership, so holding it holds both.
            Some(true) => sqlx::query_scalar::<_, bool>(
                "select true from plan_yes y join conversation c on c.space_id = y.space_id
                 where c.id = $1 and y.account_id = me() and my_role(y.space_id) is not null
                 for share of y",
            )
            .bind(conversation.0)
            .fetch_optional(&mut *tx)
            .await?
            .is_some(),
        };
        if !allowed {
            return Ok(None);
        }
        sqlx::query(
            "insert into runner_token (id, token, account_id, providers, secrets, conversation_id, computer_id,
                 own, expires_at)
             values ($1, $2, me(), '{}', $3, $4, $5, $6, now() + make_interval(secs => $7))",
        )
        .bind(id)
        .bind(Token::hash(token.expose()).as_slice())
        .bind(opens.accounts.iter().map(|a| a.0).collect::<Vec<_>>())
        .bind(conversation.0)
        .bind(computer.0)
        .bind(opens.own.iter().map(|a| a.0).collect::<Vec<_>>())
        .bind(lasts.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some((TokenId(id), token)))
    }

    /// Keeps these tokens of jobs going, naming the accounts of their chains now. Those of an earlier connection run
    /// out by themselves.
    pub async fn keep_job_tokens(
        &self,
        actor: AccountId,
        tokens: &[(TokenId, Opens)],
        lasts: Duration,
    ) -> Result<()> {
        let ids: Vec<Uuid> = tokens.iter().map(|(id, _)| id.0).collect();
        // One array for each token, as JSON: Postgres takes no array of arrays of different lengths.
        let listed =
            |accounts: &[SecretId]| json(&accounts.iter().map(|a| a.0).collect::<Vec<_>>());
        let accounts = tokens
            .iter()
            .map(|(_, opens)| listed(&opens.accounts))
            .collect::<Result<Vec<_>>>()?;
        let own = tokens
            .iter()
            .map(|(_, opens)| listed(&opens.own))
            .collect::<Result<Vec<_>>>()?;
        let mut tx = self.seen_by(actor).await?;
        // Made anew in the record, so that no token ever reaches past the half day the table allows.
        sqlx::query(
            "update runner_token t
             set secrets = array(select json_array_elements_text(k.accounts::json)::uuid),
                 own = array(select json_array_elements_text(k.own::json)::uuid),
                 made_at = now(), expires_at = now() + make_interval(secs => $4)
             from unnest($1::uuid[], $2::text[], $3::text[]) k (id, accounts, own)
             where t.id = k.id and t.expires_at > now()",
        )
        .bind(ids)
        .bind(accounts)
        .bind(own)
        .bind(lasts.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// What this token opens of the model accounts: nothing when it is over or was taken back. Asked every time, so
    /// that taking a token back stops it at once.
    pub async fn model_reach(&self, token: &str) -> Result<Option<Reach>> {
        type Row = (
            Uuid,
            Uuid,
            f64,
            Option<Uuid>,
            Vec<Uuid>,
            Vec<String>,
            Vec<Uuid>,
        );
        let found: Option<Row> = sqlx::query_as(
            "select id, account_id, extract(epoch from expires_at - now())::float8, conversation_id, secrets,
                    providers, own
             from runner_token where token = $1 and expires_at > now()",
        )
        .bind(Token::hash(token).as_slice())
        .fetch_optional(&self.gate)
        .await?;
        Ok(found.map(
            |(id, account, seconds, conversation, accounts, providers, own)| Reach {
                grant: Grant {
                    id: TokenId(id),
                    account: AccountId(account),
                    lasts: Duration::from_secs_f64(seconds.max(0.0)),
                    conversation: conversation.map(ConversationId),
                },
                accounts: accounts.into_iter().map(SecretId).collect(),
                providers,
                own: own.into_iter().map(SecretId).collect(),
            },
        ))
    }

    /// The tokens of jobs on the computer that are still good. Whatever took one, it is not among them.
    pub async fn job_tokens(
        &self,
        actor: AccountId,
        computer: ComputerId,
    ) -> Result<HashSet<TokenId>> {
        let mut tx = self.seen_by(actor).await?;
        let ids: Vec<Uuid> = sqlx::query_scalar(
            "select id from runner_token where computer_id = $1 and expires_at > now()",
        )
        .bind(computer.0)
        .fetch_all(&mut *tx)
        .await?;
        Ok(ids.into_iter().map(TokenId).collect())
    }

    /// Takes back the tokens of what the computer holds no more and of what has nothing to do, and clears the ones
    /// that ran out.
    pub async fn drop_job_tokens(
        &self,
        actor: AccountId,
        computer: ComputerId,
        held: &[ConversationId],
        idle: &[ConversationId],
    ) -> Result<()> {
        let held: Vec<Uuid> = held.iter().map(|c| c.0).collect();
        let idle: Vec<Uuid> = idle.iter().map(|c| c.0).collect();
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "delete from runner_token where computer_id = $1
                 and (conversation_id <> all($2) or conversation_id = any($3) or expires_at <= now())",
        )
        .bind(computer.0)
        .bind(held)
        .bind(idle)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// How long a token that was good still lasts: nothing when it was taken back or ran out.
    pub async fn token_lasts(&self, actor: AccountId, id: TokenId) -> Result<Option<Duration>> {
        let mut tx = self.seen_by(actor).await?;
        let seconds: Option<f64> = sqlx::query_scalar(
            "select extract(epoch from expires_at - now())::float8 from runner_token
             where id = $1 and expires_at > now()",
        )
        .bind(id.0)
        .fetch_optional(&mut *tx)
        .await?;
        Ok(seconds.map(|s| Duration::from_secs_f64(s.max(0.0))))
    }

    /// What decides the token and the accounts of each conversation of the computer, all at once.
    pub async fn looked(&self, runner: Runner) -> Result<HashMap<ConversationId, Looked>> {
        let mut tx = self.seen_by(runner.account).await?;
        let rows: Vec<LookedRow> = sqlx::query_as(
            "select c.id, c.agent_id, case when s.kind = 'team' then s.id end,
                    exists (select from plan_yes y where y.space_id = s.id and y.account_id = me()),
                    exists (select from command k where k.conversation_id = c.id and not k.done),
                    c.turned,
                    -- Each within a minute of its hour, so that those of one hour do not all start in one instant.
                    c.resumes_at + (abs(hashtext(c.id::text) % 60)) * interval '1 second' <= now(),
                    coalesce(c.paid_until > now(), false), c.limit_of
             from conversation c join space s on s.id = c.space_id
             where c.agent_id is not null and c.computer_id = $1 and c.author_id = me()",
        )
        .bind(runner.computer.0)
        .fetch_all(&mut *tx)
        .await?;
        Ok(rows
            .into_iter()
            .map(
                |(id, agent, team, yes, ordered, turned, waits, paid, limit_of)| {
                    let looked = Looked {
                        agent: AgentId(agent),
                        chat: is_chat_id(ConversationId(id)),
                        asks: team.filter(|_| !yes).map(SpaceId),
                        ordered,
                        turned,
                        waits,
                        paid,
                        limit_of: limit_of.map(SecretId),
                    };
                    (ConversationId(id), looked)
                },
            )
            .collect())
    }

    /// The teams where the person said yes to their own plan.
    pub async fn plan_spaces(&self, actor: AccountId) -> Result<Vec<SpaceId>> {
        let mut tx = self.seen_by(actor).await?;
        let spaces: Vec<Uuid> = sqlx::query_scalar(
            "select space_id from plan_yes where account_id = me() order by made_at",
        )
        .fetch_all(&mut *tx)
        .await?;
        Ok(spaces.into_iter().map(SpaceId).collect())
    }

    /// Takes the yes back: the team's conversations lose their tokens at once, and are asked about again.
    pub async fn withdraw_plan(&self, actor: AccountId, space: SpaceId) -> Result<()> {
        // A yes given before the account was held is not taken back by whoever holds it now.
        let since = self.held_since(actor).await?;
        let mut tx = self.seen_by(actor).await?;
        if let Some(since) = since {
            let before: bool = sqlx::query_scalar(
                "select exists(select from plan_yes where account_id = me() and space_id = $1
                     and made_at < to_timestamp($2::bigint / 1000000.0))",
            )
            .bind(space.0)
            .bind(since)
            .fetch_one(&mut *tx)
            .await?;
            if before {
                return Err(Error::Held);
            }
        }
        sqlx::query("delete from plan_yes where account_id = me() and space_id = $1")
            .bind(space.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// The person's yes to their own plan serving their words in the team's conversations.
    pub async fn accept_plan(&self, actor: AccountId, space: SpaceId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        let member: bool = sqlx::query_scalar("select say_plan_yes($1)")
            .bind(space.0)
            .fetch_one(&mut *tx)
            .await?;
        if !member {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }

    /// Says that the first choice answers again, when the last line about it said that it had stopped.
    pub async fn back_once(
        &self,
        actor: AccountId,
        conversation: ConversationId,
        model: &str,
    ) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        let mine: Option<bool> = sqlx::query_scalar(
            "select true from conversation where id = $1 and author_id = me() for update",
        )
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        if mine.is_some()
            && matches!(
                reserve_said(&mut tx, conversation).await?,
                Some(Notice::FellBack { from, .. }) if from == model
            )
        {
            let notice = Notice::Back {
                to: model.to_owned(),
            };
            append(&mut tx, conversation, &What::Notice { notice }).await?;
            tx.commit().await?;
        }
        Ok(())
    }

    /// Says a notice in the conversation once: until a turn ends after it, and one of a limit until that limit ends,
    /// whatever time each refusal gave.
    pub async fn notice_once(
        &self,
        actor: AccountId,
        conversation: ConversationId,
        notice: Notice,
    ) -> Result<()> {
        let what = What::Notice { notice };
        let body = json(&what)?;
        let mut tx = self.seen_by(actor).await?;
        // One caller at a time for a conversation, so that two do not both find it unsaid.
        let turned: Option<i64> = sqlx::query_scalar(
            "select turned from conversation where id = $1 and author_id = me() for update",
        )
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        let Some(turned) = turned else {
            return Ok(());
        };
        if let What::Notice {
            notice:
                Notice::Account {
                    provider,
                    fault: Fault::Limited { back_at: Some(_) },
                    ..
                },
        } = &what
            && limit_said(&mut tx, conversation, provider).await?
        {
            return Ok(());
        }
        if let What::Notice { notice } = &what
            && said_before(&mut tx, conversation, notice).await?
        {
            return Ok(());
        }
        let said: bool = sqlx::query_scalar(
            "select exists (select from event where conversation_id = $1 and n > $2 and body = $3)",
        )
        .bind(conversation.0)
        .bind(turned)
        .bind(&body)
        .fetch_one(&mut *tx)
        .await?;
        if !said {
            append(&mut tx, conversation, &what).await?;
            tx.commit().await?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::fresh::Fresh;
    use vera_protocol::{Character, Colour, Figure, Look, Reach, SpaceKind};

    #[tokio::test]
    async fn a_jobs_token_is_its_persons_and_ends_when_the_conversation_leaves_the_computer() {
        let t = Fresh::new().await;
        let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
        let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
        let spaces = t.db.spaces(sara).await.unwrap();
        let own = spaces
            .iter()
            .find(|s| s.kind == SpaceKind::Personal)
            .unwrap();
        let look = Look {
            colour: Colour::Coral,
            figure: Figure::Character(Character::Pebble),
        };
        let agent =
            t.db.add_agent(sara, "Elia", Some(&look), None)
                .await
                .unwrap();
        let conversation = ConversationId::new();
        t.db.start_with(sara, conversation, own.id, "", Reach::Private, Some(agent))
            .await
            .unwrap();
        let (first, _) = t.db.add_computer(sara, "Portatile").await.unwrap();
        let (second, _) = t.db.add_computer(sara, "Fisso").await.unwrap();
        t.db.give(sara, conversation, first).await.unwrap();

        let account = SecretId(Uuid::now_v7());
        let opens = Opens {
            accounts: vec![account],
            own: vec![account, account],
        };
        let lasts = Duration::from_secs(60);
        let give = |who, computer, lease| {
            t.db.give_job_token(who, computer, conversation, lease, &opens, lasts)
        };
        assert!(
            give(sara, second, 1).await.unwrap().is_none(),
            "not the one it is on"
        );
        assert!(
            give(luca, first, 1).await.unwrap().is_none(),
            "somebody else's"
        );
        assert!(
            give(sara, first, 0).await.unwrap().is_none(),
            "an earlier lease"
        );
        let (id, token) = give(sara, first, 1).await.unwrap().unwrap();
        let reach = t.db.model_reach(token.expose()).await.unwrap().unwrap();
        assert_eq!(
            (reach.grant.account, reach.grant.conversation),
            (sara, Some(conversation))
        );
        assert_eq!(
            (reach.accounts, reach.own),
            (opens.accounts.clone(), opens.own.clone())
        );

        // Kept going it lasts again, and it never names what was taken out.
        let other = SecretId(Uuid::now_v7());
        let kept = Opens {
            accounts: vec![other],
            own: vec![other],
        };
        t.db.keep_job_tokens(sara, &[(id, kept)], Duration::from_secs(600))
            .await
            .unwrap();
        assert!(t.db.token_lasts(sara, id).await.unwrap().unwrap() > lasts);
        let reach = t.db.model_reach(token.expose()).await.unwrap().unwrap();
        assert_eq!((reach.accounts, reach.own), (vec![other], vec![other]));

        // Moved to another computer, it is taken back at once.
        t.db.give(sara, conversation, second).await.unwrap();
        assert!(t.db.token_lasts(sara, id).await.unwrap().is_none());
        // Nor held for one the computer no longer holds.
        let (id, _) = give(sara, second, 2).await.unwrap().unwrap();
        t.db.drop_job_tokens(sara, second, &[], &[]).await.unwrap();
        assert!(t.db.token_lasts(sara, id).await.unwrap().is_none());
        t.end().await;
    }

    /// Taking out somebody whose work there holds a token ends that work and them in one go: in two, each would wait
    /// for the other for good.
    #[tokio::test]
    async fn a_member_with_a_yes_and_a_token_is_taken_out_at_once() {
        let t = Fresh::new().await;
        let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
        let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
        let team = t.db.make_team(luca, "Studio").await.unwrap();
        t.db.join(team, sara, vera_protocol::Role::Member)
            .await
            .unwrap();
        let look = Look {
            colour: Colour::Coral,
            figure: Figure::Character(Character::Pebble),
        };
        let agent =
            t.db.add_agent(sara, "Elia", Some(&look), None)
                .await
                .unwrap();
        let conversation = ConversationId::new();
        t.db.start_with(sara, conversation, team, "", Reach::Private, Some(agent))
            .await
            .unwrap();
        let (computer, _) = t.db.add_computer(sara, "Portatile").await.unwrap();
        t.db.give(sara, conversation, computer).await.unwrap();
        t.db.accept_plan(sara, team).await.unwrap();
        let (id, _) =
            t.db.give_job_token(
                sara,
                computer,
                conversation,
                1,
                &Opens {
                    accounts: vec![SecretId(Uuid::now_v7())],
                    own: Vec::new(),
                },
                Duration::from_secs(60),
            )
            .await
            .unwrap()
            .unwrap();

        tokio::time::timeout(Duration::from_secs(20), t.db.remove(team, sara))
            .await
            .expect("taking them out waits for itself")
            .unwrap();
        assert!(t.db.token_lasts(sara, id).await.unwrap().is_none());
        assert!(
            t.db.spaces(sara)
                .await
                .unwrap()
                .iter()
                .all(|s| s.id != team)
        );
        assert!(
            t.db.accept_plan(sara, team).await.is_err(),
            "the yes of somebody outside"
        );
        t.end().await;
    }
}
