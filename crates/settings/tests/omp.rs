//! The proof with a real omp, run as the product runs it: in RPC mode, with a home and settings folder of its
//! own, the job's folder untrusted and the file as `--config`, while other settings files say the opposite.
//! What applies is read back from the running session. It needs the pinned omp binary, not a version manager's
//! shim, and costs nothing: `OMP_BIN=<omp> cargo test -p vera-settings --test omp -- --ignored`.
#![allow(clippy::unwrap_used)]

use serde_json::{Map, Value, json};
use std::{
    env, fs,
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::Duration,
};
use vera_settings::{Catalog, Check, Effective, Kind, Layers, Setting, Source, config_file};

/// Writes every setting as the running session reads it, overrides of omp's own included.
const PROBE: &str = r#"
import { all } from "@oh-my-pi/pi-coding-agent/config/registry";
import { settings } from "@oh-my-pi/pi-coding-agent/config/settings";

export default function probe(pi) {
	pi.registerCommand("probe", {
		description: "writes every setting of this session",
		handler: async () => {
			const read = Object.fromEntries(all().map(setting => [setting.id, setting.get(settings) ?? null]));
			await Bun.write(process.env.PROBE_OUT, JSON.stringify(read));
		},
	});
}
"#;

/// Two models nobody answers for: no message is ever sent.
const MODELS: &str = r#"providers:
  studio:
    baseUrl: http://127.0.0.1:9/v1
    auth: none
    api: openai-completions
    models:
      - { id: one, name: One, reasoning: true }
      - { id: two, name: Two, reasoning: true }
"#;

/// A value of the setting's type that is not `now`. `name` keeps the entries of two files apart.
fn another(setting: &Setting, now: Option<&Value>, name: &str) -> Value {
    match (setting.id(), setting.omp.kind) {
        // The session needs a model left to start on.
        ("enabledModels", _) => json!(["studio/*"]),
        ("disabledProviders", _) => json!([format!("not-{name}")]),
        (_, Kind::Boolean) => json!(now != Some(&json!(true))),
        (_, Kind::Number) => json!(now.and_then(Value::as_i64).map_or(7, |n| n.max(0) + 2)),
        (_, Kind::String) => json!(name),
        (_, Kind::Enum) => json!(
            setting
                .omp
                .values
                .iter()
                .find(|v| now.and_then(Value::as_str) != Some(v))
                .unwrap()
        ),
        (id, Kind::Array) => match &setting.omp.items {
            Some(items) => json!([items.last()]),
            None if id == "bash.patterns" => {
                json!([{"match": format!("{name} *"), "approval": "deny"}])
            }
            None if id == "contextFiles.extra" => json!([format!("{name}.md")]),
            None => json!([name]),
        },
        (id, Kind::Record) => {
            let key = if name == "studio" { "default" } else { name };
            match setting.class.check {
                Some(Check::StringValues) => json!({key: "studio/one"}),
                Some(Check::StringListValues) => json!({key: ["studio/two"]}),
                Some(Check::ObjectValues) => json!({name: {"modelRoles": {}}}),
                Some(Check::Approvals) => json!({name: "prompt"}),
                Some(Check::PositiveValues) => json!({name: 3}),
                _ => panic!("{id}: a map with no check"),
            }
        }
    }
}

/// What belongs to a machine is not written until somebody sets it: the machine keeps its own.
fn written(entry: &Effective<'_>) -> bool {
    let class = &entry.setting.class;
    !((class.machine || class.only_set) && matches!(entry.source, Source::Omp | Source::Product))
}

