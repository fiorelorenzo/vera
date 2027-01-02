//! What the person asked about their devices and computers and is not done yet, and what this device still keeps for
//! somebody else. It lives here and not in the page, and in the keychain, so that leaving the settings or the app
//! loses none of it: it says so until it is done, or the person gives it up.

use reqwest::Method;
use serde::{Deserialize, Serialize};
use ts_rs::TS;
use vera_protocol::{ComputerId, SessionId, SignedOut};

use crate::account::{Api, Failure};
use crate::gate::{Gate, Session};

/// One thing to do about a device or a computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "what", rename_all = "snake_case")]
#[ts(export)]
pub enum Todo {
    SignOut {
        device: SessionId,
        name: String,
    },
    SignOutOthers {
        /// The ones that were to go, as the person saw them.
        devices: Vec<SessionId>,
    },
    Remove {
        computer: ComputerId,
        name: String,
    },
    /// A computer that a signed-out device had let in: the person keeps it or removes it.
    Decide {
        computer: ComputerId,
        name: String,
    },
}

impl Todo {
    /// Whether the two are about the same thing: one takes the other's place.
    fn about(&self, other: &Self) -> bool {
        use Todo::{Decide, Remove, SignOut, SignOutOthers};
        match (self, other) {
            (SignOut { device: a, .. }, SignOut { device: b, .. }) => a == b,
            (SignOutOthers { .. }, SignOutOthers { .. }) => true,
            (
                Remove { computer: a, .. } | Decide { computer: a, .. },
                Remove { computer: b, .. } | Decide { computer: b, .. },
            ) => a == b,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Unfinished {
    pub todo: Todo,
    /// Why it was not done, once it was tried.
    pub failed: Option<Failure>,
    /// The server is being asked now.
    pub running: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[ts(export)]
pub struct Standing {
    /// The oldest first.
    pub pending: Vec<Unfinished>,
    /// Copies this device keeps for other accounts, which had words that never left.
    pub kept: u32,
    /// Goes up each time what is said of the account may have changed, as when a new device waits: it is read again.
    pub account: u32,
    /// The link of an invitation was opened here, and waits for the person's yes.
    pub invited: bool,
    /// The team just joined, said once.
    pub joined: Option<String>,
}

impl Gate {
    /// Each of these is true once the server did it.
    pub async fn sign_out_device(&self, device: SessionId, name: String) -> bool {
        self.run(Todo::SignOut { device, name }).await
    }

    pub async fn sign_out_others(&self, devices: Vec<SessionId>) -> bool {
        self.run(Todo::SignOutOthers { devices }).await
    }

    pub async fn remove_computer(&self, computer: ComputerId, name: String) -> bool {
        self.run(Todo::Remove { computer, name }).await
    }

    /// The person lets it be: a computer is kept, or what failed is not tried again.
    pub fn give_up(&self, todo: &Todo) {
        let Some(session) = self.session() else {
            return;
        };
        self.change(&session, |pending| {
            pending.retain(|held| !held.todo.about(todo));
        });
    }

    async fn run(&self, todo: Todo) -> bool {
        let Some(session) = self.session() else {
            return false;
        };
        let now = Unfinished {
            todo: todo.clone(),
            failed: None,
            running: true,
        };
        self.change(&session, |pending| {
            match pending.iter_mut().find(|held| held.todo.about(&todo)) {
                Some(held) => *held = now,
                None => pending.push(now),
            }
        });
        let done = ask(&session, &todo).await;
        if matches!(done, Err(Failure::SignedOut)) {
            self.ended(&session.token).await;
        }
        let did = done.is_ok();
        self.change(&session, |pending| match done {
            Ok(computers) => {
                pending.retain(|held| !held.todo.about(&todo));
                // With all the others out, no one of them is left to sign out.
                if matches!(todo, Todo::SignOutOthers { .. }) {
                    pending.retain(|held| !matches!(held.todo, Todo::SignOut { .. }));
                }
                for computer in computers.computers {
                    let todo = Todo::Decide {
                        computer: computer.id,
                        name: computer.name,
                    };
                    pending.retain(|held| !held.todo.about(&todo));
                    pending.push(Unfinished {
                        todo,
                        failed: None,
                        running: false,
                    });
                }
            }
            Err(failure) => {
                if let Some(held) = pending.iter_mut().find(|held| held.todo.about(&todo)) {
                    held.failed = Some(failure);
                    held.running = false;
                }
            }
        });
        did
    }
}

/// The computers that devices already signed out had let in.
async fn each(api: &Api, token: &str, devices: &[SessionId]) -> Result<SignedOut, Failure> {
    let mut computers = Vec::new();
    for device in devices {
        let path = format!("/api/devices/{}", device.0);
        match api
            .ask::<SignedOut>(Method::DELETE, &path, Some(token), None::<&()>)
            .await
        {
            Ok(gone) => computers.extend(gone.computers),
            Err(Failure::Unknown) => {}
            Err(failure) => return Err(failure),
        }
    }
    Ok(SignedOut { computers })
}

/// Asks the server to do it, and gives the computers to decide about.
async fn ask(session: &Session, todo: &Todo) -> Result<SignedOut, Failure> {
    let api = Api::new(&session.server)?;
    let token = &session.token;
    let none = SignedOut { computers: vec![] };
    let done = match todo {
        Todo::SignOut { device, .. } => {
            let path = format!("/api/devices/{}", device.0);
            api.ask(Method::DELETE, &path, Some(token), None::<&()>)
                .await
        }
        Todo::SignOutOthers { devices } => {
            let all: Result<SignedOut, Failure> = api
                .ask(Method::DELETE, "/api/devices", Some(token), None::<&()>)
                .await;
            match all {
                // None named: either none had let a computer in, or a reply that was lost had already signed them out.
                // Each of those that were to go is then asked for its own.
                Ok(all) if all.computers.is_empty() => each(&api, token, devices).await,
                all => all,
            }
        }
        Todo::Remove { computer, .. } | Todo::Decide { computer, .. } => {
            let path = format!("/api/computers/{}", computer.0);
            api.tell(Method::DELETE, &path, token)
                .await
                .map(|()| none.clone())
        }
    };
    match done {
        // Gone already: the server says it has no such thing.
        Err(Failure::Unknown) => Ok(none),
        done => done,
    }
}
