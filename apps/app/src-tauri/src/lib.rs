//! The core of the app, the same on the desktop and on the phone. The page only draws what the core tells it.

mod door;
mod keychain;
mod work;

use tauri::Manager;
use tauri::webview::PageLoadEvent;
use vera_protocol::About;

use door::Door;

#[tauri::command]
fn about() -> About {
    About::new(env!("CARGO_PKG_VERSION"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt::init();
    let builder = tauri::Builder::default();
    // First of all plugins: a second copy of the app has to leave before it touches the keychain or the copy.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        if let Some(window) = app.get_webview_window("main") {
            // Showing the window that is there is a kindness: nothing depends on it.
            let _ = window.unminimize();
            let _ = window.set_focus();
        }
    }));
    builder
        // Only the core calls it, from `open_link`: the page has none of its permissions.
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .setup(|app| {
            let door = Door::open(app.path().app_data_dir()?);
            app.manage(door);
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
            door::dismiss,
            door::drafts,
            door::set_draft,
            door::limits,
            door::open_link,
            door::network_back,
            door::in_view,
            work::watch_team,
            work::watch_work,
            work::start_with,
            work::queue,
            work::send_now,
            work::take_back,
            work::stop,
            work::decide,
            work::answer,
            work::dismiss_question,
            work::stop_running,
            work::open_step,
        ])
        .run(tauri::generate_context!())
        .expect("the app did not start");
}
