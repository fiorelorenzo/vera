//! Which models do each kind of work: what a person chose for themselves, and for an agent of theirs that has its own.

use crate::{
    Database, Error, Result,
    conversations::{json, parsed},
};
use sqlx::types::Uuid;
use vera_protocol::{AccountId, AgentId, LONGEST_CHAIN, ModelChoice, Refusal};

/// The longest name of a model, as omp names it.
const LONGEST_MODEL: usize = 200;

/// A profile as the database writes it, which is as the protocol does, without the quotes.
fn word(choice: &ModelChoice) -> Result<String> {
    Ok(json(&choice.profile)?.trim_matches('"').to_owned())
}

/// A chain is a first choice and its reserves, each named once.
fn fits(choice: &ModelChoice) -> bool {
    choice.chains.values().all(|chain| {
        (1..=LONGEST_CHAIN).contains(&chain.len())
            && chain.iter().enumerate().all(|(at, pick)| {
                (1..=LONGEST_MODEL).contains(&pick.model.len()) && !chain[..at].contains(pick)
            })
    })
}

impl Database {
    /// Every choice of the person: their own, under no agent, and those of the agents that have one.
    pub async fn model_choices(
        &self,
        me: AccountId,
    ) -> Result<Vec<(Option<AgentId>, ModelChoice)>> {
        let mut tx = self.seen_by(me).await?;
        let rows: Vec<(Option<Uuid>, String, String)> = sqlx::query_as(
            "select agent_id, profile, chains from model_choice where account_id = me()",
        )
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .map(|(agent, profile, chains)| {
                let choice = ModelChoice {
                    profile: parsed(&format!("\"{profile}\""))?,
                    chains: parsed(&chains)?,
                };
                Ok((agent.map(AgentId), choice))
            })
            .collect()
    }

    /// What the person chose, for themselves or for an agent they can see.
    pub async fn set_model_choice(
        &self,
        me: AccountId,
        agent: Option<AgentId>,
        choice: &ModelChoice,
    ) -> Result<()> {
        if !fits(choice) {
            return Err(Error::No(Refusal::TooLong));
        }
        let mut tx = self.seen_by(me).await?;
        if let Some(agent) = agent {
            let there: bool = sqlx::query_scalar("select exists (select from agent where id = $1)")
                .bind(agent.0)
                .fetch_one(&mut *tx)
                .await?;
            if !there {
                return Err(Error::No(Refusal::Unknown));
            }
        }
        sqlx::query(
            "insert into model_choice (account_id, agent_id, profile, chains) values (me(), $1, $2, $3)
             on conflict (account_id, agent_id)
             do update set profile = excluded.profile, chains = excluded.chains, made_at = now()",
        )
        .bind(agent.map(|a| a.0))
        .bind(word(choice)?)
        .bind(json(&choice.chains)?)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Whether the person's chains go on with what is paid by use when their plans cannot. Not until they say so.
    pub async fn paid_goes_on(&self, me: AccountId) -> Result<bool> {
        let mut tx = self.seen_by(me).await?;
        let on: Option<bool> = sqlx::query_scalar(
            "select paid_goes_on from model_choice where account_id = me() and agent_id is null",
        )
        .fetch_optional(&mut *tx)
        .await?;
        Ok(on.unwrap_or_default())
    }

    /// The person says it, with nothing else of their choice changed.
    pub async fn set_paid_goes_on(&self, me: AccountId, on: bool) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        // `made_at` moves too: what someone else turned on in a taken over account goes with the rest they chose.
        sqlx::query(
            "insert into model_choice (account_id, profile, chains, paid_goes_on) values (me(), $1, '{}', $2)
             on conflict (account_id, agent_id)
             do update set paid_goes_on = excluded.paid_goes_on, made_at = now()",
        )
        .bind(word(&ModelChoice::default())?)
        .bind(on)
        .execute(&mut *tx)
        .await?;
        // A no takes back every yes, those given for one job too.
        if !on {
            sqlx::query(
                "update conversation set paid_until = null where author_id = me() and paid_until is not null",
            )
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// The agent works with the person's own choice again.
    pub async fn remove_model_choice(&self, me: AccountId, agent: AgentId) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        sqlx::query("delete from model_choice where account_id = me() and agent_id = $1")
            .bind(agent.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }
}
