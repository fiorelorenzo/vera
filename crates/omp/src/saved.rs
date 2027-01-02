//! What omp wrote of a conversation, read after a process was lost: omp leaves a call that was cut in the middle out
//! of what the model reads, and says nothing of it.

use crate::words::unjoined;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::SystemTime,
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
    /// What the agent wrote and did, in order: whoever passes it on can tell what it missed.
    pub history: Vec<Written>,
}

/// One thing the agent wrote or did.
#[derive(Debug, PartialEq)]
pub enum Written {
    /// The text of one of its messages.
    Said(String),
    Call {
        id: String,
        tool: String,
        input: Value,
    },
    Result {
        id: String,
        ok: bool,
        output: String,
    },
}

/// How the file [`saved`] reads stands: its name, its bytes and its last change. The name tells a first save apart: omp
/// writes it whole under another and renames it, which changes neither the bytes nor the time.
pub type Stamp = (PathBuf, u64, Option<SystemTime>);

/// Nothing while nothing is saved.
pub fn stamp(directory: &Path) -> io::Result<Option<Stamp>> {
    let Some(file) = latest(directory)? else {
        return Ok(None);
    };
    match std::fs::symlink_metadata(&file) {
        Ok(about) => Ok(Some((file, about.len(), about.modified().ok()))),
        // Gone since it was listed.
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// Reads the conversation saved in `directory`, the one of [`crate::Setup::saved`].
pub fn saved(directory: &Path) -> io::Result<Saved> {
    let Some(file) = latest(directory)? else {
        return Ok(Saved::default());
    };
    Ok(read(&contents(&file)?))
}

/// The file of the conversation saved in `directory` that goes on.
fn latest(directory: &Path) -> io::Result<Option<PathBuf>> {
    let mut files = match std::fs::read_dir(directory) {
        Ok(entries) => entries
            // A job writes in this folder: what it left in place of the file, a link or a folder, is refused below and
            // not passed over, which would read as if nothing had been saved.
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "jsonl"))
            .collect::<Vec<_>>(),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    // omp starts a name with the time: the last is the one that goes on.
    files.sort_unstable();
    Ok(files.pop())
}

/// Has the conversation saved in `directory` go on in `folder`. omp goes back to the folder written at its head, and
/// says in words that are not the protocol that it cannot: where the folder of the job was changed, what is written
/// changes with it.
pub(crate) fn moved(directory: &Path, folder: &Path) -> io::Result<()> {
    let (Some(file), Some(folder)) = (latest(directory)?, folder.to_str()) else {
        return Ok(());
    };
    let text = contents(&file)?;
    let mut start = 0;
    // The head is the first line, or the one after the line that holds the title.
    for line in text.split_inclusive('\n').take(4) {
        if let Ok(mut head) = serde_json::from_str::<Value>(line)
            && head["type"] == "session"
        {
            if head["cwd"] == folder {
                return Ok(());
            }
            head["cwd"] = folder.into();
            let new = file.with_extension("moved");
            // A job writes here: nothing it left is written through.
            match std::fs::remove_file(&new) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
            let mut written = std::fs::File::create_new(&new)?;
            written.set_permissions(std::fs::metadata(&file)?.permissions())?;
            for part in [
                &text[..start],
                &head.to_string(),
                "\n",
                &text[start + line.len()..],
            ] {
                written.write_all(part.as_bytes())?;
            }
            crate::leftovers::synced(&written)?;
            return std::fs::rename(new, file);
        }
        start += line.len();
    }
    Ok(())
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
    let mut bytes = Vec::new();
    file.take(LARGEST).read_to_end(&mut bytes)?;
    // One cut in the middle of a letter keeps all that is whole.
    Ok(String::from_utf8(bytes)
        .unwrap_or_else(|cut| String::from_utf8_lossy(cut.as_bytes()).into_owned()))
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
                    saved.history.push(Written::Result {
                        id: id.to_owned(),
                        ok: message["isError"] != true,
                        output: text(&message["content"], "\n"),
                    });
                }
                if message["role"] == "user" {
                    saved.words.push(unjoined(&text(&message["content"], "")));
                } else if message["role"] == "assistant" {
                    let said = text(&message["content"], "");
                    if !said.is_empty() {
                        saved.history.push(Written::Said(said));
                    }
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
                    saved.history.push(Written::Call {
                        id: id.to_owned(),
                        tool: tool.to_owned(),
                        input: call["args"].clone(),
                    });
                }
            }
            Some("custom_message") if entry["customType"] == TOLD => open.clear(),
            _ => {}
        }
    }
    saved.cut = open.into_values().collect();
    saved
}

/// The text of the content of a message.
fn text(content: &Value, between: &str) -> String {
    match content {
        Value::String(text) => text.clone(),
        parts => parts
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["text"].as_str())
            .collect::<Vec<_>>()
            .join(between),
    }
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
    fn a_conversation_goes_on_in_the_folder_it_is_moved_to_and_keeps_the_rest() {
        let folder = std::env::temp_dir().join(format!("vera-moved-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&folder).unwrap();
        let title = "{\"type\":\"title\",\"pad\":\"   \"}\n";
        let rest = "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"ciao\"}}\n";
        let head = "{\"type\":\"session\",\"version\":3,\"cwd\":\"/lavori/uno\"}\n";
        let file = folder.join("2026-01-01_x.jsonl");
        std::fs::write(&file, format!("{title}{head}{rest}")).unwrap();
        moved(&folder, Path::new("/lavori/due")).unwrap();
        let now = std::fs::read_to_string(&file).unwrap();
        assert!(now.starts_with(title) && now.ends_with(rest), "{now}");
        let head: Value = serde_json::from_str(now.lines().nth(1).unwrap()).unwrap();
        assert_eq!(head["cwd"], "/lavori/due");
        assert_eq!(head["version"], 3);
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
        let saved = read(&lines);
        assert!(saved.spoken && saved.words.is_empty() && saved.notes.is_empty());
        assert_eq!(saved.cut, [r#"bash {"command":"lost"}"#]);
        let history: Vec<_> = saved
            .history
            .iter()
            .map(|written| match written {
                Written::Call { id, .. } => ("call", id.as_str()),
                Written::Result { id, .. } => ("result", id.as_str()),
                Written::Said(_) => ("said", ""),
            })
            .collect();
        assert_eq!(
            history,
            [("call", "done"), ("result", "done"), ("call", "lost")]
        );
        let again = [start("lost"), told.into(), start("later")].join("\n");
        assert_eq!(read(&again).cut, [r#"bash {"command":"later"}"#]);
    }
}
