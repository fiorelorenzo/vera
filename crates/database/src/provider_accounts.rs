//! A person's accounts at model providers, and the sign-ins that connect them. The credential is a secret of that
//! person, sealed as any other; what is beside it is what the server needs without opening it. Always one person's:
//! the tables hold no space, and every query runs as who asks.

use crate::{
    Database, Error, Listener, Result, Secret, SecretId, TokenId,
    rotation::sealing_key,
    secrets::{self, wrapped},
};
use sqlx::{PgConnection, types::Uuid};
use std::time::Duration;
use vera_protocol::{AccountId, Refusal};
use vera_vault::{Keyring, Kind, Owner, Place, Plain};

/// A sign-in whose server was not heard of for this long is over: it stopped.
/// The longest a plan's limit is believed to last: past a month, the next request asks again.
const LONGEST_LIMIT: Duration = Duration::from_secs(32 * 24 * 3600);
/// The sign-ins one person may have open at once.
const OPEN_SIGN_INS: i64 = 2;
const SILENT_SECONDS: f64 = 15.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Connected {
    /// The provider's own sign-in: what a plan or an account gives.
    SignIn,
    /// A key the person pasted.
    Key,
}

impl Connected {
    const fn word(self) -> &'static str {
        match self {
            Self::SignIn => "sign_in",
            Self::Key => "key",
        }
    }

    fn read(word: &str) -> Result<Self> {
        match word {
            "sign_in" => Ok(Self::SignIn),
            "key" => Ok(Self::Key),
            _ => Err(Error::Database(sqlx::Error::Decode("not a kind".into()))),
        }
    }
}

/// When the credential is to be renewed and when the sign-in ends, in milliseconds since 1970, where it does.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Times {
    pub renew_at: Option<i64>,
    pub ends_at: Option<i64>,
}

/// What a sign-in that ended well gave, besides the credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Connect<'a> {
    pub provider: &'a str,
    pub way: &'a str,
    pub connected: Connected,
    pub who: Option<&'a str>,
    pub times: Times,
    /// The account it connects again. Without one, the one of the same provider and person, or a new one.
    pub replaces: Option<SecretId>,
}

/// An account as it is listed and chosen. There is no credential in it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderAccount {
    pub id: SecretId,
    pub provider: String,
    pub way: String,
    pub connected: Connected,
    pub who: Option<String>,
    /// It is to be renewed before it is used.
    pub due: bool,
    pub ends_at: Option<i64>,
    /// Its end has passed.
    pub ended: bool,
    /// Why the person has to sign in again.
    pub lost: Option<String>,
    /// The limit of the plan is reached until then.
    pub limited_until: Option<i64>,
    pub version: i32,
    pub made_at: i64,
    /// The name the person gave it.
    pub label: Option<String>,
    /// Put there before the account was come back to by mail, and not opened for now.
    pub held: bool,
    /// When a person put the credential there, in microseconds since 1970.
    credential_at: i64,
}

#[derive(sqlx::FromRow)]
struct Row {
    id: Uuid,
    provider: String,
    way: String,
    kind: String,
    who: Option<String>,
    label: Option<String>,
    due: bool,
    ends_at: Option<i64>,
    ended: bool,
    lost: Option<String>,
    limited_until: Option<i64>,
    version: i32,
    made_at: i64,
    credential_at: i64,
}

impl Row {
    fn read(self) -> Result<ProviderAccount> {
        Ok(ProviderAccount {
            id: SecretId(self.id),
            connected: Connected::read(&self.kind)?,
            provider: self.provider,
            way: self.way,
            who: self.who,
            label: self.label,
            due: self.due,
            ends_at: self.ends_at,
            ended: self.ended,
            lost: self.lost,
            limited_until: self.limited_until,
            version: self.version,
            made_at: self.made_at,
            held: false,
            credential_at: self.credential_at,
        })
    }
}

