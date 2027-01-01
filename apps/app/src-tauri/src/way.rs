//! Signing in and out, the person's devices and the computers they let in: the commands, over `vera_device::Gate`.

use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use vera_device::{Access, Failure};
use vera_protocol::{
    Account, Approved, ComputerId, DeviceSession, JoinAsking, SessionId, SignedOut,
};

use crate::door::Door;

#[tauri::command]
pub fn watch_access(door: State<'_, Door>, to: Channel<Access>) -> u32 {
    let mut access = door.gate.access();
    door.watch(async move {
        loop {
            let now = *access.borrow_and_update();
            if to.send(now).is_err() || access.changed().await.is_err() {
                break;
            }
        }
    })
}

/// The program that a development build runs with the address instead of opening the system's browser, if
/// `VERA_BROWSER` names one: a test drives a browser of its own with it.
fn browser() -> Option<String> {
    cfg!(debug_assertions)
        .then(|| std::env::var("VERA_BROWSER").ok())
        .flatten()
}

fn browse(app: &AppHandle, address: &str) -> Result<(), Failure> {
    let opened = match browser() {
        Some(program) => std::process::Command::new(program)
            .arg(address)
            .spawn()
            .map(drop)
            .map_err(|error| error.to_string()),
        None => app
            .opener()
            .open_url(address, None::<&str>)
            .map_err(|error| error.to_string()),
    };
    opened.map_err(|error| {
        tracing::error!(%error, "the system did not open the browser");
        Failure::Browser
    })
}

/// Opens the browser to sign in, again if the app is already waiting.
#[tauri::command]
pub async fn sign_in(
    app: AppHandle,
    door: State<'_, Door>,
    language: String,
    theme: String,
) -> Result<(), Failure> {
    let address = door.gate.sign_in(&language, &theme).await?;
    browse(&app, &address)
}

#[tauri::command]
pub async fn cancel_sign_in(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.cancel().await;
    Ok(())
}

#[tauri::command]
pub async fn sign_out(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.sign_out().await;
    Ok(())
}

#[tauri::command]
pub async fn account(door: State<'_, Door>) -> Result<Account, Failure> {
    door.gate.account().await
}

#[tauri::command]
pub async fn devices(door: State<'_, Door>) -> Result<Vec<DeviceSession>, Failure> {
    door.gate.devices().await
}

#[tauri::command]
pub async fn sign_out_device(
    door: State<'_, Door>,
    device: SessionId,
) -> Result<SignedOut, Failure> {
    door.gate.sign_out_device(device).await
}

#[tauri::command]
pub async fn sign_out_others(door: State<'_, Door>) -> Result<SignedOut, Failure> {
    door.gate.sign_out_others().await
}

#[tauri::command]
pub async fn remove_computer(door: State<'_, Door>, computer: ComputerId) -> Result<(), Failure> {
    door.gate.remove_computer(computer).await
}

#[tauri::command]
pub async fn look_computer(door: State<'_, Door>, code: String) -> Result<JoinAsking, Failure> {
    door.gate.look_computer(&code).await
}

#[tauri::command]
pub async fn approve_computer(
    door: State<'_, Door>,
    request: uuid::Uuid,
) -> Result<Approved, Failure> {
    door.gate.approve_computer(request).await
}

/// Opens the server's page of the ways of signing in.
#[tauri::command]
pub async fn open_ways(
    app: AppHandle,
    door: State<'_, Door>,
    language: String,
    theme: String,
) -> Result<(), Failure> {
    let address = door.gate.ways_page(&language, &theme).await?;
    browse(&app, &address)
}
