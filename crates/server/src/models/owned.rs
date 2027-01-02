//! A person's accounts as a choice of models sees them: how omp names each, which of them can answer, and the chain each
//! kind of work gets from what the person chose.

use super::{Models, lists::Known};
use std::collections::HashMap;
use vera_database::{ProviderAccount, SecretId};
use vera_domain::models::{Source, seeing, suggested};
use vera_protocol::{
    Fault, LONGEST_CHAIN, ModelChoice, ModelInstead, ModelKind, ModelPick, ModelShown, ModelState,
    ModelUnseeing, Notice,
};

/// How many of the last hexadecimal digits of an account's id tell it from another of its provider.
const DIGITS: usize = 12;

fn digits(account: SecretId) -> String {
    let id = account.0.simple().to_string();
    id[id.len() - DIGITS..].to_owned()
}

/// A person's accounts, less those closed when their account was come back to by mail, which serve nobody; with what
/// each has, as far as it is known.
pub struct Owned<'a> {
    models: &'a Models,
    /// As they were connected.
    pub accounts: Vec<&'a ProviderAccount>,
    pub known: HashMap<SecretId, Known>,
    /// The person said their chains may go on with what is paid by use when their plans cannot.
    goes_on: bool,
}

/// What a kind of work runs on.
pub struct Chain {
    /// Those that can answer, first choice first.
    pub picks: Vec<ModelPick>,
    /// The first choice the person made by hand, whether it can answer or not.
    pub chosen: Option<ModelPick>,
}

/// The account omp calls `name`: `provider~digits` is that account, and a provider's own name its first connected one,
/// which is its only one when the name was given.
pub fn resolve<'a>(
    accounts: impl IntoIterator<Item = &'a ProviderAccount>,
    name: &str,
) -> Option<&'a ProviderAccount> {
    let (provider, suffix) = name
        .split_once('~')
        .map_or((name, None), |(provider, suffix)| (provider, Some(suffix)));
    accounts
        .into_iter()
        .filter(|a| a.provider == provider)
        .filter(|a| suffix.is_none_or(|suffix| digits(a.id) == suffix))
        .min_by_key(|a| (a.made_at, a.id.0))
}

impl<'a> Owned<'a> {
    pub fn new(
        models: &'a Models,
        accounts: &'a [ProviderAccount],
        known: impl FnMut(&'a ProviderAccount) -> Option<Known>,
    ) -> Self {
        let mut accounts: Vec<&ProviderAccount> = accounts.iter().collect();
        accounts.sort_by_key(|a| (a.made_at, a.id.0));
        let mut known = known;
        let known = accounts
            .iter()
            .filter_map(|a| Some((a.id, known(a)?)))
            .collect();
        Self {
            models,
            accounts,
            known,
            goes_on: false,
        }
    }

    /// With the person's yes or no to money spent when their plans cannot go on: no until said.
    pub fn going_on(mut self, goes_on: bool) -> Self {
        self.goes_on = goes_on;
        self
    }

    /// Money is spent by no reserve the person did not choose: while they have a plan, an account paid by use joins
    /// only the chains they put it in by hand, unless they said it may go on.
    pub fn spared(&self, account: SecretId) -> bool {
        !self.goes_on && self.by_use(account) && self.has_plan()
    }

    pub fn has_plan(&self) -> bool {
        self.accounts
            .iter()
            .any(|a| !self.models.lists.by_use(&a.provider))
    }

    /// An account paid by use could answer in place of `failed`, and is kept out only because they have not said it may.
    pub fn waits_for_yes(&self, failed: Option<SecretId>) -> bool {
        self.accounts
            .iter()
            .any(|a| Some(a.id) != failed && self.models.fault(a).is_none() && self.spared(a.id))
    }

    pub fn account(&self, id: SecretId) -> Option<&'a ProviderAccount> {
        self.accounts.iter().copied().find(|a| a.id == id)
    }

    /// As omp is to name the account: its provider's own name while it is the only one of it. With two, each name says
    /// which, so that a request of a removed one never passes to the other unsaid.
    pub fn name(&self, account: &ProviderAccount) -> String {
        if self.apart(account).is_some() {
            format!("{}~{}", account.provider, digits(account.id))
        } else {
            account.provider.clone()
        }
    }

    /// `name/model` of a pick whose account is there.
    pub fn selector(&self, pick: &ModelPick) -> Option<String> {
        let account = self.account(SecretId(pick.account))?;
        Some(format!("{}/{}", self.name(account), pick.model))
    }

