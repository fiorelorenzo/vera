//! omp's settings as the product offers them.
//!
//! `data/omp-settings.json` is what omp knows about each setting of the pinned version, written by
//! `scripts/omp-settings.mjs`. `data/classification.jsonl` is ours, one line for each: who sees it, on which
//! page, under which words, and what the product decides itself. A setting with no line is hidden.

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};

mod compare;
pub use compare::{Changes, compare};

const KNOWN: &str = include_str!("../data/omp-settings.json");
const CLASSES: &str = include_str!("../data/classification.jsonl");

#[derive(Debug, thiserror::Error)]
pub enum LoadError {
    #[error("the settings data is not readable: {0}")]
    Json(#[from] serde_json::Error),
    #[error("{0} has two classification lines")]
    Twice(String),
}

/// Why a value is not taken. The words are for logs: the interface has its own.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Refusal {
    #[error("omp has no setting {0}")]
    Unknown(String),
    #[error("{0} is not a setting of the product")]
    Hidden(String),
    #[error("{0} is decided by the product")]
    Decided(String),
    #[error("{0} is locked by the team")]
    Locked(String),
    #[error("{0} is set on one machine at a time")]
    OneMachine(String),
    #[error("{id} takes {expected}")]
    Value { id: String, expected: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Boolean,
    Number,
    String,
    Enum,
    Array,
    Record,
}

/// What omp knows about a setting, as far as the product uses it. The data file holds more.
#[derive(Debug, Deserialize)]
pub struct Known {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: Kind,
    /// The values of an enum.
    #[serde(default)]
    pub values: Vec<String>,
    /// The closed list an array takes its entries from.
    pub items: Option<Vec<String>>,
    pub default: Option<Value>,
    /// omp's own grouping.
    pub tab: Option<String>,
    pub group: Option<String>,
    /// The environment variable omp reads for this setting.
    env: Option<String>,
    /// Set when the variable only stands in for a missing value, so a configured one wins over it.
    env_fallback: Option<Value>,
    path_scoped: Option<PathScoped>,
    #[serde(default)]
    pub credential: bool,
    /// omp checks the value with code of its own when it loads it, and fails on a bad one.
    #[serde(default)]
    pub validates: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PathScoped {
    item_type: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Audience {
    Everyone,
    Advanced,
    Administrator,
    #[default]
    Nobody,
}

/// The page of the settings, or for an administrator the group of team rules.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Page {
    Models,
    Connectors,
    Skills,
    Computers,
    Appearance,
    Advanced,
    Agents,
    Services,
    Spending,
    Autonomy,
    Data,
}

/// Which change of a value gives an agent more power, spends more or opens access: it asks for a confirmation.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Power {
    /// Switching it on.
    On,
    /// Switching it off.
    Off,
    /// A higher number, or no limit.
    Up,
    /// A lower number.
    Down,
    /// A new entry in a list or a map.
    Grow,
    /// An entry taken out of a list.
    Shrink,
    /// Any change.
    Any,
    /// The values from the least to the most: moving towards the end.
    Order(Vec<String>),
}

/// What a value must be beyond its type: omp refuses to start on some, and reads others wrongly.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Check {
    PositiveValues,
    StringValues,
    StringListValues,
    ObjectValues,
    Approvals,
    FileNames,
    NonEmptyStrings,
}

/// Our line about a setting.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Class {
    id: String,
    pub who: Audience,
    pub page: Option<Page>,
    /// Name and explanation.
    pub it: Option<[String; 2]>,
    pub en: Option<[String; 2]>,
    /// Italian and English names of the values of an enum.
    #[serde(default)]
    pub options: BTreeMap<String, [String; 2]>,
    pub power: Option<Power>,
    /// The number that means no limit.
    pub unlimited: Option<f64>,
    /// Makes sense on one machine only.
    #[serde(default)]
    pub machine: bool,
    /// omp behaves differently when this is configured at all, so it is written only when someone set it.
    #[serde(default)]
    pub only_set: bool,
    /// What the product decides itself: nobody changes it. `null` decides that it has no value.
    #[serde(default, deserialize_with = "present")]
    pub fixed: Option<Value>,
    /// Why the product decides it, or does not offer it.
    pub why: Option<String>,
    /// Settings that could undo this one: a team that locks it locks them too.
    #[serde(default)]
    pub governs: Vec<String>,
    /// Variables omp reads for this setting that its registry does not name.
    #[serde(default)]
    pub variables: Vec<String>,
    /// Where the product starts, when not where omp does: it can be changed.
    pub start: Option<Value>,
    pub check: Option<Check>,
}

