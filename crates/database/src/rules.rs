//! The rules of a person: after the same act was let by a few times, one line proposes to let it pass, and only their
//! yes there makes a rule. A rule is one act of one agent in one folder of one computer, for a while, and they take it
//! back when they like.

use sqlx::{PgConnection, types::Uuid};

use crate::{
    Database, Error, Result, Runner,
    conversations::{append, json, parsed, remember},
};
use vera_protocol::{
    AccountId, Act, ActionId, AgentId, ConversationId, Decision, RULE_DAYS, Refusal, RequestId,
    Rule, RuleId, Same, What, YESES, runner::Allowed,
};

/// A yes or a no to a call that a rule could cover, counted in the transaction that answers it: a no starts the
/// count again, and enough yeses propose the rule in the conversation.
pub(crate) async fn answered(
    tx: &mut PgConnection,
    conversation: ConversationId,
    request: RequestId,
    decision: Decision,
) -> Result<()> {
    let found: Option<(String, Uuid, Uuid)> = sqlx::query_as(
        "select r.same, c.computer_id, c.agent_id from request r join conversation c on c.id = r.conversation_id
         where r.id = $1 and r.same is not null and c.computer_id is not null and c.agent_id is not null",
    )
    .bind(request.0)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((same, computer, agent)) = found else {
        return Ok(());
    };
    let same: Same = parsed(&same)?;
    if decision == Decision::Deny {
        sqlx::query(
            "update permission_rule set yeses = 0
             where computer_id = $1 and folder = $2 and key = $3 and agent_id = $4",
        )
        .bind(computer)
        .bind(&same.folder)
        .bind(&same.key)
        .bind(agent)
        .execute(&mut *tx)
        .await?;
        return Ok(());
    }
    // One that ended starts over, as one never given.
    let (yeses, open): (i32, bool) = sqlx::query_as(
        "insert into permission_rule as r (account_id, computer_id, folder, key, act, yeses, agent_id, seen)
         values (me(), $1, $2, $3, $4, 1, $5, $6)
         on conflict (account_id, computer_id, agent_id, folder, key) do update set
             act = excluded.act,
             seen = excluded.seen,
             yeses = case when r.until <= now() then 1 else r.yeses + 1 end,
             used = case when r.until <= now() then 0 else r.used end,
             declined = r.declined and r.until > now(),
             until = case when r.until > now() then r.until end
         returning yeses, until is null",
    )
    .bind(computer)
    .bind(&same.folder)
    .bind(&same.key)
    .bind(json(&same.act)?)
    .bind(agent)
    .bind(&same.seen)
    .fetch_one(&mut *tx)
    .await?;
    // Proposed at the third, and one ignored again three later: never at every card.
    if !open || yeses.unsigned_abs() % YESES != 0 {
        return Ok(());
    }
    let until: i64 = sqlx::query_scalar(
        "update request set offer_until = now() + make_interval(days => $2)
         where id = $1 returning (extract(epoch from offer_until) * 1000)::bigint",
    )
    .bind(request.0)
    .bind(RULE_DAYS.cast_signed())
    .fetch_one(&mut *tx)
    .await?;
    // By its name alone: a guest the conversation is shown to later reads no path of the person's computer.
    let folder = same
        .folder
        .rsplit(['/', '\\'])
        .find(|step| !step.is_empty());
    let offered = What::Offered {
        request,
        act: same.act,
        folder: folder.unwrap_or_default().to_owned(),
        until,
    };
    append(tx, conversation, &offered).await?;
    Ok(())
}

