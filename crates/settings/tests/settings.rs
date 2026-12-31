#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use vera_settings::{
    Audience, Catalog, Effective, Layers, Level, Mode, Refusal, Rule, Source, compare, config_file,
};

const KNOWN: &str = include_str!("../data/omp-settings.json");
const CLASSES: &str = include_str!("../data/classification.jsonl");

fn rule(mode: Mode, value: Value) -> Rule {
    Rule { mode, value }
}

fn of<'a>(effective: &'a [Effective<'a>], id: &str) -> (Option<&'a Value>, Source) {
    let entry = effective.iter().find(|e| e.setting.id() == id).unwrap();
    (entry.value, entry.source)
}

fn written(layers: &Layers) -> Value {
    let catalog = Catalog::pinned().unwrap();
    let (effective, _) = catalog.effective(layers);
    serde_json::from_str(&config_file(&effective)).unwrap()
}

#[test]
fn the_data_is_of_the_version_the_product_runs() {
    assert_eq!(Catalog::pinned().unwrap().omp(), vera_omp::VERSION);
}

#[test]
fn every_line_is_complete_and_none_is_left_over() {
    let changes = compare(KNOWN, KNOWN, CLASSES).unwrap();
    assert_eq!(changes.incomplete, Vec::<String>::new());
    assert_eq!(changes.stale, Vec::<String>::new());
}

#[test]
fn each_layer_wins_over_the_one_before_and_says_so() {
    let catalog = Catalog::pinned().unwrap();
    let id = "tools.approvalMode";
    let mut layers = Layers::default();
    let now = |layers: &Layers| {
        let (effective, _) = catalog.effective(layers);
        let (value, source) = of(&effective, id);
        (value.cloned().unwrap(), source)
    };
    assert_eq!(now(&layers), (json!("write"), Source::Product));
    layers
        .team
        .insert(id.into(), rule(Mode::Free, json!("yolo")));
    assert_eq!(now(&layers), (json!("write"), Source::Product));
    layers
        .team
        .insert(id.into(), rule(Mode::Default, json!("always-ask")));
    assert_eq!(now(&layers), (json!("always-ask"), Source::TeamDefault));
    layers.person.insert(id.into(), json!("write"));
    assert_eq!(now(&layers), (json!("write"), Source::Person));
    layers.machine.insert(id.into(), json!("yolo"));
    assert_eq!(now(&layers), (json!("yolo"), Source::Machine));
    let (effective, _) = catalog.effective(&layers);
    assert_eq!(
        of(&effective, "personality"),
        (Some(&json!("default")), Source::Omp)
    );
}

#[test]
fn a_locked_value_wins_over_the_person_and_the_machine() {
    let catalog = Catalog::pinned().unwrap();
    let id = "tools.approvalMode";
    let lock = rule(Mode::Locked, json!("always-ask"));
    let mut layers = Layers::default();
    layers.team.insert(id.into(), lock.clone());
    layers.person.insert(id.into(), json!("yolo"));
    layers.machine.insert(id.into(), json!("yolo"));
    let (effective, ignored) = catalog.effective(&layers);
    assert_eq!(
        of(&effective, id),
        (Some(&json!("always-ask")), Source::TeamLocked)
    );
    let locked: Vec<_> = ignored.iter().map(|i| (i.level, &i.why)).collect();
    assert_eq!(
        locked,
        [
            (Level::Person, &Refusal::Locked(id.into())),
            (Level::Machine, &Refusal::Locked(id.into())),
        ]
    );
    for level in [Level::Person, Level::Machine] {
        assert_eq!(
            catalog
                .may_set(id, &json!("yolo"), level, Some(&lock))
                .unwrap_err(),
            Refusal::Locked(id.into())
        );
    }
    assert!(
        catalog
            .may_set(id, &json!("write"), Level::Team, Some(&lock))
            .is_ok()
    );
}

#[test]
fn a_lock_stays_when_its_value_is_no_longer_taken() {
    let catalog = Catalog::pinned().unwrap();
    let id = "tools.approvalMode";
    let mut layers = Layers::default();
    layers
        .team
        .insert(id.into(), rule(Mode::Locked, json!("gone")));
    layers.person.insert(id.into(), json!("yolo"));
    let (effective, ignored) = catalog.effective(&layers);
    assert_eq!(
        of(&effective, id),
        (Some(&json!("write")), Source::TeamLocked)
    );
    assert_eq!(ignored.len(), 2);
}

