//! What changes in omp's settings from one version to another, and what is left for us to do.

use crate::{Audience, Catalog, Kind, LoadError, Setting, lines};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, fmt};

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Changes {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    /// The settings of both versions that differ, with the fields that do.
    pub changed: Vec<(String, Vec<String>)>,
    /// Settings of the new version with no line: they stay hidden.
    pub to_classify: Vec<String>,
    /// Shown settings whose line lacks something, such as the name of a new value.
    pub incomplete: Vec<String>,
    /// Lines about a setting the new version does not have.
    pub stale: Vec<String>,
}

type Fields = BTreeMap<String, Value>;

/// Compares two data files of `scripts/omp-settings.mjs` against the classification lines.
pub fn compare(before: &str, after: &str, classes: &str) -> Result<Changes, LoadError> {
    #[derive(Deserialize)]
    struct DataFile {
        settings: Vec<Fields>,
    }
    let by_id = |data: &str| -> Result<BTreeMap<String, Fields>, LoadError> {
        let data: DataFile = serde_json::from_str(data)?;
        Ok(data
            .settings
            .into_iter()
            .filter_map(|mut fields| {
                // Where omp's code holds a setting is not a change of the setting.
                fields.remove("declared");
                fields.remove("read");
                Some((fields.get("id")?.as_str()?.to_owned(), fields))
            })
            .collect())
    };
    let before = by_id(before)?;
    let new = by_id(after)?;
    let lines = lines(classes)?;
    let catalog = Catalog::load(after, classes)?;

    let mut changes = Changes {
        added: new
            .keys()
            .filter(|id| !before.contains_key(*id))
            .cloned()
            .collect(),
        removed: before
            .keys()
            .filter(|id| !new.contains_key(*id))
            .cloned()
            .collect(),
        to_classify: new
            .keys()
            .filter(|id| !lines.contains_key(*id))
            .cloned()
            .collect(),
        stale: lines
            .keys()
            .filter(|id| !new.contains_key(*id))
            .cloned()
            .collect(),
        incomplete: catalog
            .settings()
            .iter()
            .filter(|setting| !complete(setting, &catalog))
            .map(|setting| setting.id().to_owned())
            .collect(),
        changed: Vec::new(),
    };
    changes.stale.sort();
    for (id, new) in &new {
        let Some(old) = before.get(id) else { continue };
        let mut fields: Vec<String> = old
            .keys()
            .chain(new.keys().filter(|field| !old.contains_key(*field)))
            .filter(|field| old.get(*field) != new.get(*field))
            .cloned()
            .collect();
        if !fields.is_empty() {
            fields.sort();
            changes.changed.push((id.clone(), fields));
        }
    }
    Ok(changes)
}

/// Whether a line says all that the product needs about its setting.
fn complete(setting: &Setting, catalog: &Catalog) -> bool {
    let class = &setting.class;
    let takes = |value: &Option<Value>| {
        value
            .as_ref()
            .is_none_or(|v| v.is_null() || setting.validate(v).is_ok())
    };
    if !takes(&class.fixed)
        || !takes(&class.start)
        || (class.fixed.is_some() && class.why.is_none())
        || class.governs.iter().any(|id| catalog.get(id).is_none())
    {
        return false;
    }
    if class.who == Audience::Nobody {
        return true;
    }
    class.page.is_some()
        && class.it.is_some()
        && class.en.is_some()
        // omp fails to start on a value its own code refuses.
        && (!setting.omp.validates || class.check.is_some())
        && (class.who != Audience::Everyone
            || setting.omp.kind != Kind::Enum
            || setting.omp.values.iter().all(|v| class.options.contains_key(v)))
}

impl fmt::Display for Changes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut list = |title: &str, entries: &[String]| {
            writeln!(f, "{title}: {}", entries.len())?;
            entries
                .iter()
                .try_for_each(|entry| writeln!(f, "  {entry}"))
        };
        list("Added", &self.added)?;
        list("Removed", &self.removed)?;
        let changed: Vec<String> = self
            .changed
            .iter()
            .map(|(id, fields)| format!("{id} ({})", fields.join(", ")))
            .collect();
        list("Changed", &changed)?;
        list("To classify, hidden until then", &self.to_classify)?;
        list("Shown with something missing", &self.incomplete)?;
        list("Lines of settings that are gone", &self.stale)
    }
}
