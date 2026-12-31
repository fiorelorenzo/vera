//! What omp wrote of a conversation, read after a process was lost: omp leaves a call that was cut in the middle out
//! of what the model reads, and says nothing of it.

use crate::words::unjoined;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::{self, Read},
    path::Path,
};

/// The custom message of the runner, see [`crate::Session::tell`]: what was cut before it has been told.
const TOLD: &str = "vera-notice";

#[derive(Debug, Default, PartialEq)]
pub struct Saved {
    /// The conversation has messages.
    pub spoken: bool,
    /// Calls that had begun and never ended, as `tool {input}`.
    pub cut: Vec<String>,
    /// The words of the person the conversation holds, as they were written.
    pub words: Vec<String>,
    /// The messages of other jobs it holds, by their id.
    pub notes: Vec<String>,
}

/// Reads the conversation saved in `directory`, the one of [`crate::Setup::saved`].
pub fn saved(directory: &Path) -> io::Result<Saved> {
    let mut files = match std::fs::read_dir(directory) {
        Ok(entries) => entries
            // A job writes in this folder, and a link it left there would have the runner read something else for it.
            .filter_map(|e| e.ok().filter(|e| e.file_type().is_ok_and(|t| t.is_file())))
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
            .collect::<Vec<_>>(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    // omp starts a name with the time: the last is the one that goes on.
    files.sort_unstable();
    let Some(file) = files.pop() else {
        return Ok(Saved::default());
    };
    Ok(read(&contents(&file)?))
}

/// The most of a conversation that is read back.
const LARGEST: u64 = 256 * 1024 * 1024;

/// Reads a file a job may write: no link is followed, a pipe does not hold the runner and an endless file does not fill
/// its memory, also when one took the place of the file a moment ago.
fn contents(file: &Path) -> io::Result<String> {
    let mut open = std::fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(
        &mut open,
        (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK)
            .bits()
            .cast_signed(),
    );
    let file = open.open(file)?;
    let found = file.metadata()?;
    if !found.is_file() || found.len() > LARGEST {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "the saved conversation is not a file that can be read",
        ));
    }
    let mut text = String::new();
    file.take(LARGEST).read_to_string(&mut text)?;
    Ok(text)
}

fn read(lines: &str) -> Saved {
    let mut saved = Saved::default();
    let mut open = BTreeMap::new();
    for line in lines.lines() {
        // The last line may be half written.
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match entry["type"].as_str() {
            Some("message") => {
                saved.spoken = true;
                let message = &entry["message"];
                if let Some(id) = message["toolCallId"].as_str() {
                    open.remove(id);
                }
                if message["role"] == "user" {
                    let text = match &message["content"] {
                        Value::String(text) => text.clone(),
                        parts => parts
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|p| p["text"].as_str())
                            .collect(),
                    };
                    saved.words.push(unjoined(&text));
                }
            }
            Some("custom_message") if entry["customType"] == "job-message" => {
                if let Some(id) = entry["details"]["id"].as_str() {
                    saved.notes.push(id.to_owned());
                }
            }
            Some("custom") if entry["customType"] == "tool_execution_start" => {
                let call = &entry["data"];
                if let (Some(id), Some(tool)) =
                    (call["toolCallId"].as_str(), call["toolName"].as_str())
                {
                    open.insert(id.to_owned(), format!("{tool} {}", call["args"]));
                }
            }
            Some("custom_message") if entry["customType"] == TOLD => open.clear(),
            _ => {}
        }
    }
    saved.cut = open.into_values().collect();
    saved
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_link_or_a_pipe_in_place_of_a_file_is_not_read() {
        let folder = std::env::temp_dir().join(format!("vera-saved-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        std::os::unix::fs::symlink("/dev/zero", folder.join("link.jsonl")).unwrap();
        assert!(contents(&folder.join("link.jsonl")).is_err());
        let pipe = folder.join("pipe.jsonl");
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&pipe)
                .status()
                .unwrap()
                .success()
        );
        assert!(contents(&pipe).is_err());
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn a_call_without_a_result_is_cut_until_it_is_told() {
        let start = |id: &str| {
            format!(
                r#"{{"type":"custom","customType":"tool_execution_start","data":{{"toolCallId":"{id}","toolName":"bash","args":{{"command":"{id}"}}}}}}"#
            )
        };
        let result = r#"{"type":"message","message":{"role":"toolResult","toolCallId":"done"}}"#;
        let told = r#"{"type":"custom_message","customType":"vera-notice"}"#;
        let half = r#"{"type":"message","mess"#;
        let lines = [start("done"), result.into(), start("lost"), half.into()].join("\n");
        assert_eq!(
            read(&lines),
            Saved {
                spoken: true,
                cut: vec![r#"bash {"command":"lost"}"#.into()],
                ..Saved::default()
            }
        );
        let again = [start("lost"), told.into(), start("later")].join("\n");
        assert_eq!(read(&again).cut, [r#"bash {"command":"later"}"#]);
    }
}