/// Tells a `null` that is written from a field that is not there.
fn present<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(value).map(Some)
}

#[derive(Debug)]
pub struct Setting {
    pub omp: Known,
    pub class: Class,
    /// The setting whose lock covers this one.
    governor: Option<String>,
    /// What a lock falls back to when its own value is not one the setting takes.
    strictest: Option<Value>,
}

impl Setting {
    pub fn id(&self) -> &str {
        &self.omp.id
    }

    /// Whether the product writes it for omp, because someone can set it or because it decides it.
    fn controlled(&self) -> bool {
        self.class.who != Audience::Nobody || self.class.fixed.is_some()
    }

    fn locked(&self, team: &BTreeMap<String, Rule>) -> bool {
        [Some(&self.omp.id), self.governor.as_ref()]
            .into_iter()
            .flatten()
            .any(|id| team.get(id).is_some_and(|rule| rule.mode == Mode::Locked))
    }

    /// The value that gives the least, where the classification says which way more is.
    fn least(&self) -> Option<Value> {
        let value = match self.class.power.as_ref()? {
            Power::Order(order) => Value::from(order.first()?.as_str()),
            Power::On => Value::Bool(false),
            Power::Off => Value::Bool(true),
            Power::Grow if self.omp.kind == Kind::Array => Value::Array(Vec::new()),
            Power::Grow => Value::Object(Map::new()),
            _ => return None,
        };
        self.validate(&value).ok().map(|()| value)
    }

    /// Whether `value` is one this setting takes.
    pub fn validate(&self, value: &Value) -> Result<(), Refusal> {
        let refuse = |expected: &str| {
            Err(Refusal::Value {
                id: self.omp.id.clone(),
                expected: expected.into(),
            })
        };
        match self.omp.kind {
            Kind::Boolean if !value.is_boolean() => return refuse("true or false"),
            Kind::Number if !value.is_number() => return refuse("a number"),
            Kind::String if !value.is_string() => return refuse("a text"),
            Kind::Enum => {
                if !value
                    .as_str()
                    .is_some_and(|v| self.omp.values.iter().any(|known| known == v))
                {
                    return refuse(&format!("one of {}", self.omp.values.join(", ")));
                }
            }
            Kind::Array => {
                let Some(entries) = value.as_array() else {
                    return refuse("a list");
                };
                let objects = self
                    .omp
                    .path_scoped
                    .as_ref()
                    .is_some_and(|scoped| scoped.item_type.as_deref() == Some("object"));
                if objects && !entries.iter().all(Value::is_object) {
                    return refuse("a list of rules");
                }
                if !objects && !entries.iter().all(Value::is_string) {
                    return refuse("a list of texts");
                }
                if let Some(items) = &self.omp.items
                    && !entries
                        .iter()
                        .all(|entry| items.iter().any(|item| entry.as_str() == Some(item)))
                {
                    return refuse(&format!("a list of {}", items.join(", ")));
                }
            }
            Kind::Record if !value.is_object() => return refuse("a map"),
            _ => {}
        }
        let Some(check) = self.class.check else {
            return Ok(());
        };
        let all_entries = |test: &dyn Fn(&Value) -> bool| {
            value.as_object().is_some_and(|map| map.values().all(test))
        };
        let all_texts = |test: &dyn Fn(&str) -> bool| {
            value
                .as_array()
                .is_some_and(|list| list.iter().all(|v| v.as_str().is_some_and(test)))
        };
        let (holds, expected) = match check {
            Check::PositiveValues => (
                all_entries(&|v| v.as_f64().is_some_and(|v| v > 0.0)),
                "a number above zero for each name",
            ),
            Check::StringValues => (all_entries(&Value::is_string), "a text for each name"),
            Check::StringListValues => (
                all_entries(&|v| v.as_array().is_some_and(|l| l.iter().all(Value::is_string))),
                "a list of texts for each name",
            ),
            Check::ObjectValues => (all_entries(&Value::is_object), "a map for each name"),
            Check::Approvals => (
                all_entries(&|v| matches!(v.as_str(), Some("allow" | "prompt" | "deny"))),
                "allow, prompt or deny for each tool",
            ),
            Check::FileNames => (
                all_texts(&|name| {
                    let name = name.trim();
                    !matches!(name, "" | "." | "..")
                        && !name.contains(['/', '\\', '\0'])
                        && !name.eq_ignore_ascii_case("AGENTS.md")
                        && !name.eq_ignore_ascii_case("CLAUDE.md")
                }),
                "file names, without folders and other than AGENTS.md and CLAUDE.md",
            ),
            Check::NonEmptyStrings => (
                all_texts(&|text| !text.trim().is_empty()),
                "a list of texts, none of them empty",
            ),
        };
        if holds { Ok(()) } else { refuse(expected) }
    }

