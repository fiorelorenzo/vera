//! The proof with a real omp: what the file says is what omp reads. It needs the pinned omp binary, not a
//! version manager's shim, and costs nothing:
//! `OMP_BIN=<omp> cargo test -p vera-settings --test omp -- --ignored`.
#![allow(clippy::unwrap_used)]

use serde_json::{Value, json};
use std::{collections::HashSet, env, fs, path::Path, process::Command};
use vera_settings::{Audience, Catalog, Check, Kind, Layers, Setting, Source, config_file};

/// A value of the setting's type that is not the one it has.
fn another(setting: &Setting, now: Option<&Value>) -> Value {
    match setting.omp.kind {
        Kind::Boolean => json!(now != Some(&json!(true))),
        Kind::Number => json!(now.and_then(Value::as_i64).map_or(7, |n| n.max(0) + 2)),
        Kind::String => json!("studio"),
        Kind::Enum => json!(
            setting
                .omp
                .values
                .iter()
                .find(|v| now.and_then(Value::as_str) != Some(v))
                .unwrap()
        ),
        Kind::Array => match (&setting.omp.items, setting.id()) {
            (Some(items), _) => json!([items.last()]),
            (None, "bash.patterns") => json!([{"match": "studio *", "approval": "deny"}]),
            (None, "contextFiles.extra") => json!(["STUDIO.md"]),
            (None, _) => json!(["studio"]),
        },
        Kind::Record => match setting.class.check {
            Some(Check::StringValues) => json!({"default": "studio/one"}),
            Some(Check::StringListValues) => json!({"default": ["studio/one", "studio/two"]}),
            Some(Check::ObjectValues) => json!({"studio": {"modelRoles": {}}}),
            Some(Check::Approvals) => json!({"bash": "prompt"}),
            Some(Check::PositiveValues) => json!({"anthropic": 3}),
            _ => panic!("{}: a map with no check", setting.id()),
        },
    }
}

fn read(omp: &Path, home: &Path, file: &Path) -> Value {
    let output = Command::new(omp)
        .args(["config", "list", "--json", "--config"])
        .arg(file)
        .current_dir(home)
        // A home of its own and nothing of this shell: no settings or login of the person.
        .env_clear()
        .env("HOME", home)
        .env("TMPDIR", home)
        .env("PATH", env::var_os("PATH").unwrap())
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
#[ignore = "needs the pinned omp in OMP_BIN"]
fn omp_reads_back_what_the_file_says() {
    let omp = env::var_os("OMP_BIN").expect("OMP_BIN is the omp binary");
    let omp = Path::new(&omp);
    let home = env::temp_dir().join(format!("vera-settings-omp-{}", std::process::id()));
    fs::create_dir_all(&home).unwrap();
    let version = Command::new(omp)
        .arg("--version")
        .env("HOME", &home)
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&version.stdout).trim(),
        format!("omp/{}", vera_omp::VERSION)
    );

    let catalog = Catalog::pinned().unwrap();
    let start = Layers::default();
    // Every setting somebody can set gets another value, at the level it takes one.
    let mut layers = Layers::default();
    for entry in &catalog.effective(&start).0 {
        if entry.source == Source::Decided {
            continue;
        }
        let value = another(entry.setting, entry.value);
        assert_ne!(Some(&value), entry.value);
        let id = entry.setting.id().to_owned();
        if entry.setting.class.machine {
            layers.machine.insert(id, value);
        } else {
            layers.person.insert(id, value);
        }
    }

    // A file of the person that says otherwise: what the product writes wins over it, unset included.
    fs::create_dir_all(home.join(".omp/agent")).unwrap();
    fs::write(
        home.join(".omp/agent/config.yml"),
        r#"{"session": {"warnCost": 1, "maxCost": 2}, "memory": {"backend": "local"}}"#,
    )
    .unwrap();

    for (name, layers) in [("changed", &layers), ("untouched", &start)] {
        let (effective, ignored) = catalog.effective(layers);
        assert_eq!(ignored, [], "{name}");
        let file = home.join(format!("{name}.yml"));
        fs::write(&file, config_file(&effective)).unwrap();
        let listed = read(omp, &home, &file);
        let mut kinds = HashSet::new();
        let mut checked = 0;
        let mut wrong = Vec::new();
        for entry in &effective {
            let class = &entry.setting.class;
            if (class.machine || class.only_set) && entry.source == Source::Omp {
                continue;
            }
            let id = entry.setting.id();
            assert!(listed.get(id).is_some(), "omp does not list {id}");
            let read = listed[id].get("value").filter(|v| !v.is_null());
            if read != entry.value {
                wrong.push(format!("{id}: wrote {:?}, read {read:?}", entry.value));
            }
            kinds.insert(format!("{:?}", entry.setting.omp.kind));
            checked += 1;
        }
        assert!(wrong.is_empty(), "{name}:\n{}", wrong.join("\n"));
        assert_eq!(kinds.len(), 6, "{kinds:?}");
        let shown = catalog
            .settings()
            .iter()
            .filter(|s| s.class.who != Audience::Nobody)
            .count();
        println!("{name}: {checked} settings read back, {shown} of them shown");
    }
    fs::remove_dir_all(&home).unwrap();
}
