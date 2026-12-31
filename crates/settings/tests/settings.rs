#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use std::collections::BTreeMap;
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
    let team = BTreeMap::from([(id.to_owned(), lock)]);
    for level in [Level::Person, Level::Machine] {
        assert_eq!(
            catalog
                .may_set(id, &json!("yolo"), level, &team)
                .unwrap_err(),
            Refusal::Locked(id.into())
        );
        assert_eq!(
            catalog
                .may_set("tools.approval", &json!({"bash": "allow"}), level, &team)
                .unwrap_err(),
            Refusal::Locked("tools.approval".into())
        );
    }
    assert!(
        catalog
            .may_set(id, &json!("write"), Level::Team, &team)
            .is_ok()
    );
    // A team cannot store what the setting does not take.
    assert!(matches!(
        catalog.may_set(id, &json!("gone"), Level::Team, &team),
        Err(Refusal::Value { .. })
    ));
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
    // The strictest value, not the looser one the product would start at.
    assert_eq!(
        of(&effective, id),
        (Some(&json!("always-ask")), Source::TeamLocked)
    );
    assert_eq!(ignored.len(), 2);
    assert_eq!(ignored[0].level, Level::Team);
}

#[test]
fn a_lock_with_a_bad_value_falls_to_the_strictest_one() {
    let catalog = Catalog::pinned().unwrap();
    for (id, strictest) in [
        ("web_search.enabled", json!(false)),
        ("plan.enabled", json!(true)),
        ("defaultThinkingLevel", json!("minimal")),
        ("extensions", json!([])),
    ] {
        let mut layers = Layers::default();
        layers
            .team
            .insert(id.into(), rule(Mode::Locked, json!("gone")));
        let (effective, ignored) = catalog.effective(&layers);
        if catalog.get(id).unwrap().class.who != Audience::Nobody {
            assert_eq!(
                of(&effective, id),
                (Some(&strictest), Source::TeamLocked),
                "{id}"
            );
        }
        assert_eq!(ignored.len(), 1, "{id}");
    }
}

#[test]
fn a_lock_covers_what_the_locked_setting_governs() {
    let catalog = Catalog::pinned().unwrap();
    for (governor, locked, governed) in [
        (
            "tools.approvalMode",
            json!("always-ask"),
            vec![
                ("tools.approval", json!({"bash": "allow"})),
                (
                    "bash.patterns",
                    json!([{"match": "rm *", "approval": "allow"}]),
                ),
                ("bash.allowedEnvVars", json!(["CI"])),
            ],
        ),
        (
            "modelRoles",
            json!({"default": "studio/one"}),
            vec![
                ("modelPresets", json!({"own": {"modelRoles": {}}})),
                ("modelPreset", json!("own")),
                ("task.agentModelOverrides", json!({"task": "studio/two"})),
                ("prewalk.from", json!("studio/two")),
                ("prewalk.into", json!("studio/two")),
                ("prewalk.autoTarget", json!("studio/two")),
            ],
        ),
    ] {
        let mut layers = Layers::default();
        for (id, value) in &governed {
            layers.person.insert((*id).into(), value.clone());
            layers.machine.insert((*id).into(), value.clone());
        }
        let (effective, ignored) = catalog.effective(&layers);
        assert_eq!(ignored, [], "{governor}: free to choose while not locked");
        assert_eq!(of(&effective, governed[0].0).1, Source::Machine);

        layers
            .team
            .insert(governor.into(), rule(Mode::Locked, locked.clone()));
        let (effective, ignored) = catalog.effective(&layers);
        for (id, _) in &governed {
            assert_eq!(of(&effective, id).1, Source::TeamLocked, "{id}");
            for level in [Level::Person, Level::Machine] {
                assert!(
                    ignored
                        .iter()
                        .any(|i| i.level == level && i.why == Refusal::Locked((*id).into())),
                    "{id} {level:?}"
                );
            }
        }
        // A default of the team locks nothing else.
        layers
            .team
            .insert(governor.into(), rule(Mode::Default, locked));
        assert_eq!(catalog.effective(&layers).1, [], "{governor}");
    }
}

