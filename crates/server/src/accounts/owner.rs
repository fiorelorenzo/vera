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
    Extension, Json, Router,
    extract::State,
    routing::{get, post},
};
use std::fs::{self, DirBuilder, Permissions};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, PermissionsExt};
use std::path::Path;
use std::sync::Arc;
use tokio::net::UnixListener;
use vera_domain::person;
use vera_protocol::{DeviceKind, EnterAsOwner, NewSession, Owner};

/// Listens at `path`, in a folder that only the person of this process opens. What cannot be made so keeps the door
/// shut, and nothing else of the server.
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
    let found = fs::symlink_metadata(folder)?;
    if !found.is_dir() {
        bail!("{} is no folder", folder.display());
    }
    // One that others open is no proof. Made so again, as a copied data folder may need, only when it is evidently
    // this socket's own: a path given by mistake, as one in a home folder, changes nothing there.
    if found.permissions().mode() & 0o077 != 0 {
        if !only(folder, path)? {
            bail!("{} is open to others: chmod 700 it", folder.display());
        }
        fs::set_permissions(folder, Permissions::from_mode(0o700))
            .with_context(|| format!("{} is open to others", folder.display()))?;
    }
    // What a server that ended left behind, or a link put in its place; the ports are taken by now, so no other
    // serves it.
    match fs::symlink_metadata(path) {
        Ok(found) if found.file_type().is_socket() || found.is_symlink() => fs::remove_file(path)?,
        Ok(_) => bail!("{} is there and is no socket", path.display()),
        Err(_) => {}
    }
    let listener = UnixListener::bind(path)
        .with_context(|| format!("{} cannot be listened on", path.display()))?;
    fs::set_permissions(path, Permissions::from_mode(0o600))?;
    Ok(listener)
}

/// Whether `folder` holds nothing but what is at `path`, and what the system's own file browser leaves.
fn only(folder: &Path, path: &Path) -> std::io::Result<bool> {
    for entry in fs::read_dir(folder)? {
        let name = entry?.file_name();
        if Some(name.as_os_str()) != path.file_name() && name != ".DS_Store" {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The address the server was told is the person's, as an installer is; empty when it was told none.
#[derive(Clone)]
struct Address(Arc<str>);

pub fn routes(address: Option<String>) -> Router<App> {
    Router::new()
        .route("/owner", get(who))
        .route("/owner/session", post(enter))
        .layer(Extension(Address(address.unwrap_or_default().into())))
}

async fn who(State(app): State<App>) -> Result<Json<Owner>, Fail> {
    let name = app.db.owner().await?.map(|(_, name)| name);
    Ok(Json(Owner { name }))
}

async fn enter(
    State(app): State<App>,
    Extension(Address(address)): Extension<Address>,
    Json(body): Json<EnterAsOwner>,
) -> Result<Json<NewSession>, Fail> {
    let device = person::name(&body.device).ok_or(NAME_NEEDED)?;
    let account = match app.db.owner().await? {
        Some((account, _)) => account,
        None => {
            // A program lets itself into what its person made: it never makes the account.
            let name = body.name.as_deref().and_then(person::name);
            let name = name.filter(|_| body.kind != DeviceKind::Program);
            let language = Language::from_code(&body.language).unwrap_or(Language::English);
            app.db
                .open_owner(name.ok_or(NAME_NEEDED)?, language.code(), &address)
                .await?
        }
    };
    let (_, token) = app.db.open_session(account, device, body.kind).await?;
    Ok(Json(NewSession { token, account }))
}
