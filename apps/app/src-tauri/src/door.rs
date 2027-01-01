//! The commands through which the page reaches the core of the device, and the channels on which it is told.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::State;
use tauri::async_runtime::{JoinHandle, block_on, spawn};
use tauri::ipc::{Channel, IpcResponse};
use vera_device::{Change, Config, Connection, Device, Listing, Problem, copy_name};
use vera_protocol::{Asked, ConversationId, MessageId, Reach, SpaceId};

use crate::keychain;

pub struct Door {
    /// Or why there is none.
    device: Result<Device, Problem>,
    watches: Mutex<HashMap<u32, JoinHandle<()>>>,
    next: AtomicU32,
}

impl Door {
    pub fn open(folder: PathBuf) -> Self {
        Self {
            device: connect(folder),
            watches: Mutex::default(),
            next: AtomicU32::new(0),
        }
    }

    pub(crate) fn device(&self) -> Result<&Device, Problem> {
        self.device.as_ref().map_err(|problem| *problem)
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

/// Where the server is and who asks. Until sign-in exists only a development build can be told, by its environment.
fn development() -> Option<(String, String)> {
    if !cfg!(debug_assertions) {
        return None;
    }
    Some((
        std::env::var("VERA_SERVER").ok()?,
        std::env::var("VERA_TOKEN").ok()?,
    ))
}

fn connect(folder: PathBuf) -> Result<Device, Problem> {
    let (server, token) = development().ok_or(Problem::SignedOut)?;
    // With no account to name yet, the token tells the copies apart. Only its hash reaches disk and keychain.
    let key = keychain::key(&copy_name(&server, &token)).map_err(|error| {
        tracing::error!(%error, "the keychain did not give the key");
        Problem::Keychain
    })?;
    let config = Config {
        folder,
        server,
        account: token.clone(),
        token,
        key,
    };
    // The core starts its tasks on the runtime of the app.
    block_on(async { Device::open(config) }).map_err(|error| {
        tracing::error!(%error, "the core of the device did not start");
        Problem::from(&error)
    })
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
pub fn watch_connection(door: State<'_, Door>, to: Channel<Connection>) -> Result<u32, Problem> {
    let mut connection = door.device()?.connection();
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
pub fn watch_list(door: State<'_, Door>, to: Channel<Listing>) -> Result<u32, Problem> {
    let list = door.device()?.list();
    Ok(door.watch(forward(list, to)))
}

#[tauri::command]
pub fn watch_conversation(
    door: State<'_, Door>,
    conversation: ConversationId,
    to: Channel<Vec<Change>>,
) -> Result<u32, Problem> {
    let changes = door.device()?.conversation(conversation);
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
    let started = door.device()?.start(space, title, reach).await;
    started.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn say(
    door: State<'_, Door>,
    conversation: ConversationId,
    text: String,
) -> Result<MessageId, Problem> {
    let said = door.device()?.say(conversation, text).await;
    said.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub async fn dismiss(door: State<'_, Door>, asked: Asked) -> Result<(), Problem> {
    let done = door.device()?.dismiss(asked).await;
    done.map_err(|error| Problem::from(&error))
}

#[tauri::command]
pub fn network_back(door: State<'_, Door>) {
    if let Ok(device) = door.device() {
        device.network_back();
    }
}

#[tauri::command]
pub fn in_view(door: State<'_, Door>, in_view: bool) {
    if let Ok(device) = door.device() {
        device.in_view(in_view);
    }
}
