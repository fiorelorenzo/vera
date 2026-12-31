//! The server: access, live events, jobs and tools.

mod live;

use anyhow::Context;
use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use clap::{Parser, Subcommand};
use std::{net::SocketAddr, str::FromStr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::mpsc, time};
use vera_database::{Database, Passwords, PgConnectOptions};
use vera_protocol::About;

/// Where the database is and its passwords come from the environment only, never from arguments, which everybody on
/// the machine can read: VERA_DATABASE (without a user), VERA_GATE_PASSWORD, VERA_APP_PASSWORD, VERA_KEYS_PASSWORD, and for `migrate`
/// VERA_ADMIN_DATABASE (with a user that may create roles).
#[derive(Parser)]
#[command(name = "vera-server", version, about)]
struct Arguments {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Makes the roles and brings the tables up to date.
    Migrate,
    Serve {
        #[arg(long, env = "VERA_LISTEN", default_value = "127.0.0.1:8740")]
        listen: SocketAddr,
    },
    /// For development, until there is sign-in: whoever administers this server opens an account with a session and
    /// gets its token. It is a command on the server's machine, with the database's passwords, and no route does it.
    DevSession {
        #[arg(long)]
        name: String,
        #[arg(long)]
        email: String,
    },
}

/// What every request is served with.
#[derive(Clone)]
struct App {
    db: Database,
    hub: live::Hub,
    shared: Arc<live::Shared>,
}

/// How long requests under way may take once the server is asked to stop.
const LAST_REQUESTS: Duration = Duration::from_secs(10);

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        // What a command answers goes to the output alone.
        .with_writer(std::io::stderr)
        .init();
    match Arguments::parse().command {
        Command::Migrate => {
            vera_database::migrate(&place("VERA_ADMIN_DATABASE")?, &passwords()?).await?;
            tracing::info!("the database is up to date");
        }
        Command::Serve { listen } => serve(listen).await?,
        Command::DevSession { name, email } => {
            let db = database().await?;
            let (account, _) = db.open_account(&name, &email).await?;
            let (_, token) = db.open_session(account).await?;
            println!("{token}");
        }
    }
    Ok(())
}

fn variable(name: &str) -> anyhow::Result<String> {
    std::env::var(name).with_context(|| format!("set {name}"))
}

/// The address may hold a password, so the error does not repeat it.
fn place(name: &str) -> anyhow::Result<PgConnectOptions> {
    PgConnectOptions::from_str(&variable(name)?)
        .with_context(|| format!("{name} is not the address of a Postgres database"))
}

fn passwords() -> anyhow::Result<Passwords> {
    Ok(Passwords {
        gate: variable("VERA_GATE_PASSWORD")?,
        app: variable("VERA_APP_PASSWORD")?,
        keys: variable("VERA_KEYS_PASSWORD")?,
    })
}

async fn database() -> anyhow::Result<Database> {
    Database::connect(&place("VERA_DATABASE")?, &passwords()?)
        .await
        .context("the database does not answer")
}

/// Serves until asked to stop. Then it takes nothing new and waits a little for the requests under way: asked again,
/// or after that wait, it ends anyway. Live connections are cut, and their devices connect to another process.
async fn serve(listen: SocketAddr) -> anyhow::Result<()> {
    let db = database().await?;
    let hub = live::Hub::start(db.clone())
        .await
        .context("the database's changes cannot be heard")?;
    let mut stops = stops()?;
    let listener = TcpListener::bind(listen).await?;
    tracing::info!("listening on {}", listener.local_addr()?);
    let (stop, stopping) = tokio::sync::oneshot::channel::<()>();
    let app = App {
        db,
        hub,
        shared: Arc::default(),
    };
    let server = axum::serve(listener, routes(app))
        .with_graceful_shutdown(async move {
            let _ = stopping.await;
        })
        .into_future();
    let mut server = std::pin::pin!(server);
    tokio::select! {
        ended = &mut server => return Ok(ended?),
        _ = stops.recv() => {}
    }
    let _ = stop.send(());
    tokio::select! {
        ended = server => ended?,
        _ = stops.recv() => {}
        () = time::sleep(LAST_REQUESTS) => {}
    }
    Ok(())
}

fn routes(app: App) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/live", get(live::connect))
        .with_state(app)
}

async fn health(State(app): State<App>) -> Result<Json<About>, StatusCode> {
    app.db.ping().await.map_err(|error| {
        tracing::error!("the database does not answer: {error}");
        StatusCode::SERVICE_UNAVAILABLE
    })?;
    Ok(Json(About::new(env!("CARGO_PKG_VERSION"))))
}

/// One message each time the program is asked to end: with Ctrl+C by a person, with a signal by the system.
fn stops() -> std::io::Result<mpsc::Receiver<()>> {
    let (asked, stops) = mpsc::channel(2);
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut end = signal(SignalKind::terminate())?;
        let mut interrupt = signal(SignalKind::interrupt())?;
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = end.recv() => {}
                    _ = interrupt.recv() => {}
                }
                if asked.send(()).await.is_err() {
                    break;
                }
            }
        });
    }
    #[cfg(not(unix))]
    tokio::spawn(async move {
        while tokio::signal::ctrl_c().await.is_ok() && asked.send(()).await.is_ok() {}
    });
    Ok(stops)
}
