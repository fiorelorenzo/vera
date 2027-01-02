//! The files of the conversations: taken from the page into the core, given back to it to be seen, saved, opened and
//! dragged out. Nothing is opened by itself, and what a file is comes from its content, never from its name.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager, State};
use vera_device::Problem;
use vera_domain::files;
use vera_protocol::{ConversationId, FileId, FileRef, Media};

use crate::door::Door;

/// In the app's folder, the copies handed to other programs. Emptied at each start and at sign out.
const HANDED: &str = "handed";

/// Where copies were put, to be shown again.
#[derive(Default)]
pub struct Saved(Mutex<HashMap<FileId, PathBuf>>);

impl Saved {
    fn held(&self) -> MutexGuard<'_, HashMap<FileId, PathBuf>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A file dropped, pasted or chosen in the field of `field`, or of a new conversation. Its bytes travel as they are,
/// and its name in a header, written as in an address.
#[tauri::command]
pub async fn attach_file(door: State<'_, Door>, request: Request<'_>) -> Result<FileRef, Problem> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    let field = header("field")
        .map(|field| field.parse().map(ConversationId))
        .transpose()
        .map_err(|_| Problem::Unknown)?;
    let name = header("name").map(unescaped).unwrap_or_default();
    let content = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        // Android carries no raw body: the bytes come as a list of numbers.
        InvokeBody::Json(list) => {
            serde_json::from_value(list.clone()).map_err(|_| Problem::Unknown)?
        }
    };
    let attached = door.device().await?.attach(field, name, content).await;
    attached.map_err(|error| Problem::from(&error))
}

