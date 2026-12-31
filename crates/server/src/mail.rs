//! Mails go through plain SMTP, to whatever server the environment names: VERA_SMTP, such as
//! `smtps://user:password@smtp.example.com` or `smtp://smtp.example.com:587?tls=required`, and VERA_MAIL_FROM. Without
//! encryption only towards this machine itself: a mail carries the link that opens an account.

use crate::{config, words::Language};
use anyhow::{Context, bail};
use lettre::{
    Address, AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, MultiPart},
};
use std::time::Duration;
use webauthn_rs::prelude::Url;

/// How long the SMTP server may take to accept a mail, all of it.
const PATIENCE: Duration = Duration::from_secs(20);

pub struct Mail {
    transport: AsyncSmtpTransport<Tokio1Executor>,
    from: Mailbox,
}

/// The team somebody is invited to, and who invites them.
pub struct Team<'a> {
    pub name: &'a str,
    pub by: &'a str,
}

/// An address as it is written, or nothing when it cannot be one.
pub fn address(given: &str) -> Option<&str> {
    let given = given.trim();
    (given.len() <= 254 && given.parse::<Address>().is_ok()).then_some(given)
}

impl Mail {
    /// `None` when no SMTP server is named.
    pub fn from_env() -> anyhow::Result<Option<Self>> {
        let Ok(server) = std::env::var("VERA_SMTP") else {
            return Ok(None);
        };
        // The address may hold a password, so no error repeats it.
        let url =
            Url::parse(&server).map_err(|_| anyhow::anyhow!("VERA_SMTP is not an address"))?;
        let encrypted = url.scheme() == "smtps"
            || url
                .query_pairs()
                .any(|(name, value)| name == "tls" && value == "required");
        if !encrypted && !config::local(&url) {
            bail!("VERA_SMTP is smtps://, or smtp:// with ?tls=required");
        }
        let transport = AsyncSmtpTransport::<Tokio1Executor>::from_url(&server)
            .map_err(|_| anyhow::anyhow!("VERA_SMTP is not the address of a mail server"))?
            .build();
        let from =
            std::env::var("VERA_MAIL_FROM").context("set VERA_MAIL_FROM beside VERA_SMTP")?;
        let from = from
            .parse()
            .context("VERA_MAIL_FROM is not a mail address")?;
        Ok(Some(Self { transport, from }))
    }

    /// The link of an invitation, to the invited address alone.
    pub async fn invite(
        &self,
        to: &str,
        language: Language,
        team: Option<Team<'_>>,
        link: &str,
    ) -> anyhow::Result<()> {
        let words = language.words();
        let to: Address = to.parse().context("not a mail address")?;
        let (subject, said) = match team {
            Some(team) => {
                let fill = |text: &str| text.replace("{by}", team.by).replace("{space}", team.name);
                (fill(words.mail_team_subject), fill(words.mail_team))
            }
            None => (words.mail_account_subject.into(), words.mail_account.into()),
        };
        let plain = format!(
            "{said}\n\n{}:\n{link}\n\n{}\n",
            words.mail_open, words.mail_lasts
        );
        let html = format!(
            "<!doctype html><html lang=\"{}\"><body><p>{}</p><p><a href=\"{link}\">{}</a></p><p>{}</p></body></html>",
            language.code(),
            crate::accounts::pages::escape(&said),
            words.mail_open,
            crate::accounts::pages::escape(words.mail_lasts),
        );
        let message = Message::builder()
            .from(self.from.clone())
            .to(Mailbox::new(None, to))
            .subject(subject)
            .multipart(MultiPart::alternative_plain_html(plain, html))?;
        // The library's own `timeout` bounds only the connecting: a server that then says nothing is waited for
        // without end.
        tokio::time::timeout(PATIENCE, self.transport.send(message))
            .await
            .context("the mail server did not answer")??;
        Ok(())
    }
}
