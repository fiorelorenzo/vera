//! What the job of a conversation runs on: the models of its person's choice, on their own accounts and no others.
//! Their own words are the only ones that reach their agent (`access::answered_on_own_account`), so their accounts
//! serve also in a conversation a team sees.

use super::{Models, lists::Known, owned::Owned};
use std::{collections::HashSet, sync::Arc};
use vera_database::{Database, ProviderAccount, SecretId};
use vera_protocol::{
    AccountId, Fault, ModelChoice, ModelKind, ModelPick, ModelState, Notice, runner::Chains,
};

/// What a job runs on now, and what the person has to be told.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    /// The names omp is given for the accounts, in the order they come. Empty when no account can answer: the words
    /// wait.
    pub providers: Vec<String>,
    /// The accounts of those names, which the job's token opens.
    pub accounts: Vec<SecretId>,
    pub chains: Chains,
    /// The accounts of the conversation's own chain, one for each of its models.
    pub own: Vec<SecretId>,
    /// The accounts of that chain that can answer now, none at its limit.
    pub free: Vec<SecretId>,
    /// The accounts the person's money is not to be spent on: paid by use, without their yes, and in no chain they made.
    pub spared: Vec<SecretId>,
    /// The first choice of the conversation's own turns.
    pub first: Option<ModelPick>,
    pub notice: Option<Notice>,
    /// A model list is still waited for: what the job has holds until it comes, or until it is late.
    pub pending: bool,
    /// No model can be named because a list did not come: words wait, and what a turn under way has stays.
    pub unlisted: bool,
}

/// What the models of a job are chosen by.
pub struct Wanted<'a> {
    pub choice: &'a ModelChoice,
    /// The chains may go on with what is paid by use when the plans cannot.
    pub paid_goes_on: bool,
    /// The conversation is the person's chat with the agent.
    pub chat: bool,
    /// What the job's own turns had first until now.
    pub before: Option<&'a ModelPick>,
}

