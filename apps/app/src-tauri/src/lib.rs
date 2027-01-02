//! The core of the app, the same on the desktop and on the phone. The page only draws what the core tells it.

mod agents;
mod door;
mod files;
#[cfg(desktop)]
mod here;
mod models;
mod way;
mod work;

use std::path::PathBuf;

use tauri::Manager;
use tauri::webview::PageLoadEvent;
use tauri_plugin_deep_link::DeepLinkExt;
use vera_protocol::About;

#[cfg(all(desktop, unix))]
mod services;

use door::Door;
use vera_device::Keychain;

/// The one folder of everything this build keeps on this computer, when it names one, as the install of everything on
/// one machine does. The system's folders otherwise.
fn home() -> Option<PathBuf> {
    option_env!("VERA_DATA_HOME").map(PathBuf::from)
}

/// In the supervisor's folder, what is wrong: written by `services`, read for Oggi.
#[cfg(desktop)]
const UPKEEP: &str = "upkeep.json";

#[tauri::command]
fn about() -> About {
    About::new(env!("CARGO_PKG_VERSION"))
}

fn show(app: &tauri::AppHandle) {
    #[cfg(desktop)]
    if let Some(window) = app.get_webview_window("main") {
        // Showing the window that is there is a kindness: nothing depends on it.
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
    #[cfg(mobile)]
    let _ = app;
}

/// The app's own links: the way back from the browser. The gate takes one only while it has asked.
fn arrived(app: &tauri::AppHandle, links: Vec<tauri::Url>) {
    show(app);
    let gate = app.state::<Door>().gate.clone();
    tauri::async_runtime::spawn(async move {
        for link in links {
            gate.link(link.as_str()).await;
        }
    });
}

/// `Vera services`, which keeps an install of everything on one machine running: the exit code.
#[cfg(all(desktop, unix))]
pub fn services(arguments: &[String]) -> i32 {
    services::run(arguments)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt::init();
    let builder = tauri::Builder::default();
    // First of all plugins: a second copy of the app has to leave before it touches the keychain or the copy.
    #[cfg(desktop)]
    // Where a link starts a second copy, it hands the link to this one.
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| show(app)));
    // Only the core calls it, to pick a folder: the page has none of its permissions.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .manage(here::Picked::default());
    builder
        .plugin(tauri_plugin_deep_link::init())
        // Only the core calls it, from `open_link`: the page has none of its permissions.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(|app| {
            let folder = match home() {
                Some(home) => home.join("app"),
                None => app.path().app_data_dir()?,
            };
            // What the system keeps for the app is under the app's own name: a build of another name has its own.
            let keychain = Keychain::new(&app.config().identifier);
            let door = Door::open(folder, keychain);
            // A model account that a browser has just connected: the app comes back in front of it.
            let mut connected = door.gate.model_connections();
            let front = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                while connected.changed().await.is_ok() {
                    show(&front);
                }
            });
            app.manage(door);
            app.manage(files::Saved::default());
            files::forget_handed(app.handle());
            let handle = app.handle().clone();
            app.deep_link()
                .on_open_url(move |event| arrived(&handle, event.urls()));
            // The link that started the app.
            if let Some(links) = app.deep_link().get_current()? {
                arrived(app.handle(), links);
            }
            // An installer writes the link in the system; a build run from where it is has to say it itself.
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            if let Err(error) = app.deep_link().register_all() {
                tracing::warn!(%error, "the app's link was not registered");
            }
            Ok(())
        })
        .on_page_load(|webview, load| {
            if load.event() == PageLoadEvent::Started
                && let Some(door) = webview.try_state::<Door>()
            {
                door.unwatch_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            about,
            door::watch_connection,
            door::watch_list,
            door::watch_conversation,
            door::unwatch,
            door::start,
            door::say,
            door::retry,
            door::dismiss,
            door::drafts,
            door::comments,
            door::set_comments,
            door::set_draft,
            door::limits,
            door::open_link,
            door::network_back,
            door::in_view,
            files::attach_file,
            files::detach_file,
            files::move_files,
            files::refill_files,
            files::file_content,
            files::save_file,
            files::show_file,
            files::open_file,
            #[cfg(desktop)]
            files::drag_file,
            agents::create_agent,
            agents::change_look,
            #[cfg(desktop)]
            here::computer_here,
            #[cfg(desktop)]
            here::connect_computer,
            #[cfg(desktop)]
            here::computer_local,
            #[cfg(desktop)]
            here::pick_folder,
            #[cfg(desktop)]
            here::share_folder,
            #[cfg(desktop)]
            here::upkeep,
            way::watch_access,
            way::owner,
            way::enter_as_owner,
            way::restart_vera,
            way::entrance,
            way::invitation,
            way::accept_invitation,
            way::forget_invitation,
            way::joined_said,
            way::ask_numbers,
            way::forget_numbers,
            way::type_numbers,
            way::name_newcomer,
            way::sign_in,
            way::sign_in_outside,
            way::come_back,
            way::save_finger,
            way::passkeys,
            way::remove_passkey,
            way::ask_codes,
            way::make_codes,
            way::admit_device,
            way::cancel_sign_in,
            way::sign_out,
            way::account,
            way::devices,
            way::permissions,
            way::set_permissions,
            way::rules,
            way::forget_rule,
            way::sign_out_device,
            way::sign_out_others,
            way::remove_computer,
            way::unshare_folder,
            way::watch_standing,
            way::give_up,
            way::erase_kept,
            way::look_computer,
            way::approve_computer,
            way::refuse_computer,
            models::model_providers,
            models::model_accounts,
            models::model_usage,
            models::name_model_account,
            models::remove_model_account,
            models::team_plans,
            models::set_team_plan,
            models::model_choices,
            models::set_model_choice,
            models::set_paid_goes_on,
            models::go_on_job,
            models::stop_paying,
            models::forget_model_choice,
            models::watch_model_sign_ins,
            models::resume_model_sign_ins,
            models::start_model_sign_in,
            models::tell_model_sign_in,
            models::cancel_model_sign_in,
            models::forget_model_sign_in,
            work::watch_team,
            work::watch_work,
            work::start_with,
            work::chat,
            work::seen,
            work::queue,
            work::send_now,
            work::take_back,
            work::stop,
            work::decide,
            work::answer,
            work::answer_offer,
            work::work_in,
            work::dismiss_question,
            work::stop_running,
            work::set_mode,
            work::set_folder,
            work::open_step,
            work::review,
            work::review_file,
            work::merge,
        ])
        .run(tauri::generate_context!())
        .expect("the app did not start");
}
