#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(all(desktop, unix))]
    {
        let mut arguments = std::env::args().skip(1);
        if arguments.next().as_deref() == Some("services") {
            std::process::exit(vera_app::services(&arguments.collect::<Vec<_>>()));
        }
    }
    vera_app::run();
}
