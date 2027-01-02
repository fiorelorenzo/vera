//! Signing in and out, the person's devices and the computers they let in: the commands, over `vera_device::Gate`.

use tauri::ipc::Channel;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;
use vera_device::{Access, Entrance, Failure, Legal, Owner, Standing, Todo};
use vera_protocol::{
    Account, Approved, ComputerId, DeviceSession, Invitation, JoinAsking, Passkey, Permissions,
    SessionId,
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

pub(crate) fn browse(app: &AppHandle, address: &str) -> Result<(), Failure> {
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

/// The person's full name as the system knows it, to fill in where they are asked; empty where it does not say.
fn full_name() -> String {
    #[cfg(target_os = "macos")]
    {
        let said = std::process::Command::new("/usr/bin/id").arg("-F").output();
        if let Ok(said) = said
            && said.status.success()
        {
            return String::from_utf8_lossy(&said.stdout).trim().to_owned();
        }
    }
    String::new()
}

/// Whether the person is let in on this device with no account.
#[tauri::command]
pub async fn owner(door: State<'_, Door>) -> Result<Owner, Failure> {
    Ok(door.gate.owner(full_name).await)
}

#[tauri::command]
pub async fn enter_as_owner(
    door: State<'_, Door>,
    name: Option<String>,
    language: String,
) -> Result<(), Failure> {
    door.gate.enter_as_owner(name.as_deref(), &language).await
}

/// What the way in shows: what the server offers and what this device remembers.
#[tauri::command]
pub async fn entrance(door: State<'_, Door>) -> Result<Entrance, Failure> {
    door.gate.entrance().await
}

#[tauri::command]
pub async fn invitation(door: State<'_, Door>) -> Result<Option<Invitation>, Failure> {
    door.gate.invitation().await
}

#[tauri::command]
pub async fn accept_invitation(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.accept_invitation().await
}

#[tauri::command]
pub async fn forget_invitation(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.forget_invitation();
    Ok(())
}

#[tauri::command]
pub async fn joined_said(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.joined_said();
    Ok(())
}

#[tauri::command]
pub async fn ask_numbers(
    door: State<'_, Door>,
    email: String,
    language: String,
) -> Result<(), Failure> {
    door.gate.ask_numbers(&email, &language).await
}

#[tauri::command]
pub async fn forget_numbers(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.forget_numbers().await;
    Ok(())
}

/// True when the name of somebody new is asked before they are in.
#[tauri::command]
pub async fn type_numbers(
    door: State<'_, Door>,
    code: String,
    name: Option<String>,
) -> Result<bool, Failure> {
    door.gate.type_numbers(&code, name.as_deref()).await
}

#[tauri::command]
pub async fn name_newcomer(door: State<'_, Door>, name: String) -> Result<(), Failure> {
    door.gate.name_newcomer(&name).await
}

/// Opens the browser at the outside provider, which brings the person straight back.
#[tauri::command]
pub async fn sign_in_outside(
    app: AppHandle,
    door: State<'_, Door>,
    language: String,
    theme: String,
) -> Result<(), Failure> {
    let address = door.gate.sign_in_outside(&language, &theme).await?;
    browse(&app, &address)
}

/// Opens the browser to get back with a recovery code.
#[tauri::command]
pub async fn come_back(
    app: AppHandle,
    door: State<'_, Door>,
    language: String,
    theme: String,
) -> Result<(), Failure> {
    let address = door.gate.come_back(&language, &theme).await?;
    browse(&app, &address)
}

/// Opens what the server says of privacy, or of its terms, for whoever is about to make an account there.
#[tauri::command]
pub async fn read_page(
    app: AppHandle,
    door: State<'_, Door>,
    page: Legal,
    language: String,
    theme: String,
) -> Result<(), Failure> {
    let address = door.gate.legal_page(page, &language, &theme)?;
    browse(&app, &address)
}

/// Opens the browser to keep a fingerprint on this device.
#[tauri::command]
pub async fn save_finger(
    app: AppHandle,
    door: State<'_, Door>,
    language: String,
    theme: String,
) -> Result<(), Failure> {
    let address = door.gate.finger_page(&language, &theme).await?;
    browse(&app, &address)
}

#[tauri::command]
pub async fn passkeys(door: State<'_, Door>) -> Result<Vec<Passkey>, Failure> {
    door.gate.passkeys().await
}

#[tauri::command]
pub async fn remove_passkey(door: State<'_, Door>, id: String) -> Result<(), Failure> {
    door.gate.remove_passkey(&id).await
}

#[tauri::command]
pub async fn ask_codes(door: State<'_, Door>) -> Result<(), Failure> {
    door.gate.ask_codes().await
}

#[tauri::command]
pub async fn make_codes(door: State<'_, Door>, code: String) -> Result<Vec<String>, Failure> {
    door.gate.make_codes(&code).await
}

#[tauri::command]
pub async fn admit_device(door: State<'_, Door>, device: SessionId) -> Result<(), Failure> {
    door.gate.admit(device).await
}

/// Opens the browser to sign in with a fingerprint, again if the app is already waiting.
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
pub async fn permissions(door: State<'_, Door>) -> Result<Permissions, Failure> {
    door.gate.permissions().await
}

#[tauri::command]
pub async fn set_permissions(door: State<'_, Door>, defaults: Permissions) -> Result<(), Failure> {
    door.gate.set_permissions(&defaults).await
}

#[tauri::command]
pub fn watch_standing(door: State<'_, Door>, to: Channel<Standing>) -> u32 {
    let mut standing = door.gate.standing();
    door.watch(async move {
        loop {
            let now = standing.borrow_and_update().clone();
            if to.send(now).is_err() || standing.changed().await.is_err() {
                break;
            }
        }
    })
}

#[tauri::command]
pub async fn sign_out_device(
    door: State<'_, Door>,
    device: SessionId,
    name: String,
) -> Result<bool, Failure> {
    Ok(door.gate.sign_out_device(device, name).await)
}

#[tauri::command]
pub async fn sign_out_others(
    door: State<'_, Door>,
    devices: Vec<SessionId>,
) -> Result<bool, Failure> {
    Ok(door.gate.sign_out_others(devices).await)
}

#[tauri::command]
pub async fn unshare_folder(
    door: State<'_, Door>,
    computer: ComputerId,
    folder: String,
) -> Result<(), Failure> {
    door.gate.unshare_folder(computer, folder).await
}

#[tauri::command]
pub async fn remove_computer(
    door: State<'_, Door>,
    computer: ComputerId,
    name: String,
) -> Result<bool, Failure> {
    Ok(door.gate.remove_computer(computer, name).await)
}

#[tauri::command]
pub async fn give_up(door: State<'_, Door>, todo: Todo) -> Result<(), Failure> {
    door.gate.give_up(&todo);
    Ok(())
}

#[tauri::command]
pub async fn erase_kept(door: State<'_, Door>) -> Result<bool, Failure> {
    Ok(door.gate.erase_kept().await)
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

#[tauri::command]
pub async fn refuse_computer(door: State<'_, Door>, request: uuid::Uuid) -> Result<(), Failure> {
    door.gate.refuse_computer(request).await
}

/// Starts Vera's one background item again, and with it everything it runs, this app too: for the door of one's own
/// computer that stays shut. Only a Mac has such an item.
#[tauri::command]
pub async fn restart_vera(app: tauri::AppHandle) -> Result<(), Failure> {
    #[cfg(target_os = "macos")]
    {
        let item = format!(
            "gui/{}/{}",
            rustix::process::getuid().as_raw(),
            app.config().identifier
        );
        let asked = tauri::async_runtime::spawn_blocking(move || {
            std::process::Command::new("/bin/launchctl")
                .args(["kickstart", "-k", &item])
                .status()
        })
        .await;
        if matches!(asked, Ok(Ok(status)) if status.success()) {
            return Ok(());
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
    Err(Failure::Failed)
}
