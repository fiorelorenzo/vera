//! Model accounts: a person connects a plan or a key of theirs, and their runners use it without holding it. The
//! server owns who the person is, the sealed credential, one renewal at a time, the record of use, the tokens and
//! taking them back; the account service does what only omp's library knows, and keeps nothing.
//!
//! An account is one person's. No route takes an owner: whose it is comes from the session or the runner's token.

mod api;
mod choices;
mod job;
mod lists;
mod owned;
mod route;
mod service;
mod signin;

pub use job::{Plan, Wanted};
use lists::Lists;

use crate::{
    App, accounts, config,
    limit::{Bucket, Rate, lock},
};
use anyhow::{Context, bail};
use axum::{
    Router, middleware,
    routing::{any, delete, get, post, put},
};
use service::{Facts, Renewal, Service};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{RwLock, broadcast, watch},
    time::{self, Instant},
};
use vera_database::{Connected, Cut, Database, ProviderAccount, SecretId, TokenId};
use vera_protocol::AccountId;
use vera_vault::{Keyring, Plain};
use webauthn_rs::prelude::Url;

/// A model request carries a whole conversation, with its pictures.
const LARGEST_REQUEST: usize = 32 * 1024 * 1024;
/// How long a request waits for the renewal another one is making.
const WAIT_FOR_RENEWAL: Duration = Duration::from_secs(45);
/// How often the file of the switched off providers is read.
const LOOK: Duration = Duration::from_secs(1);
/// Model requests of one account: an agent with helpers asks many at once, and a runaway job would spend a plan.
const REQUESTS: Rate = Rate {
    burst: 60.0,
    a_second: 2.0,
};
const AT_ONCE: usize = 16;
/// How long a computer's token for a job holds without the server keeping it going, unless
/// VERA_MODEL_TOKEN_SECONDS says otherwise.
const JOB_LASTS: Duration = Duration::from_secs(3600);
/// How long a runner has to send its request.
const SENDS_WITHIN: Duration = Duration::from_secs(60);

/// Something that ends the answers under way.
#[derive(Debug, Clone)]
pub enum Stop {
    Token(TokenId),
    Account(SecretId),
    Provider(Arc<str>),
    /// The database was not heard for a moment: a token may have been taken back meanwhile.
    All,
}

/// Why an account cannot be used now.
#[derive(Debug)]
pub enum Unusable {
    /// The person has to sign in again, for this reason.
    Expired(String),
    /// Not now: the provider or the account service did not answer.
    Later(String),
    Database(vera_database::Error),
}

impl From<vera_database::Error> for Unusable {
    fn from(error: vera_database::Error) -> Self {
        Self::Database(error)
    }
}

struct Used {
    bucket: Bucket,
    running: usize,
}

pub struct Models {
    service: Service,
    keys: Keyring,
    /// The providers and sign-ins switched off by the administrator, as their file says now.
    off: watch::Receiver<HashSet<String>>,
    stops: broadcast::Sender<Stop>,
    used: Mutex<HashMap<SecretId, Used>>,
    /// One renewal of an account at a time in this process, so that the others wait without a connection each.
    renewing: Mutex<HashMap<SecretId, Arc<tokio::sync::Mutex<()>>>>,
    /// How long a computer's token for a job holds without being kept going.
    pub job_lasts: Duration,
    /// The models each account says it has.
    pub(crate) lists: Lists,
    /// The bytes of the requests being read and sent on.
    room: Arc<route::Room>,
    /// Held shared by what has to end before the server does: a renewed credential that is not written is lost.
    under_way: Arc<RwLock<()>>,
}

fn variable(name: &str) -> anyhow::Result<String> {
    std::env::var(name).with_context(|| format!("set {name} beside VERA_ACCOUNTS_URL"))
}

/// One id on each line; `#` starts a comment.
fn read_off(file: &Path) -> std::io::Result<HashSet<String>> {
    Ok(std::fs::read_to_string(file)?
        .lines()
        .map(|line| line.split('#').next().unwrap_or_default().trim())
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect())
}

