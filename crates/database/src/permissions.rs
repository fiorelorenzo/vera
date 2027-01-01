//! The modes of conversations and what a person wants for new ones.

use sqlx::types::Uuid;

use crate::{
    Database, Error, Result,
    conversations::{append, json, parsed, remember},
};
use vera_protocol::{
    AccountId, ActionId, ConversationId, JobFolder, Mode, Permissions, Refusal, What,
};

/// As the database writes a mode, which is as the protocol does, without the quotes.
fn word(mode: Mode) -> Result<String> {
    Ok(json(&mode)?.trim_matches('"').to_owned())
}

pub(crate) fn mode(word: &str) -> Result<Mode> {
    parsed(&format!("\"{word}\""))
}

impl Database {
    /// What new conversations of the person take.
    pub async fn permission_defaults(&self, me: AccountId) -> Result<Permissions> {
        let mut tx = self.seen_by(me).await?;
        let kept: Option<(String, Option<String>)> =
            sqlx::query_as("select mode, model from permission_default where account_id = me()")
                .fetch_optional(&mut *tx)
                .await?;
        match kept {
            Some((word, model)) => Ok(Permissions {
                mode: mode(&word)?,
                model,
            }),
            None => Ok(Permissions::default()),
        }
    }

    /// What new conversations take. Yolo among them holds only where nobody else writes, which the database sees to.
    pub async fn set_permission_defaults(
        &self,
        me: AccountId,
        defaults: &Permissions,
    ) -> Result<()> {
        if defaults
            .model
            .as_ref()
            .is_some_and(|m| m.chars().count() > 200 || m.is_empty())
        {
            return Err(Error::No(Refusal::TooLong));
        }
        let mut tx = self.seen_by(me).await?;
        sqlx::query(
            "insert into permission_default (account_id, mode, model) values (me(), $1, $2)
             on conflict (account_id)
             do update set mode = excluded.mode, model = excluded.model, made_at = now()",
        )
        .bind(word(defaults.mode)?)
        .bind(&defaults.model)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Changes the mode of a conversation, said in it when it changes. Its author alone: a colleague writes in it and
    /// does not decide what its agent may do. The same `action` counts once, and a mode that lets more by than asking
    /// is not set when the mode changed after event `after`: the person chose without having seen that.
    pub async fn set_mode(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        new: Mode,
        after: i64,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let stale: bool =
            sqlx::query_scalar("select mode_changed > $2 from conversation where id = $1")
                .bind(conversation.0)
                .bind(after)
                .fetch_one(&mut *tx)
                .await?;
        let word = word(new)?;
        if !(stale && new != Mode::Ask) {
            let changed =
                sqlx::query("update conversation set mode = $2 where id = $1 and mode <> $2")
                    .bind(conversation.0)
                    .bind(&word)
                    .execute(&mut *tx)
                    .await?;
            if changed.rows_affected() == 1 {
                let said = What::Mode { mode: new, by: me };
                let n = append(&mut tx, conversation, &said).await?;
                sqlx::query("update conversation set mode_changed = $2 where id = $1")
                    .bind(conversation.0)
                    .bind(n)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        remember(&mut tx, conversation, action, None).await?;
        tx.commit().await?;
        Ok(())
    }

    /// Chooses where the agent of a conversation works from its next words: a folder of the computer that has it, of any
    /// of the person's while none does, or with none the computer's usual one. Its author alone, and the same `action`
    /// counts once. Whether the folder is shared is the computer's to say when the words reach it. Another folder is
    /// another place: what the person let by in one is not let by in the other, and the mode goes back to theirs, said in
    /// the conversation when that changes it.
    pub async fn set_folder(
        &self,
        me: AccountId,
        conversation: ConversationId,
        action: ActionId,
        folder: Option<JobFolder>,
    ) -> Result<()> {
        let Some((mut tx, _)) = self.acting(me, conversation, action).await? else {
            return Ok(());
        };
        let before: Option<(Option<Uuid>, String)> =
            sqlx::query_as("select computer_id, path from job_folder where conversation_id = $1")
                .bind(conversation.0)
                .fetch_optional(&mut *tx)
                .await?;
        let after = folder
            .as_ref()
            .map(|folder| (Some(folder.computer.0), folder.path.clone()));
        if before == after {
            remember(&mut tx, conversation, action, None).await?;
            tx.commit().await?;
            return Ok(());
        }
        let reset: Option<String> = sqlx::query_scalar(
            "update conversation set mode = default_mode() where id = $1 and mode <> default_mode()
             returning mode",
        )
        .bind(conversation.0)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(reset) = reset {
            let said = What::Mode {
                mode: mode(&reset)?,
                by: me,
            };
            let n = append(&mut tx, conversation, &said).await?;
            sqlx::query("update conversation set mode_changed = $2 where id = $1")
                .bind(conversation.0)
                .bind(n)
                .execute(&mut *tx)
                .await?;
        }
        match folder {
            Some(folder) => {
                if folder.path.is_empty() || folder.path.chars().count() > 4096 {
                    return Err(Error::No(Refusal::TooLong));
                }
                let kept = sqlx::query(
                    "insert into job_folder (conversation_id, account_id, computer_id, path)
                     select c.id, me(), k.id, $3 from conversation c
                         join computer k on k.id = $2 and k.account_id = me()
                     where c.id = $1 and coalesce(c.computer_id, k.id) = k.id
                     on conflict (conversation_id)
                         do update set computer_id = excluded.computer_id, path = excluded.path",
                )
                .bind(conversation.0)
                .bind(folder.computer.0)
                .bind(folder.path)
                .execute(&mut *tx)
                .await?;
                if kept.rows_affected() == 0 {
                    return Err(Error::No(Refusal::Unknown));
                }
            }
            None => {
                sqlx::query("delete from job_folder where conversation_id = $1")
                    .bind(conversation.0)
                    .execute(&mut *tx)
                    .await?;
            }
        }
        remember(&mut tx, conversation, action, None).await?;
        tx.commit().await?;
        Ok(())
    }
}