    /// Whether going from one effective value to another needs a confirmation. `None` is no value at all.
    pub fn gives_more_power(&self, from: Option<&Value>, to: Option<&Value>) -> bool {
        let Some(power) = &self.class.power else {
            return false;
        };
        if from == to {
            return false;
        }
        let size = |v: Option<&Value>| match v.and_then(Value::as_f64) {
            Some(n) if Some(n) != self.class.unlimited => n,
            _ => f64::INFINITY,
        };
        // Whether `of` holds something that `within` does not.
        let adds = |of: Option<&Value>, within: Option<&Value>| match (of, within) {
            (Some(Value::Array(of)), Some(Value::Array(within))) => {
                of.iter().any(|entry| !within.contains(entry))
            }
            (Some(Value::Object(of)), Some(Value::Object(within))) => {
                of.iter().any(|(key, v)| within.get(key) != Some(v))
            }
            (of, _) => of.is_some(),
        };
        match power {
            Power::On => to == Some(&Value::Bool(true)),
            Power::Off => to == Some(&Value::Bool(false)),
            Power::Up => size(to) > size(from),
            Power::Down => size(to) < size(from),
            Power::Grow => adds(to, from),
            Power::Shrink => adds(from, to),
            Power::Any => true,
            Power::Order(order) => {
                let rank = |v: Option<&Value>| {
                    let v = v?.as_str()?;
                    order.iter().position(|known| known == v)
                };
                match (rank(from), rank(to)) {
                    (Some(from), Some(to)) => to > from,
                    _ => true,
                }
            }
        }
    }
}

/// Who holds a value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Team,
    Person,
    Machine,
}

/// What a team says about a setting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Each person chooses: the team's value does not apply.
    Free,
    /// It applies to everyone, and a person may change it for themselves.
    Default,
    /// It applies to everyone, and nobody else changes it.
    Locked,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Rule {
    pub mode: Mode,
    pub value: Value,
}

/// What has been set, by setting.
#[derive(Debug, Default)]
pub struct Layers {
    pub team: BTreeMap<String, Rule>,
    pub person: BTreeMap<String, Value>,
    /// The exceptions of the machine omp is about to run on.
    pub machine: BTreeMap<String, Value>,
}

/// Why a setting has the value it has.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// omp's own default.
    Omp,
    /// Where the product starts.
    Product,
    /// The product decides it.
    Decided,
    TeamDefault,
    TeamLocked,
    Person,
    Machine,
}

#[derive(Debug)]
pub struct Effective<'a> {
    pub setting: &'a Setting,
    /// `None` is no value: omp then behaves as if nobody had set anything.
    pub value: Option<&'a Value>,
    pub source: Source,
}

