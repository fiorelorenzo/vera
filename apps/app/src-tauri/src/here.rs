//! Connecting the computer the app runs on, with the runner that comes with it: see `vera_device::Runner`.

use std::path::PathBuf;

use tauri::State;
use tauri::ipc::Channel;
use vera_device::{Connecting, Failure, Here, Runner};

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
    })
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
        loop {
            let now = connect.shown.borrow_and_update().clone();
            if to.send(now).is_err() || connect.shown.changed().await.is_err() {
                break;
            }
        }
    }))
}
