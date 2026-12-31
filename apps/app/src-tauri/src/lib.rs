//! The core of the app, the same on the desktop and on the phone. The page only draws what the core tells it.

use vera_protocol::About;

#[tauri::command]
fn about() -> About {
    About::new(env!("CARGO_PKG_VERSION"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![about])
        .run(tauri::generate_context!())
        .expect("the app did not start");
}
