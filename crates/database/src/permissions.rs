//! The modes of conversations and what a person wants for new ones.

use crate::{
    Database, Error, Result,
    conversations::{append, json, parsed, remember},
};
use vera_protocol::{AccountId, ActionId, ConversationId, Mode, Permissions, Refusal, What};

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

    /// Yolo is turned on in one conversation, never as what every new one takes.
    pub async fn set_permission_defaults(
        &self,
        me: AccountId,
        defaults: &Permissions,
    ) -> Result<()> {
        if defaults.mode == Mode::Yolo {
            return Err(Error::No(Refusal::NotAllowed));
        }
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
             on conflict (account_id) do update set mode = excluded.mode, model = excluded.model",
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
}