impl Database {
    /// The yes or no of the author to a rule proposed in their conversation. A yes lets the act pass until the day the
    /// line said; a no keeps it from being proposed again until then.
    pub async fn answer_offer(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        request: RequestId,
        given: bool,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        type Offered = (String, Option<Uuid>, Option<Uuid>, Option<bool>);
        let found: Option<Offered> = sqlx::query_as(
            "select r.same, c.computer_id, c.agent_id, r.offer_until > now()
             from request r join conversation c on c.id = r.conversation_id
             where r.id = $1 and r.conversation_id = $2 and r.same is not null",
        )
        .bind(request.0)
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        let (same, computer, agent) = match found {
            Some((same, Some(computer), Some(agent), Some(true))) => {
                (parsed::<Same>(&same)?, computer, agent)
            }
            // Answered, or too old to be of the day it said.
            Some(_) => return Err(Error::No(Refusal::Answered)),
            None => return Err(Error::No(Refusal::Unknown)),
        };
        sqlx::query(
            "insert into permission_rule as r (account_id, computer_id, folder, key, act, until, declined, agent_id, seen)
             select me(), $1, $2, $3, $4, offer_until, not $6, $7, $8 from request where id = $5
             on conflict (account_id, computer_id, agent_id, folder, key) do update set
                 act = excluded.act, seen = excluded.seen, until = excluded.until, declined = excluded.declined,
                 yeses = 0, used = 0, made_at = now()",
        )
        .bind(computer)
        .bind(&same.folder)
        .bind(&same.key)
        .bind(json(&same.act)?)
        .bind(request.0)
        .bind(given)
        .bind(agent)
        .bind(&same.seen)
        .execute(&mut *tx)
        .await?;
        sqlx::query("update request set offer_until = null where id = $1")
            .bind(request.0)
            .execute(&mut *tx)
            .await?;
        append(&mut tx, conversation, &What::Ruled { request, given }).await?;
        remember(&mut tx, conversation, action, None).await?;
        tx.commit().await?;
        Ok(())
    }

    /// The rules of the person that hold now, the newest first.
    pub async fn rules(&self, me: AccountId) -> Result<Vec<Rule>> {
        let mut tx = self.seen_by(me).await?;
        type Row = (Uuid, String, String, String, i64, i64, String);
        let rows: Vec<Row> = sqlx::query_as(
            "select r.id, r.act, r.folder, k.name, (extract(epoch from r.until) * 1000)::bigint, r.used, a.name
             from permission_rule r join computer k on k.id = r.computer_id join agent a on a.id = r.agent_id
             where r.until > now() and not r.declined
             order by r.made_at desc, r.id",
        )
        .fetch_all(&mut *tx)
        .await?;
        rows.into_iter()
            .map(|(id, act, folder, computer, until, used, agent)| {
                Ok(Rule {
                    id: RuleId(id),
                    act: parsed::<Act>(&act)?,
                    folder,
                    computer,
                    agent,
                    until,
                    used: used.unsigned_abs(),
                })
            })
            .collect()
    }

    /// Takes a rule back: from the next call the act is asked again. False when it is not one of theirs.
    pub async fn forget_rule(&self, me: AccountId, rule: RuleId) -> Result<bool> {
        let mut tx = self.seen_by(me).await?;
        let gone = sqlx::query("delete from permission_rule where id = $1")
            .bind(rule.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(gone.rows_affected() == 1)
    }

    /// The rules that hold on a computer, for it to apply.
    pub async fn rules_of(&self, runner: Runner) -> Result<Vec<Allowed>> {
        let mut tx = self.seen_by(runner.account).await?;
        let rows: Vec<(Uuid, Uuid, String, String, String, i64)> = sqlx::query_as(
            "select id, agent_id, folder, key, seen, (extract(epoch from until) * 1000)::bigint from permission_rule
             where computer_id = $1 and until > now() and not declined order by id",
        )
        .bind(runner.computer.0)
        .fetch_all(&mut *tx)
        .await?;
        Ok(rows
            .into_iter()
            .map(|(rule, agent, folder, key, seen, until)| Allowed {
                rule: RuleId(rule),
                agent: AgentId(agent),
                folder,
                key,
                seen,
                until,
            })
            .collect())
    }
}
