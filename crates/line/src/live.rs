//! The device while a command runs: what the app's page would hold of it, and how long to wait before believing it.

use std::fs::File;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc::UnboundedReceiver;
use tokio::sync::watch;
use tokio::time::{Instant, timeout};
use vera_device::{
    Access, AccessNote, Change, Connection, Gate, Listed, Listing, Problem, Settings, Team, Using,
    WorkChange, WorkState,
};
use vera_domain::conversation::{Message, Work};
use vera_protocol::{ConversationId, DeviceKind};

use crate::Stop;
use crate::home::Home;

/// Nothing new for this long: what is here is taken for all there is.
const QUIET: Duration = Duration::from_millis(400);
/// A conversation at work is never quiet: once caught up, this long is enough.
const CAUGHT_UP: Duration = Duration::from_secs(3);
/// Without a line for this long, a command gives up.
pub const NO_LINE: Duration = Duration::from_secs(15);

struct Talk {
    id: ConversationId,
    said: UnboundedReceiver<Vec<Change>>,
    done: UnboundedReceiver<Vec<WorkChange>>,
    /// The first group of each has arrived.
    drawn: (bool, bool),
}

pub struct Live {
    gate: Arc<Gate>,
    access: watch::Receiver<Access>,
    pub connection: watch::Receiver<Connection>,
    lists: UnboundedReceiver<Listing>,
    teams: UnboundedReceiver<Team>,
    talk: Option<Talk>,
    /// The device was closed under us, as when the session ends.
    closed: bool,
    pub list: Listing,
    pub team: Team,
    pub messages: Vec<Message>,
    pub work: Vec<Work>,
    pub state: WorkState,
    /// The turn to speak to the server, held until the command is over. `follow` lets go of it.
    pub turn: Option<File>,
}

/// The gate over what this home keeps, as the app opens its own.
pub async fn gate(home: &Home, follow: bool) -> Result<Arc<Gate>, Stop> {
    let kept = home.settings()?;
    let folder = home.copy(follow);
    let open = || {
        let settings = Settings {
            folder: folder.clone(),
            server: kept.server.clone(),
            name: kept.name.clone(),
            kind: DeviceKind::Desktop,
            development: None,
        };
        Gate::open(settings, home.vault())
    };
    let gate = open().await;
    let unreadable = matches!(
        *gate.access().borrow(),
        Access::Stopped {
            problem: Problem::WrongKey
        }
    );
    // Left by a session whose key is gone: the other copy was the one erased when it ended.
    if unreadable {
        drop(gate);
        std::fs::remove_dir_all(&folder)?;
        return Ok(open().await);
    }
    Ok(gate)
}

/// Why there is no device to work with.
pub fn not_in(access: Access) -> Stop {
    match access {
        Access::SignedOut { note } => Stop::signed_out(match note {
            Some(AccessNote::Ended) => "this device was signed out: its copy is erased",
            Some(AccessNote::Kept) => {
                "this device was signed out: what had not left is kept for the next sign-in"
            }
            _ => "not signed in: `vera-line sign-in <server>`",
        }),
        Access::Waiting { .. } | Access::Entering => Stop::signed_out(
            "a sign-in is not finished: `vera-line sign-in <server> --link '<link>'`",
        ),
        Access::Stopped { problem } => Stop::failed(format!(
            "the copy of this device cannot be opened: {problem:?}"
        )),
        Access::SignedIn => Stop::failed("the device did not start"),
    }
}

impl Live {
    /// Takes the turn and opens the device of whoever is signed in here.
    pub async fn open(home: &Home, follow: bool) -> Result<Self, Stop> {
        let turn = home.turn().await?;
        let gate = gate(home, follow).await?;
        Self::over(gate, turn).await
    }

    pub async fn over(gate: Arc<Gate>, turn: File) -> Result<Self, Stop> {
        let access = gate.access();
        let now = *access.borrow();
        if now != Access::SignedIn {
            return Err(not_in(now));
        }
        let device = gate.device().await.map_err(|_| not_in(*access.borrow()))?;
        let (connection, lists, teams) = (device.connection(), device.list(), device.team());
        drop(device);
        Ok(Self {
            gate,
            access,
            connection,
            lists,
            teams,
            talk: None,
            closed: false,
            list: Listing::default(),
            team: Team::default(),
            messages: Vec::new(),
            work: Vec::new(),
            state: WorkState::default(),
            turn: Some(turn),
        })
    }

    /// The device, for one call: while it is held the session cannot be ended, so it is never kept.
    pub async fn device(&self) -> Result<Using, Stop> {
        self.gate
            .device()
            .await
            .map_err(|_| not_in(*self.access.borrow()))
    }

    pub fn signed_in(&self) -> Result<(), Stop> {
        match *self.access.borrow() {
            Access::SignedIn => Ok(()),
            access => Err(not_in(access)),
        }
    }

    pub fn online(&self) -> bool {
        *self.connection.borrow() == Connection::Online
    }

    pub fn listed(&self, id: ConversationId) -> Option<&Listed> {
        self.list
            .conversations
            .iter()
            .find(|listed| listed.summary.id == id)
    }

