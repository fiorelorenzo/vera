//! What the job of a conversation runs on: the model accounts of the person it belongs to, and no others. Their own
//! words are the only ones that reach their agent (`access::answered_on_own_account`), so their accounts serve also in
//! a conversation a team sees.

use super::{Models, Unusable};
use std::{collections::HashMap, sync::Arc};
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
}

/// The first model each account lists, asked once for a connection of a computer.
pub type Listed = HashMap<SecretId, String>;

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

    /// Whether an account of `person` other than `account` can answer now.
    pub(super) async fn other(
        &self,
        db: &Database,
        person: AccountId,
        account: SecretId,
    ) -> Result<bool, vera_database::Error> {
        let accounts = db.provider_accounts(person).await?;
        Ok(accounts
            .iter()
            .any(|a| a.id != account && self.fault(a).is_none()))
    }

    pub async fn plan(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        agent_model: Option<&str>,
        listed: &mut Listed,
    ) -> Result<Plan, Unusable> {
        let accounts = db.provider_accounts(person).await?;
        // One at its limit still serves its provider: the model service says when it comes back.
        let usable: Vec<&ProviderAccount> = accounts
            .iter()
            .filter(|a| matches!(self.fault(a), None | Some(Fault::Limited { .. })))
            .collect();
        let mut providers: Vec<String> = usable.iter().map(|a| a.provider.clone()).collect();
        providers.sort_unstable();
        providers.dedup();
        let free = |a: &&ProviderAccount| self.fault(a).is_none();
        let theirs = agent_model.and_then(|model| {
            let provider = model.split_once('/')?.0;
            let mine = accounts.iter().filter(|a| a.provider == provider);
            // The agent's model, while an account of its provider is free, or none of any other is either.
            let serves = mine.clone().any(|a| self.fault(a).is_none())
                || providers.iter().any(|p| p == provider) && !usable.iter().any(free);
            Some((model, provider, serves, mine.into_iter().next()))
        });
        let mut model = match theirs {
            Some((model, _, true, _)) => Some(model.to_owned()),
            _ => None,
        };
        if model.is_none() {
            let mut first: Vec<&ProviderAccount> = usable.clone();
            first.sort_by_key(|a| a.limited_until.is_some());
            for account in first {
                if let Some(found) = self.first_model(db, person, account, listed).await {
                    model = Some(found);
                    break;
                }
            }
            if model.is_none() && !usable.is_empty() {
                return Err(Unusable::Later("no account lists its models now".into()));
            }
        }
        // Said when what the person chose, or all they have, cannot answer.
        let notice = match theirs {
            Some((_, provider, false, account)) => Some(Notice::Account {
                provider: provider.to_owned(),
                fault: account
                    .and_then(|a| self.fault(a))
                    .unwrap_or(Fault::Removed),
                other: model.is_some(),
            }),
            _ if !usable.is_empty() => None,
            _ => Some(
                accounts
                    .first()
                    .map_or(Notice::NoAccount, |a| Notice::Account {
                        provider: a.provider.clone(),
                        fault: self.fault(a).unwrap_or(Fault::Ended),
                        other: false,
                    }),
            ),
        };
        Ok(Plan {
            providers,
            model,
            notice,
        })
    }

    async fn first_model(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        account: &ProviderAccount,
        listed: &mut Listed,
    ) -> Option<String> {
        if let Some(model) = listed.get(&account.id) {
            return Some(model.clone());
        }
        let found = async {
            let (account, credential) = self
                .credential(db, person, account.clone(), None)
                .await
                .map_err(|why| anyhow::anyhow!("{why:?}"))?;
            let models = self
                .service
                .models(person, account.id, &account.provider, credential.expose())
                .await?;
            anyhow::Ok(models[0]["id"].as_str().map(str::to_owned))
        };
        match found.await {
            Ok(model) => {
                listed.insert(account.id, model.clone()?);
                model
            }
            Err(error) => {
                tracing::warn!("the models of an account cannot be listed: {error:#}");
                None
            }
        }
    }
}
