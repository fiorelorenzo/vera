//! The part the desktop and the phone share: it keeps the copy of the conversations and gives the page what it shows.
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{Manager, State, ipc::Channel};

struct Started(Instant);
struct Copy(Mutex<Connection>);

#[derive(Serialize)]
struct Message {
    n: i64,
    who: String,
    text: String,
}

#[tauri::command]
fn conversation(copy: State<'_, Copy>, last: i64) -> Result<Vec<Message>, String> {
    let db = copy.0.lock().unwrap();
    let mut query = db
        .prepare_cached(
            "select n, who, text from (select * from message order by n desc limit ?1) order by n",
        )
        .map_err(|e| e.to_string())?;
    query
        .query_map([last], |r| {
            Ok(Message {
                n: r.get(0)?,
                who: r.get(1)?,
                text: r.get(2)?,
            })
        })
        .and_then(Iterator::collect)
        .map_err(|e| e.to_string())
}

/// From the start of the program to the first picture with the conversation in it.
#[tauri::command]
fn painted(started: State<'_, Started>) -> u128 {
    started.0.elapsed().as_millis()
}

/// The measures start by themselves, unless the app is opened to be used by hand.
#[tauri::command]
fn measuring() -> bool {
    std::env::var_os("ONE_APP_STILL").is_none()
}

#[tauri::command]
async fn answer(channel: Channel<&'static str>) {
    std::thread::spawn(move || {
        for _ in 0..300 {
            if channel.send("a few words ").is_err() {
                return;
            }
            std::thread::sleep(Duration::from_millis(16));
        }
    });
}

#[tauri::command]
fn report(app: tauri::AppHandle, report: serde_json::Value) -> Result<(), String> {
    println!("ONE_APP {report}");
    let folder = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::write(folder.join("report.json"), report.to_string()).map_err(|e| e.to_string())
}

fn prepare(db: &mut Connection) -> rusqlite::Result<()> {
    db.execute_batch("pragma journal_mode = wal; create table if not exists message (n integer primary key, who text not null, text text not null);")?;
    let there: i64 = db.query_row("select count(*) from message", [], |r| r.get(0))?;
    if there == 0 {
        let all = db.transaction()?;
        for n in 0..10_000 {
            let who = if n % 2 == 0 { "person" } else { "agent" };
            let text = format!(
                "Message {n}. {}",
                "The spring catalogue has forty-eight pages and goes to print on Friday. "
                    .repeat(1 + (n as usize * 7) % 5)
            );
            all.execute("insert into message values (?1, ?2, ?3)", (n, who, text))?;
        }
        all.commit()?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let started = Instant::now();
    // Without a working graphics card WebKitGTK draws 6 to 14 pictures a second. This way of handing them over gives 52 to 57.
    #[cfg(target_os = "linux")]
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        // SAFETY: the program has only this thread, and nothing has read its environment yet.
        unsafe { std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1") };
    }
    tauri::Builder::default()
        .manage(Started(started))
        .setup(|app| {
            let folder = app.path().app_data_dir()?;
            std::fs::create_dir_all(&folder)?;
            let mut db = Connection::open(folder.join("copy.db"))?;
            prepare(&mut db)?;
            app.manage(Copy(Mutex::new(db)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            conversation,
            painted,
            measuring,
            answer,
            report
        ])
        .run(tauri::generate_context!())
        .expect("the app did not start");
}
