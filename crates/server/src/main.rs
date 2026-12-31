//! The server: access, live events, jobs and tools.

use anyhow::Context;
use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use clap::{Args, Parser, Subcommand};
use std::{net::SocketAddr, str::FromStr};
use tokio::{net::TcpListener, signal};
use vera_database::{Database, Passwords, PgConnectOptions};
use vera_protocol::About;

#[derive(Parser)]
#[command(name = "vera-server", version, about)]
struct Arguments {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Makes the roles and brings the tables up to date.
    Migrate {
        /// The address of the database, with a user that may create roles.
        #[arg(long, env = "VERA_ADMIN_DATABASE", hide_env_values = true)]
        admin: String,
        #[command(flatten)]
        roles: Roles,
    },
    Serve {
        /// Where the database is, without a user.
        #[arg(long, env = "VERA_DATABASE", hide_env_values = true)]
        database: String,
        #[command(flatten)]
        roles: Roles,
        #[arg(long, env = "VERA_LISTEN", default_value = "127.0.0.1:8740")]
        listen: SocketAddr,
    },
}

#[derive(Args)]
struct Roles {
    #[arg(long, env = "VERA_GATE_PASSWORD", hide_env_values = true)]
    gate_password: String,
    #[arg(long, env = "VERA_APP_PASSWORD", hide_env_values = true)]
    app_password: String,
}

impl From<Roles> for Passwords {
    fn from(roles: Roles) -> Self {
        Self {
            gate: roles.gate_password,
            app: roles.app_password,
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into()),
        )
        .init();
    match Arguments::parse().command {
        Command::Migrate { admin, roles } => {
            vera_database::migrate(&place(&admin)?, &roles.into()).await?;
            tracing::info!("the database is up to date");
        }
        Command::Serve {
            database,
            roles,
            listen,
        } => {
            let db = Database::connect(&place(&database)?, &roles.into())
                .await
                .context("the database does not answer")?;
            let listener = TcpListener::bind(listen).await?;
            tracing::info!("listening on {}", listener.local_addr()?);
            axum::serve(listener, routes(db))
                .with_graceful_shutdown(stopped())
                .await?;
        }
    }
    Ok(())
}

/// The address may hold a password, so the error does not repeat it.
fn place(address: &str) -> anyhow::Result<PgConnectOptions> {
    PgConnectOptions::from_str(address).context("not the address of a Postgres database")
}

fn routes(db: Database) -> Router {
    Router::new().route("/health", get(health)).with_state(db)
}

async fn health(State(db): State<Database>) -> Result<Json<About>, StatusCode> {
    db.ping().await.map_err(|error| {
        tracing::error!("the database does not answer: {error}");
        StatusCode::SERVICE_UNAVAILABLE
    })?;
    Ok(Json(About::new(env!("CARGO_PKG_VERSION"))))
}

/// The end of the program is asked with Ctrl+C by a person and with a signal by the system.
async fn stopped() {
    #[cfg(unix)]
    {
        use signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut end) => {
                tokio::select! {
                    _ = end.recv() => {}
                    _ = signal::ctrl_c() => {}
                }
                return;
            }
            Err(error) => tracing::warn!("cannot hear the system's stop: {error}"),
        }
    }
    let _ = signal::ctrl_c().await;
}
