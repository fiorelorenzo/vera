//! The commands through which the page reaches the core of the device, and the channels on which it is told.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use tauri::async_runtime::{JoinHandle, block_on, spawn};
use tauri::ipc::{Channel, IpcResponse};
use tauri::{AppHandle, State, Url};
use vera_device::{Change, Connection, Draft, Gate, Keychain, Listing, Problem, Settings, Using};
use vera_protocol::{
    Asked, ConversationId, DeviceKind, LARGEST_FILE, LONGEST_MESSAGE, LONGEST_TITLE, MOST_FILES,
    MessageId, Reach, SpaceId,
};

pub struct Door {
    /// Who is signed in, and their device.
    pub(crate) gate: Arc<Gate>,
    watches: Mutex<HashMap<u32, JoinHandle<()>>>,
    next: AtomicU32,
}

impl Door {
    pub fn open(folder: PathBuf, keychain: Keychain) -> Self {
        let settings = Settings {
            folder,
            server: server(),
            name: name(),
            kind: if cfg!(mobile) {
                DeviceKind::Phone
            } else {
                DeviceKind::Desktop
            },
            development: development(),
            owner: owner_socket(),
        };
        Self {
            // The core starts its tasks on the runtime of the app.
            gate: block_on(Gate::open(settings, keychain)),
            watches: Mutex::default(),
            next: AtomicU32::new(0),
        }
    }

    pub(crate) async fn device(&self) -> Result<Using, Problem> {
        self.gate.device().await
    }

    fn watches(&self) -> MutexGuard<'_, HashMap<u32, JoinHandle<()>>> {
        self.watches.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Ends every subscription: a page that is loaded again makes its own.
    pub fn unwatch_all(&self) {
        self.watches().drain().for_each(|(_, task)| task.abort());
    }

    pub(crate) fn watch(&self, task: impl Future<Output = ()> + Send + 'static) -> u32 {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        self.watches().insert(id, spawn(task));
        id
    }
}

/// The server this build signs in to. A development build can be told another by its environment.
fn server() -> Option<String> {
    let told = cfg!(debug_assertions)
        .then(|| std::env::var("VERA_SERVER").ok())
        .flatten();
    told.or_else(|| option_env!("VERA_SERVER").map(Into::into))
}

/// The owner socket of the server of this computer, where this build keeps everything in the folder of an install that
/// has one: see the server's `accounts::owner`. A development build can be told another by its environment.
fn owner_socket() -> Option<PathBuf> {
    let told = cfg!(debug_assertions)
        .then(|| std::env::var_os("VERA_OWNER_SOCKET"))
        .flatten();
    told.map(PathBuf::from).or_else(|| {
        let folder = crate::home()?.join("owner");
        folder.is_dir().then(|| folder.join("sock"))
    })
}

/// A development build can be given a session, made with `vera-server dev-session`, without signing in.
fn development() -> Option<(String, String)> {
    if !cfg!(debug_assertions) {
        return None;
    }
    Some((server()?, std::env::var("VERA_TOKEN").ok()?))
}

/// How the person's other devices call this one.
fn name() -> String {
    #[cfg(target_os = "ios")]
    return "iPhone".into();
    #[cfg(target_os = "android")]
    return "Android".into();
    #[cfg(desktop)]
    {
        let host = gethostname::gethostname().to_string_lossy().into_owned();
        // macOS says "Name.local" or "Name.lan".
        let short = host.split('.').next().unwrap_or_default().trim();
        if short.is_empty() {
            "Computer".into()
        } else {
            short.chars().take(60).collect()
        }
    }
}

/// Passes on what arrives until the page stops listening.
pub(crate) async fn forward<T: IpcResponse>(
    mut from: tokio::sync::mpsc::UnboundedReceiver<T>,
    to: Channel<T>,
) {
    while let Some(next) = from.recv().await {
        if to.send(next).is_err() {
            break;
        }
    }
}

#[tauri::command]
pub async fn watch_connection(
    door: State<'_, Door>,
    to: Channel<Connection>,
) -> Result<u32, Problem> {
    let mut connection = door.device().await?.connection();
    Ok(door.watch(async move {
        loop {
            let now = *connection.borrow_and_update();
            if to.send(now).is_err() || connection.changed().await.is_err() {
                break;
            }
        }
    }))
}

#[tauri::command]
pub async fn watch_list(door: State<'_, Door>, to: Channel<Listing>) -> Result<u32, Problem> {
    let list = door.device().await?.list();
    Ok(door.watch(forward(list, to)))
}

