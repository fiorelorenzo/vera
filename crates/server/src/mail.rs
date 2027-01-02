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
    /// A new device entered with the mail: what is delicate is closed to it for now.
    NewDevice(&'a str),
    Admitted(&'a str),
    Computer(&'a str),
    PasskeyAdded,
    PasskeyRemoved,
    CodeUsed,
    Stripped(&'a Removed),
    CodesMade,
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

/// What a code removed, one line for each kind of thing.
fn removed_lines(words: &Words, removed: &Removed) -> Vec<String> {
    let named = |text: &str, names: &[String]| {
        let all = names
            .iter()
            .map(|n| inert(n))
            .collect::<Vec<_>>()
            .join(", ");
        (!names.is_empty()).then(|| text.replace("{list}", &all))
    };
    let counted = |text: &str, n: u64| (n > 0).then(|| text.replace("{n}", &n.to_string()));
    [
        named(words.removed_devices, &removed.devices),
        named(words.removed_computers, &removed.computers),
        counted(words.removed_passkeys, removed.passkeys),
        counted(words.removed_outside, removed.outside),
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

    /// The six numbers, in its first line and in its subject.
    pub async fn numbers(&self, to: &str, language: Language, code: &str) -> anyhow::Result<()> {
        let words = language.words();
        let subject = words.numbers_subject.replace("{code}", code);
        let said = words.numbers.replace("{code}", code);
        let more = words.numbers_more;
        let plain = format!("{said}\n\n{more}\n");
        let html = format!("<p>{}</p><p>{}</p>", escape(&said), escape(more));
        self.send(to, language, subject, plain, &html).await
    }

    /// Tells the person of an account that a device joined it or that the ways into it changed, and what to do if it
    /// was not them.
    pub async fn notice(
        &self,
        to: &str,
        language: Language,
        notice: Notice<'_>,
    ) -> anyhow::Result<()> {
        let words = language.words();
        let (subject, said, then) = match notice {
            Notice::Device(name) => (
                words.notice_device_subject,
                words.notice_device.replace("{name}", &inert(name)),
                words.notice_not_you,
            ),
            Notice::NewDevice(name) => (
                words.notice_device_subject,
                words.notice_new_device.replace("{name}", &inert(name)),
                words.notice_new_not_you,
            ),
            Notice::Admitted(name) => (
                words.notice_ways_subject,
                words.notice_admitted.replace("{name}", &inert(name)),
                words.notice_new_not_you,
            ),
            Notice::Computer(name) => (
                words.notice_device_subject,
                words.notice_computer.replace("{name}", &inert(name)),
                words.notice_not_you,
            ),
            Notice::PasskeyAdded => (
                words.notice_ways_subject,
                words.notice_passkey_added.into(),
                words.notice_not_you,
            ),
            Notice::PasskeyRemoved => (
                words.notice_ways_subject,
                words.notice_passkey_removed.into(),
                words.notice_not_you,
            ),
            Notice::CodeUsed => (
                words.notice_ways_subject,
                words.notice_code_used.into(),
                words.notice_not_you,
            ),
            Notice::Stripped(removed) => {
                let mut said = words.stripped.to_owned();
                for line in removed_lines(words, removed) {
                    said.push(' ');
                    said.push_str(&line);
                    said.push('.');
                }
                // Who was stripped by a code has no device to open: what answers it is another code.
                (words.notice_ways_subject, said, words.stripped_not_you)
            }
            Notice::CodesMade => (
                words.notice_ways_subject,
                words.notice_codes_made.into(),
                words.notice_not_you,
            ),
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
