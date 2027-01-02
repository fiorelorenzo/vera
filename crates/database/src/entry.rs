//! Getting in with the mail or an outside account: the six numbers, the session of a device, and what of it is held.
//!
//! Whoever reads the mail of a person can get in, so a new device of a known account is held: it reads conversations at
//! once, and neither uses passwords and connected accounts nor changes who gets in until a device from before says yes,
//! or for [`HELD_DAYS`]. A passkey, a code and the machine the server is on hold nothing: they are not the mailbox.
//! What a held device may do is decided by the server; here it lets in no computer and gets no token.

use crate::{Database, Result, secret, words::Word};
use sha2::{Digest, Sha256};
use sqlx::types::Uuid;
use vera_protocol::{AccountId, DeviceKind, SessionId, System};

/// How long a new device waits with the delicate things closed, and how long a code guards what it was used on.
pub const HELD_DAYS: i32 = 7;
/// How long the word of a device that signed itself out brings it back.
pub const KNOWN_DAYS: i32 = 90;
/// Wrong numbers that may be typed before the ones mailed are gone.
const TRIES: i32 = 5;
/// Sets of numbers one address is sent in a day, whoever asks and whichever server is asked: the most mails a
/// stranger can put there, and with [`TRIES`] each at most fifty guesses a day at one mailbox, of a million.
pub const SETS_A_DAY: i64 = 10;
/// Sets a person who is in is sent in a day to prove their mailbox again. Counted by account and apart from the ones
/// above, so that whatever a stranger asks keeps nobody who is in from theirs.
pub const PROOFS_A_DAY: i64 = 5;

/// Numbers to be mailed, counted already.
#[derive(Debug)]
pub struct Numbers {
    pub code: String,
    sent: Uuid,
}

/// What typing six numbers came to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Typed {
    /// They were right, for this address. Typed again they are still right, while they live.
    Right(String),
    Wrong,
    /// Too many wrong ones, too late, or never sent: new ones are asked for.
    Over,
}

/// The session of a device that just entered.
#[derive(Debug)]
pub struct Entered {
    pub session: SessionId,
    pub token: String,
    /// Until when what is delicate is closed to it, in milliseconds since 1970.
    pub held_until: Option<i64>,
}

/// What the question to the devices of before says of a new one, kept only while it waits.
#[derive(Debug, Clone, Default)]
pub struct Origin {
    pub system: Option<System>,
    /// As two devices are compared, when there is something to compare.
    pub network: Option<String>,
}

/// Of the numbers with their owner, so that the same six of two are not the same line.
fn hash(asked_by: &str, code: &str) -> [u8; 32] {
    Sha256::new()
        .chain_update(secret::hash(asked_by))
        .chain_update(code)
        .finalize()
        .into()
}

/// Six numbers, each as likely as another.
fn six() -> String {
    const MOST: u32 = 1_000_000;
    loop {
        let drawn = getrandom::u32().expect("the system gives no random numbers");
        // Past the last whole round of the million the first ones would be more likely.
        if drawn < u32::MAX / MOST * MOST {
            return format!("{:06}", drawn % MOST);
        }
    }
}