#[tauri::command]
pub async fn watch_conversation(
    door: State<'_, Door>,
    conversation: ConversationId,
    to: Channel<Vec<Change>>,
) -> Result<u32, Problem> {
    let changes = door.device().await?.conversation(conversation);
    Ok(door.watch(forward(changes, to)))
}

#[tauri::command]
pub fn unwatch(door: State<'_, Door>, id: u32) {
    if let Some(task) = door.watches().remove(&id) {
        task.abort();
    }
}

#[tauri::command]
pub async fn start(
    door: State<'_, Door>,
    space: SpaceId,
    title: String,
    reach: Reach,
) -> Result<ConversationId, Problem> {
    let started = door.device().await?.start(space, title, reach).await;
    started.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn say(
    door: State<'_, Door>,
    conversation: ConversationId,
    text: String,
    field: Option<ConversationId>,
) -> Result<MessageId, Problem> {
    let said = door.device().await?.say(conversation, text, field).await;
    said.map_err(|error| Problem::from(&error))
}

/// Words that were typed in no field, so that no draft goes with them.
#[tauri::command]
pub async fn retry(
    door: State<'_, Door>,
    conversation: ConversationId,
    text: String,
) -> Result<MessageId, Problem> {
    let said = door.device().await?.retry(conversation, text).await;
    said.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn dismiss(door: State<'_, Door>, asked: Asked) -> Result<(), Problem> {
    let done = door.device().await?.dismiss(asked).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn drafts(door: State<'_, Door>) -> Result<Vec<Draft>, Problem> {
    let drafts = door.device().await?.drafts().await;
    drafts.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn set_draft(
    door: State<'_, Door>,
    conversation: Option<ConversationId>,
    text: String,
) -> Result<(), Problem> {
    let kept = door.device().await?.set_draft(conversation, text).await;
    kept.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn comments(
    door: State<'_, Door>,
    conversation: ConversationId,
) -> Result<String, Problem> {
    let kept = door.device().await?.comments(conversation).await;
    kept.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn set_comments(
    door: State<'_, Door>,
    conversation: ConversationId,
    text: String,
) -> Result<(), Problem> {
    let kept = door.device().await?.set_comments(conversation, text).await;
    kept.map_err(|error| Problem::from(&error))
}

/// What the server takes, so that the page can say so before anything is sent.
#[derive(serde::Serialize)]
pub struct Limits {
    /// Bytes of UTF-8.
    message: usize,
    /// Characters.
    title: usize,
    /// Bytes of one file.
    file: u64,
    /// Files of one message.
    files: usize,
}

#[tauri::command]
pub fn limits() -> Limits {
    Limits {
        message: LONGEST_MESSAGE,
        title: LONGEST_TITLE,
        file: LARGEST_FILE,
        files: MOST_FILES,
    }
}

/// An address the system may be handed: it comes from a text anybody may have written, so nothing but the web and
/// mail, whatever the page checked before.
fn web_or_mail(address: &str) -> Option<Url> {
    let url = Url::parse(address).ok()?;
    // A name or a password before the host makes the address read as another one.
    let named = !url.username().is_empty() || url.password().is_some();
    (matches!(url.scheme(), "https" | "http" | "mailto") && !named).then_some(url)
}

#[tauri::command]
pub fn open_link(app: AppHandle, address: String) -> Result<(), Problem> {
    let url = web_or_mail(&address).ok_or(Problem::Unknown)?;
    crate::way::browse(&app, url.as_str()).map_err(|_| Problem::Unknown)
}

#[tauri::command]
pub async fn network_back(door: State<'_, Door>) -> Result<(), Problem> {
    door.device().await?.network_back();
    Ok(())
}

#[tauri::command]
pub async fn in_view(door: State<'_, Door>, in_view: bool) -> Result<(), Problem> {
    door.device().await?.in_view(in_view);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::web_or_mail;

    #[test]
    fn only_the_web_and_mail_are_handed_to_the_system() {
        for yes in [
            "https://example.com/a?b=1",
            "HTTP://example.com",
            "mailto:luca@example.com",
        ] {
            assert!(web_or_mail(yes).is_some(), "{yes}");
        }
        for no in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,x",
            "ssh://example.com",
            "vera://x",
            "https://luca@example.com",
            "https://luca:x@example.com",
            "https://www.example.com%2Faccesso@evil.example/x",
            "example.com",
            "",
        ] {
            assert!(web_or_mail(no).is_none(), "{no}");
        }
    }
}
