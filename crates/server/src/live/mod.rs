//! The live connections: `GET /live` for devices and `GET /runner` for computers, WebSockets that carry one message
//! of the protocol in each text.
//!
//! Any number of server processes may run. What changes reaches all of them through the database, and each tells its
//! own devices, reading for each what its person may see.

mod device;
mod hub;
mod news;
mod runner;
mod shared;

pub use hub::Hub;
pub use runner::{connect as computer, watch_computers};
pub use shared::Shared;

use crate::App;
use axum::{
    extract::{State, WebSocketUpgrade},
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use vera_domain::access;
use vera_protocol::LONGEST_MESSAGE;

/// The longest thing a device may send: the longest text with every byte written as six in JSON, and what is around it.
const LARGEST: usize = 6 * LONGEST_MESSAGE + 4096;

pub async fn connect(
    State(app): State<App>,
    headers: HeaderMap,
    upgrade: WebSocketUpgrade,
) -> Result<Response, StatusCode> {
    // Listen first and look after: no change, the end of this session included, can fall between the two.
    let notes = app.hub.subscribe().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok()?.strip_prefix("Bearer "))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let session = app.db.session(token).await.map_err(|error| {
        tracing::error!("a session could not be checked: {error}");
        StatusCode::SERVICE_UNAVAILABLE
    })?;
    let session = session.ok_or(StatusCode::UNAUTHORIZED)?;
    // A computer with no browser is let in to run agents, and reads none of its person's conversations here.
    if !access::acts_for_the_person(session.kind) {
        return Err(StatusCode::FORBIDDEN);
    }
    let seat = app
        .shared
        .seat(session, device::TOO_MANY)
        .ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    Ok(upgrade
        .max_message_size(LARGEST)
        .max_frame_size(LARGEST)
        // Most of what a device sends is small, and every connection holds one.
        .read_buffer_size(16 * 1024)
        .on_upgrade(move |socket| device::serve(socket, app.db, session, notes, app.shared, seat)))
}