#[test]
fn a_bad_value_is_refused_and_never_reaches_omp() {
    let catalog = Catalog::pinned().unwrap();
    for (id, value) in [
        ("todo.enabled", json!("yes")),
        ("retry.maxRetries", json!("3")),
        ("shellPath", json!(1)),
        ("tools.approvalMode", json!("sometimes")),
        ("modelProviderOrder", json!("anthropic")),
        ("modelProviderOrder", json!([1])),
        ("bash.patterns", json!(["rm *"])),
        ("modelRoles", json!(["a"])),
        ("modelRoles", json!({"default": 1})),
        ("retry.fallbackChains", json!({"default": "a/b"})),
        ("tools.approval", json!({"bash": "yes"})),
        ("providers.maxInFlightRequests", json!({"anthropic": -1})),
        ("contextFiles.extra", json!(["CLAUDE.md"])),
        ("contextFiles.extra", json!(["notes/a.md"])),
        ("tools.restrictedFolders", json!(["  "])),
        ("tools.approvalMode", Value::Null),
    ] {
        let refused = catalog.may_set(id, &value, Level::Team, None);
        assert!(
            matches!(refused, Err(Refusal::Value { .. })),
            "{id} {value}: {refused:?}"
        );
        let mut layers = Layers::default();
        layers.machine.insert(id.into(), value.clone());
        let (effective, ignored) = catalog.effective(&layers);
        assert_ne!(of(&effective, id).1, Source::Machine, "{id} {value}");
        assert_eq!(ignored.len(), 1, "{id} {value}");
    }
}

#[test]
fn what_is_hidden_decided_or_a_key_cannot_be_set() {
    let catalog = Catalog::pinned().unwrap();
    let may = |id: &str, value: Value| catalog.may_set(id, &value, Level::Machine, None).err();
    assert_eq!(
        may("no.such", json!(1)),
        Some(Refusal::Unknown("no.such".into()))
    );
    assert_eq!(
        may("theme.dark", json!("x")),
        Some(Refusal::Hidden("theme.dark".into()))
    );
    assert_eq!(
        may("memory.backend", json!("local")),
        Some(Refusal::Decided("memory.backend".into()))
    );
    assert_eq!(
        may("hindsight.apiToken", json!("x")),
        Some(Refusal::Hidden("hindsight.apiToken".into()))
    );

    let mut layers = Layers::default();
    layers
        .person
        .insert("task.crossInstance".into(), json!(true));
    layers
        .team
        .insert("advisor.enabled".into(), rule(Mode::Locked, json!(true)));
    let file = written(&layers);
    assert_eq!(file["task"]["crossInstance"], json!(false));
    assert_eq!(file["advisor"]["enabled"], json!(false));
    assert_eq!(file["memory"]["backend"], json!("off"));
    assert!(file["theme"].is_null());
}

#[test]
fn omps_money_limits_are_off_whatever_anybody_stored() {
    let catalog = Catalog::pinned().unwrap();
    for id in ["session.warnCost", "session.maxCost"] {
        assert_eq!(
            catalog
                .may_set(id, &json!(5), Level::Team, None)
                .unwrap_err(),
            Refusal::Decided(id.into())
        );
    }
    let mut layers = Layers::default();
    layers
        .team
        .insert("session.maxCost".into(), rule(Mode::Locked, json!(5)));
    let (effective, ignored) = catalog.effective(&layers);
    assert_eq!(of(&effective, "session.maxCost"), (None, Source::Decided));
    assert_eq!(ignored.len(), 1);
    // Written as unset, so a limit in a file of the person does not come through.
    assert_eq!(
        written(&layers)["session"].get("maxCost"),
        Some(&Value::Null)
    );
}

#[test]
fn the_reviewer_is_on_only_for_the_runs_that_need_it() {
    let mut layers = Layers::default();
    assert_eq!(written(&layers)["advisor"]["enabled"], json!(false));
    layers.reviewer = true;
    assert_eq!(written(&layers)["advisor"]["enabled"], json!(true));
}

#[test]
fn the_engine_is_never_named_to_the_person() {
    let catalog = Catalog::pinned().unwrap();
    for setting in catalog.settings() {
        let class = &setting.class;
        let words = class
            .it
            .iter()
            .chain(&class.en)
            .chain(class.options.values())
            .flatten();
        for text in words {
            let named = text
                .split(|c: char| !c.is_alphanumeric())
                .any(|word| word.eq_ignore_ascii_case("omp"));
            assert!(!named, "{}: {text}", setting.id());
        }
    }
}