macro_rules! listed {
    ($rest:literal) => {
        concat!(
            "select id, provider, way, kind, who, label, coalesce(renew_at <= now(), false) as due,
                    (extract(epoch from ends_at) * 1000)::bigint as ends_at,
                    coalesce(ends_at <= now(), false) as ended, lost,
                    case when limited_until > now() then (extract(epoch from limited_until) * 1000)::bigint end
                        as limited_until,
                    version, (extract(epoch from made_at) * 1000)::bigint as made_at,
                    (extract(epoch from credential_at) * 1000000)::bigint as credential_at
             from provider_account where account_id = me() ",
            $rest
        )
    };
}

/// What was typed, as it is kept: sealed, with the number, the master and the wrapped bytes of its key.
type Command = (Vec<u8>, i32, Vec<u8>, Vec<u8>);

/// A sign-in under way as every server sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignIn {
    pub provider: String,
    pub way: String,
    pub replaces: Option<SecretId>,
    /// What the app is shown.
    pub view: String,
    pub version: i32,
    pub cancelled: bool,
    /// Its ten minutes are over.
    pub expired: bool,
    /// The server running it is gone.
    pub silent: bool,
    /// Nothing more happens to it.
    pub over: bool,
    /// Something typed waits to be taken.
    pub told: bool,
}

/// Something to cut, as every server hears it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cut {
    Token(TokenId),
    Account(SecretId),
}

impl Cut {
    fn read(payload: &str) -> Option<Self> {
        let (kind, id) = payload.split_once(' ')?;
        let id = id.parse().ok()?;
        match kind {
            "token" => Some(Self::Token(TokenId(id))),
            "account" => Some(Self::Account(SecretId(id))),
            _ => None,
        }
    }
}

/// Hears every token taken back and account removed, on every server, until it is lost.
pub struct Cuts(Listener);

impl Cuts {
    /// `None` when the connection is lost: some may have been missed.
    pub async fn next(&mut self) -> Option<Cut> {
        self.0.next_as(Cut::read).await
    }
}

async fn write_times(tx: &mut PgConnection, id: Uuid, times: Times) -> Result<()> {
    sqlx::query(
        "update provider_account
         set renew_at = to_timestamp($2::bigint / 1000.0), ends_at = to_timestamp($3::bigint / 1000.0)
         where id = $1",
    )
    .bind(id)
    .bind(times.renew_at)
    .bind(times.ends_at)
    .execute(tx)
    .await?;
    Ok(())
}

impl Database {
    pub async fn listen_cuts(&self) -> Result<Cuts> {
        Ok(Cuts(self.listen_on("vera_cut").await?))
    }

