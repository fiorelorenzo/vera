//! Which models each account has, asked of the account service and kept for a while. A job asks without waiting, so that
//! a provider that does not answer holds nothing up; the page of the choices waits.

use super::Models;
use crate::limit::lock;
use anyhow::Context;
use serde::Deserialize;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    sync::{OnceCell, broadcast},
    time::Instant,
};
use vera_database::{Database, ProviderAccount, SecretId};
use vera_domain::models::Listed;
use vera_protocol::AccountId;

/// How long a list holds before it is asked again.
const FRESH: Duration = Duration::from_secs(600);

/// What an account has.
#[derive(Debug, Clone)]
pub struct Catalog {
    pub models: Arc<[Listed]>,
    /// Paid by use, and not by a plan with a limit of its own.
    pub by_use: bool,
}

#[derive(Debug, Clone)]
pub enum Known {
    Asking,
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
    /// The providers paid by a plan, which omp says and changes only with it.
    plans: OnceCell<HashSet<String>>,
}

impl Default for Lists {
    fn default() -> Self {
        Self {
            kept: Mutex::default(),
            came: broadcast::Sender::new(1),
            plans: OnceCell::new(),
        }
    }
}

impl Lists {
    /// Lets the lists that did not come be asked for again.
    pub fn again(&self) {
        lock(&self.kept).retain(|_, entry| !matches!(entry.known, Known::Failed));
    }

    pub fn listen(&self) -> broadcast::Receiver<()> {
        self.came.subscribe()
    }

    /// What is known of an account now, asking nothing: one already removed is still named by it.
    pub fn kept(&self, account: SecretId) -> Option<Catalog> {
        match &lock(&self.kept).get(&account)?.known {
            Known::Found(catalog) => Some(catalog.clone()),
            Known::Asking | Known::Failed => None,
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
                Some(entry) if entry.asked.elapsed() < FRESH => return entry.known.clone(),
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
        let found = self.list(db, person, account).await;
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
        }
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
                })
            })
            .collect();
        anyhow::ensure!(!models.is_empty(), "the list is empty");
        let plans = self
            .lists
            .plans
            .get_or_try_init(|| async {
                let providers = self.service.providers().await?;
                anyhow::Ok(
                    providers
                        .into_iter()
                        .filter(|p| p.plan)
                        .map(|p| p.provider)
                        .collect(),
                )
            })
            .await?;
        Ok(Catalog {
            models: models.into(),
            by_use: !plans.contains(&account.provider),
        })
    }
}
