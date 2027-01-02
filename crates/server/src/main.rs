//! The server: access, live events, jobs and tools.

mod accounts;
mod agents;
mod computers;
mod config;
mod limit;
mod live;
mod mail;
mod models;
mod words;

use anyhow::{Context, bail};
use axum::{Json, Router, extract::State, http::StatusCode, routing::get};
use clap::{Parser, Subcommand};
use std::{net::SocketAddr, path::PathBuf, str::FromStr, sync::Arc, time::Duration};
use tokio::{net::TcpListener, sync::mpsc, task::JoinSet, time};
use vera_database::{Database, Passwords, PgConnectOptions};
use vera_protocol::{About, AccountId, DeviceKind, Look};
use webauthn_rs::{Webauthn, WebauthnBuilder};

/// Where the database is and its passwords come from the environment only, never from arguments, which everybody on
/// the machine can read: VERA_DATABASE (without a user), VERA_GATE_PASSWORD, VERA_APP_PASSWORD, VERA_KEYS_PASSWORD, and for `migrate`
/// VERA_ADMIN_DATABASE (with a user that may create roles).
///
/// `serve` and `invite` take VERA_URL, the address people reach, and VERA_SMTP with VERA_MAIL_FROM for mails. When
/// that address is not this machine, `serve` needs the mails and VERA_BEHIND_PROXY, true behind a proxy that writes
/// X-Forwarded-For. With VERA_OWNER_SOCKET, of a server that only this machine reaches, whoever runs it is let in with
/// no account to make (`accounts::owner`), with the address of VERA_OWNER_EMAIL on their account when one is there. It takes for signing in with outside
/// accounts VERA_OIDC_ISSUER, VERA_OIDC_CLIENT_ID, VERA_OIDC_CLIENT_SECRET and VERA_OIDC_NAME. For model accounts,
/// VERA_ACCOUNTS_URL with VERA_ACCOUNTS_SECRET and VERA_MASTER_KEYS, and VERA_PROVIDERS_OFF to switch providers off.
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
        /// Where to listen; given more than once, at each address.
        #[arg(
            long,
            env = "VERA_LISTEN",
            value_delimiter = ',',
            default_value = "127.0.0.1:8740"
        )]
        listen: Vec<SocketAddr>,
    },
    /// Sends the invitation to open an account of one's own. The way in for the first person.
    Invite {
        #[arg(long)]
        email: String,
        /// Of the mail and of the page it opens, `it` or `en`.
        #[arg(long, default_value = "en")]
        language: String,
        /// Prints the link of the invitation instead of mailing it. For a server on this machine only, whose person
        /// sets it up and has no mail server.
        #[arg(long)]
        link: bool,
    },
    /// Takes back an invitation to open an account of one's own.
    Uninvite {
        #[arg(long)]
        email: String,
    },
    /// For development: opens an account with a session and prints its token, so that a developer needs no passkey and
    /// no mail server. Refused unless VERA_URL names this machine itself.
    DevSession {
        #[arg(long)]
        name: String,
        #[arg(long)]
        email: String,
    },
    /// For development, until the app makes agents: an agent of the person's own. Prints its id. As `dev-session`.
    DevAgent {
        #[arg(long)]
        email: String,
        #[arg(long)]
        name: String,
        /// As `Face` draws it: {"colour":"blue","character":"owl"}. Without it, one from the agent's id.
        #[arg(long)]
        look: Option<String>,
    },
    /// For development, without a signed-in device to type a code: lets in a computer of the person and prints its
    /// token. As `dev-session`.
    DevComputer {
        #[arg(long)]
        email: String,
        #[arg(long)]
        name: String,
    },
    /// Takes away a computer of the person, by its name, at once.
    RemoveComputer {
        #[arg(long)]
        email: String,
        #[arg(long)]
        name: String,
    },
}

