//! The modes of conversations and what a person wants for new ones.

use crate::{
    Database, Error, Result,
    conversations::{append, hold, json, parsed, standing},
};
use vera_domain::access::Action;
use vera_protocol::{AccountId, ConversationId, Mode, Permissions, Refusal, What};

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
    /// does not decide what its agent may do.
    pub async fn set_mode(
        &self,
        me: AccountId,
        conversation: ConversationId,
        new: Mode,
    ) -> Result<()> {
        let mut tx = self.seen_by(me).await?;
        let talk = standing(&mut tx, conversation).await?;
        if !talk.may(Action::Write) || !talk.author() {
            return Err(Error::No(Refusal::NotAllowed));
        }
        hold(&mut tx, conversation).await?;
        let changed = sqlx::query("update conversation set mode = $2 where id = $1 and mode <> $2")
            .bind(conversation.0)
            .bind(word(new)?)
            .execute(&mut *tx)
            .await?;
        if changed.rows_affected() == 1 {
            let said = What::Mode { mode: new, by: me };
            append(&mut tx, conversation, &said).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