#[test]
fn what_omps_rpc_mode_ignores_or_overrides_is_not_offered() {
    let catalog = Catalog::pinned().unwrap();
    for id in [
        // RPC never turns plan mode on by itself.
        "plan.enabled",
        "plan.defaultOnStartup",
        "plan.autosave",
        "plan.autosaveDir",
        // omp forces it on outside its terminal.
        "launch.persist",
        // Only the terminal interface runs these.
        "features.yieldToAsk",
        "compaction.idleEnabled",
        "compaction.idleThresholdTokens",
        "compaction.idleTimeoutSeconds",
        "task.completionProbe",
    ] {
        let setting = catalog.get(id).unwrap();
        assert_eq!(setting.class.who, Audience::Nobody, "{id}");
        assert!(setting.class.why.is_some(), "{id} says why");
    }
    // The product builds its own "until a goal".
    assert_eq!(
        catalog
            .may_set("goal.enabled", &json!(true), Level::Team, &BTreeMap::new())
            .unwrap_err(),
        Refusal::Decided("goal.enabled".into())
    );
}

#[test]
fn spending_more_or_removing_a_protection_is_confirmed() {
    let catalog = Catalog::pinned().unwrap();
    for (id, less, more) in [
        ("defaultThinkingLevel", json!("low"), json!("max")),
        ("modelRoles", json!({}), json!({"default": "paid/model"})),
        ("modelPreset", json!("fast"), json!("best")),
        (
            "modelPresets",
            json!({}),
            json!({"best": {"modelRoles": {}}}),
        ),
        (
            "task.agentModelOverrides",
            json!({}),
            json!({"task": "paid/model"}),
        ),
        (
            "retry.fallbackChains",
            json!({}),
            json!({"default": ["paid/model"]}),
        ),
        ("modelProviderOrder", json!([]), json!(["paid"])),
        ("prewalk.into", json!("@smol"), json!("paid/model")),
        ("providers.cacheRetention", json!("short"), json!("long")),
        (
            "providers.openrouterVariant",
            json!("default"),
            json!("online"),
        ),
        ("images.describeForTextModels", json!(false), json!(true)),
        ("ttsr.enabled", json!(true), json!(false)),
        ("ttsr.judge", json!("on"), json!("off")),
        ("plan.enabled", json!(true), json!(false)),
        ("model.loopGuard.enabled", json!(true), json!(false)),
        ("model.toolCallLoopGuard.enabled", json!(true), json!(false)),
    ] {
        let setting = catalog.get(id).unwrap();
        assert!(setting.gives_more_power(Some(&less), Some(&more)), "{id}");
    }
}

#[test]
fn keeping_the_computer_awake_promises_nothing_about_the_lid() {
    let catalog = Catalog::pinned().unwrap();
    let options = &catalog.get("power.sleepPrevention").unwrap().class.options;
    for text in options.values().flatten() {
        assert!(
            !text.contains("coperchio") && !text.contains("lid"),
            "{text}"
        );
    }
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
        let refused = catalog.may_set(id, &value, Level::Team, &BTreeMap::new());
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
    let may = |id: &str, value: Value| {
        catalog
            .may_set(id, &value, Level::Machine, &BTreeMap::new())
            .err()
    };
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
        may("edit.mode", json!("hashline")),
        Some(Refusal::Decided("edit.mode".into()))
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
                .may_set(id, &json!(5), Level::Team, &BTreeMap::new())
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
    // Written as unset, so a limit in a file below does not come through.
    assert_eq!(
        written(&layers)["session"].get("maxCost"),
        Some(&Value::Null)
    );
}

#[test]
fn how_the_reviewer_works_is_set_and_whether_it_is_on_is_not() {
    let catalog = Catalog::pinned().unwrap();
    for (id, value) in [
        ("advisor.reviewMode", json!("agent-end")),
        ("advisor.reviewInterval", json!(3)),
        ("advisor.syncBacklog", json!("strict")),
        ("advisor.continueSeverity", json!("blocker")),
    ] {
        assert!(
            catalog
                .may_set(id, &value, Level::Team, &BTreeMap::new())
                .is_ok(),
            "{id}"
        );
    }
    // The runner switches it on with `--advisor` for the runs that need it.
    assert_eq!(
        written(&Layers::default())["advisor"]["enabled"],
        json!(false)
    );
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
            .may_set(
                "shellPath",
                &json!("/bin/zsh"),
                Level::Person,
                &BTreeMap::new()
            )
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
            .may_set("todo.colour", &json!("blue"), Level::Team, &BTreeMap::new())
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
    // What omp reads outside its registry: the models of three roles, and more settings files.
    for name in [
        "PI_SMOL_MODEL",
        "PI_SLOW_MODEL",
        "PI_PLAN_MODEL",
        "PI_CONFIG_FILES",
        "PI_CACHE_RETENTION",
    ] {
        assert!(names.contains(&name), "{name}: {names:?}");
    }
    // A variable of a hidden setting is omp's business.
    assert!(!names.contains(&"OMP_AUTH_BROKER_TOKEN"), "{names:?}");
}