    /// Keeps the account that a sign-in connected, the credential sealed. Gives which one it is.
    pub async fn connect_provider(
        &self,
        keys: &Keyring,
        actor: AccountId,
        connect: Connect<'_>,
        credential: &[u8],
    ) -> Result<SecretId> {
        let mut tx = self.seen_by(actor).await?;
        // Two sign-ins of one account that end together make one.
        sqlx::query("select pg_advisory_xact_lock(hashtextextended('vera provider ' || me()::text || $1, 0))")
            .bind(connect.provider)
            .execute(&mut *tx)
            .await?;
        // While the account is held, nothing of before is written over: what is signed in to again becomes another
        // account, and naming the old one is refused.
        let since = self.held_since(actor).await?;
        let found: Option<Uuid> = match connect.replaces {
            Some(id) => {
                let (found, put): (Uuid, i64) = sqlx::query_as(
                    "select id, (extract(epoch from credential_at) * 1000000)::bigint from provider_account
                     where id = $1 and account_id = me() and provider = $2 for update",
                )
                .bind(id.0)
                .bind(connect.provider)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(Error::No(Refusal::Unknown))?;
                if since.is_some_and(|since| put < since) {
                    return Err(Error::Held);
                }
                Some(found)
            }
            None => {
                sqlx::query_scalar(
                    "select id from provider_account
                     where account_id = me() and provider = $1 and who = $2 and kind = $3
                         and ($4::bigint is null or credential_at >= to_timestamp($4::bigint / 1000000.0))
                     order by made_at limit 1 for update",
                )
                .bind(connect.provider)
                .bind(connect.who)
                .bind(connect.connected.word())
                .bind(since)
                .fetch_optional(&mut *tx)
                .await?
            }
        };
        let id = match found {
            Some(id) => {
                secrets::change(&mut tx, keys, actor, SecretId(id), credential).await?;
                sqlx::query(
                    "update provider_account
                     set way = $2, kind = $3, who = $4, lost = null, limited_until = null,
                         renewing_until = null, version = version + 1, credential_at = clock_timestamp()
                     where id = $1",
                )
                .bind(id)
                .bind(connect.way)
                .bind(connect.connected.word())
                .bind(connect.who)
                .execute(&mut *tx)
                .await?;
                id
            }
            None => {
                let id = Uuid::now_v7();
                let secret = Secret {
                    id: SecretId(id),
                    owner: Owner::Person(actor),
                    kind: Kind::ProviderAccount,
                    name: connect.provider.into(),
                };
                secrets::add(&mut tx, keys, actor, &secret, credential).await?;
                sqlx::query(
                    "insert into provider_account (id, account_id, provider, way, kind, who)
                     values ($1, me(), $2, $3, $4, $5)",
                )
                .bind(id)
                .bind(connect.provider)
                .bind(connect.way)
                .bind(connect.connected.word())
                .bind(connect.who)
                .execute(&mut *tx)
                .await?;
                id
            }
        };
        write_times(&mut tx, id, connect.times).await?;
        tx.commit().await?;
        Ok(SecretId(id))
    }

    /// The accounts of `actor`, the first connected first.
    pub async fn provider_accounts(&self, actor: AccountId) -> Result<Vec<ProviderAccount>> {
        let mut tx = self.seen_by(actor).await?;
        let rows: Vec<Row> = sqlx::query_as(listed!("order by made_at, id"))
            .fetch_all(&mut *tx)
            .await?;
        let mut accounts: Vec<ProviderAccount> =
            rows.into_iter().map(Row::read).collect::<Result<_>>()?;
        drop(tx);
        if !accounts.is_empty()
            && let Some(since) = self.held_since(actor).await?
        {
            for account in &mut accounts {
                account.held = account.credential_at < since;
            }
        }
        Ok(accounts)
    }

    pub async fn provider_account(
        &self,
        actor: AccountId,
        id: SecretId,
    ) -> Result<Option<ProviderAccount>> {
        let mut tx = self.seen_by(actor).await?;
        let row: Option<Row> = sqlx::query_as(listed!("and id = $1"))
            .bind(id.0)
            .fetch_optional(&mut *tx)
            .await?;
        row.map(Row::read).transpose()
    }

    /// The credential of an account of `actor`, to use it, and that they did is written down.
    pub async fn open_provider_account(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: SecretId,
    ) -> Result<Plain> {
        let mut tx = self.seen_by(actor).await?;
        // A secret of another kind is not opened here.
        let put: i64 = sqlx::query_scalar(
            "select (extract(epoch from credential_at) * 1000000)::bigint from provider_account
             where id = $1 and account_id = me()",
        )
        .bind(id.0)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(Error::No(Refusal::Unknown))?;
        if self
            .held_since(actor)
            .await?
            .is_some_and(|since| put < since)
        {
            return Err(Error::Held);
        }
        let value = secrets::open_and_record(&mut tx, keys, actor, id).await?;
        tx.commit().await?;
        Ok(value)
    }

