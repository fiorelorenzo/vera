//! Getting in from inside the app, with six numbers by mail or an outside account, and an invitation taken by the same
//! act. Nothing here tells a stranger whether an address has an account: the numbers are sent to any address, and what
//! there is behind one is said only to whoever typed them.

use super::{
    Client, Fail, GONE, Happened, LATER, MAIL_FAILED, NAME_NEEDED, NO_MAIL, NOT_AN_ADDRESS,
    NOT_INVITED, NUMBERS_OVER, OTHER_ADDRESS, OUTSIDE_UNVERIFIED, Trusted, UNKNOWN, WRONG_NUMBERS,
    entering, is_challenge, is_token, may, outside::Vouched, tell,
};
use crate::{
    App,
    limit::{self, Doing},
    mail,
    words::Language,
};
use axum::{
    Json,
    extract::{Path, State},
    http::StatusCode,
};
use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use sha2::{Digest, Sha256};
use vera_database::{Error, Origin, Outside, Typed};
use vera_domain::person;
use vera_protocol::{
    AccountId, AskNumbers, Enter, Entered, Invitation, Joined, Proof, Refusal, WaysIn,
};

pub async fn ways_in(State(app): State<App>, client: Client) -> Result<Json<WaysIn>, Fail> {
    entering(&app, &client)?;
    Ok(Json(WaysIn {
        mail: app.mail.is_some(),
        outside: app.outside.as_ref().map(|outside| outside.name.clone()),
    }))
}

/// Who alone may type the numbers of a sign-in: the app that holds the secret of this challenge.
fn asked_by(challenge: &str) -> String {
    format!("enter {challenge}")
}

/// Six numbers to `email`, typed only in the app that asked. The same for any address, with an account or not, and the
/// same mail: what differs is said only to whoever reads it and types them.
pub async fn ask_numbers(
    State(app): State<App>,
    client: Client,
    Json(body): Json<AskNumbers>,
) -> Result<StatusCode, Fail> {
    may(&app, Doing::AskingNumbers(client.network))?;
    let email = mail::address(&body.email).ok_or(NOT_AN_ADDRESS)?;
    if !is_challenge(&body.challenge) {
        return Err(GONE);
    }
    let mail = app.mail.as_ref().ok_or(NO_MAIL)?;
    let language = Language::from_code(&body.language).unwrap_or(Language::English);
    // To the address as it is kept: what proves a mailbox is what was mailed to it.
    let kept = app.db.mailbox_of(email).await?;
    let email = kept.as_deref().unwrap_or(email);
    let numbers = app
        .db
        .new_numbers(&asked_by(&body.challenge), email, None)
        .await?
        .ok_or(LATER)?;
    if let Err(error) = mail.numbers(email, language, &numbers.code).await {
        tracing::warn!("the numbers of a sign-in were not sent: {error:#}");
        app.db.not_sent(numbers).await?;
        return Err(MAIL_FAILED);
    }
    Ok(StatusCode::ACCEPTED)
}

/// What proved who the person is, and what it says of them.
struct Proved {
    email: Option<String>,
    outside: Option<(String, String)>,
    name: Option<String>,
    invite: Option<String>,
}

