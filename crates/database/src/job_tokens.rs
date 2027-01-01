//! The token a computer is given with each conversation it holds, and what the conversation says when no account of
//! the person can answer. A computer never asks for one: the server gives it, keeps it going while the computer holds
//! the conversation, and takes it back the moment it does not.

use crate::{
    Database, Error, Result, Runner, TokenId,
    conversations::{append, json, parsed},
};
use sqlx::{PgConnection, types::Uuid};
use std::{
    collections::{HashMap, HashSet},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use vera_protocol::{AccountId, ComputerId, ConversationId, Fault, Notice, Refusal, SpaceId, What};
use vera_vault::Token;

/// Its id, model, team, whether its author said yes to it, whether it is busy, and where its last turn ended.
type LookedRow = (Uuid, Option<String>, Option<Uuid>, bool, bool, i64);

/// A conversation of a computer, as far as its token and accounts go.
#[derive(Debug, Clone)]
pub struct Looked {
    /// The model chosen for its agent.
    pub model: Option<String>,
    /// The team it is of, when its author has not yet said their own plan may serve it.
    pub asks: Option<SpaceId>,
    /// Something is to be said: words or an answer wait for the computer, or a turn is under way.
    pub busy: bool,
    /// The event its last turn ended with.
    pub turned: i64,
}

/// Whether the conversation already says of a limit of `provider` that has not ended.
async fn limit_said(
    tx: &mut PgConnection,
    conversation: ConversationId,
    provider: &str,
    other: bool,
) -> Result<bool> {
    let bodies: Vec<String> = sqlx::query_scalar(
        "select body from event where conversation_id = $1 and what = 'work' and body like '{\"what\":\"notice\"%'
         order by n desc limit 50",
    )
    .bind(conversation.0)
    .fetch_all(tx)
    .await?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_millis());
    for body in bodies {
        if let What::Notice {
            notice:
                Notice::Account {
                    provider: of,
                    fault:
                        Fault::Limited {
                            back_at: Some(back_at),
                        },
                    other: said,
                },
        } = parsed(&body)?
            && of == provider
            && said == other
            && u128::try_from(back_at).is_ok_and(|back_at| back_at > now)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

impl Database {
    /// A token for the job of one conversation the computer holds, naming the providers of its person.
    pub async fn give_job_token(
        &self,
        actor: AccountId,
        computer: ComputerId,
        conversation: ConversationId,
        providers: &[String],
        lasts: Duration,
    ) -> Result<(TokenId, Token)> {
        let token = Token::new()?;
        let id = Uuid::now_v7();
        let mut tx = self.seen_by(actor).await?;
        let given = sqlx::query(
            "insert into runner_token (id, token, account_id, providers, secrets, conversation_id, computer_id,
                 expires_at)
             select $1, $2, me(), $3, '{}', c.id, c.computer_id, now() + make_interval(secs => $6)
             from conversation c where c.id = $4 and c.computer_id = $5 and c.author_id = me()",
        )
        .bind(id)
        .bind(Token::hash(token.expose()).as_slice())
        .bind(providers)
        .bind(conversation.0)
        .bind(computer.0)
        .bind(lasts.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        if given.rows_affected() != 1 {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok((TokenId(id), token))
    }

    /// Keeps these tokens of jobs going, naming these providers now. Those of an earlier connection run out by
    /// themselves.
    pub async fn keep_job_tokens(
        &self,
        actor: AccountId,
        ids: &[TokenId],
        providers: &[String],
        lasts: Duration,
    ) -> Result<()> {
        let ids: Vec<Uuid> = ids.iter().map(|id| id.0).collect();
        let mut tx = self.seen_by(actor).await?;
        // Made anew in the record, so that no token ever reaches past the half day the table allows.
        sqlx::query(
            "update runner_token set providers = $2, made_at = now(), expires_at = now() + make_interval(secs => $3)
             where id = any($1) and expires_at > now()",
        )
        .bind(ids)
        .bind(providers)
        .bind(lasts.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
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

    /// Takes back the tokens of what the computer holds no more, and clears the ones that ran out.
    pub async fn drop_job_tokens(
        &self,
        actor: AccountId,
        computer: ComputerId,
        held: &[ConversationId],
    ) -> Result<()> {
        let held: Vec<Uuid> = held.iter().map(|c| c.0).collect();
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "delete from runner_token where computer_id = $1 and (conversation_id <> all($2) or expires_at <= now())",
        )
        .bind(computer.0)
        .bind(held)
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
            "select c.id, a.model, case when s.kind = 'team' then s.id end,
                    exists (select from plan_yes y where y.space_id = s.id and y.account_id = me()),
                    exists (select from command k where k.conversation_id = c.id and not k.done)
                    or exists (select from event e where e.conversation_id = c.id and e.n > c.turned
                        and e.what in ('began', 'ended', 'work')
                        -- Words given stay of the turn until it ends: a computer has done with their order before it says
                        -- the agent read them. What else the server or a person wrote is not the computer at work.
                        and coalesce(e.body, '') !~ '^.\"what\":\"(notice|aside|removed|held|unread|stop)\"'),
                    c.turned
             from conversation c join space s on s.id = c.space_id join agent a on a.id = c.agent_id
             where c.computer_id = $1 and c.author_id = me()",
        )
        .bind(runner.computer.0)
        .fetch_all(&mut *tx)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, model, team, yes, busy, turned)| {
                let looked = Looked {
                    model,
                    asks: team.filter(|_| !yes).map(SpaceId),
                    busy,
                    turned,
                };
                (ConversationId(id), looked)
            })
            .collect())
    }

    /// The person's yes to their own plan serving their words in the team's conversations.
    pub async fn accept_plan(&self, actor: AccountId, space: SpaceId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        let team: bool = sqlx::query_scalar(
            "select exists (select from space where id = $1 and kind = 'team' and my_role(id) is not null)",
        )
        .bind(space.0)
        .fetch_one(&mut *tx)
        .await?;
        if !team {
            return Err(Error::No(Refusal::Unknown));
        }
        sqlx::query(
            "insert into plan_yes (account_id, space_id) values (me(), $1) on conflict do nothing",
        )
        .bind(space.0)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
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
                    other,
                },
        } = &what
            && limit_said(&mut tx, conversation, provider, *other).await?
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
    use crate::{Thing, fresh::Fresh};
    use vera_protocol::{Colour, Eyes, Look, Mark, Reach, Shape, SpaceKind};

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
            shape: Shape::Circle,
            mark: Mark::Eyes(Eyes::Two),
        };
        let agent = t.db.add_agent(sara, "Elia", &look, None).await.unwrap();
        let conversation = ConversationId::new();
        t.db.start_with(sara, conversation, own.id, "", Reach::Private, Some(agent))
            .await
            .unwrap();
        let (first, _) = t.db.add_computer(sara, "Portatile").await.unwrap();
        let (second, _) = t.db.add_computer(sara, "Fisso").await.unwrap();
        t.db.give(sara, conversation, first).await.unwrap();

        let providers = ["anthropic".to_owned()];
        let lasts = Duration::from_secs(60);
        let give = |who, computer| {
            t.db.give_job_token(who, computer, conversation, &providers, lasts)
        };
        assert!(give(sara, second).await.is_err(), "not the one it is on");
        assert!(give(luca, first).await.is_err(), "somebody else's");
        let (id, token) = give(sara, first).await.unwrap();
        let grant =
            t.db.token_grant(token.expose(), &Thing::Provider("anthropic".into()))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            (grant.account, grant.conversation),
            (sara, Some(conversation))
        );

        // Kept going it lasts again, and it never names what was taken out.
        t.db.keep_job_tokens(
            sara,
            &[id],
            &["openai".to_owned()],
            Duration::from_secs(600),
        )
        .await
        .unwrap();
        assert!(t.db.token_lasts(sara, id).await.unwrap().unwrap() > lasts);
        let gone =
            t.db.token_grant(token.expose(), &Thing::Provider("anthropic".into()))
                .await
                .unwrap();
        assert!(gone.is_none());

        // Moved to another computer, it is taken back at once.
        t.db.give(sara, conversation, second).await.unwrap();
        assert!(t.db.token_lasts(sara, id).await.unwrap().is_none());
        // Nor held for one the computer no longer holds.
        let (id, _) = give(sara, second).await.unwrap();
        t.db.drop_job_tokens(sara, second, &[]).await.unwrap();
        assert!(t.db.token_lasts(sara, id).await.unwrap().is_none());
        t.end().await;
    }
}