    /// Looks at a conversation, as opening it in the app does. Nothing of it counts as seen by the person.
    pub async fn watch(&mut self, id: ConversationId) -> Result<(), Stop> {
        let device = self.device().await?;
        let talk = Talk {
            id,
            said: device.conversation(id),
            done: device.work(id),
            drawn: (false, false),
        };
        drop(device);
        self.messages.clear();
        self.work.clear();
        self.state = WorkState::default();
        self.talk = Some(talk);
        Ok(())
    }

    /// Waits for something to change and takes in all that has.
    pub async fn step(&mut self) {
        if self.closed {
            // Only the reason can still come.
            if self.access.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
            return;
        }
        let talk = self.talk.as_mut();
        let (said, done) = match talk {
            Some(talk) => (Some(&mut talk.said), Some(&mut talk.done)),
            None => (None, None),
        };
        let mut first_said = None;
        let mut first_done = None;
        tokio::select! {
            list = self.lists.recv() => match list {
                Some(list) => self.list = list,
                None => self.closed = true,
            },
            Some(team) = self.teams.recv() => self.team = team,
            Some(group) = async { said?.recv().await } => first_said = Some(group),
            Some(group) = async { done?.recv().await } => first_done = Some(group),
            Ok(()) = self.connection.changed() => {}
            Ok(()) = self.access.changed() => {}
        }
        while let Ok(list) = self.lists.try_recv() {
            self.list = list;
        }
        while let Ok(team) = self.teams.try_recv() {
            self.team = team;
        }
        let Some(talk) = &mut self.talk else { return };
        // The device sends the messages of a change before its work: taken in that order, no turn is over on a screen
        // without its words.
        let done: Vec<Vec<WorkChange>> = first_done
            .into_iter()
            .chain(std::iter::from_fn(|| talk.done.try_recv().ok()))
            .collect();
        let said = first_said
            .into_iter()
            .chain(std::iter::from_fn(|| talk.said.try_recv().ok()));
        for group in said {
            talk.drawn.0 = true;
            for change in group {
                match change {
                    Change::From { from, messages } => {
                        self.messages.truncate(from as usize);
                        self.messages.extend(messages);
                    }
                    Change::Grew { message, text } => {
                        if let Some(grown) = self.messages.iter_mut().find(|m| m.id == message) {
                            grown.text.push_str(&text);
                        }
                    }
                    Change::Unreadable => self.closed = true,
                }
            }
        }
        for group in done {
            talk.drawn.1 = true;
            for change in group {
                match change {
                    WorkChange::From { from, work } => {
                        self.work.truncate(from as usize);
                        self.work.extend(work);
                    }
                    WorkChange::Set { at, work } => {
                        if let Some(held) = self.work.get_mut(at as usize) {
                            *held = work;
                        }
                    }
                    WorkChange::Earlier { work } => drop(self.work.splice(0..0, work)),
                    WorkChange::State { state } => self.state = state,
                }
            }
        }
    }

    /// Takes in what changes for a while.
    pub async fn pump(&mut self, how_long: Duration) {
        let end = Instant::now() + how_long;
        while timeout(end.saturating_duration_since(Instant::now()), self.step())
            .await
            .is_ok()
            && Instant::now() < end
        {}
    }

    fn behind(&self) -> bool {
        match &self.talk {
            Some(talk) => {
                talk.drawn != (true, true) || self.listed(talk.id).is_some_and(|l| l.behind)
            }
            None => self.list.conversations.iter().any(|l| l.behind),
        }
    }

    /// Waits until the copy has what the server has, of the conversation looked at or of all.
    pub async fn settle(&mut self) -> Result<(), Stop> {
        let began = Instant::now();
        let mut caught = None;
        loop {
            self.signed_in()?;
            if *self.connection.borrow() == Connection::Outdated {
                return Err(Stop::failed(
                    "this program is older than the server: build it again",
                ));
            }
            let ready = self.online() && !self.behind();
            caught = ready.then(|| caught.unwrap_or_else(Instant::now));
            let quiet = timeout(QUIET, self.step()).await.is_err();
            if let Some(caught) = caught
                && (quiet || caught.elapsed() >= CAUGHT_UP)
            {
                return Ok(());
            }
            if began.elapsed() >= NO_LINE && !self.online() {
                return Err(Stop::no_line("the server cannot be reached"));
            }
            // A history so long that it is still coming after this is read as far as it came.
            if began.elapsed() >= NO_LINE * 4 {
                return Ok(());
            }
        }
    }

    /// Waits until `holds`. What was asked stays in the copy and leaves with a later command.
    pub async fn until(&mut self, holds: impl Fn(&Self) -> bool) -> Result<(), Stop> {
        let end = Instant::now() + NO_LINE;
        while !holds(self) {
            self.signed_in()?;
            if Instant::now() >= end {
                return Err(Stop::no_line(
                    "the server did not answer: what was asked is kept and leaves with a later command",
                ));
            }
            // Looked at again also when nothing changes, for the time to be up.
            let _ = timeout(QUIET, self.step()).await;
        }
        Ok(())
    }
}