/// A settings file as somebody else would write it: the opposite of everything the product says.
fn hostile(effective: &[Effective<'_>]) -> String {
    let mut file = Map::new();
    for entry in effective.iter().filter(|entry| written(entry)) {
        let now = entry.value.or(entry.setting.omp.default.as_ref());
        let mut at = &mut file;
        let mut path = entry.setting.id().split('.').peekable();
        while let Some(part) = path.next() {
            if path.peek().is_none() {
                at.insert(part.into(), another(entry.setting, now, "other"));
                break;
            }
            at = at
                .entry(part)
                .or_insert_with(|| json!({}))
                .as_object_mut()
                .unwrap();
        }
    }
    // omp's RPC mode never turns plan mode on by itself, whatever a file says.
    file.insert("plan".into(), json!({"defaultOnStartup": true}));
    Value::Object(file).to_string()
}

/// Starts omp the way the product does, and answers what the running session reads and says of itself.
fn session(omp: &Path, root: &Path, file: &str) -> (Value, Value) {
    let (home, job) = (root.join("home"), root.join("job"));
    let (settings, probe, out) = (
        root.join("work/settings.yml"),
        root.join("work/probe.ts"),
        root.join("work/read.json"),
    );
    fs::write(&settings, file).unwrap();
    fs::write(&probe, PROBE).unwrap();
    let _ = fs::remove_file(&out);
    let mut child = Command::new(omp)
        .env_clear()
        .env("PATH", env::var_os("PATH").unwrap())
        .env("TMPDIR", root)
        .env("HOME", &home)
        .env("PI_CODING_AGENT_DIR", home.join("agent"))
        .env("PROBE_OUT", &out)
        .current_dir(root.join("work"))
        .args(["--mode", "rpc-ui", "--untrusted-project", "--cwd"])
        .arg(&job)
        .arg("--config")
        .arg(&settings)
        .args(["--no-extensions", "--extension"])
        .arg(&probe)
        .arg("--session-dir")
        .arg(root.join("sessions"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(fs::File::create(root.join("work/stderr")).unwrap())
        .spawn()
        .unwrap();
    let (send, lines) = mpsc::channel();
    let stdout = BufReader::new(child.stdout.take().unwrap());
    thread::spawn(move || {
        for line in stdout.lines().map_while(Result::ok) {
            if send.send(line).is_err() {
                break;
            }
        }
    });
    let mut stdin = child.stdin.take().unwrap();
    let mut ask = |request: Value, answer: &str| -> Value {
        writeln!(stdin, "{request}").unwrap();
        loop {
            let line = lines
                .recv_timeout(Duration::from_secs(90))
                .unwrap_or_else(|why| {
                    let said = fs::read_to_string(root.join("work/stderr")).unwrap_or_default();
                    panic!("no {answer} from omp ({why}): {said}")
                });
            let frame: Value = serde_json::from_str(&line).unwrap();
            if frame["type"] == answer && frame["id"] == request["id"] {
                return frame;
            }
        }
    };
    ask(
        json!({"id": "probe", "type": "prompt", "message": "/probe"}),
        "prompt_result",
    );
    let state = ask(json!({"id": "state", "type": "get_state"}), "response")["data"].clone();
    drop(stdin);
    child.wait().unwrap();
    (
        serde_json::from_slice(&fs::read(&out).unwrap()).unwrap(),
        state,
    )
}

#[test]
#[ignore = "needs the pinned omp in OMP_BIN"]
fn a_running_session_reads_what_the_file_says() {
    let omp = env::var_os("OMP_BIN").expect("OMP_BIN is the omp binary");
    let omp = Path::new(&omp);
    let root = env::temp_dir().join(format!("vera-settings-omp-{}", std::process::id()));
    for folder in ["home/agent", "home/.omp/agent", "job/.omp", "work"] {
        fs::create_dir_all(root.join(folder)).unwrap();
    }
    let version = Command::new(omp)
        .arg("--version")
        .env("HOME", root.join("home"))
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&version.stdout).trim(),
        format!("omp/{}", vera_omp::VERSION)
    );
    fs::write(root.join("home/agent/models.yml"), MODELS).unwrap();

    let catalog = Catalog::pinned().unwrap();
    let start = Layers::default();
    // Every setting somebody can set gets another value, at the level it takes one.
    let mut layers = Layers::default();
    for entry in &catalog.effective(&start).0 {
        if entry.source == Source::Decided {
            continue;
        }
        let value = another(entry.setting, entry.value, "studio");
        assert_ne!(Some(&value), entry.value);
        let id = entry.setting.id().to_owned();
        if entry.setting.class.machine {
            layers.machine.insert(id, value);
        } else {
            layers.person.insert(id, value);
        }
    }

    for (name, layers) in [("changed", &layers), ("untouched", &start)] {
        let (effective, ignored) = catalog.effective(layers);
        assert_eq!(ignored, [], "{name}");
        // The settings folder of the product, the person's own omp and the job's folder all say otherwise.
        let against = hostile(&effective);
        for place in [
            "home/agent/config.yml",
            "home/.omp/agent/config.yml",
            "job/.omp/config.yml",
        ] {
            fs::write(root.join(place), &against).unwrap();
        }
        let (read, state) = session(omp, &root, &config_file(&effective));
        let mut checked = 0;
        let mut wrong = Vec::new();
        for entry in effective.iter().filter(|entry| written(entry)) {
            let id = entry.setting.id();
            let says = entry
                .value
                .or(entry.setting.omp.default.as_ref())
                .unwrap_or(&Value::Null);
            let reads = read.get(id).unwrap_or_else(|| panic!("omp has no {id}"));
            // omp adds the entries of a filled map, and of a filled list it merges, to those of its own
            // settings folder, which the product keeps empty.
            let holds = match (says, reads) {
                (Value::Object(says), Value::Object(reads)) if !says.is_empty() => {
                    says.iter().all(|(key, v)| reads.get(key) == Some(v))
                }
                (Value::Array(says), Value::Array(reads)) if !says.is_empty() => {
                    says.iter().all(|v| reads.contains(v))
                }
                _ => says == reads,
            };
            if !holds {
                wrong.push(format!(
                    "{id}: the file says {says}, the session reads {reads}"
                ));
            }
            checked += 1;
        }
        // What the session says of itself, by its own protocol.
        for (field, id) in [
            ("steeringMode", "steeringMode"),
            ("followUpMode", "followUpMode"),
            ("interruptMode", "interruptMode"),
            ("autoCompactionEnabled", "compaction.enabled"),
            ("extendedContextEnabled", "extendedContext"),
        ] {
            if state[field] != read[id] {
                wrong.push(format!("{field}: {} against {}", state[field], read[id]));
            }
        }
        assert_eq!(state["planModeEnabled"], json!(false), "{name}");
        assert!(wrong.is_empty(), "{name}:\n{}", wrong.join("\n"));
        println!("{name}: {checked} settings read back from the running session");
    }
    fs::remove_dir_all(&root).unwrap();
}
