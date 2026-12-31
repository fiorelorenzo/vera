//! The core of the app, the same on the desktop and on the phone. The page only draws what the core tells it.

mod door;
mod keychain;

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
    tauri::Builder::default()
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
            door::network_back,
        ])
        .run(tauri::generate_context!())
        .expect("the app did not start");
}