/// A stored value that did not apply, to show or to clean up.
#[derive(Debug, PartialEq, Eq)]
pub struct Ignored {
    pub level: Level,
    pub why: Refusal,
}

/// The settings of one version of omp with our classification.
#[derive(Debug)]
pub struct Catalog {
    omp: String,
    settings: Vec<Setting>,
    by_id: HashMap<String, usize>,
}

impl Catalog {
    /// The catalog of the version the product runs.
    pub fn pinned() -> Result<Self, LoadError> {
        Self::load(KNOWN, CLASSES)
    }

    /// Puts a data file of the script together with classification lines.
    pub fn load(known: &str, classes: &str) -> Result<Self, LoadError> {
        #[derive(Deserialize)]
        struct DataFile {
            omp: String,
            settings: Vec<Known>,
        }
        let data: DataFile = serde_json::from_str(known)?;
        let mut lines = lines(classes)?;
        let by_id = data
            .settings
            .iter()
            .enumerate()
            .map(|(at, known)| (known.id.clone(), at))
            .collect();
        let governors: HashMap<String, String> = lines
            .values()
            .flat_map(|line| {
                line.governs
                    .iter()
                    .map(|governed| (governed.clone(), line.id.clone()))
            })
            .collect();
        let settings = data
            .settings
            .into_iter()
            .map(|omp| {
                let mut class = lines.remove(&omp.id).unwrap_or_default();
                // Keys stay in the app: whatever a line says, a credential is never a setting.
                if omp.credential {
                    class.who = Audience::Nobody;
                    class.fixed = None;
                }
                let governor = governors.get(&omp.id).cloned();
                let mut setting = Setting {
                    omp,
                    class,
                    governor,
                    strictest: None,
                };
                setting.strictest = setting.least();
                setting
            })
            .collect();
        Ok(Self {
            omp: data.omp,
            settings,
            by_id,
        })
    }

    /// The version of omp the data was read from.
    pub fn omp(&self) -> &str {
        &self.omp
    }

    /// Every setting of omp, in the order omp lists them.
    pub fn settings(&self) -> &[Setting] {
        &self.settings
    }

    pub fn get(&self, id: &str) -> Option<&Setting> {
        self.by_id.get(id).map(|&at| &self.settings[at])
    }

    fn settable(&self, id: &str) -> Result<&Setting, Refusal> {
        let setting = self.get(id).ok_or_else(|| Refusal::Unknown(id.into()))?;
        if setting.class.fixed.is_some() {
            Err(Refusal::Decided(id.into()))
        } else if setting.class.who == Audience::Nobody {
            Err(Refusal::Hidden(id.into()))
        } else {
            Ok(setting)
        }
    }

    /// Whether `value` may be stored at `level`, under the team's rules. Who may act at a level is not decided
    /// here.
    pub fn may_set(
        &self,
        id: &str,
        value: &Value,
        level: Level,
        team: &BTreeMap<String, Rule>,
    ) -> Result<&Setting, Refusal> {
        let setting = self.settable(id)?;
        if level != Level::Team && setting.locked(team) {
            return Err(Refusal::Locked(id.into()));
        }
        if level == Level::Person && setting.class.machine {
            return Err(Refusal::OneMachine(id.into()));
        }
        setting.validate(value)?;
        Ok(setting)
    }