/// What every request is served with.
#[derive(Clone)]
struct App {
    db: Database,
    hub: live::Hub,
    shared: Arc<live::Shared>,
    public: Arc<config::Public>,
    webauthn: Arc<Webauthn>,
    /// Nothing when the environment names no SMTP server: then nobody can be invited.
    mail: Option<Arc<mail::Mail>>,
    outside: Option<Arc<accounts::Outside>>,
    limits: Arc<limit::Limits>,
    /// Nothing when the environment names no account service: then no model account is connected here.
    models: Option<Arc<models::Models>>,
    /// The runner the computers are told to have.
    update: Option<Arc<vera_protocol::Update>>,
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
        Command::Invite {
            email,
            language,
            link: false,
        } => invite(&email, &language).await?,
        Command::Invite {
            email,
            language,
            link: true,
        } => {
            local("invite --link")?;
            let language = words::Language::from_code(&language)
                .context("the language is it or en")?
                .code();
            let email = mail::address(&email).context("not a mail address")?;
            let (_, token) = database().await?.invite_account(email).await?;
            let link = config::Public::from_env()?.invitation(&token);
            // Without it the page would take the browser's language, which may not be the person's.
            println!("{link}?lang={language}");
        }
        Command::Uninvite { email } => {
            if !database()
                .await?
                .take_back_account_invite(email.trim())
                .await?
            {
                bail!("no invitation was waiting for that address");
            }
        }
        Command::DevSession { name, email } => {
            local("dev-session")?;
            let db = database().await?;
            let (account, _) = db.open_account(&name, &email).await?;
            let (_, token) = db
                .open_session(account, "dev-session", DeviceKind::Desktop)
                .await?;
            println!("{token}");
        }
        Command::DevAgent { email, name, look } => {
            local("dev-agent")?;
            let look = look
                .map(|look| serde_json::from_str::<Look>(&look))
                .transpose()
                .context("the look is like {\"colour\":\"blue\",\"character\":\"owl\"}")?;
            let db = database().await?;
            let account = account(&db, &email).await?;
            println!(
                "{}",
                db.add_agent(account, &name, look.as_ref(), None).await?.0
            );
        }
        Command::DevComputer { email, name } => {
            local("dev-computer")?;
            let db = database().await?;
            let account = account(&db, &email).await?;
            println!("{}", db.add_computer(account, &name).await?.1);
        }
        Command::RemoveComputer { email, name } => {
            let db = database().await?;
            let account = account(&db, &email).await?;
            let named: Vec<_> = db
                .computers(account)
                .await?
                .into_iter()
                .filter(|computer| computer.name == name)
                .collect();
            if named.is_empty() {
                bail!("the person has no computer with that name");
            }
            for computer in named {
                db.remove_computer(account, computer.id).await?;
            }
        }
    }
    Ok(())
}

/// A command that stands in for what people do in the app runs on the server's own machine only.
fn local(command: &str) -> anyhow::Result<()> {
    if !config::Public::from_env()?.is_local() {
        bail!("{command} is for a server on this machine only: VERA_URL says otherwise");
    }
    Ok(())
}