#[test]
fn what_belongs_to_a_machine_is_written_only_once_set() {
    let catalog = Catalog::pinned().unwrap();
    assert_eq!(
        catalog
            .may_set("shellPath", &json!("/bin/zsh"), Level::Person, None)
            .unwrap_err(),
        Refusal::OneMachine("shellPath".into())
    );
    assert!(written(&Layers::default()).get("shellPath").is_none());
    let mut layers = Layers::default();
    layers.machine.insert("shellPath".into(), json!("/bin/zsh"));
    assert_eq!(written(&layers)["shellPath"], json!("/bin/zsh"));
}

#[test]
fn a_setting_with_no_value_is_written_as_unset() {
    let file = written(&Layers::default());
    assert_eq!(file.get("modelPreset"), Some(&Value::Null));
    assert_eq!(file["todo"]["enabled"], json!(true));
}

#[test]
fn a_new_setting_stays_hidden_until_classified() {
    let mut data: Value = serde_json::from_str(KNOWN).unwrap();
    let settings = data["settings"].as_array_mut().unwrap();
    settings.push(json!({"id": "todo.colour", "type": "string", "default": "red"}));
    settings.retain(|s| s["id"] != "todo.reminders");
    let eager = settings
        .iter_mut()
        .find(|s| s["id"] == "todo.eager")
        .unwrap();
    eager["values"] = json!(["default", "preferred", "always", "never"]);
    let new = data.to_string();

    let catalog = Catalog::load(&new, CLASSES).unwrap();
    assert_eq!(
        catalog.get("todo.colour").unwrap().class.who,
        Audience::Nobody
    );
    assert_eq!(
        catalog
            .may_set("todo.colour", &json!("blue"), Level::Team, None)
            .unwrap_err(),
        Refusal::Hidden("todo.colour".into())
    );
    let mut layers = Layers::default();
    layers.person.insert("todo.colour".into(), json!("blue"));
    let (effective, _) = catalog.effective(&layers);
    assert!(!config_file(&effective).contains("colour"));

    let changes = compare(KNOWN, &new, CLASSES).unwrap();
    assert_eq!(changes.added, ["todo.colour"]);
    assert_eq!(changes.to_classify, ["todo.colour"]);
    assert_eq!(changes.removed, ["todo.reminders"]);
    assert_eq!(changes.stale, ["todo.reminders"]);
    assert_eq!(
        changes.changed,
        [("todo.eager".to_owned(), vec!["values".to_owned()])]
    );
}

#[test]
fn a_change_that_gives_more_power_is_told_apart() {
    let catalog = Catalog::pinned().unwrap();
    for (id, less, more) in [
        ("tools.approvalMode", json!("always-ask"), json!("yolo")),
        ("web_search.enabled", json!(false), json!(true)),
        ("plan.defaultOnStartup", json!(true), json!(false)),
        ("tools.maxTimeout", json!(60), json!(600)),
        ("task.maxConcurrency", json!(8), json!(0)),
        ("task.maxRecursionDepth", json!(3), json!(-1)),
        ("disabledProviders", json!(["a"]), json!([])),
        ("extensions", json!([]), json!(["a"])),
        ("tools.approval", json!({}), json!({"bash": "allow"})),
    ] {
        let setting = catalog.get(id).unwrap();
        assert!(setting.gives_more_power(Some(&less), Some(&more)), "{id}");
        assert!(!setting.gives_more_power(Some(&more), Some(&more)), "{id}");
        // Some lists confirm in both directions: any change of them counts.
        if id != "tools.approval" {
            assert!(!setting.gives_more_power(Some(&more), Some(&less)), "{id}");
        }
    }
    // Taking a limit away is more than any number.
    let cap = catalog.get("tools.maxTimeout").unwrap();
    assert!(cap.gives_more_power(Some(&json!(60)), None));
}

#[test]
fn variables_that_would_pass_a_lock_are_named() {
    let catalog = Catalog::pinned().unwrap();
    let names: Vec<_> = catalog.environment().collect();
    assert!(names.contains(&"PI_EDIT_VARIANT"), "{names:?}");
    // A variable of a hidden setting is omp's business.
    assert!(!names.contains(&"OMP_AUTH_BROKER_TOKEN"), "{names:?}");
}