    /// What the person calls an account of theirs, or nothing.
    pub async fn name_provider_account(
        &self,
        actor: AccountId,
        id: SecretId,
        label: Option<&str>,
    ) -> Result<()> {
        let since = self.held_since(actor).await?;
        let mut tx = self.seen_by(actor).await?;
        if let Some(since) = since {
            let before: bool = sqlx::query_scalar(
                "select exists(select from provider_account where id = $1 and account_id = me()
                     and credential_at < to_timestamp($2::bigint / 1000000.0))",
            )
            .bind(id.0)
            .bind(since)
            .fetch_one(&mut *tx)
            .await?;
            if before {
                return Err(Error::Held);
            }
        }
        let named = sqlx::query(
            "update provider_account set label = $2 where id = $1 and account_id = me()",
        )
        .bind(id.0)
        .bind(label)
        .execute(&mut *tx)
        .await?;
        if named.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }

    /// Removes an account and its credential. What runs on it is cut.
    pub async fn remove_provider_account(&self, actor: AccountId, id: SecretId) -> Result<()> {
        self.provider_account(actor, id)
            .await?
            .ok_or(Error::No(Refusal::Unknown))?;
        self.remove_secret(actor, id).await
    }

    /// Whether this caller is the one to renew the credential of this version: nobody else, on any server, for `lease`.
    pub async fn claim_renewal(
        &self,
        actor: AccountId,
        id: SecretId,
        version: i32,
        lease: Duration,
    ) -> Result<bool> {
        let mut tx = self.seen_by(actor).await?;
        let claimed = sqlx::query(
            "update provider_account set renewing_until = now() + make_interval(secs => $3)
             where id = $1 and version = $2 and lost is null
                 and (renewing_until is null or renewing_until < now())",
        )
        .bind(id.0)
        .bind(version)
        .bind(lease.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(claimed.rows_affected() == 1)
    }

    /// A renewal that did not work this time: another may try.
    pub async fn release_renewal(&self, actor: AccountId, id: SecretId) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        sqlx::query("update provider_account set renewing_until = null where id = $1")
            .bind(id.0)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    /// The credential of `version`, to renew it: nothing when the account was connected again meanwhile, so that no
    /// renewal spends the token of a sign-in that nobody asked to renew.
    pub async fn open_for_renewal(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: SecretId,
        version: i32,
    ) -> Result<Option<Plain>> {
        let mut tx = self.seen_by(actor).await?;
        // Held while it is read: a sign-in that ends now waits, and does not put another credential under this number.
        let same = sqlx::query_scalar::<_, Uuid>(
            "select id from provider_account where id = $1 and account_id = me() and version = $2 for share",
        )
        .bind(id.0)
        .bind(version)
        .fetch_optional(&mut *tx)
        .await?;
        if same.is_none() {
            return Ok(None);
        }
        let value = secrets::open_and_record(&mut tx, keys, actor, id).await?;
        tx.commit().await?;
        Ok(Some(value))
    }

    /// Keeps the renewal for this caller while the new credential is still to be written.
    pub async fn hold_renewal(
        &self,
        actor: AccountId,
        id: SecretId,
        version: i32,
        lease: Duration,
    ) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "update provider_account set renewing_until = now() + make_interval(secs => $3)
             where id = $1 and version = $2",
        )
        .bind(id.0)
        .bind(version)
        .bind(lease.as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Puts the renewed credential in the place of the one of `version`: nothing when another has taken it since.
    #[allow(clippy::too_many_arguments)]
    pub async fn renewed_provider(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: SecretId,
        version: i32,
        who: Option<&str>,
        times: Times,
        credential: &[u8],
    ) -> Result<bool> {
        let mut tx = self.seen_by(actor).await?;
        let updated = sqlx::query(
            // A new access is there: whatever another server concluded of the old one no longer holds.
            "update provider_account
             set who = coalesce($3, who), version = version + 1, renewing_until = null, lost = null
             where id = $1 and version = $2",
        )
        .bind(id.0)
        .bind(version)
        .bind(who)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() == 0 {
            return Ok(false);
        }
        write_times(&mut tx, id.0, times).await?;
        secrets::change(&mut tx, keys, actor, id, credential).await?;
        tx.commit().await?;
        Ok(true)
    }

    /// The provider ended the sign-in of `version`: the person has to sign in again.
    pub async fn lose_provider(
        &self,
        actor: AccountId,
        id: SecretId,
        version: i32,
        why: &str,
    ) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "update provider_account set lost = $3, renewing_until = null where id = $1 and version = $2",
        )
        .bind(id.0)
        .bind(version)
        .bind(why)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// The limit of the plan of this account is reached for this long.
    pub async fn limit_provider(
        &self,
        actor: AccountId,
        id: SecretId,
        lasts: Duration,
    ) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "update provider_account set limited_until = now() + make_interval(secs => $2) where id = $1",
        )
        .bind(id.0)
        .bind(lasts.min(LONGEST_LIMIT).as_secs_f64())
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Writes down that `actor` said yes to these words about the risk of signing in to `provider`.
    pub async fn accept_risk(&self, actor: AccountId, provider: &str, words: &str) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "insert into provider_consent (account_id, provider, words) values (me(), $1, $2)",
        )
        .bind(provider)
        .bind(words)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Writes down a new sign-in, and ends the others of the same provider that the person left behind. Not one when
    /// the person already has as many open as one may: each is a process on the server.
    pub async fn start_sign_in(
        &self,
        actor: AccountId,
        id: Uuid,
        provider: &str,
        way: &str,
        replaces: Option<SecretId>,
        view: &str,
    ) -> Result<bool> {
        let mut tx = self.seen_by(actor).await?;
        // Two started at once count each other.
        sqlx::query(
            "select pg_advisory_xact_lock(hashtextextended('vera sign-in ' || me()::text, 0))",
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query("delete from provider_sign_in where expires_at < now() - interval '1 hour'")
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "update provider_sign_in set cancelled = true where provider = $1 and not over",
        )
        .bind(provider)
        .execute(&mut *tx)
        .await?;
        // One whose server stopped saying it is there holds no process.
        let open: i64 = sqlx::query_scalar(
            "select count(*) from provider_sign_in
             where account_id = me() and not over and not cancelled and expires_at > now()
                 and heard_at >= now() - make_interval(secs => $1)",
        )
        .bind(SILENT_SECONDS)
        .fetch_one(&mut *tx)
        .await?;
        if open >= OPEN_SIGN_INS {
            return Ok(false);
        }
        sqlx::query(
            "insert into provider_sign_in (id, account_id, provider, way, replaces, view)
             values ($1, me(), $2, $3, $4, $5)",
        )
        .bind(id)
        .bind(provider)
        .bind(way)
        .bind(replaces.map(|id| id.0))
        .bind(view)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(true)
    }

    pub async fn sign_in(&self, actor: AccountId, id: Uuid) -> Result<Option<SignIn>> {
        let mut tx = self.seen_by(actor).await?;
        type Found = (
            String,
            String,
            Option<Uuid>,
            String,
            i32,
            bool,
            bool,
            bool,
            bool,
            bool,
        );
        let found: Option<Found> = sqlx::query_as(
            "select provider, way, replaces, view, version, cancelled, expires_at <= now(),
                    heard_at < now() - make_interval(secs => $2), over, command is not null
             from provider_sign_in where id = $1 and account_id = me()",
        )
        .bind(id)
        .bind(SILENT_SECONDS)
        .fetch_optional(&mut *tx)
        .await?;
        Ok(found.map(
            |(provider, way, replaces, view, version, cancelled, expired, silent, over, told)| {
                SignIn {
                    provider,
                    way,
                    replaces: replaces.map(SecretId),
                    view,
                    version,
                    cancelled,
                    expired,
                    silent,
                    over,
                    told,
                }
            },
        ))
    }

    /// The sign-ins of `actor` that still go on, so that an app that slept finds them.
    pub async fn open_sign_ins(&self, actor: AccountId) -> Result<Vec<Uuid>> {
        let mut tx = self.seen_by(actor).await?;
        Ok(sqlx::query_scalar(
            "select id from provider_sign_in
             where account_id = me() and not over and not cancelled and expires_at > now()
             order by expires_at",
        )
        .fetch_all(&mut *tx)
        .await?)
    }

    /// Keeps what the person typed, sealed with their key, for the server running the sign-in.
    pub async fn tell_sign_in(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: Uuid,
        command: &[u8],
    ) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        let owner = Owner::Person(actor);
        let (version, key) = sealing_key(&mut tx, keys, owner).await?;
        let sealed = key.seal(typed(owner, id), command)?;
        let kept = sqlx::query(
            "update provider_sign_in set command = $2, command_key = $3
             where id = $1 and not over and not cancelled and expires_at > now()",
        )
        .bind(id)
        .bind(sealed)
        .bind(version)
        .execute(&mut *tx)
        .await?;
        if kept.rows_affected() == 0 {
            return Err(Error::No(Refusal::Unknown));
        }
        tx.commit().await?;
        Ok(())
    }

    /// What the person typed and no server took yet, once.
    pub async fn take_sign_in_command(
        &self,
        keys: &Keyring,
        actor: AccountId,
        id: Uuid,
    ) -> Result<Option<Plain>> {
        let mut tx = self.seen_by(actor).await?;
        let found: Option<Command> = sqlx::query_as(
            "select s.command, s.command_key, k.master, k.wrapped
             from provider_sign_in s join data_key k on k.owner = s.account_id and k.version = s.command_key
             where s.id = $1 and s.account_id = me() and s.command is not null
             for update of s",
        )
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        let Some((sealed, version, master, key)) = found else {
            return Ok(None);
        };
        let owner = Owner::Person(actor);
        let command = keys
            .unwrap(owner, version, &wrapped(master, key)?)?
            .open(typed(owner, id), &sealed)?;
        sqlx::query("update provider_sign_in set command = null where id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(Some(command))
    }

    /// The server running a sign-in says it is there, what is to be shown now if it changed, and whether it is over.
    pub async fn show_sign_in(
        &self,
        actor: AccountId,
        id: Uuid,
        view: Option<&str>,
        over: bool,
    ) -> Result<()> {
        let mut tx = self.seen_by(actor).await?;
        sqlx::query(
            "update provider_sign_in
             set view = coalesce($2, view), version = version + ($2 is not null)::int, over = over or $3,
                 command = case when $3 then null else command end, heard_at = now()
             where id = $1",
        )
        .bind(id)
        .bind(view)
        .bind(over)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(())
    }

    /// Whether a sign-in of `actor` that was under way is now to be ended.
    pub async fn cancel_sign_in(&self, actor: AccountId, id: Uuid) -> Result<bool> {
        let mut tx = self.seen_by(actor).await?;
        let cancelled = sqlx::query(
            "update provider_sign_in set cancelled = true, command = null
             where id = $1 and account_id = me() and not over",
        )
        .bind(id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok(cancelled.rows_affected() == 1)
    }
}

/// Where what is typed in a sign-in is sealed.
fn typed(owner: Owner, sign_in: Uuid) -> Place {
    Place {
        owner,
        kind: Kind::ProviderAccount,
        id: sign_in,
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use crate::fresh::Fresh;
    use sqlx::ConnectOptions;

    const MASTER: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";

    fn connect(who: &'static str) -> Connect<'static> {
        Connect {
            provider: "anthropic",
            way: "anthropic",
            connected: Connected::SignIn,
            who: Some(who),
            times: Times::default(),
            replaces: None,
        }
    }

    #[tokio::test]
    async fn one_persons_accounts_and_sign_ins_are_nobody_elses() {
        let t = Fresh::new().await;
        let keys = Keyring::parse(MASTER).unwrap();
        let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
        let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
        let account =
            t.db.connect_provider(&keys, sara, connect("sara@example.com"), b"of-sara")
                .await
                .unwrap();
        let sign_in = Uuid::now_v7();
        assert!(
            t.db.start_sign_in(sara, sign_in, "anthropic", "anthropic", None, "{}")
                .await
                .unwrap()
        );
        t.db.accept_risk(sara, "anthropic", "the words")
            .await
            .unwrap();

        // The query forgets whose: the database does not.
        let mut tx = t.db.seen_by(luca).await.unwrap();
        for table in ["provider_account", "provider_sign_in", "provider_consent"] {
            let seen: i64 =
                sqlx::query_scalar(sqlx::AssertSqlSafe(format!("select count(*) from {table}")))
                    .fetch_one(&mut *tx)
                    .await
                    .unwrap();
            assert_eq!(seen, 0, "{table}");
        }
        let changed = sqlx::query("update provider_account set lost = 'by luca'")
            .execute(&mut *tx)
            .await
            .unwrap();
        assert_eq!(changed.rows_affected(), 0);
        drop(tx);

        let unknown = |result: Result<_>| matches!(result, Err(Error::No(Refusal::Unknown)));
        assert!(unknown(
            t.db.open_provider_account(&keys, luca, account)
                .await
                .map(drop)
        ));
        assert!(unknown(t.db.remove_provider_account(luca, account).await));
        assert!(unknown(
            t.db.name_provider_account(luca, account, Some("Mine"))
                .await
        ));
        assert!(unknown(t.db.tell_sign_in(&keys, luca, sign_in, b"x").await));
        let again = Connect {
            replaces: Some(account),
            ..connect("luca@example.com")
        };
        assert!(unknown(
            t.db.connect_provider(&keys, luca, again, b"of-luca")
                .await
                .map(drop)
        ));
        assert!(t.db.provider_accounts(luca).await.unwrap().is_empty());
        t.end().await;
    }

    #[tokio::test]
    async fn the_same_account_connected_again_stays_one_and_a_renewal_has_one_owner() {
        let t = Fresh::new().await;
        let keys = Keyring::parse(MASTER).unwrap();
        let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
        let first =
            t.db.connect_provider(&keys, sara, connect("sara@example.com"), b"one")
                .await
                .unwrap();
        let second =
            t.db.connect_provider(&keys, sara, connect("sara@studio-nord.example.com"), b"two")
                .await
                .unwrap();
        assert_ne!(first, second, "two accounts of one provider");
        t.db.lose_provider(sara, first, 1, "the provider ended it")
            .await
            .unwrap();
        let again =
            t.db.connect_provider(&keys, sara, connect("sara@example.com"), b"three")
                .await
                .unwrap();
        assert_eq!(again, first);
        let account = t.db.provider_account(sara, first).await.unwrap().unwrap();
        assert_eq!((account.version, account.lost), (2, None));
        let lease = Duration::from_secs(60);
        assert!(t.db.claim_renewal(sara, first, 2, lease).await.unwrap());
        assert!(!t.db.claim_renewal(sara, first, 2, lease).await.unwrap());
        let renewed = |version, value: &'static [u8]| {
            let times = Times {
                renew_at: Some(1),
                ends_at: None,
            };
            t.db.renewed_provider(&keys, sara, first, version, None, times, value)
        };
        assert!(renewed(2, b"four").await.unwrap());
        // A renewal of what was renewed since writes nothing.
        assert!(!renewed(2, b"late").await.unwrap());
        let account = t.db.provider_account(sara, first).await.unwrap().unwrap();
        assert_eq!(
            (account.version, account.due, account.who.as_deref()),
            (3, true, Some("sara@example.com"))
        );
        let kept =
            t.db.open_provider_account(&keys, sara, first)
                .await
                .unwrap();
        assert_eq!(kept.expose(), b"four");
        // Its name is the person's, and connecting it again keeps it.
        t.db.name_provider_account(sara, first, Some("Studio Nord"))
            .await
            .unwrap();
        t.db.connect_provider(&keys, sara, connect("sara@example.com"), b"five")
            .await
            .unwrap();
        let account = t.db.provider_account(sara, first).await.unwrap().unwrap();
        assert_eq!(account.label.as_deref(), Some("Studio Nord"));
        t.end().await;
    }

    #[tokio::test]
    async fn a_person_has_two_sign_ins_open_at_most_and_a_renewal_reads_only_what_it_claimed() {
        let t = Fresh::new().await;
        let keys = Keyring::parse(MASTER).unwrap();
        let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
        let (luca, _) = t.db.open_account("Luca", "luca@example.com").await.unwrap();
        let start = |who, provider| {
            let db = &t.db;
            async move {
                db.start_sign_in(who, Uuid::now_v7(), provider, provider, None, "{}")
                    .await
                    .unwrap()
            }
        };
        assert!(start(sara, "anthropic").await);
        assert!(start(sara, "openai-codex").await);
        assert!(!start(sara, "cursor").await, "a third one");
        // Starting one of them again takes its place, and another person has their own two.
        assert!(start(sara, "anthropic").await);
        assert!(start(luca, "cursor").await);

        let account =
            t.db.connect_provider(&keys, sara, connect("sara@example.com"), b"one")
                .await
                .unwrap();
        // Connected again between the claim and the reading: its token is not the one to spend.
        t.db.connect_provider(&keys, sara, connect("sara@example.com"), b"two")
            .await
            .unwrap();
        let stale = t.db.open_for_renewal(&keys, sara, account, 1).await;
        assert!(stale.unwrap().is_none());
        let current = t.db.open_for_renewal(&keys, sara, account, 2).await;
        assert_eq!(current.unwrap().unwrap().expose(), b"two");
        t.end().await;
    }

    #[tokio::test]
    async fn a_model_account_in_use_is_written_down_once_an_hour_and_kept_90_days() {
        let t = Fresh::new().await;
        let keys = Keyring::parse(MASTER).unwrap();
        let (sara, _) = t.db.open_account("Sara", "sara@example.com").await.unwrap();
        let account =
            t.db.connect_provider(&keys, sara, connect("sara@example.com"), b"one")
                .await
                .unwrap();
        let mut admin = t.place.connect().await.unwrap();
        let lines = "select count(*) from secret_use where secret_id = $1 and what = 'used'";
        for _ in 0..3 {
            t.db.open_provider_account(&keys, sara, account)
                .await
                .unwrap();
        }
        let count: i64 = sqlx::query_scalar(lines)
            .bind(account.0)
            .fetch_one(&mut admin)
            .await
            .unwrap();
        assert_eq!(count, 1);

        sqlx::query("update secret_use set at = at - interval '2 hours'")
            .execute(&mut admin)
            .await
            .unwrap();
        t.db.open_provider_account(&keys, sara, account)
            .await
            .unwrap();
        let count: i64 = sqlx::query_scalar(lines)
            .bind(account.0)
            .fetch_one(&mut admin)
            .await
            .unwrap();
        assert_eq!(count, 2, "the next hour has its line");

        sqlx::query("update secret_use set at = at - interval '91 days'")
            .execute(&mut admin)
            .await
            .unwrap();
        t.db.open_provider_account(&keys, sara, account)
            .await
            .unwrap();
        let count: i64 = sqlx::query_scalar("select count(*) from secret_use where secret_id = $1")
            .bind(account.0)
            .fetch_one(&mut admin)
            .await
            .unwrap();
        assert_eq!(count, 1, "what is older than 90 days goes");

        // A provider's word for how long a limit lasts is not trusted with the clock.
        t.db.limit_provider(sara, account, Duration::from_secs(u64::MAX))
            .await
            .unwrap();
        t.end().await;
    }
}
