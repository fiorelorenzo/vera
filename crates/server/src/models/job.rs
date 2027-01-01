//! What the job of a conversation runs on: the model accounts of the person it belongs to, and no others. Their own
//! words are the only ones that reach their agent (`access::answered_on_own_account`), so their accounts serve also in
//! a conversation a team sees.

use super::Models;
use crate::limit::lock;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tokio::sync::mpsc;
use vera_database::{Database, ProviderAccount, SecretId};
use vera_protocol::{AccountId, Fault, Notice};

/// Which providers answer a job now, with which model, and what the person has to be told.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    /// Empty when no account can answer: the words wait.
    pub providers: Vec<String>,
    /// `provider/model`: the agent's, or else the first that works.
    pub model: Option<String>,
    pub notice: Option<Notice>,
    /// A model list is still being asked for: what the job has holds until it comes.
    pub pending: bool,
    /// No model can be named because a list did not come: words wait, and what a turn under way has stays.
    pub unlisted: bool,
}

/// The first model of each account, asked for apart from whoever waits for it: a provider that does not answer holds
/// nothing else up.
#[derive(Clone)]
pub struct Listed {
    found: Arc<Mutex<HashMap<SecretId, Listing>>>,
    /// Told when a list comes, or does not.
    came: mpsc::Sender<()>,
}

#[derive(Clone)]
enum Listing {
    Asking,
    Found(String),
    /// Until the next look in its own time.
    Failed,
}

impl Listed {
    pub fn new(came: mpsc::Sender<()>) -> Self {
        Self {
            found: Arc::default(),
            came,
        }
    }

    /// Lets the lists that did not come be asked for again.
    pub fn again(&self) {
        lock(&self.found).retain(|_, listing| !matches!(listing, Listing::Failed));
    }
}

impl Models {
    /// Why an account cannot answer now, if it cannot.
    pub(super) fn fault(&self, account: &ProviderAccount) -> Option<Fault> {
        if self.off(&account.provider) || self.off(&account.way) {
            Some(Fault::Off)
        } else if account.lost.is_some() || account.ended {
            Some(Fault::Ended)
        } else {
            account.limited_until.map(|back_at| Fault::Limited {
                back_at: Some(back_at),
            })
        }
    }

    /// Whether another account of the provider of `account` can answer now.
    pub(super) async fn other(
        &self,
        db: &Database,
        person: AccountId,
        provider: &str,
        account: SecretId,
    ) -> Result<bool, vera_database::Error> {
        let accounts = db.provider_accounts(person).await?;
        Ok(accounts.iter().any(|a| {
            a.id != account && a.provider == provider && !a.held && self.fault(a).is_none()
        }))
    }

    /// What a job runs on, of the person's `accounts`.
    pub fn plan(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        accounts: &[ProviderAccount],
        agent_model: Option<&str>,
        listed: &Listed,
    ) -> Plan {
        // What was closed when the account was come back to by mail serves nobody.
        let accounts: Vec<&ProviderAccount> = accounts.iter().filter(|a| !a.held).collect();
        // One at its limit still serves its provider: the model service says when it comes back.
        let usable: Vec<&ProviderAccount> = accounts
            .iter()
            .copied()
            .filter(|a| matches!(self.fault(a), None | Some(Fault::Limited { .. })))
            .collect();
        let mut providers: Vec<String> = usable.iter().map(|a| a.provider.clone()).collect();
        providers.sort_unstable();
        providers.dedup();
        let free = |a: &&ProviderAccount| self.fault(a).is_none();
        let theirs = agent_model.and_then(|model| {
            let provider = model.split_once('/')?.0;
            let mine = accounts.iter().copied().filter(|a| a.provider == provider);
            // The agent's model, while an account of its provider is free, or none of any other is either.
            let serves = mine.clone().any(|a| self.fault(a).is_none())
                || providers.iter().any(|p| p == provider) && !usable.iter().any(free);
            Some((model, provider, serves, mine.into_iter().next()))
        });
        let mut model = match theirs {
            Some((model, _, true, _)) => Some(model.to_owned()),
            _ => None,
        };
        let mut pending = false;
        if model.is_none() {
            let mut first: Vec<&ProviderAccount> = usable.clone();
            first.sort_by_key(|a| a.limited_until.is_some());
            let mut found = lock(&listed.found);
            for account in &first {
                match found.get(&account.id) {
                    Some(Listing::Found(first)) => {
                        model = Some(first.clone());
                        break;
                    }
                    Some(Listing::Asking) => pending = true,
                    Some(Listing::Failed) => {}
                    None => {
                        pending = true;
                        found.insert(account.id, Listing::Asking);
                        self.list(db.clone(), person, (*account).clone(), listed.clone());
                    }
                }
            }
            pending &= model.is_none();
        }
        // Said when what the person chose, or all they have, cannot answer.
        let notice = match theirs {
            _ if pending => None,
            Some((_, provider, false, account)) => Some(Notice::Account {
                provider: provider.to_owned(),
                fault: account
                    .and_then(|a| self.fault(a))
                    .unwrap_or(Fault::Removed),
                other: model.is_some(),
            }),
            _ if usable.is_empty() => {
                Some(
                    accounts
                        .first()
                        .map_or(Notice::NoAccount, |a| Notice::Account {
                            provider: a.provider.clone(),
                            fault: self.fault(a).unwrap_or(Fault::Ended),
                            other: false,
                        }),
                )
            }
            _ if model.is_none() => Some(Notice::Account {
                provider: usable[0].provider.clone(),
                fault: Fault::Unreachable,
                other: false,
            }),
            // One reached its limit and another of its provider answers in its place: said where it happens, so that
            // nobody is moved without being told.
            _ => usable.iter().find_map(|a| {
                let fault = self.fault(a)?;
                usable
                    .iter()
                    .any(|b| b.provider == a.provider && free(b))
                    .then(|| Notice::Account {
                        provider: a.provider.clone(),
                        fault,
                        other: true,
                    })
            }),
        };
        // With no model to name, words wait as with no account.
        let unlisted = model.is_none() && !pending && !usable.is_empty();
        if model.is_none() && !pending {
            providers.clear();
        }
        Plan {
            providers,
            model,
            notice,
            pending,
            unlisted,
        }
    }

    fn list(
        self: &Arc<Self>,
        db: Database,
        person: AccountId,
        account: ProviderAccount,
        listed: Listed,
    ) {
        let models = self.clone();
        tokio::spawn(async move {
            let id = account.id;
            let found = async {
                let (account, credential) = models
                    .credential(&db, person, account, None)
                    .await
                    .map_err(|why| anyhow::anyhow!("{why:?}"))?;
                let list = models
                    .service
                    .models(person, id, &account.provider, credential.expose())
                    .await?;
                list[0]["id"]
                    .as_str()
                    .map(str::to_owned)
                    .ok_or_else(|| anyhow::anyhow!("the list is empty"))
            };
            let listing = match found.await {
                Ok(model) => Listing::Found(model),
                Err(error) => {
                    tracing::warn!("the models of an account cannot be listed: {error:#}");
                    Listing::Failed
                }
            };
            lock(&listed.found).insert(id, listing);
            // A full channel has a look coming already.
            let _ = listed.came.try_send(());
        });
    }
}