impl Models {
    /// Nothing when VERA_ACCOUNTS_URL is not set: then no account is connected here. It wants VERA_ACCOUNTS_SECRET,
    /// VERA_MASTER_KEYS (the file of the master keys) and, to switch providers off, VERA_PROVIDERS_OFF (a file).
    pub async fn from_env(db: Database) -> anyhow::Result<Option<Arc<Self>>> {
        let Ok(url) = std::env::var("VERA_ACCOUNTS_URL") else {
            return Ok(None);
        };
        let url = Url::parse(&url).context("VERA_ACCOUNTS_URL is not an address")?;
        if url.scheme() != "http" || !config::local(&url) {
            bail!(
                "VERA_ACCOUNTS_URL is http towards this machine: the account service is not reached from outside"
            );
        }
        let service = Service::new(url, variable("VERA_ACCOUNTS_SECRET")?)?;
        let keys =
            Keyring::read(Path::new(&variable("VERA_MASTER_KEYS")?)).context("VERA_MASTER_KEYS")?;
        let file = std::env::var_os("VERA_PROVIDERS_OFF").map(PathBuf::from);
        let off = match &file {
            Some(file) => read_off(file).context("VERA_PROVIDERS_OFF")?,
            None => HashSet::new(),
        };
        let (set, off) = watch::channel(off);
        let stops = broadcast::Sender::new(1024);
        if let Some(file) = file {
            tokio::spawn(watch_off(file, set, stops.clone()));
        }
        let cuts = db
            .listen_cuts()
            .await
            .context("the database's changes cannot be heard")?;
        tokio::spawn(hear(db, cuts, stops.clone()));
        Ok(Some(Arc::new(Self {
            service,
            keys,
            off,
            stops,
            used: Mutex::default(),
            renewing: Mutex::default(),
            job_lasts: std::env::var("VERA_MODEL_TOKEN_SECONDS")
                .ok()
                .map(|seconds| seconds.parse().map(Duration::from_secs))
                .transpose()
                .context("VERA_MODEL_TOKEN_SECONDS is a number of seconds")?
                .unwrap_or(JOB_LASTS),
            lists: Lists::default(),
            room: Arc::default(),
            under_way: Arc::default(),
        })))
    }

    /// Waits a little for the renewals under way, as the server stops.
    pub async fn settle(&self) {
        let _ = time::timeout(self.service.renewal_lease(), self.under_way.write()).await;
    }

    fn off(&self, id: &str) -> bool {
        self.off.borrow().contains(id)
    }

    /// One more request on an account, until the guard is dropped, or the seconds after which to ask again.
    fn start(self: &Arc<Self>, account: SecretId) -> Result<Running, u64> {
        let mut used = lock(&self.used);
        let now = Instant::now();
        let used = used.entry(account).or_insert_with(|| Used {
            bucket: Bucket::new(REQUESTS, now),
            running: 0,
        });
        if used.running >= AT_ONCE {
            return Err(5);
        }
        if !used.bucket.take(now) {
            return Err(1);
        }
        used.running += 1;
        Ok(Running {
            models: self.clone(),
            account,
        })
    }

