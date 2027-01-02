//! Which model does each kind of work, by a rule over what the person's accounts have and not by a list of names, which
//! would be old at the next release. A provider says which of its models is its best by what it charges for it, on a
//! plan too, where the list price is known: so an account's models are ordered by price, and a profile takes its places
//! in that order.

use uuid::Uuid;
use vera_protocol::{LONGEST_CHAIN, ModelKind, ModelPick, ModelProfile};

/// A chat model an account says it has.
#[derive(Debug, Clone, PartialEq)]
pub struct Listed {
    /// As omp names it, without its provider.
    pub id: String,
    pub name: String,
    /// The list price of a million tokens of an answer, in dollars. Nothing where omp does not know it.
    pub price: Option<f64>,
    /// Who makes it, as omp classes it, so that one maker's generation is not measured against another's.
    pub class: String,
    /// The version in its name, `[5, 6]` of `claude-opus-5-6`.
    pub revision: Vec<u32>,
    /// It takes pictures, as omp's catalogue says.
    pub images: bool,
}

/// An account as the rule sees it.
#[derive(Debug, Clone, Copy)]
pub struct Source<'a> {
    pub account: Uuid,
    pub provider: &'a str,
    /// Paid by use, and not by a plan with a limit of its own.
    pub by_use: bool,
    pub connected_at: i64,
    pub models: &'a [Listed],
}

/// A model's name without its numbers: what stays the same from one version to the next.
fn line(id: &str) -> String {
    id.split(['-', '.'])
        .filter(|part| !part.bytes().all(|b| b.is_ascii_digit()))
        .collect::<Vec<_>>()
        .join("-")
}

/// What an account offers to choose among: the newest of the versions of one name, and not a model whose name is
/// another's with something after it at no less, which is a way of asking that one (`-fast`, `-1m`).
#[must_use]
pub fn offered(models: &[Listed]) -> Vec<&Listed> {
    let variant = |of: &Listed| {
        models.iter().any(|base| {
            of.id
                .strip_prefix(base.id.as_str())
                .is_some_and(|rest| rest.starts_with('-'))
                && of.price >= base.price
        })
    };
    let mut newest: Vec<(&Listed, String)> = Vec::new();
    for model in models.iter().filter(|m| !variant(m)) {
        let name = line(&model.id);
        match newest.iter_mut().find(|(_, of)| *of == name) {
            Some((kept, _)) => {
                if (&model.revision, kept.id.len()) > (&kept.revision, model.id.len()) {
                    *kept = model;
                }
            }
            None => newest.push((model, name)),
        }
    }
    newest.into_iter().map(|(model, _)| model).collect()
}

/// The models of an account that differ in kind, the best first, one for each price, of those it [`offered`]:
///
/// * of each maker only its newest generation, and an older model only where it costs less than half of the cheapest
///   of the new ones;
/// * without a price nothing can be ordered: the first listed stands alone.
#[must_use]
pub fn levels(models: &[Listed]) -> Vec<&Listed> {
    let priced: Vec<(&Listed, f64)> = offered(models)
        .into_iter()
        .filter_map(|m| m.price.filter(|p| *p > 0.0).map(|p| (m, p)))
        .collect();
    if priced.is_empty() {
        return models.first().into_iter().collect();
    }
    let major = |m: &Listed| m.revision.first().copied().unwrap_or_default();
    let latest = |m: &Listed| {
        priced
            .iter()
            .filter(|(other, _)| other.class == m.class)
            .all(|(other, _)| major(other) <= major(m))
    };
    let cheapest = priced
        .iter()
        .filter(|(m, _)| latest(m))
        .map(|(_, p)| *p)
        .fold(f64::MAX, f64::min);
    let mut kept: Vec<(&Listed, f64)> = priced
        .iter()
        .copied()
        .filter(|(m, price)| latest(m) || price * 2.0 < cheapest)
        .collect();
    kept.sort_by(|(a, x), (b, y)| {
        y.total_cmp(x)
            .then_with(|| b.revision.cmp(&a.revision))
            .then_with(|| a.id.len().cmp(&b.id.len()))
            .then_with(|| a.id.cmp(&b.id))
    });
    kept.dedup_by(|(_, x), (_, y)| x.total_cmp(y).is_eq());
    kept.into_iter().map(|(m, _)| m).collect()
}

/// The place a profile takes among `n` levels, the best at 0. `n` is not 0.
fn place(profile: ModelProfile, kind: ModelKind, n: usize) -> usize {
    let top = 0;
    // The best is set apart where there are enough: it is slow and costly for everyday work.
    let strong = usize::from(n >= 4);
    let middle = n.saturating_sub(2);
    let light = n - 1;
    let quick = if n >= 3 { middle } else { light };
    match (profile, kind) {
        (ModelProfile::Fast, ModelKind::Chat | ModelKind::Complex | ModelKind::Reviewer) => quick,
        (ModelProfile::Balanced, ModelKind::Chat) => middle,
        (ModelProfile::Balanced, ModelKind::Complex | ModelKind::Reviewer) => strong,
        (ModelProfile::Best, ModelKind::Chat | ModelKind::Complex | ModelKind::Reviewer) => top,
        (ModelProfile::Best, ModelKind::Simple) => middle,
        (ModelProfile::Fast | ModelProfile::Balanced, ModelKind::Simple)
        | (_, ModelKind::Check) => light,
    }
}