impl Database {
    /// The address of this typed one as it is kept, of an account or else of an invitation, however its letters
    /// are written: where its mail goes, so that whoever types another writing of it reads nothing.
    pub async fn mailbox_of(&self, typed: &str) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(
            r#"select email from (
                   select email, 0 as rank from account where lower(email) = lower($1)
                   union all
                   select email, 1 from invite where lower(email) = lower($1) and expires_at > now()
               ) found
               order by rank, lower(email collate "C") = lower($1 collate "C") desc
               limit 1"#,
        )
        .bind(typed)
        .fetch_optional(&self.gate)
        .await?)
    }

    /// Six new numbers for `email`, that only `asked_by` may type, in the place of any it asked for before. `proving`
    /// is the person and their device, when somebody who is in asked for them. Nothing once the day's mails are used up.
    pub async fn new_numbers(
        &self,
        asked_by: &str,
        email: &str,
        proving: Option<(AccountId, SessionId)>,
    ) -> Result<Option<Numbers>> {
        let code = six();
        sqlx::query("delete from numbers where expires_at < now()")
            .execute(&self.gate)
            .await?;
        sqlx::query("delete from numbers_sent where sent_at <= now() - interval '1 day'")
            .execute(&self.gate)
            .await?;
        let (counted, most) = match proving {
            Some((account, _)) => (format!("account {}", account.0), PROOFS_A_DAY),
            None => (format!("mail {}", email.to_lowercase()), SETS_A_DAY),
        };
        let counted = secret::hash(&counted);
        let mut tx = self.gate.begin().await?;
        // Of several at once, each counts those before it.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended(encode($1, 'hex'), 0))")
            .bind(counted.as_slice())
            .execute(&mut *tx)
            .await?;
        let today: i64 = sqlx::query_scalar(
            "select count(*) from numbers_sent
             where counted = $1 and sent_at > now() - interval '1 day'",
        )
        .bind(counted.as_slice())
        .fetch_one(&mut *tx)
        .await?;
        if today >= most {
            return Ok(None);
        }
        let sent = Uuid::now_v7();
        sqlx::query("insert into numbers_sent (id, counted) values ($1, $2)")
            .bind(sent)
            .bind(counted.as_slice())
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "insert into numbers (asked_by, email, code, tries, session_id) values ($1, $2, $3, $4, $5)
             on conflict (asked_by) do update set email = excluded.email, code = excluded.code,
                 tries = excluded.tries, proven = false, expires_at = excluded.expires_at",
        )
        .bind(secret::hash(asked_by).as_slice())
        .bind(email)
        .bind(hash(asked_by, &code).as_slice())
        .bind(TRIES)
        .bind(proving.map(|(_, session)| session.0))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Some(Numbers { code, sent }))
    }

    /// The mail did not leave: it does not count against the day.
    pub async fn not_sent(&self, numbers: Numbers) -> Result<()> {
        sqlx::query("delete from numbers_sent where id = $1")
            .bind(numbers.sent)
            .execute(&self.gate)
            .await?;
        Ok(())
    }

    /// What `typed` by `asked_by` comes to. Each wrong one counts, also when two arrive at once.
    pub async fn type_numbers(&self, asked_by: &str, typed: &str) -> Result<Typed> {
        let key = secret::hash(asked_by);
        let mut tx = self.gate.begin().await?;
        let found: Option<(String, Vec<u8>, i32)> = sqlx::query_as(
            "select email, code, tries from numbers where asked_by = $1 and expires_at > now() for update",
        )
        .bind(key.as_slice())
        .fetch_optional(&mut *tx)
        .await?;
        let Some((email, code, tries)) = found else {
            return Ok(Typed::Over);
        };
        let typed = if code == hash(asked_by, typed) {
            // Time to say what is left to say.
            sqlx::query(
                "update numbers set proven = true, expires_at = now() + interval '10 minutes'
                 where asked_by = $1",
            )
            .bind(key.as_slice())
            .execute(&mut *tx)
            .await?;
            Typed::Right(email)
        } else if tries > 1 {
            sqlx::query("update numbers set tries = tries - 1 where asked_by = $1")
                .bind(key.as_slice())
                .execute(&mut *tx)
                .await?;
            Typed::Wrong
        } else {
            sqlx::query("delete from numbers where asked_by = $1")
                .bind(key.as_slice())
                .execute(&mut *tx)
                .await?;
            Typed::Over
        };
        tx.commit().await?;
        Ok(typed)
    }

    /// Spends what was typed right, once: of two requests with it, one is told true and does what they proved.
    pub async fn spend_numbers(&self, asked_by: &str) -> Result<bool> {
        let spent = sqlx::query("delete from numbers where asked_by = $1 and proven")
            .bind(secret::hash(asked_by).as_slice())
            .execute(&self.gate)
            .await?;
        Ok(spent.rows_affected() > 0)
    }

    /// The session of a device that just proved who its person is. With `known`, the word this device was given when it
    /// signed itself out, it comes back as it left; otherwise `held` says whether it is a new one that has to wait.
    pub async fn enter(
        &self,
        account: AccountId,
        name: &str,
        kind: DeviceKind,
        known: Option<&str>,
        held: bool,
        origin: &Origin,
    ) -> Result<Entered> {
        let mut tx = self.gate.begin().await?;
        let left: Option<(Option<i64>,)> = match known {
            Some(known) => {
                sqlx::query_as(
                    "delete from known_device where token = $1 and account_id = $2
                         and made_at > now() - make_interval(days => $3)
                     returning (extract(epoch from held_until) * 1000000)::bigint",
                )
                .bind(secret::hash(known).as_slice())
                .bind(account.0)
                .bind(KNOWN_DAYS)
                .fetch_optional(&mut *tx)
                .await?
            }
            None => None,
        };
        let until: Option<i64> = match left {
            Some((until,)) => until,
            None if held => Some(
                sqlx::query_scalar(
                    "select (extract(epoch from now() + make_interval(days => $1)) * 1000000)::bigint",
                )
                .bind(HELD_DAYS)
                .fetch_one(&mut *tx)
                .await?,
            ),
            None => None,
        };
        let token = secret::new();
        let session = Uuid::now_v7();
        let held_until: Option<i64> = sqlx::query_scalar(
            "insert into session (id, token, account_id, name, kind, held_until, system, entered_from)
             values ($1, $2, $3, $4, $5, case when $6::bigint is not null then to_timestamp($6::bigint / 1000000.0) end,
                 case when $6::bigint is not null then $7 end, case when $6::bigint is not null then $8 end)
             returning case when held_until > now() then (extract(epoch from held_until) * 1000)::bigint end",
        )
        .bind(session)
        .bind(secret::hash(&token).as_slice())
        .bind(account.0)
        .bind(name)
        .bind(kind.word())
        .bind(until)
        .bind(origin.system.map(Word::word))
        .bind(&origin.network)
        .fetch_one(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(Entered {
            session: SessionId(session),
            token,
            held_until,
        })
    }

    /// The device of `session` signs itself out. The word it gets brings it back as it left: not as a new one. A held
    /// device's word is worth nothing: it comes back new, so that the wait is never sat out while it is not listed.
    pub async fn leave(&self, account: AccountId, session: SessionId) -> Result<String> {
        let token = secret::new();
        let mut tx = self.gate.begin().await?;
        sqlx::query("delete from known_device where made_at <= now() - make_interval(days => $1)")
            .bind(KNOWN_DAYS)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "insert into known_device (token, account_id, held_until)
             select $1, account_id, held_until from session
             where id = $2 and account_id = $3 and coalesce(held_until <= now(), true)",
        )
        .bind(secret::hash(&token).as_slice())
        .bind(session.0)
        .bind(account.0)
        .execute(&mut *tx)
        .await?;
        sqlx::query("delete from session where id = $1 and account_id = $2")
            .bind(session.0)
            .bind(account.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(token)
    }

    /// A wait that is over takes with it what was kept for its question. Run now and then, by itself: nobody has to
    /// get in for it.
    pub async fn forget_origins(&self) -> Result<()> {
        sqlx::query(
            "update session set system = null, entered_from = null
             where held_until <= now() and (system is not null or entered_from is not null)",
        )
        .execute(&self.gate)
        .await?;
        Ok(())
    }

    /// A device from before says yes to a held one: what is delicate opens to it now. Gives its name; nothing when
    /// there is no such held device, or the one that says yes is not there or is held itself.
    pub async fn admit(
        &self,
        account: AccountId,
        by: SessionId,
        device: SessionId,
    ) -> Result<Option<String>> {
        Ok(sqlx::query_scalar(
            "update session set held_until = null, system = null, entered_from = null
             where id = $1 and account_id = $2 and held_until > now()
                 and exists (select from session where id = $3 and account_id = $2 and expires_at > now()
                     and coalesce(held_until <= now(), true))
             returning name",
        )
        .bind(device.0)
        .bind(account.0)
        .bind(by.0)
        .fetch_optional(&self.gate)
        .await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        fresh::{Fresh, alone_with_roles},
        roles,
    };
    use sqlx::{AssertSqlSafe, ConnectOptions, Connection};

    /// A database as it was before 0024, with somebody who had come back by mail and was waiting.
    #[tokio::test]
    async fn whoever_was_held_before_the_upgrade_is_held_after_it() {
        let t = Fresh::new().await;
        let name = format!("vera_test_{}", Uuid::new_v4().simple());
        let mut admin = t.place.connect().await.unwrap();
        sqlx::query(AssertSqlSafe(format!("create database {name}")))
            .execute(&mut admin)
            .await
            .unwrap();
        let mut db = t.place.clone().database(&name).connect().await.unwrap();
        let alone = alone_with_roles().await;
        roles::set_up(&mut db, &t.passwords).await.unwrap();
        let migrations = sqlx::migrate!();
        migrations.run_to(23, &mut db).await.unwrap();
        sqlx::raw_sql(
            "insert into account (id, name, email, held_since, held_ways_since, held_until) values
                 ('00000000-0000-0000-0000-000000000001', 'Sara', 'sara@example.com',
                  now(), now(), now() + interval '3 days'),
                 ('00000000-0000-0000-0000-000000000002', 'Luca', 'luca@example.com', null, null, null);
             insert into session (id, token, account_id, name, kind) values
                 (gen_random_uuid(), sha256('a'), '00000000-0000-0000-0000-000000000001', 'Telefono', 'phone'),
                 (gen_random_uuid(), sha256('b'), '00000000-0000-0000-0000-000000000002', 'Portatile', 'desktop');
             insert into passkey (id, account_id, key, made_at) values
                 ('before', '00000000-0000-0000-0000-000000000001', 'k', now() - interval '1 day'),
                 ('since', '00000000-0000-0000-0000-000000000001', 'k', now() + interval '1 second'),
                 ('other', '00000000-0000-0000-0000-000000000002', 'k', now())",
        )
        .execute(&mut db)
        .await
        .unwrap();
        migrations.run(&mut db).await.unwrap();
        alone.close().await.unwrap();

        let held: Vec<(String, bool)> = sqlx::query_as(
            "select name, coalesce(held_until > now() + interval '2 days', false) from session order by name",
        )
        .fetch_all(&mut db)
        .await
        .unwrap();
        assert_eq!(
            held,
            [("Portatile".into(), false), ("Telefono".into(), true)]
        );
        let passkeys: Vec<String> =
            sqlx::query_scalar("select convert_from(id, 'UTF8') from passkey order by 1")
                .fetch_all(&mut db)
                .await
                .unwrap();
        assert_eq!(passkeys, ["before", "other"]);

        db.close().await.unwrap();
        sqlx::query(AssertSqlSafe(format!("drop database {name} with (force)")))
            .execute(&mut admin)
            .await
            .unwrap();
        t.end().await;
    }

    #[test]
    fn six_numbers_are_six_digits() {
        for _ in 0..1000 {
            let code = six();
            assert!(
                code.len() == 6 && code.bytes().all(|c| c.is_ascii_digit()),
                "{code}"
            );
        }
    }
}