    /// The credential of an account, renewed first when it is due, or when the provider refused the one of
    /// `refused`. One renewal at a time for an account, on every server.
    async fn credential(
        self: &Arc<Self>,
        db: &Database,
        actor: AccountId,
        mut account: ProviderAccount,
        refused: Option<i32>,
    ) -> Result<(ProviderAccount, Plain), Unusable> {
        // One renewed since this request began is fresh enough, whatever the clock says of it.
        let seen = account.version;
        let deadline = Instant::now() + WAIT_FOR_RENEWAL;
        loop {
            if let Some(why) = &account.lost {
                return Err(Unusable::Expired(why.clone()));
            }
            if account.ended {
                return Err(Unusable::Expired("the sign-in has ended".into()));
            }
            let forced = refused == Some(account.version);
            let due = account.connected == Connected::SignIn
                && account.version == seen
                && (account.due || forced);
            if !due {
                let credential = db
                    .open_provider_account(&self.keys, actor, account.id)
                    .await?;
                return Ok((account, credential));
            }
            let one = lock(&self.renewing).entry(account.id).or_default().clone();
            let held = one.lock().await;
            account = self.again(db, actor, account.id).await?;
            if account.version != seen || account.lost.is_some() {
                continue;
            }
            if db
                .claim_renewal(actor, account.id, seen, self.service.renewal_lease())
                .await?
            {
                // In a task of its own: a request that is given up must not drop a renewal whose old token is spent.
                let renewal = tokio::spawn(self.clone().renew(db.clone(), actor, account.clone()));
                let Ok(renewed) = time::timeout(WAIT_FOR_RENEWAL, renewal).await else {
                    // It goes on, and holds the renewal, until the new credential is written.
                    return Err(Unusable::Later("the sign-in is still being renewed".into()));
                };
                match renewed {
                    Ok(Ok(())) => account = self.again(db, actor, account.id).await?,
                    // Not forced, the access may still work: a provider that cannot renew now may still answer.
                    Ok(Err(Unusable::Later(why))) if !forced => {
                        tracing::warn!("a sign-in was not renewed: {why}");
                        let credential = db
                            .open_provider_account(&self.keys, actor, account.id)
                            .await?;
                        return Ok((account, credential));
                    }
                    Ok(Err(error)) => return Err(error),
                    Err(error) => return Err(Unusable::Later(error.to_string())),
                }
            } else {
                // Another server is renewing it.
                drop(held);
                if Instant::now() > deadline {
                    return Err(Unusable::Later("the sign-in is being renewed".into()));
                }
                time::sleep(Duration::from_millis(200)).await;
                account = self.again(db, actor, account.id).await?;
            }
        }
    }

    async fn again(
        &self,
        db: &Database,
        actor: AccountId,
        id: SecretId,
    ) -> Result<ProviderAccount, Unusable> {
        db.provider_account(actor, id)
            .await?
            .ok_or_else(|| Unusable::Expired("the account was removed".into()))
    }

    async fn renew(
        self: Arc<Self>,
        db: Database,
        actor: AccountId,
        account: ProviderAccount,
    ) -> Result<(), Unusable> {
        let _under_way = self.under_way.clone().read_owned().await;
        // Connected again since it was claimed: that credential is new, and not one to spend on a renewal.
        let Some(old) = db
            .open_for_renewal(&self.keys, actor, account.id, account.version)
            .await?
        else {
            return Ok(());
        };
        match self
            .service
            .renew(actor, account.id, &account.provider, old.expose())
            .await
        {
            Ok(Renewal::Renewed { credential, facts }) => {
                let credential =
                    serde_json::to_vec(&credential).map_err(|e| Unusable::Later(e.to_string()))?;
                self.keep(&db, actor, &account, &facts, &credential).await
            }
            Ok(Renewal::Ended { ended }) => {
                db.lose_provider(actor, account.id, account.version, &ended)
                    .await?;
                Err(Unusable::Expired(ended))
            }
            Err(error) => {
                db.release_renewal(actor, account.id).await?;
                Err(Unusable::Later(error.to_string()))
            }
        }
    }

    /// The provider has spent the old token: the new credential is written before anything else is done with it,
    /// however long that takes, and the renewal stays ours meanwhile, so that nobody spends the old one again.
    async fn keep(
        &self,
        db: &Database,
        actor: AccountId,
        account: &ProviderAccount,
        facts: &Facts,
        credential: &[u8],
    ) -> Result<(), Unusable> {
        let mut wait = Duration::from_millis(100);
        loop {
            let written = db
                .renewed_provider(
                    &self.keys,
                    actor,
                    account.id,
                    account.version,
                    facts.who.as_deref(),
                    facts.times(),
                    credential,
                )
                .await;
            match written {
                // Not written either when the account was removed or connected again: it is nobody's then.
                Ok(_) => return Ok(()),
                Err(error @ vera_database::Error::No(_)) => return Err(error.into()),
                Err(error) => {
                    tracing::error!("a renewed sign-in is not written yet: {error}");
                }
            }
            // With the database away this fails too, and no other server can claim the renewal either.
            let held = db
                .hold_renewal(
                    actor,
                    account.id,
                    account.version,
                    self.service.renewal_lease(),
                )
                .await;
            if let Err(error) = held {
                tracing::warn!("a renewal is not held: {error}");
            }
            time::sleep(wait).await;
            wait = (wait * 2).min(Duration::from_secs(5));
        }
    }
}