/// The chain a profile gives a kind of work: the model of that place in each account, plans before what is paid by
/// use, then the provider connected first, then its accounts as they were connected. The reviewer reads with another
/// provider than the one that does the work, where there is one: a second pair of eyes. Never at the price of money
/// while a plan can read.
#[must_use]
pub fn suggested(profile: ModelProfile, kind: ModelKind, sources: &[Source]) -> Vec<ModelPick> {
    let first_of = |provider: &str| {
        sources
            .iter()
            .filter(|s| s.provider == provider)
            .map(|s| (s.by_use, s.connected_at))
            .min()
            .unwrap_or_default()
    };
    let mut order: Vec<&Source> = sources.iter().filter(|s| !s.models.is_empty()).collect();
    order.sort_by_key(|s| (s.by_use, first_of(s.provider), s.provider, s.connected_at));
    if kind == ModelKind::Reviewer
        && let Some(works) = order.first().map(|s| s.provider)
    {
        order.sort_by_key(|s| (s.by_use, s.provider == works));
    }
    order
        .into_iter()
        .filter_map(|source| {
            let levels = levels(source.models);
            let model = levels.get(place(profile, kind, levels.len().max(1)))?;
            Some(ModelPick {
                account: source.account,
                model: model.id.clone(),
            })
        })
        .take(LONGEST_CHAIN)
        .collect()
}

/// What the profile takes among the models that take pictures, for words that come with one.
#[must_use]
pub fn seeing(profile: ModelProfile, kind: ModelKind, sources: &[Source]) -> Option<ModelPick> {
    let kept: Vec<Vec<Listed>> = sources
        .iter()
        .map(|s| s.models.iter().filter(|m| m.images).cloned().collect())
        .collect();
    let sources: Vec<Source> = sources
        .iter()
        .zip(&kept)
        .map(|(source, models)| Source { models, ..*source })
        .collect();
    suggested(profile, kind, &sources).into_iter().next()
}

