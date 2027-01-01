//! Mails go through plain SMTP, to whatever server the environment names: VERA_SMTP, such as
//! `smtps://user:password@smtp.example.com` or `smtp://smtp.example.com:587?tls=required`, and VERA_MAIL_FROM. Without
//! encryption only towards this machine itself: a mail carries the link that opens an account.

use crate::{
    accounts::pages::escape,
    config,
    words::{Language, Words},
};
use anyhow::{Context, bail};
use lettre::{
    Address, AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, MultiPart},
};
use std::time::Duration;
use vera_database::Removed;
use webauthn_rs::prelude::Url;

/// How long the SMTP server may take to accept a mail, all of it.
const PATIENCE: Duration = Duration::from_secs(20);

pub struct Mail {
    transport: AsyncSmtpTransport<Tokio1Executor>,
    from: Mailbox,
}

/// What happened to an account that its person has to know of: if it was not them, this mail is how they learn.
pub enum Notice<'a> {
    Device(&'a str),
    Computer(&'a str),
    PasskeyAdded,
    PasskeyRemoved,
    OutsideAdded(&'a str),
    OutsideRemoved(&'a str),
    CodeUsed,
    CameBack,
    Released(&'a Removed),
    Stripped(&'a Removed),
    CodesMade,
    Stopped,
}

/// A name that a person chose, as it is written in a mail: a mail program makes a link of anything that looks like
/// one, so that a name could be a way to somewhere else. A character of no width between its parts stops that and
/// changes nothing to the eye.
pub fn inert(name: &str) -> String {
    const JOINER: char = '\u{2060}';
    let mut written = String::with_capacity(name.len());
    for c in name.chars() {
        match c {
            '.' | ':' | '/' => written.extend([JOINER, c, JOINER]),
            '@' => written.extend([JOINER, c, JOINER]),
            c => written.push(c),
        }
    }
    written
}

/// What a way of before removed, one line for each kind of thing. `name` writes a name somebody chose.
pub fn removed_lines(
    words: &Words,
    removed: &Removed,
    name: impl Fn(&str) -> String,
) -> Vec<String> {
    let named = |text: &str, names: &[String]| {
        let all = names.iter().map(|n| name(n)).collect::<Vec<_>>().join(", ");
        (!names.is_empty()).then(|| text.replace("{list}", &all))
    };
    let counted = |text: &str, n: u64| (n > 0).then(|| text.replace("{n}", &n.to_string()));
    [
        named(words.removed_devices, &removed.devices),
        named(words.removed_computers, &removed.computers),
        counted(words.removed_passkeys, removed.passkeys),
        counted(words.removed_outside, removed.outside),
        named(words.removed_models, &removed.models),
        named(words.removed_vault, &removed.vault),
        named(words.removed_agents, &removed.agents),
        counted(words.removed_invites, removed.invites),
        counted(words.removed_teams, removed.teams),
    ]
    .into_iter()
    .flatten()
    .collect()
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
        let (subject, said) = match team {
            Some(team) => {
                let (by, space) = (inert(team.by), inert(team.name));
                let fill = |text: &str| text.replace("{by}", &by).replace("{space}", &space);
                (fill(words.mail_team_subject), fill(words.mail_team))
            }
            None => (words.mail_account_subject.into(), words.mail_account.into()),
        };
        let plain = format!(
            "{said}\n\n{}:\n{link}\n\n{}\n",
            words.mail_open, words.mail_lasts
        );
        let html = format!(
            "<p>{}</p><p><a href=\"{link}\">{}</a></p><p>{}</p>",
            escape(&said),
            words.mail_open,
            escape(words.mail_lasts),
        );
        self.send(to, language, subject, plain, &html).await
    }

    /// Somebody asked to get back into the account: nothing lets in yet, and `stop` says it was not them.
    pub async fn way_back_asked(
        &self,
        to: &str,
        language: Language,
        stop: &str,
    ) -> anyhow::Result<()> {
        let words = language.words();
        let (subject, said) = (words.back_asked_subject, words.back_asked);
        let not_me = words.back_not_me;
        let plain = format!("{said}\n\n{not_me}:\n{stop}\n");
        let html = format!(
            "<p>{}</p><p><a href=\"{stop}\">{}</a></p>",
            escape(said),
            escape(not_me)
        );
        self.send(to, language, subject.into(), plain, &html).await
    }

    /// The wait is over: the link that lets back in, and still the one that says no.
    pub async fn way_back_link(
        &self,
        to: &str,
        language: Language,
        link: &str,
        stop: &str,
    ) -> anyhow::Result<()> {
        let words = language.words();
        let (subject, said) = (words.back_link_subject, words.back_link);
        let (open, not_me) = (words.back_open, words.back_not_me);
        let plain = format!("{said}\n\n{open}:\n{link}\n\n{not_me}:\n{stop}\n");
        let html = format!(
            "<p>{}</p><p><a href=\"{link}\">{}</a></p><p><a href=\"{stop}\">{}</a></p>",
            escape(said),
            escape(open),
            escape(not_me)
        );
        self.send(to, language, subject.into(), plain, &html).await
    }

    /// Tells the person of an account that a device joined it or that the ways into it changed, and what to do if it
    /// was not them. `only_outside` names the provider when a sign-in there was all the change asked for: that is less
    /// than a passkey, and the person should know.
    pub async fn notice(
        &self,
        to: &str,
        language: Language,
        notice: Notice<'_>,
        only_outside: Option<&str>,
    ) -> anyhow::Result<()> {
        let words = language.words();
        let stripped = matches!(notice, Notice::Stripped(_));
        let (subject, said) = match notice {
            Notice::Device(name) => (
                words.notice_device_subject,
                words.notice_device.replace("{name}", &inert(name)),
            ),
            Notice::Computer(name) => (
                words.notice_device_subject,
                words.notice_computer.replace("{name}", &inert(name)),
            ),
            Notice::PasskeyAdded => (words.notice_ways_subject, words.notice_passkey_added.into()),
            Notice::PasskeyRemoved => (
                words.notice_ways_subject,
                words.notice_passkey_removed.into(),
            ),
            Notice::OutsideAdded(provider) => (
                words.notice_ways_subject,
                words.notice_outside_added.replace("{provider}", provider),
            ),
            Notice::OutsideRemoved(provider) => (
                words.notice_ways_subject,
                words.notice_outside_removed.replace("{provider}", provider),
            ),
            Notice::CodeUsed => (words.notice_ways_subject, words.notice_code_used.into()),
            Notice::CameBack => (words.notice_ways_subject, words.notice_came_back.into()),
            Notice::Released(removed) | Notice::Stripped(removed) => {
                let mut said = if stripped {
                    words.stripped
                } else {
                    words.released
                }
                .to_owned();
                for line in removed_lines(words, removed, inert) {
                    said.push(' ');
                    said.push_str(&line);
                    said.push('.');
                }
                (words.notice_ways_subject, said)
            }
            Notice::CodesMade => (words.notice_ways_subject, words.notice_codes_made.into()),
            Notice::Stopped => (words.notice_ways_subject, words.notice_stopped.into()),
        };
        let said = match only_outside {
            Some(provider) => {
                let only = words.notice_only_outside.replace("{provider}", provider);
                format!("{said} {only}")
            }
            None => said,
        };
        // Who was stripped by a code has no device to open: what answers it is another code.
        let then = if stripped {
            words.stripped_not_you
        } else {
            words.notice_not_you
        };
        let plain = format!("{said}\n\n{then}\n");
        let html = format!("<p>{}</p><p>{}</p>", escape(&said), escape(then));
        self.send(to, language, subject.into(), plain, &html).await
    }

    /// One mail, in plain text and in simple HTML.
    async fn send(
        &self,
        to: &str,
        language: Language,
        subject: String,
        plain: String,
        body: &str,
    ) -> anyhow::Result<()> {
        let to: Address = to.parse().context("not a mail address")?;
        let html = format!(
            "<!doctype html><html lang=\"{}\"><body>{body}</body></html>",
            language.code()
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