/// Why a pick that cannot answer cannot.
fn fault_of(state: ModelState) -> Option<Fault> {
    match state {
        ModelState::Ready | ModelState::Limited => None,
        ModelState::Expired => Some(Fault::Ended),
        ModelState::Off => Some(Fault::Off),
        ModelState::Gone => Some(Fault::Gone),
        ModelState::Removed => Some(Fault::Removed),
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

    /// What a job runs on, of the person's `accounts`: the chat's turns are a conversation's, a job's are complex
    /// work. Nothing is waited for: a list not here yet is asked for apart.
    pub fn plan(
        self: &Arc<Self>,
        db: &Database,
        person: AccountId,
        accounts: &[ProviderAccount],
        wanted: &Wanted<'_>,
    ) -> Plan {
        let choice = wanted.choice;
        let mine = Owned::new(self, accounts, |account| {
            matches!(self.fault(account), None | Some(Fault::Limited { .. }))
                .then(|| self.known(db, person, account))
        })
        .going_on(wanted.paid_goes_on);
        let own = mine.chain(
            choice,
            if wanted.chat {
                ModelKind::Chat
            } else {
                ModelKind::Complex
            },
        );
        let first = own.picks.first().cloned();
        // Every account's list is waited for a little, and not only the first choice's: a job given with part of its
        // chain would have no reserve for its turn, which keeps the models it began with. After that it starts with what
        // is known, and a reserve that comes later joins its chain. With no model to name yet there is nothing to say of
        // an account still asked: words wait on. A spared account's list would add no reserve.
        let still = |is: fn(&Known) -> bool| {
            let mut known = mine.known.iter();
            known.any(|(id, known)| !mine.spared(*id) && is(known))
        };
        let pending = still(|k| matches!(k, Known::Asking))
            || first.is_none() && still(|k| matches!(k, Known::Late));
        let usable = mine
            .accounts
            .iter()
            .find(|a| mine.usable(a) && !mine.spared(a.id));
        let by_hand = |account: SecretId| {
            let mut picks = choice.chains.values().flatten();
            picks.any(|pick| pick.account == account.0)
        };
        let mut plan = Plan {
            pending,
            // With no model to name, words wait as with no account.
            unlisted: first.is_none() && !pending && usable.is_some(),
            first,
            spared: mine
                .accounts
                .iter()
                .map(|a| a.id)
                .filter(|id| mine.spared(*id) && !by_hand(*id))
                .collect(),
            ..Plan::default()
        };
        plan.notice = match (&plan.first, usable) {
            _ if pending => None,
            // What the person chose, or what answered until now, cannot: said with who answers instead.
            (Some(first), _) => own
                .chosen
                .as_ref()
                .or(wanted.before)
                .filter(|meant| *meant != first)
                .and_then(|meant| {
                    Some(Notice::FellBack {
                        from: mine.said(meant),
                        to: mine.said(first),
                        why: Some(fault_of(mine.state(meant))?),
                        paid: mine.by_use(SecretId(first.account)),
                        unseeing: mine.images(first) == Some(false),
                    })
                })
                // Money that begins to be spent is said, also with nothing before to have fallen back from.
                .or_else(|| {
                    let spends = mine.by_use(SecretId(first.account)) && mine.has_plan();
                    (spends && own.chosen.is_none()).then(|| Notice::PaidNow {
                        to: mine.said(first),
                    })
                }),
            (None, None) => {
                // The one the person chose, or else the first connected that the chains may take, says why.
                let account = own
                    .chosen
                    .as_ref()
                    .and_then(|pick| mine.account(SecretId(pick.account)))
                    .or_else(|| {
                        let mut accounts = mine.accounts.iter().copied();
                        accounts.find(|a| !mine.spared(a.id))
                    });
                Some(account.map_or(Notice::NoAccount, |a| {
                    let fault = self.fault(a).unwrap_or(Fault::Ended);
                    mine.line(a, fault, mine.waits_for_yes(None))
                }))
            }
            (None, Some(account)) => {
                Some(mine.line(account, Fault::Unreachable, mine.waits_for_yes(None)))
            }
        };
        if plan.first.is_none() {
            return plan;
        }
        plan.own = own.picks.iter().map(|p| SecretId(p.account)).collect();
        plan.free = plan
            .own
            .iter()
            .copied()
            .filter(|id| mine.account(*id).is_some_and(|a| self.fault(a).is_none()))
            .collect();
        // A kind with no model of its own, as when no plan can answer for it, is done with what the job runs on: omp
        // would take one of the others by itself.
        let of = |kind| {
            let picks = mine.chain(choice, kind).picks;
            if picks.is_empty() {
                own.picks.clone()
            } else {
                picks
            }
        };
        let complex = of(ModelKind::Complex);
        let simple = of(ModelKind::Simple);
        let reviewer = of(ModelKind::Reviewer);
        // The check of permissions spends no money it was not given: with no model it may take, the person is asked.
        let mut check = mine.chain(choice, ModelKind::Check).picks;
        if check.is_empty() {
            let spared = |p: &ModelPick| mine.spared(SecretId(p.account));
            check = own.picks.iter().filter(|p| !spared(p)).cloned().collect();
        }
        let mut named = HashSet::new();
        let mut selectors = |picks: &[ModelPick], plan: &mut Plan| -> Vec<String> {
            picks
                .iter()
                .filter_map(|pick| {
                    let account = mine.account(SecretId(pick.account))?;
                    if named.insert(account.id) {
                        plan.accounts.push(account.id);
                        plan.providers.push(mine.name(account));
                    }
                    mine.selector(pick)
                })
                .collect()
        };
        plan.chains = Chains {
            own: selectors(&own.picks, &mut plan),
            complex: selectors(&complex, &mut plan),
            simple: selectors(&simple, &mut plan),
            reviewer: selectors(&reviewer, &mut plan),
            check: selectors(&check, &mut plan),
        };
        plan
    }

    /// The line for a job whose model `from` passed to `to`, both as omp names them, with why as the accounts say it,
    /// or else as the computer heard it.
    pub fn fell_back(
        &self,
        accounts: &[ProviderAccount],
        from: &str,
        to: &str,
        heard: Option<Fault>,
    ) -> Notice {
        let mine = Owned::new(self, accounts, |_| None);
        let (left, went) = (mine.picked(from), mine.picked(to));
        let account = |pick: &Option<ModelPick>| {
            pick.as_ref()
                .and_then(|pick| mine.account(SecretId(pick.account)))
        };
        let why = match account(&left) {
            // A provider's own name passes to another account of it once the one it stood for is removed.
            Some(left) if account(&went).is_none_or(|went| went.id != left.id) => {
                self.fault(left).or(heard).unwrap_or(Fault::Unreachable)
            }
            _ => Fault::Removed,
        };
        let said = |selector: &str, pick: &Option<ModelPick>| {
            pick.as_ref().map_or_else(
                || {
                    let model = selector
                        .split_once('/')
                        .map_or(selector, |(_, model)| model);
                    // The account is gone: another that has the model says what it is called.
                    mine.called(model).unwrap_or_else(|| model.to_owned())
                },
                |pick| mine.said(pick),
            )
        };
        Notice::FellBack {
            from: said(from, &left),
            to: said(to, &went),
            why: Some(why),
            paid: went
                .as_ref()
                .is_some_and(|pick| mine.by_use(SecretId(pick.account))),
            unseeing: went
                .as_ref()
                .is_some_and(|pick| mine.images(pick) == Some(false)),
        }
    }

    /// The model omp calls `selector`, as a line of the conversation says it.
    pub fn said(&self, accounts: &[ProviderAccount], selector: &str) -> Option<String> {
        let mine = Owned::new(self, accounts, |_| None);
        mine.picked(selector).map(|pick| mine.said(&pick))
    }
}
