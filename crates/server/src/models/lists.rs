//! Which models each account has, asked of the account service and kept for a while. A job asks without waiting, and
//! holds its first turn for a list on its way only for a little: a provider that does not answer holds nothing up. The
//! page of the choices waits.

use super::Models;
use crate::limit::lock;
use anyhow::Context;
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{OnceCell, broadcast},
    time::{self, Instant},
};
use vera_database::{Database, ProviderAccount, SecretId};
use vera_domain::models::Listed;
use vera_protocol::AccountId;

/// How long a list holds before it is asked again.
const FRESH: Duration = Duration::from_secs(600);

/// How long a job waits for a list on its way, so that its first turn does not go out without a reserve that is about
/// to be known.
const WAITED_FOR: Duration = Duration::from_secs(5);

/// The models an account says it has.
pub type Catalog = Arc<[Listed]>;

#[derive(Debug, Clone)]
pub enum Known {
    Asking,
    /// Still asked, and longer than a job waits.
    Late,
    Found(Catalog),
    /// Until it is asked [`Lists::again`].
    Failed,
}

struct Entry {
    known: Known,
    /// When it was last asked.
    asked: Instant,
}

pub struct Lists {
    kept: Mutex<HashMap<SecretId, Entry>>,
    /// Told when a list comes, or does not.
    came: broadcast::Sender<()>,
    /// Whether each provider is paid by a plan, and what it is called, which omp says and changes only with it. Asked
    /// before the first list, so that of every account that has one it is known how it is paid.
    providers: OnceCell<HashMap<String, (bool, String)>>,
}

impl Default for Lists {
    fn default() -> Self {
        Self {
            kept: Mutex::default(),
            came: broadcast::Sender::new(1),
            providers: OnceCell::new(),
        }
    }
}

impl Lists {
    /// Lets the lists that did not come be asked for again.
    pub fn again(&self) {
        lock(&self.kept).retain(|_, entry| !matches!(entry.known, Known::Failed));
    }

    /// Paid by use, and not by a plan with a limit of its own: false while nothing is known of any provider.
    pub fn by_use(&self, provider: &str) -> bool {
        self.providers
            .get()
            .is_some_and(|all| !all.get(provider).is_some_and(|(plan, _)| *plan))
    }

    /// What people call the provider.
    pub fn name(&self, provider: &str) -> String {
        let named = self.providers.get().and_then(|all| all.get(provider));
        named.map_or_else(|| provider.to_owned(), |(_, name)| name.clone())
    }

    pub fn listen(&self) -> broadcast::Receiver<()> {
        self.came.subscribe()
    }

    /// What is known of an account now, asking nothing: one already removed is still named by it.
    pub fn kept(&self, account: SecretId) -> Option<Catalog> {
        match &lock(&self.kept).get(&account)?.known {
            Known::Found(catalog) => Some(catalog.clone()),
            Known::Asking | Known::Late | Known::Failed => None,
        }
    }

    fn keep(&self, account: SecretId, known: Known) {
        let mut kept = lock(&self.kept);
        // A list that does not come again leaves the one there was.
        if matches!(known, Known::Failed)
            && matches!(
                kept.get(&account),
                Some(Entry {
                    known: Known::Found(_),
                    ..
                })
            )
        {
            return;
        }
        kept.insert(
            account,
            Entry {
                known,
                asked: Instant::now(),
            },
        );
    }
}

impl Models {
    /// Asks, once, how each provider is paid and what it is called.
    pub(super) async fn providers(&self) -> anyhow::Result<()> {
        self.lists
            .providers
            .get_or_try_init(|| async {
                let all = self.service.providers().await?.into_iter();
                anyhow::Ok(all.map(|p| (p.provider, (p.plan, p.name))).collect())
            })
            .await?;
        Ok(())
    }

    /// What is known of the account, asked for apart where it is not, or not lately.
    pub(super) fn known(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        account: &ProviderAccount,
    ) -> Known {
        let known = {
            let mut kept = lock(&self.lists.kept);
            match kept.get_mut(&account.id) {
                Some(entry) if entry.asked.elapsed() < FRESH => {
                    return match entry.known {
                        Known::Asking if entry.asked.elapsed() >= WAITED_FOR => Known::Late,
                        _ => entry.known.clone(),
                    };
                }
                Some(entry) => {
                    entry.asked = Instant::now();
                    entry.known.clone()
                }
                None => {
                    let asking = Entry {
                        known: Known::Asking,
                        asked: Instant::now(),
                    };
                    kept.insert(account.id, asking);
                    Known::Asking
                }
            }
        };
        let (models, db, account) = (self.clone(), db.clone(), account.clone());
        tokio::spawn(async move {
            models.ask(&db, person, account).await;
        });
        known
    }

    /// What the account has, waiting for it where it is not known.
    pub(super) async fn catalog(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        account: &ProviderAccount,
    ) -> Option<Catalog> {
        if let Some(catalog) = self.lists.kept(account.id) {
            return Some(catalog);
        }
        self.ask(db, person, account.clone()).await
    }

    async fn ask(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        account: ProviderAccount,
    ) -> Option<Catalog> {
        let id = account.id;
        let mut listing = std::pin::pin!(self.list(db, person, account));
        let found = if let Ok(found) = time::timeout(WAITED_FOR, &mut listing).await {
            found
        } else {
            // The jobs that wait for it go on now with what is known, not at their next look.
            let _ = self.lists.came.send(());
            listing.await
        };
        let found = match found {
            Ok(catalog) => Some(catalog),
            Err(error) => {
                tracing::warn!("the models of an account cannot be listed: {error:#}");
                None
            }
        };
        self.lists
            .keep(id, found.clone().map_or(Known::Failed, Known::Found));
        // Nobody may be listening.
        let _ = self.lists.came.send(());
        found
    }

    async fn list(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        account: ProviderAccount,
    ) -> anyhow::Result<Catalog> {
        #[derive(Deserialize)]
        struct Row {
            id: String,
            name: String,
            price: Option<f64>,
            class: String,
            revision: Vec<u32>,
            images: bool,
        }
        self.providers().await?;
        let (account, credential) = self
            .credential(db, person, account, None)
            .await
            .map_err(|why| anyhow::anyhow!("{why:?}"))?;
        let list = self
            .service
            .models(person, account.id, &account.provider, credential.expose())
            .await?;
        let rows: Vec<Row> = serde_json::from_value(list).context("not a list of models")?;
        let prefix = format!("{}/", account.provider);
        let models: Vec<Listed> = rows
            .into_iter()
            .filter_map(|row| {
                Some(Listed {
                    id: row.id.strip_prefix(&prefix)?.to_owned(),
                    name: row.name,
                    price: row.price,
                    class: row.class,
                    revision: row.revision,
                    images: row.images,
                })
            })
            .collect();
        anyhow::ensure!(!models.is_empty(), "the list is empty");
        Ok(models.into())
    }
}