    /// The pick omp means by `name/model`, whatever became of it.
    pub fn picked(&self, selector: &str) -> Option<ModelPick> {
        let (name, model) = selector.split_once('/')?;
        let account = resolve(self.accounts.iter().copied(), name)?;
        Some(ModelPick {
            account: account.id.0,
            model: model.to_owned(),
        })
    }

    /// Whether it serves: one at its limit does, and the model service says when it comes back.
    pub fn usable(&self, account: &ProviderAccount) -> bool {
        matches!(
            self.models.fault(account),
            None | Some(Fault::Limited { .. })
        )
    }

    pub fn state(&self, pick: &ModelPick) -> ModelState {
        let Some(account) = self.account(SecretId(pick.account)) else {
            return ModelState::Removed;
        };
        match self.models.fault(account) {
            Some(Fault::Off) => ModelState::Off,
            Some(Fault::Limited { .. }) => ModelState::Limited,
            Some(_) => ModelState::Expired,
            None => match self.known.get(&account.id) {
                Some(Known::Found(models)) if !models.iter().any(|m| m.id == pick.model) => {
                    ModelState::Gone
                }
                _ => ModelState::Ready,
            },
        }
    }

    /// Whether the model takes pictures, where its account said which models it has.
    pub fn images(&self, pick: &ModelPick) -> Option<bool> {
        let models = self.models.lists.kept(SecretId(pick.account))?;
        models.iter().find(|m| m.id == pick.model).map(|m| m.images)
    }

    /// Of the chain of a kind of work, when the one that would answer now cannot take pictures: that one, and the
    /// model that can with the chain it then heads. A model of a plan comes before one paid by use, one already in the
    /// chain before the profile's among those that see and answer now, and no money is spent the chains may not.
    pub fn unseeing(&self, choice: &ModelChoice, kind: ModelKind) -> Option<ModelUnseeing> {
        let chain = self.chain(choice, kind).picks;
        let ready = |pick: &&ModelPick| self.state(pick) == ModelState::Ready;
        let first = chain.iter().find(ready).or_else(|| chain.first())?;
        if self.images(first) != Some(false) {
            return None;
        }
        let paid = |pick: &ModelPick| self.by_use(SecretId(pick.account));
        let held = || {
            let ready = chain.iter().filter(ready);
            ready.filter(|pick| self.images(pick) == Some(true))
        };
        let instead = held().find(|pick| !paid(pick)).cloned().or_else(|| {
            let mut sources = self.sources();
            sources.retain(|s| {
                let account = self.account(SecretId(s.account));
                account.is_some_and(|a| self.models.fault(a).is_none())
            });
            // The rule puts plans first: what it takes is paid by use only where no plan sees.
            let found = seeing(choice.profile, kind, &sources);
            match found {
                Some(pick) if !paid(&pick) => Some(pick),
                found => held().next().cloned().or(found),
            }
        });
        let model = self.shown(first.clone());
        Some(ModelUnseeing {
            model,
            instead: instead.map(|pick| ModelInstead {
                chain: self.headed(choice, kind, &pick, chain),
                model: self.shown(pick),
            }),
        })
    }

    /// The chain to keep as the person's own with `first` at its head. It is read from then on as chosen by hand: so it
    /// is what they put there, with the accounts that cannot answer now, or else what the profile takes without what
    /// is paid by use beside a plan, which their yes adds by itself and their no has to take away.
    fn headed(
        &self,
        choice: &ModelChoice,
        kind: ModelKind,
        first: &ModelPick,
        computed: Vec<ModelPick>,
    ) -> Vec<ModelPick> {
        let mut rest = choice.chains.get(&kind).cloned().unwrap_or_else(|| {
            let mut computed = computed;
            computed.retain(|p| !(self.has_plan() && self.by_use(SecretId(p.account))));
            computed
        });
        rest.retain(|other| other != first);
        // With no room for all, the last that can answer goes before one the person would miss when it is back.
        while rest.len() >= LONGEST_CHAIN {
            let last = rest.iter().rposition(|p| self.serves(p));
            rest.remove(last.unwrap_or(rest.len() - 1));
        }
        rest.insert(0, first.clone());
        rest
    }

    fn serves(&self, pick: &ModelPick) -> bool {
        matches!(self.state(pick), ModelState::Ready | ModelState::Limited)
    }

