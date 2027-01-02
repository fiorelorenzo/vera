//! The owner's socket: how the person of an install of everything on their own machine is let in with no account to
//! make. The app of that install asks here and is given a session; nothing else is asked of the person than their name,
//! the first time.
//!
//! What reaches it is the proof: it is a Unix socket in a folder that only its person opens. No web page and nothing on
//! a network can open one, the other users of the machine are kept out by the folder, and the wall of a job lets it
//! open only the sockets of the folders it writes in. The server opens it only when this machine alone reaches it, and
//! none of these requests is served anywhere else. Whatever already runs as the person, outside a wall, reaches it: it
//! reads the database's password too.

use super::{Fail, NAME_NEEDED};
use crate::{App, words::Language};
use anyhow::{Context, bail};
use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use std::fs::{self, DirBuilder, Permissions};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt};
use std::path::Path;
use tokio::net::UnixListener;
use vera_domain::person;
use vera_protocol::{DeviceKind, EnterAsOwner, NewSession, Owner};

/// Listens at `path`, in a folder that only the person of this process opens.
pub fn listen(path: &Path) -> anyhow::Result<UnixListener> {
    let folder = path
        .parent()
        .filter(|folder| !folder.as_os_str().is_empty())
        .context("VERA_OWNER_SOCKET is a file in a folder of its own")?;
    DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)
        .with_context(|| format!("{} cannot be made", folder.display()))?;
    // A folder that was there is not changed, and one that others open is not used.
    if fs::metadata(folder)?.permissions().mode() & 0o077 != 0 {
        bail!("{} is open to others: chmod 700 it", folder.display());
    }
    // What a server that ended left behind; the ports are taken by now, so no other serves it.
    match fs::symlink_metadata(path) {
        Ok(found) if found.file_type().is_socket() => fs::remove_file(path)?,
        Ok(_) => bail!("{} is there and is no socket", path.display()),
        Err(_) => {}
    }
    let listener = UnixListener::bind(path)
        .with_context(|| format!("{} cannot be listened on", path.display()))?;
    fs::set_permissions(path, Permissions::from_mode(0o600))?;
    Ok(listener)
}

pub fn routes() -> Router<App> {
    Router::new()
        .route("/owner", get(who))
        .route("/owner/session", post(enter))
}

async fn who(State(app): State<App>) -> Result<Json<Owner>, Fail> {
    let name = app.db.owner().await?.map(|(_, name)| name);
    Ok(Json(Owner { name }))
}

async fn enter(
    State(app): State<App>,
    Json(body): Json<EnterAsOwner>,
) -> Result<Json<NewSession>, Fail> {
    let device = person::name(&body.device).ok_or(NAME_NEEDED)?;
    let account = match app.db.owner().await? {
        Some((account, _)) => account,
        None => {
            let name = body.name.as_deref().and_then(person::name);
            let language = Language::from_code(&body.language).unwrap_or(Language::English);
            app.db
                .open_owner(name.ok_or(NAME_NEEDED)?, language.code())
                .await?
        }
    };
    let (_, token) = app
        .db
        .open_session(account, device, DeviceKind::Desktop)
        .await?;
    Ok(Json(NewSession { token, account }))
}