    /// What applies, for every setting the product controls, with the stored values that did not.
    pub fn effective<'a>(&'a self, layers: &'a Layers) -> (Vec<Effective<'a>>, Vec<Ignored>) {
        let mut ignored = Vec::new();
        // What is stored for something nobody can set.
        let team = layers.team.keys().map(|id| (Level::Team, id));
        let person = layers.person.keys().map(|id| (Level::Person, id));
        let machine = layers.machine.keys().map(|id| (Level::Machine, id));
        for (level, id) in team.chain(person).chain(machine) {
            if let Err(why) = self.settable(id) {
                ignored.push(Ignored { level, why });
            }
        }
        let effective = self
            .settings
            .iter()
            .filter(|setting| setting.controlled())
            .map(|setting| {
                let class = &setting.class;
                if let Some(fixed) = &class.fixed {
                    return Effective {
                        setting,
                        value: Some(fixed).filter(|value| !value.is_null()),
                        source: Source::Decided,
                    };
                }
                let (mut value, mut source) = match &class.start {
                    Some(start) => (Some(start), Source::Product),
                    None => (setting.omp.default.as_ref(), Source::Omp),
                };
                let id = setting.id();
                let locked = setting.locked(&layers.team);
                if let Some(rule) = layers.team.get(id)
                    && rule.mode != Mode::Free
                {
                    match setting.validate(&rule.value) {
                        Ok(()) => (value, source) = (Some(&rule.value), Source::TeamDefault),
                        Err(why) => {
                            // A lock never opens because its value stopped being one.
                            if rule.mode == Mode::Locked {
                                value = setting.strictest.as_ref().or(value);
                            }
                            ignored.push(Ignored {
                                level: Level::Team,
                                why,
                            });
                        }
                    }
                }
                if locked {
                    source = Source::TeamLocked;
                }
                for (level, stored, from) in [
                    (Level::Person, &layers.person, Source::Person),
                    (Level::Machine, &layers.machine, Source::Machine),
                ] {
                    if let Some(own) = stored.get(id) {
                        match self.may_set(id, own, level, &layers.team) {
                            Ok(_) => (value, source) = (Some(own), from),
                            Err(why) => ignored.push(Ignored { level, why }),
                        }
                    }
                }
                Effective {
                    setting,
                    value,
                    source,
                }
            })
            .collect();
        (effective, ignored)
    }

    /// The environment variables that would win over the file: whoever starts omp takes them out of its
    /// environment, or a variable on a machine would pass a locked value.
    pub fn environment(&self) -> impl Iterator<Item = &str> {
        let settings = self
            .settings
            .iter()
            .filter(|setting| setting.controlled())
            .flat_map(|setting| {
                let registry = setting.omp.env.as_deref();
                registry
                    .filter(|_| setting.omp.env_fallback.is_none())
                    .into_iter()
                    .chain(setting.class.variables.iter().map(String::as_str))
            });
        // Extra settings files, whose maps would add to ours.
        std::iter::once("PI_CONFIG_FILES").chain(settings)
    }
}

/// The file omp reads with `--config`, above the person's and the project's own. It is JSON, which is YAML.
///
/// A setting with no value is written as `null`, which omp reads as unset, so that a file below cannot supply
/// one. So is an empty map, to which omp would add the entries of the files below. It adds them to a filled map
/// too, and to a filled list it merges: its own settings folder has to be the product's, and empty.
pub fn config_file(effective: &[Effective<'_>]) -> String {
    let mut file = Map::new();
    for entry in effective {
        let class = &entry.setting.class;
        // What belongs to a machine stays as that machine has it until somebody sets it in the app.
        if (class.machine || class.only_set)
            && matches!(entry.source, Source::Omp | Source::Product)
        {
            continue;
        }
        let value = entry
            .value
            .filter(|value| value.as_object().is_none_or(|map| !map.is_empty()));
        put(
            &mut file,
            entry.setting.id(),
            value.cloned().unwrap_or(Value::Null),
        );
    }
    Value::Object(file).to_string()
}

/// omp reads `a.b` as `b` inside `a`.
fn put(into: &mut Map<String, Value>, id: &str, value: Value) {
    match id.split_once('.') {
        None => {
            into.insert(id.into(), value);
        }
        Some((group, rest)) => {
            let group = into
                .entry(group)
                .or_insert_with(|| Value::Object(Map::new()));
            if let Value::Object(group) = group {
                put(group, rest, value);
            }
        }
    }
}

fn lines(classes: &str) -> Result<HashMap<String, Class>, LoadError> {
    let mut lines = HashMap::new();
    for line in classes.lines().filter(|line| !line.trim().is_empty()) {
        let class: Class = serde_json::from_str(line)?;
        if let Some(twice) = lines.insert(class.id.clone(), class) {
            return Err(LoadError::Twice(twice.id));
        }
    }
    Ok(lines)
}
