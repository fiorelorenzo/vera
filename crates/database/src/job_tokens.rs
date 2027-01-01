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

/// Its id, model, team, whether its author said yes to it, whether something asked is not done, and where its last turn
/// ended.
type LookedRow = (Uuid, Option<String>, Option<Uuid>, bool, bool, i64);

/// A conversation of a computer, as far as its token and accounts go.
#[derive(Debug, Clone)]
pub struct Looked {
    /// The model chosen for its agent.
    pub model: Option<String>,
    /// The team it is of, when its author has not yet said their own plan may serve it.
    pub asks: Option<SpaceId>,
    /// Something asked is not done: the token is there before the computer hears of it. What the computer has to do
    /// after that it says itself.
    pub ordered: bool,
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
    /// A token for the job of one conversation the computer holds under `lease`, naming the providers of its person.
    /// Nothing when there is no right to it any more, whatever was read before: the conversation went elsewhere, or
    /// it is a team's and the yes was taken back. What gives the right is locked until the token is made, so that
    /// whoever takes the right away waits, and then takes the token too.
    pub async fn give_job_token(
        &self,
        actor: AccountId,
        computer: ComputerId,
        conversation: ConversationId,
        lease: i64,
        providers: &[String],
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
                 expires_at)
             values ($1, $2, me(), $3, '{}', $4, $5, now() + make_interval(secs => $6))",
        )
        .bind(id)
        .bind(Token::hash(token.expose()).as_slice())
        .bind(providers)
        .bind(conversation.0)
        .bind(computer.0)
        .bind(lasts.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some((TokenId(id), token)))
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
            "select c.id, a.model, case when s.kind = 'team' then s.id end,
                    exists (select from plan_yes y where y.space_id = s.id and y.account_id = me()),
                    exists (select from command k where k.conversation_id = c.id and not k.done),
                    c.turned
             from conversation c join space s on s.id = c.space_id join agent a on a.id = c.agent_id
             where c.computer_id = $1 and c.author_id = me()",
        )
        .bind(runner.computer.0)
        .fetch_all(&mut *tx)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(id, model, team, yes, ordered, turned)| {
                let looked = Looked {
                    model,
                    asks: team.filter(|_| !yes).map(SpaceId),
                    ordered,
                    turned,
                };
                (ConversationId(id), looked)
            })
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

        let providers = ["anthropic".to_owned()];
        let lasts = Duration::from_secs(60);
        let give = |who, computer, lease| {
            t.db.give_job_token(who, computer, conversation, lease, &providers, lasts)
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
                &["anthropic".into()],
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