/// One request under way on an account.
pub struct Running {
    models: Arc<Models>,
    account: SecretId,
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(used) = lock(&self.models.used).get_mut(&self.account) {
            used.running -= 1;
        }
    }
}

/// Reads the file of the switched off providers again and again: a line in it stops a provider at once, with no
/// restart. A file that cannot be read leaves things as they are, and switches nothing back on.
async fn watch_off(
    file: PathBuf,
    set: watch::Sender<HashSet<String>>,
    stops: broadcast::Sender<Stop>,
) {
    let mut every = time::interval(LOOK);
    loop {
        every.tick().await;
        let now = match read_off(&file) {
            Ok(now) => now,
            Err(error) => {
                tracing::warn!("the switched off providers cannot be read: {error}");
                continue;
            }
        };
        let new: Vec<_> = now.difference(&set.borrow()).cloned().collect();
        set.send_if_modified(|old| {
            let changed = *old != now;
            *old = now;
            changed
        });
        for id in new {
            let _ = stops.send(Stop::Provider(id.into()));
        }
    }
}

/// Passes on what the database says is to be cut, and cuts everything when it was not heard for a moment.
async fn hear(db: Database, mut cuts: vera_database::Cuts, stops: broadcast::Sender<Stop>) {
    loop {
        while let Some(cut) = cuts.next().await {
            let _ = stops.send(match cut {
                Cut::Token(id) => Stop::Token(id),
                Cut::Account(id) => Stop::Account(id),
            });
        }
        tracing::warn!("the database is not heard: every answer under way is cut");
        let _ = stops.send(Stop::All);
        cuts = loop {
            match db.listen_cuts().await {
                Ok(cuts) => break cuts,
                Err(error) => {
                    tracing::warn!("the database cannot be heard: {error}");
                    time::sleep(Duration::from_secs(1)).await;
                }
            }
        };
        // What was taken back while nothing was heard.
        let _ = stops.send(Stop::All);
    }
}

pub fn routes(app: App) -> Router<App> {
    Router::new()
        .route("/api/models/providers", get(api::providers))
        .route("/api/models/accounts", get(api::accounts))
        .route("/api/models/accounts/{id}", delete(api::remove))
        .route("/api/models/accounts/{id}/label", put(api::name))
        .route("/api/models/accounts/{id}/usage", get(api::usage))
        .route("/api/models/accounts/{id}/models", get(api::models))
        .route(
            "/api/models/sign-ins",
            get(signin::open).post(signin::start),
        )
        .route(
            "/api/models/sign-ins/{id}",
            get(signin::show).post(signin::tell).delete(signin::cancel),
        )
        .route("/api/models/plans", get(api::plans))
        .route(
            "/api/models/choices",
            get(choices::show)
                .put(choices::choose)
                .delete(choices::forget),
        )
        .route("/api/models/choices/paid", put(choices::go_on_paid))
        .route(
            "/api/models/jobs/{id}/paid",
            post(choices::go_on_job).delete(choices::stop_paying),
        )
        .route(
            "/api/spaces/{space}/plan",
            post(api::accept_plan).delete(api::withdraw_plan),
        )
        .route("/api/models/token", post(api::token))
        .route("/api/models/tokens", delete(api::take_back_all))
        .route("/api/models/tokens/{id}", delete(api::take_back))
        .route("/model/{provider}/{*path}", any(route::model))
        // Nothing of these is kept by what is between: a token and a sign-in are among them.
        .layer(middleware::from_fn_with_state(app, accounts::headers))
}