async fn account(db: &Database, email: &str) -> anyhow::Result<AccountId> {
    db.account_of(email.trim())
        .await?
        .context("no account has that address")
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

async fn invite(email: &str, language: &str) -> anyhow::Result<()> {
    let public = config::Public::from_env()?;
    let language = words::Language::from_code(language).context("the language is it or en")?;
    let email = mail::address(email).context("not a mail address")?;
    let mail = mail::Mail::from_env()?.context("set VERA_SMTP: the invitation is a mail")?;
    let db = database().await?;
    let (_, token) = db.invite_account(email).await?;
    let link = public.invitation(&token);
    if let Err(error) = mail.invite(email, language, None, &link).await {
        db.take_back_account_invite(email).await?;
        return Err(error.context("the invitation was not sent"));
    }
    Ok(())
}

/// Passkeys belong to the host of the server: an address made of numbers cannot have them.
fn passkeys(public: &config::Public) -> anyhow::Result<Webauthn> {
    let host = public
        .url
        .domain()
        .context("passkeys need a host name in VERA_URL, such as localhost")?;
    Ok(WebauthnBuilder::new(host, &public.url)?
        .rp_name("Vera")
        .build()?)
}

/// Serves until asked to stop. Then it takes nothing new and waits a little for the requests under way: asked again,
/// or after that wait, it ends anyway. Live connections are cut, and their devices connect to another process.
async fn serve(listen: Vec<SocketAddr>) -> anyhow::Result<()> {
    let public = config::Public::from_env()?;
    let webauthn = passkeys(&public)?;
    let mail = mail::Mail::from_env()?;
    // Without mail nobody is invited, and nobody learns that a way into their account changed.
    if mail.is_none() && !public.is_local() {
        bail!("set VERA_SMTP and VERA_MAIL_FROM: a server that others reach sends mails");
    }
    let outside = accounts::Outside::from_env(&public)?;
    #[cfg_attr(not(unix), allow(unused_variables))]
    let owner = owner_socket(&public, &listen)?;
    let update = config::runner_update()?;
    let db = database().await?;
    let models = models::Models::from_env(db.clone()).await?;
    let hub = live::Hub::start(db.clone())
        .await
        .context("the database's changes cannot be heard")?;
    tokio::spawn(live::watch_computers(db.clone()));
    let mut stops = stops()?;
    // All or none: a server that answers at one address of a name and not at another is not up.
    let mut listeners = Vec::new();
    for address in listen {
        let listener = TcpListener::bind(address)
            .await
            .with_context(|| format!("{address} cannot be listened on"))?;
        tracing::info!("listening on {}", listener.local_addr()?);
        listeners.push(listener);
    }
    // After the ports, which another server of the same install would hold. What keeps the door shut stops nothing
    // else: whoever is signed in goes on.
    #[cfg(unix)]
    let owner = owner.and_then(|path| match accounts::owner::listen(&path) {
        Ok(listener) => Some(listener),
        Err(error) => {
            tracing::error!("the owner's socket is not open: {error:#}");
            None
        }
    });
    let (stop, stopping) = tokio::sync::watch::channel(false);
    let app = App {
        db,
        hub,
        shared: Arc::default(),
        public: Arc::new(public),
        webauthn: Arc::new(webauthn),
        mail: mail.map(Arc::new),
        outside: outside.map(Arc::new),
        limits: Arc::default(),
        models: models.clone(),
        update: update.map(Arc::new),
    };
    tokio::spawn(accounts::send_links(app.clone()));
    let mut serving = JoinSet::new();
    #[cfg(unix)]
    if let Some(listener) = owner {
        let mut stopping = stopping.clone();
        let address = std::env::var("VERA_OWNER_EMAIL")
            .ok()
            .and_then(|given| mail::address(&given).map(Into::into));
        let routes = accounts::owner::routes(address).with_state(app.clone());
        let server = axum::serve(listener, routes).with_graceful_shutdown(async move {
            let _ = stopping.wait_for(|stop| *stop).await;
        });
        serving.spawn(server.into_future());
    }
    let routes = routes(app).into_make_service_with_connect_info::<SocketAddr>();
    for listener in listeners {
        let mut stopping = stopping.clone();
        let server = axum::serve(listener, routes.clone()).with_graceful_shutdown(async move {
            let _ = stopping.wait_for(|stop| *stop).await;
        });
        serving.spawn(server.into_future());
    }
    let server = async {
        while let Some(ended) = serving.join_next().await {
            ended??;
        }
        anyhow::Ok(())
    };
    let mut server = std::pin::pin!(server);
    tokio::select! {
        ended = &mut server => return ended,
        _ = stops.recv() => {}
    }
    let _ = stop.send(true);
    tokio::select! {
        ended = server => ended?,
        _ = stops.recv() => {}
        () = time::sleep(LAST_REQUESTS) => {}
    }
    if let Some(models) = models {
        models.settle().await;
    }
    Ok(())
}

/// Where the owner's socket is to be, when one is asked for. Only a server that nothing but this machine reaches has
/// one: whoever is let in there shows nothing of who they are.
fn owner_socket(public: &config::Public, listen: &[SocketAddr]) -> anyhow::Result<Option<PathBuf>> {
    let Some(path) = std::env::var_os("VERA_OWNER_SOCKET").filter(|path| !path.is_empty()) else {
        return Ok(None);
    };
    if !cfg!(unix) {
        bail!("VERA_OWNER_SOCKET is for macOS and Linux");
    }
    let here = public.is_local()
        && !public.behind_proxy
        && listen.iter().all(|address| address.ip().is_loopback());
    if !here {
        bail!(
            "VERA_OWNER_SOCKET is for a server that only this machine reaches: VERA_URL, VERA_LISTEN or \
             VERA_BEHIND_PROXY say others do"
        );
    }
    Ok(Some(path.into()))
}

fn routes(app: App) -> Router {
    let mut routes = Router::new()
        .route("/health", get(health))
        .route("/live", get(live::connect))
        .route("/runner", get(live::computer))
        .route(
            "/api/computer",
            get(computers::there)
                .put(computers::describe)
                .delete(computers::leave),
        )
        .merge(agents::routes())
        .merge(accounts::routes(app.clone()));
    if app.models.is_some() {
        routes = routes.merge(models::routes(app.clone()));
    }
    routes.with_state(app)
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