/// The roles of omp that each kind of work stands for, with the chain of each: omp's own settings `modelRoles` and
/// `retry.fallbackChains` are written from them. Helpers do parts of a job, so they work as a job does.
#[must_use]
pub fn roles<'a>(
    own: &'a [String],
    complex: &'a [String],
    simple: &'a [String],
    reviewer: &'a [String],
) -> [(&'static str, &'a [String]); 9] {
    [
        ("default", own),
        ("slow", complex),
        ("plan", complex),
        ("task", complex),
        ("smol", simple),
        ("tiny", simple),
        ("commit", simple),
        ("judge", simple),
        ("advisor", reviewer),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed(id: &str, price: f64) -> Listed {
        let revision = id
            .split(['-', '.'])
            .filter(|p| p.len() < 4)
            .filter_map(|p| p.parse().ok())
            .collect();
        Listed {
            id: id.into(),
            name: id.into(),
            price: Some(price).filter(|p| *p > 0.0),
            // As omp classes them: by maker, not by name.
            class: if id.starts_with("claude") {
                "anthropic".into()
            } else {
                "openai".into()
            },
            revision,
            images: true,
        }
    }

    fn claude() -> Vec<Listed> {
        [
            ("claude-fable-5-2", 40.0),
            ("claude-mythos-5-2", 40.0),
            ("claude-haiku-4-5", 5.0),
            ("claude-haiku-5-5", 0.5),
            ("claude-opus-4-5", 25.0),
            ("claude-opus-4-5-20251101", 25.0),
            ("claude-opus-5-5", 20.0),
            ("claude-opus-5-6", 20.0),
            ("claude-sonnet-5-6", 10.0),
        ]
        .map(|(id, price)| listed(id, price))
        .into()
    }

    fn chatgpt() -> Vec<Listed> {
        [
            ("gpt-5.6-luna", 1.2),
            ("gpt-5.6-sol", 30.0),
            ("gpt-6-astra", 50.0),
            ("gpt-6-luna", 0.5),
            ("gpt-6-sol", 10.0),
            ("gpt-6.1-terra", 5.0),
            ("gpt-6.2-sol", 10.0),
            ("gpt-6.3-astra", 40.0),
        ]
        .map(|(id, price)| listed(id, price))
        .into()
    }

    fn ids<'a>(levels: &[&'a Listed]) -> Vec<&'a str> {
        levels.iter().map(|m| m.id.as_str()).collect()
    }

    #[test]
    fn the_newest_of_each_name_in_the_newest_generation_the_best_first() {
        assert_eq!(
            ids(&levels(&claude())),
            [
                "claude-fable-5-2",
                "claude-opus-5-6",
                "claude-sonnet-5-6",
                "claude-haiku-5-5"
            ]
        );
        assert_eq!(
            ids(&levels(&chatgpt())),
            [
                "gpt-6.3-astra",
                "gpt-6.2-sol",
                "gpt-6.1-terra",
                "gpt-6-luna"
            ]
        );
        // A key lists far more: the old and dear ones, and other ways of asking the same model, take no place.
        let mut key = chatgpt();
        key.extend(
            [
                ("gpt-5-pro", 120.0),
                ("gpt-5-nano", 0.4),
                ("gpt-6.2-sol-fast", 20.0),
                ("gpt-6.2-sol-healthcare", 10.0),
                ("o1-pro", 600.0),
            ]
            .map(|(id, price)| listed(id, price)),
        );
        assert_eq!(ids(&levels(&key)), ids(&levels(&chatgpt())));
        // An older model fills in only where it is much cheaper than anything new.
        key.push(listed("gpt-5.4-mini", 0.2));
        assert_eq!(ids(&levels(&key)).last(), Some(&"gpt-5.4-mini"));
    }

    #[test]
    fn a_new_release_takes_its_place_with_no_change_here() {
        let mut models = claude();
        models.extend([
            listed("claude-opus-6", 30.0),
            listed("claude-sonnet-6", 12.0),
        ]);
        models.push(listed("claude-haiku-6", 0.4));
        assert_eq!(
            ids(&levels(&models)),
            ["claude-opus-6", "claude-sonnet-6", "claude-haiku-6"]
        );
    }

    #[test]
    fn without_a_price_the_first_listed_stands() {
        let models = [listed("house-a", 0.0), listed("house-b", 0.0)];
        assert_eq!(ids(&levels(&models)), ["house-a"]);
        assert_eq!(levels(&[]), Vec::<&Listed>::new());
    }

    fn source<'a>(
        n: u128,
        provider: &'a str,
        by_use: bool,
        connected_at: i64,
        models: &'a [Listed],
    ) -> Source<'a> {
        Source {
            account: Uuid::from_u128(n),
            provider,
            by_use,
            connected_at,
            models,
        }
    }

    fn chain(profile: ModelProfile, kind: ModelKind, sources: &[Source]) -> Vec<String> {
        suggested(profile, kind, sources)
            .into_iter()
            .map(|p| p.model)
            .collect()
    }

    #[test]
    fn a_profile_takes_its_places_and_a_plan_comes_before_a_key() {
        let (claude, chatgpt) = (claude(), chatgpt());
        let one = [source(1, "anthropic", false, 2, &claude)];
        let of = |profile| {
            [ModelKind::Chat, ModelKind::Complex, ModelKind::Simple]
                .map(|kind| chain(profile, kind, &one).remove(0))
        };
        assert_eq!(
            of(ModelProfile::Fast),
            ["claude-sonnet-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]
        );
        assert_eq!(
            of(ModelProfile::Balanced),
            ["claude-sonnet-5-6", "claude-opus-5-6", "claude-haiku-5-5"]
        );
        assert_eq!(
            of(ModelProfile::Best),
            ["claude-fable-5-2", "claude-fable-5-2", "claude-sonnet-5-6"]
        );

        let both = [
            source(3, "openai", true, 1, &chatgpt),
            source(2, "openai-codex", false, 5, &chatgpt),
            source(1, "anthropic", false, 2, &claude),
        ];
        let complex = suggested(ModelProfile::Balanced, ModelKind::Complex, &both);
        assert_eq!(
            complex
                .iter()
                .map(|p| p.account.as_u128())
                .collect::<Vec<_>>(),
            [1, 2, 3],
            "the plans first, the one connected first, and the key last"
        );
        let reviewer = suggested(ModelProfile::Balanced, ModelKind::Reviewer, &both);
        assert_eq!(reviewer[0].account.as_u128(), 2, "another reads the work");
        // A plan and a key: the plan reads its own work before the key is paid for a second pair of eyes.
        let plan_and_key = [
            source(3, "openai", true, 1, &chatgpt),
            source(1, "anthropic", false, 2, &claude),
        ];
        let reviewer = suggested(ModelProfile::Balanced, ModelKind::Reviewer, &plan_and_key);
        assert_eq!(reviewer[0].account.as_u128(), 1);
        assert_eq!(
            chain(ModelProfile::Balanced, ModelKind::Check, &both)[0],
            "claude-haiku-5-5"
        );
    }

    #[test]
    fn pictures_go_to_what_the_profile_takes_among_the_models_that_see() {
        let mut blind = claude();
        blind.iter_mut().for_each(|m| m.images = false);
        let mut some = chatgpt();
        some.iter_mut()
            .for_each(|m| m.images = m.id != "gpt-6.2-sol");
        let sources = [
            source(1, "anthropic", false, 1, &blind),
            source(2, "openai-codex", false, 2, &some),
        ];
        let pick = seeing(ModelProfile::Balanced, ModelKind::Complex, &sources).unwrap();
        assert_eq!(pick.account.as_u128(), 2);
        assert!(some.iter().any(|m| m.id == pick.model && m.images));
        assert_eq!(
            seeing(ModelProfile::Balanced, ModelKind::Chat, &sources[..1]),
            None
        );
    }
}