/// Lets in whoever proved their mailbox: a known person on a device that is held until a yes from one of before, a new
/// one only with an invitation, which is taken here.
pub async fn enter(
    State(app): State<App>,
    client: Client,
    Json(body): Json<Enter>,
) -> Result<Json<Entered>, Fail> {
    entering(&app, &client)?;
    let device = person::name(&body.device).ok_or(NAME_NEEDED)?;
    let challenge = BASE64_URL_SAFE_NO_PAD.encode(Sha256::digest(body.verifier.as_bytes()));
    // Left there until what they are for is done: the name of a new person is asked after them.
    let (proved, spent) = match &body.proof {
        Proof::Numbers(typed) => {
            let asked = asked_by(&challenge);
            let email = match app.db.type_numbers(&asked, typed).await? {
                Typed::Right(email) => email,
                Typed::Wrong => return Err(WRONG_NUMBERS),
                Typed::Over => return Err(NUMBERS_OVER),
            };
            let proved = Proved {
                email: Some(email),
                outside: None,
                name: None,
                invite: None,
            };
            (proved, Spent::Numbers(asked))
        }
        Proof::Outside(code) => {
            let kept = app.db.look("vouched", code).await?.ok_or(GONE)?;
            let vouched: Vouched = serde_json::from_str(&kept).map_err(Fail::fault)?;
            // Only the app that opened the browser: a code caught on the way opens nothing without its secret.
            if vouched.challenge != challenge {
                return Err(GONE);
            }
            let issuer = app
                .outside
                .as_ref()
                .map(|outside| outside.issuer().to_string())
                .ok_or(GONE)?;
            let proved = Proved {
                email: vouched.email,
                outside: Some((issuer, vouched.subject)),
                name: vouched.name,
                invite: vouched.invite,
            };
            (proved, Spent::Outside(code.clone()))
        }
    };
    let invite = body
        .invite
        .or(proved.invite)
        .filter(|token| is_token(token));
    let way = proved
        .outside
        .as_ref()
        .map(|(issuer, subject)| Outside { issuer, subject });
    let known = match way {
        Some(way) => app.db.outside_account(way.issuer, way.subject).await?,
        None => None,
    };
    let account = match (known, &proved.email) {
        (Some(account), _) => Some(account),
        // An address only the provider checked names an account: never one somebody typed there.
        (None, Some(email)) => app.db.account_of(email).await?,
        (None, None) => return Err(OUTSIDE_UNVERIFIED),
    };
    // A proof is spent before anything is made on its strength: of two requests with it, one gets in.
    let (account, mut team, new) = match account {
        Some(account) => {
            spent.spend(&app).await?;
            (account, None, false)
        }
        None => {
            let email = proved.email.ok_or(OUTSIDE_UNVERIFIED)?;
            if !app.db.invited(&email).await? {
                spent.spend(&app).await?;
                return Err(NOT_INVITED);
            }
            let name = [body.name, proved.name]
                .into_iter()
                .flatten()
                .find_map(|name| person::name(&name).map(str::to_owned));
            let Some(name) = name else {
                return Ok(Json(Entered::Name));
            };
            spent.spend(&app).await?;
            let account = AccountId::new();
            let language = Language::from_code(&body.language).unwrap_or(Language::English);
            let teams = app
                .db
                .accept_new(account, &name, &email, language.code(), way)
                .await
                .map_err(|error| match error {
                    // Taken back, or whoever made it may not any more.
                    Error::No(Refusal::Unknown) => NOT_INVITED,
                    error => error.into(),
                })?;
            (account, teams.into_iter().next(), true)
        }
    };
    let entered = app
        .db
        // Of a known account, a new device waits: whoever reads the mailbox gets in too.
        .enter(
            account,
            device,
            body.kind,
            body.known.as_deref(),
            !new,
            &Origin {
                system: body.system,
                network: limit::telling_network(client.address).map(|network| network.to_string()),
            },
        )
        .await?;
    // A new person took every invitation of theirs with the account. Of one that is there, only a device that is not
    // held takes one: whoever reads the mailbox would join a team its person never said yes to.
    let mut waits = false;
    if let Some(invite) = invite.filter(|_| !new) {
        if entered.held_until.is_some() {
            app.db.keep_invite(&invite, entered.session).await?;
            waits = true;
        } else {
            match app.db.accept(&invite, account).await {
                Ok(joined) => team = joined,
                // Nothing to take is not a fault; one for another address is said when it is offered.
                Err(Error::No(Refusal::Unknown)) => {}
                Err(Error::No(_)) => waits = true,
                Err(error) => return Err(error.into()),
            }
        }
    }
    if entered.held_until.is_some() {
        tell(&app, account, Happened::NewDevice(device.into()));
    } else if !new {
        tell(&app, account, Happened::DeviceSignedIn(device.into()));
    }
    Ok(Json(Entered::In {
        token: entered.token,
        account,
        team,
        waits,
    }))
}

/// What a proof is spent from, once it did what it was for.
enum Spent {
    Numbers(String),
    Outside(String),
}

impl Spent {
    async fn spend(self, app: &App) -> Result<(), Fail> {
        match self {
            Self::Numbers(asked) => {
                if !app.db.spend_numbers(&asked).await? {
                    return Err(NUMBERS_OVER);
                }
            }
            // Of two at once, one gets it.
            Self::Outside(code) => {
                app.db.take("vouched", &code).await?.ok_or(GONE)?;
            }
        }
        Ok(())
    }
}

/// What whoever holds the link of an invitation is shown: the link went to its mailbox alone.
pub async fn invitation(
    State(app): State<App>,
    client: Client,
    Path(token): Path<String>,
) -> Result<Json<Invitation>, Fail> {
    entering(&app, &client)?;
    if !is_token(&token) {
        return Err(GONE);
    }
    let found = app.db.invitation(&token).await?.ok_or(GONE)?;
    let (team, by) = match found.team {
        Some(team) => (Some(team.name), Some(team.by)),
        None => (None, None),
    };
    Ok(Json(Invitation {
        email: found.email,
        team,
        by,
    }))
}

/// An invitation opened by somebody who is in: their yes takes it.
pub async fn accept(
    State(app): State<App>,
    Trusted(me): Trusted,
    Path(token): Path<String>,
) -> Result<Json<Joined>, Fail> {
    let team = app
        .db
        .accept(&token, me.account)
        .await
        .map_err(|error| match error {
            Error::No(Refusal::Unknown) => UNKNOWN,
            Error::No(_) => OTHER_ADDRESS,
            error => error.into(),
        })?;
    Ok(Json(Joined { team }))
}