/// A name as `encodeURIComponent` writes it.
fn unescaped(written: &str) -> String {
    let bytes = written.as_bytes();
    let mut name = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let code = (bytes[at] == b'%')
            .then(|| written.get(at + 1..at + 3))
            .flatten()
            .and_then(|code| u8::from_str_radix(code, 16).ok());
        match code {
            Some(byte) => {
                name.push(byte);
                at += 3;
            }
            None => {
                name.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&name).into_owned()
}

#[tauri::command]
pub async fn detach_file(door: State<'_, Door>, file: FileId) -> Result<(), Problem> {
    let done = door.device().await?.detach(file).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn move_files(
    door: State<'_, Door>,
    from: Option<ConversationId>,
    to: Option<ConversationId>,
) -> Result<(), Problem> {
    let done = door.device().await?.move_files(from, to).await;
    done.map_err(|error| Problem::from(&error))
}

/// Puts the files of a message that came back into a field again.
#[tauri::command]
pub async fn refill_files(
    door: State<'_, Door>,
    field: Option<ConversationId>,
    conversation: ConversationId,
    files: Vec<FileRef>,
) -> Result<Vec<FileRef>, Problem> {
    let done = door
        .device()
        .await?
        .refill(field, conversation, files)
        .await;
    done.map_err(|error| Problem::from(&error))
}

async fn content(
    door: &Door,
    conversation: Option<ConversationId>,
    file: &FileRef,
) -> Result<Vec<u8>, Problem> {
    let content = door.device().await?.content(conversation, file).await;
    content.map_err(|error| Problem::from(&error))
}

/// The bytes of a file, for the page to show.
#[tauri::command]
pub async fn file_content(
    door: State<'_, Door>,
    conversation: Option<ConversationId>,
    file: FileRef,
) -> Result<Response, Problem> {
    Ok(Response::new(content(&door, conversation, &file).await?))
}

/// The folder of the person's downloads, the file written there beside what is there, and its name there.
#[tauri::command]
pub async fn save_file(
    app: AppHandle,
    door: State<'_, Door>,
    saved: State<'_, Saved>,
    conversation: ConversationId,
    file: FileRef,
) -> Result<String, Problem> {
    let content = content(&door, Some(conversation), &file).await?;
    let folder = app.path().download_dir().map_err(|_| Problem::Storage)?;
    let name = files::name(&file.name, files::media(&content));
    let path = write_beside(&folder, &name, &content).map_err(|error| {
        tracing::warn!(%error, "a file could not be saved");
        Problem::Storage
    })?;
    quarantine(&path);
    let name = path
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    saved.held().insert(file.id, path);
    Ok(name)
}

/// Shows a file saved before in its folder.
#[tauri::command]
pub fn show_file(app: AppHandle, saved: State<'_, Saved>, file: FileId) -> Result<(), Problem> {
    use tauri_plugin_opener::OpenerExt;
    let path = saved.held().get(&file).cloned().ok_or(Problem::Unknown)?;
    app.opener()
        .reveal_item_in_dir(path)
        .map_err(|_| Problem::Unknown)
}

/// Writes a file under `name`, or under `name (2)` and on when that is taken. Never over another.
fn write_beside(folder: &Path, name: &str, content: &[u8]) -> std::io::Result<PathBuf> {
    use std::io::Write;
    let (stem, end) = name
        .rsplit_once('.')
        .filter(|(stem, _)| !stem.is_empty())
        .map_or((name, String::new()), |(stem, end)| {
            (stem, format!(".{end}"))
        });
    std::fs::create_dir_all(folder)?;
    for number in 1..1000 {
        let path = folder.join(match number {
            1 => name.to_owned(),
            _ => format!("{stem} ({number}){end}"),
        });
        match std::fs::File::create_new(&path) {
            Ok(mut file) => return file.write_all(content).map(|()| path),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error),
        }
    }
    Err(std::io::ErrorKind::AlreadyExists.into())
}

/// Marks a file as one that came from elsewhere, so that macOS looks at it before it runs anything of it.
fn quarantine(path: &Path) {
    #[cfg(target_os = "macos")]
    {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_secs());
        let value = format!("0081;{now:x};Vera;");
        if let Err(error) = rustix::fs::setxattr(
            path,
            "com.apple.quarantine",
            value.as_bytes(),
            rustix::fs::XattrFlags::empty(),
        ) {
            tracing::warn!(%error, "a file could not be marked as downloaded");
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = path;
}

/// Empties the copies handed to other programs.
pub fn forget_handed(app: &AppHandle) {
    if let Some(folder) = handed_folder(app)
        && let Err(error) = std::fs::remove_dir_all(folder)
        && error.kind() != std::io::ErrorKind::NotFound
    {
        tracing::warn!(%error, "the copies handed to other programs could not be removed");
    }
    app.state::<Saved>().held().clear();
}

fn handed_folder(app: &AppHandle) -> Option<PathBuf> {
    let base = match crate::home() {
        Some(home) => home.join("app"),
        None => app.path().app_data_dir().ok()?,
    };
    Some(base.join(HANDED))
}

/// A copy of a file for another program, and what its content says it is.
async fn copy(
    app: &AppHandle,
    door: &Door,
    conversation: ConversationId,
    file: &FileRef,
) -> Result<(PathBuf, Media), Problem> {
    let content = content(door, Some(conversation), file).await?;
    let media = files::media(&content);
    let folder = handed_folder(app)
        .ok_or(Problem::Storage)?
        .join(file.id.0.to_string());
    let path = folder.join(files::name(&file.name, media));
    if !path.is_file() {
        std::fs::create_dir_all(&folder)
            .and_then(|()| std::fs::write(&path, &content))
            .map_err(|_| Problem::Storage)?;
        quarantine(&path);
    }
    Ok((path, media))
}

/// Opens a PDF with the system's program for it. Nothing else is handed to one: a picture is shown by the app, and what
/// the rest would run is not known.
#[tauri::command]
pub async fn open_file(
    app: AppHandle,
    door: State<'_, Door>,
    conversation: ConversationId,
    file: FileRef,
) -> Result<(), Problem> {
    use tauri_plugin_opener::OpenerExt;
    let (path, media) = copy(&app, &door, conversation, &file).await?;
    if media != Media::Pdf {
        return Err(Problem::Unknown);
    }
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|_| Problem::Unknown)
}

/// Starts the system's own drag of a file, while the person's finger is still down on it.
#[cfg(desktop)]
#[tauri::command]
pub async fn drag_file(
    app: AppHandle,
    door: State<'_, Door>,
    conversation: ConversationId,
    file: FileRef,
) -> Result<(), Problem> {
    let (path, _) = copy(&app, &door, conversation, &file).await?;
    let on_main = app.clone();
    app.run_on_main_thread(move || {
        let Some(window) = on_main.get_webview_window("main") else {
            return;
        };
        let item = drag::DragItem::Files(vec![path]);
        let icon = drag::Image::Raw(include_bytes!("../icons/128x128.png").to_vec());
        let done = |_, _| {};
        #[cfg(target_os = "linux")]
        let started = window
            .gtk_window()
            .map_err(|error| error.to_string())
            .and_then(|window| {
                drag::start_drag(&window, item, icon, done, drag::Options::default())
                    .map_err(|error| error.to_string())
            });
        #[cfg(not(target_os = "linux"))]
        let started = drag::start_drag(&window, item, icon, done, drag::Options::default())
            .map_err(|error| error.to_string());
        if let Err(error) = started {
            tracing::warn!(%error, "a file could not be dragged out");
        }
    })
    .map_err(|_| Problem::Unknown)
}

#[cfg(test)]
mod tests {
    use super::{unescaped, write_beside};

    #[test]
    fn a_name_is_read_as_the_page_wrote_it() {
        assert_eq!(
            unescaped("Preventivo%20citt%C3%A0.pdf"),
            "Preventivo città.pdf"
        );
        assert_eq!(unescaped("100%"), "100%");
        assert_eq!(unescaped("%zz"), "%zz");
    }

    #[test]
    fn a_saved_file_never_takes_the_place_of_another() {
        let folder = std::env::temp_dir().join(format!("vera-save-{}", uuid::Uuid::new_v4()));
        let first = write_beside(&folder, "nota.txt", b"uno").expect("written");
        let second = write_beside(&folder, "nota.txt", b"due").expect("written");
        assert_eq!(
            second.file_name().and_then(|n| n.to_str()),
            Some("nota (2).txt")
        );
        assert_eq!(std::fs::read(first).expect("read"), b"uno");
        std::fs::remove_dir_all(folder).expect("removed");
    }
}