    /// The accounts a profile may take from: those that can answer, have said which models they have, and are not
    /// spared.
    fn sources(&self) -> Vec<Source<'_>> {
        self.accounts
            .iter()
            .filter(|a| self.usable(a) && !self.spared(a.id))
            .filter_map(|a| match self.known.get(&a.id)? {
                Known::Found(models) => Some(Source {
                    account: a.id.0,
                    provider: &a.provider,
                    by_use: self.by_use(a.id),
                    connected_at: a.made_at,
                    models,
                }),
                Known::Asking | Known::Late | Known::Failed => None,
            })
            .collect()
    }

    /// What the choice gives a kind of work: what the person put there by hand, and else what the profile takes. With
    /// nothing of theirs left that can answer, the profile's: the work goes on, and they are told.
    pub fn chain(&self, choice: &ModelChoice, kind: ModelKind) -> Chain {
        let chosen = choice.chains.get(&kind);
        let mut picks: Vec<ModelPick> = chosen
            .into_iter()
            .flatten()
            .filter(|pick| self.serves(pick))
            .cloned()
            .collect();
        if picks.is_empty() {
            picks = suggested(choice.profile, kind, &self.sources());
        } else if self.goes_on && self.has_plan() {
            // Their yes holds for a chain made by hand too: what is paid by use comes after what they put there.
            for more in suggested(choice.profile, kind, &self.sources()) {
                let account = SecretId(more.account);
                if picks.len() < LONGEST_CHAIN
                    && self.by_use(account)
                    && !picks.iter().any(|pick| pick.account == more.account)
                {
                    picks.push(more);
                }
            }
        }
        Chain {
            picks,
            chosen: chosen.and_then(|chain| chain.first()).cloned(),
        }
    }

    pub fn by_use(&self, account: SecretId) -> bool {
        self.account(account)
            .is_some_and(|a| self.models.lists.by_use(&a.provider))
    }

    /// The name of a model as any account that has it says it.
    pub fn called(&self, model: &str) -> Option<String> {
        self.accounts.iter().find_map(|account| {
            let models = self.models.lists.kept(account.id)?;
            let model = models.iter().find(|m| m.id == model)?;
            Some(model.name.clone())
        })
    }

    /// The model's own name, where its account said it.
    fn model_name(&self, pick: &ModelPick) -> String {
        self.models
            .lists
            .kept(SecretId(pick.account))
            .and_then(|models| {
                let model = models.iter().find(|m| m.id == pick.model)?;
                Some(model.name.clone())
            })
            // The account is gone: another that has the model says what it is called.
            .or_else(|| self.called(&pick.model))
            .unwrap_or_else(|| pick.model.clone())
    }

    /// The line that says an account cannot answer and nothing takes over from it.
    pub fn line(&self, account: &ProviderAccount, fault: Fault, paid_off: bool) -> Notice {
        Notice::Account {
            provider: account.provider.clone(),
            fault,
            paid_off,
            name: self.models.lists.name(&account.provider),
            account: self.apart(account),
            by_use: self.models.lists.by_use(&account.provider),
        }
    }

    /// What tells the account from another of its provider: its name, or else its place among them as they were
    /// connected. Nothing when it is the only one.
    fn apart(&self, account: &ProviderAccount) -> Option<String> {
        let mut of = self
            .accounts
            .iter()
            .filter(|a| a.provider == account.provider);
        let place = of.clone().position(|a| a.id == account.id)?;
        of.nth(1)?;
        Some(
            account
                .label
                .clone()
                .unwrap_or_else(|| format!("account {}", place + 1)),
        )
    }

    /// A pick as a line of a conversation says it, which others of a team may read: no address of the account.
    pub fn said(&self, pick: &ModelPick) -> String {
        let name = self.model_name(pick);
        match self
            .account(SecretId(pick.account))
            .and_then(|a| self.apart(a))
        {
            Some(account) => format!("{name} ({account})"),
            None => name,
        }
    }

    pub fn shown(&self, pick: ModelPick) -> ModelShown {
        let account = self.account(SecretId(pick.account));
        let back_at = account.and_then(|a| a.limited_until);
        ModelShown {
            provider: account.map(|a| a.provider.clone()).unwrap_or_default(),
            name: self.model_name(&pick),
            // On the person's own page the address tells two accounts apart best.
            account: account.and_then(|a| {
                let apart = self.apart(a)?;
                Some(
                    a.label
                        .as_ref()
                        .or(a.who.as_ref())
                        .cloned()
                        .unwrap_or(apart),
                )
            }),
            state: self.state(&pick),
            back_at,
            by_use: self.by_use(SecretId(pick.account)),
            images: self.images(&pick),
            pick,
        }
    }
}
