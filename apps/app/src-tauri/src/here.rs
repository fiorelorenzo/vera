//! Connecting the computer the app runs on, with the runner that comes with it: see `vera_device::Runner`.

use std::path::PathBuf;
use std::sync::{Mutex, PoisonError};

use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use tokio::sync::oneshot;
use vera_device::{Connecting, Failure, Here, Runner};
use vera_protocol::{FolderLook, LocalComputer, Upkeep};

use crate::door::Door;

/// The runner that comes with the app, beside it. A development build can be told another by `VERA_RUNNER`.
fn runner() -> Option<Runner> {
    let told = cfg!(debug_assertions)
        .then(|| std::env::var_os("VERA_RUNNER").map(PathBuf::from))
        .flatten();
    let beside = || {
        let app = std::env::current_exe().ok()?;
        let name = format!("vera-runner{}", std::env::consts::EXE_SUFFIX);
        Some(app.parent()?.join(name)).filter(|program| program.is_file())
    };
    Some(Runner {
        program: told.or_else(beside)?,
        data: crate::home().map(|home| home.join("runner")),
        supervisor: supervisor(),
    })
}

/// The folder of the program that keeps an install of everything running, which the installer makes: see `services`.
fn supervisor() -> Option<PathBuf> {
    crate::home()
        .map(|home| home.join("supervisor"))
        .filter(|folder| folder.is_dir())
}

/// What that program found wrong. Nothing is wrong where there is none.
#[tauri::command]
pub async fn upkeep() -> Upkeep {
    let said = supervisor().and_then(|folder| std::fs::read(folder.join(crate::UPKEEP)).ok());
    said.and_then(|said| serde_json::from_slice(&said).ok())
        .unwrap_or_default()
}

/// Nothing when no runner comes with this app, or it cannot say.
#[tauri::command]
pub async fn computer_here() -> Result<Option<Here>, Failure> {
    match runner() {
        Some(runner) => Ok(runner.here().await),
        None => Ok(None),
    }
}

/// Connects this computer, telling the page where it stands until the page stops watching: stopped before the
/// computer is let in, it is given up.
#[tauri::command]
pub async fn connect_computer(
    door: State<'_, Door>,
    language: String,
    to: Channel<Connecting>,
) -> Result<u32, Failure> {
    let runner = runner().ok_or(Failure::Failed)?;
    let mut connect = door.gate.connect_here(&runner, &language)?;
    Ok(door.watch(async move {
        while let Some(now) = connect.next().await {
            if to.send(now).is_err() {
                break;
            }
        }
    }))
}

/// The folder the person chose in the system's picker and has not said yes to yet. The page never names a folder to
/// share: a yes shares this one.
#[derive(Default)]
pub struct Picked(Mutex<Option<PathBuf>>);

impl Picked {
    fn set(&self, folder: Option<PathBuf>) {
        *self.0.lock().unwrap_or_else(PoisonError::into_inner) = folder;
    }

    fn take(&self) -> Option<PathBuf> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner).take()
    }
}

/// This computer and the folders it shares, as its runner says. Nothing when it runs no agents or is not connected.
#[tauri::command]
pub async fn computer_local() -> Option<LocalComputer> {
    runner()?.local().await
}

/// Lets the person choose a folder of this computer in the system's own picker, and says what sharing it would mean.
/// Nothing when they chose none; the error is why it cannot be shared, in their language.
#[tauri::command]
pub async fn pick_folder(
    app: AppHandle,
    picked: State<'_, Picked>,
    language: String,
) -> Result<Option<FolderLook>, String> {
    picked.set(None);
    let runner = runner().ok_or_else(String::new)?;
    let (chosen, choice) = oneshot::channel();
    app.dialog().file().pick_folder(move |folder| {
        let _ = chosen.send(folder);
    });
    let Some(folder) = choice.await.ok().flatten() else {
        return Ok(None);
    };
    let folder = folder.into_path().map_err(|error| error.to_string())?;
    let look = runner.look(&folder, &language).await?;
    picked.set(Some(PathBuf::from(&look.path)));
    Ok(Some(look))
}

/// The person's yes to the folder they just chose.
#[tauri::command]
pub async fn share_folder(picked: State<'_, Picked>, language: String) -> Result<(), String> {
    let folder = picked.take().ok_or_else(String::new)?;
    let runner = runner().ok_or_else(String::new)?;
    runner.share(&folder, &language).await
}
