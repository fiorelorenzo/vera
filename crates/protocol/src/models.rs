//! Model accounts, as the app shows them: the providers a person can connect, their accounts and a sign-in under way.
//! The account service says most of it, the server passes it on, and nothing here is a secret.

use serde::{Deserialize, Serialize};
use ts_rs::TS;
use uuid::Uuid;

/// The longest name a person can give an account of theirs, in characters.
pub const LONGEST_ACCOUNT_LABEL: usize = 60;

/// What the person does to sign in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SignInKind {
    /// Pastes a key.
    Key,
    /// Signs in on a page that returns to this device, or whose address they paste.
    Browser,
    /// The same, where only pasting works.
    Paste,
    /// Types a code on a page.
    Device,
    /// Steps the sign-in says one by one.
    Steps,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ModelWay {
    pub id: String,
    /// What omp calls it, which tells two ways of one kind apart.
    pub name: String,
    pub way: SignInKind,
    /// What omp says of the risk to the person's own account, who has to say yes to it.
    #[serde(default)]
    pub warning: Option<String>,
    /// To be switched on at the provider before starting.
    #[serde(default)]
    pub setting: Option<String>,
    /// Switched off by the administrator.
    #[serde(default)]
    pub off: bool,
}

/// Why a provider cannot be connected to a server, in a code the app has words for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Unavailable {
    pub code: String,
    /// omp's own words, when it switched the provider off.
    #[serde(default)]
    pub words: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ModelProvider {
    pub provider: String,
    pub name: String,
    /// Paid by a plan with a limit of its own, and not by use.
    pub plan: bool,
    /// The first is the one to offer. Empty when unavailable.
    pub ways: Vec<ModelWay>,
    #[serde(default)]
    pub unavailable: Option<Unavailable>,
    #[serde(default)]
    pub off: bool,
}

/// How an account was connected.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ModelConnection {
    SignIn,
    Key,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum ModelAccountState {
    Ok,
    /// The sign-in has ended: the person signs in again.
    Expired,
    /// The plan's limit is reached for a while.
    Limited,
    /// Switched off by the administrator.
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ModelAccount {
    pub id: Uuid,
    pub provider: String,
    /// The provider's name.
    pub name: String,
    /// The name the person gave this account.
    pub label: Option<String>,
    /// The sign-in that connected it: signing in again with it renews an expired one.
    pub way: String,
    pub connection: ModelConnection,
    /// Paid by a plan with a limit of its own: never counted as spending.
    pub plan: bool,
    /// Whose it is, as the provider says: an email or an id.
    pub who: Option<String>,
    pub state: ModelAccountState,
    /// Why it expired.
    pub why: Option<String>,
    /// When the sign-in ends, renewed or not. Milliseconds since 1970, as the times below.
    #[ts(type = "number | null")]
    pub ends_at: Option<i64>,
    /// The limit of the plan is reached until then.
    #[ts(type = "number | null")]
    pub limited_until: Option<i64>,
    #[ts(type = "number")]
    pub connected_at: i64,
}

/// What a plan has left, where its provider says so.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ModelUsage {
    /// The plan's own name.
    #[serde(default)]
    pub plan: Option<String>,
    pub limits: Vec<ModelLimit>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ModelLimit {
    pub label: String,
    #[serde(default)]
    pub window: Option<String>,
    /// The share used, from 0 to 1.
    #[serde(default)]
    pub used: Option<f64>,
    /// Milliseconds since 1970.
    #[serde(default)]
    pub resets_at: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SignInStatus {
    Working,
    Connected,
    Cancelled,
    /// Its ten minutes are over.
    Expired,
    Failed,
}

/// A page to open, with what the provider says about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SignInPage {
    pub url: String,
    #[serde(default)]
    pub instructions: Option<String>,
    /// To be typed on that page.
    #[serde(default)]
    pub code: Option<String>,
    /// The address on the person's own device where the page sends the browser back, if it does.
    #[serde(default)]
    pub returns_to: Option<String>,
}

/// Something omp asks, in its own words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct SignInQuestion {
    pub message: String,
    #[serde(default)]
    pub placeholder: Option<String>,
    /// An empty answer is one.
    #[serde(default, rename = "allowEmpty")]
    pub allow_empty: Option<bool>,
    /// A key or a token: not shown while typed.
    #[serde(default)]
    pub secret: bool,
}

/// A sign-in as the app shows it, until it ends.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ModelSignIn {
    pub id: Uuid,
    pub way: String,
    pub provider: String,
    /// The account it connects again.
    pub replaces: Option<Uuid>,
    /// Grows at every change.
    pub version: i32,
    pub status: SignInStatus,
    pub show: Option<SignInPage>,
    pub ask: Option<SignInQuestion>,
    /// The address the provider sends the browser to, or the code on its page, can be given.
    pub paste: bool,
    /// What was pasted did not belong to this sign-in.
    pub rejected: bool,
    pub progress: Option<String>,
    /// Why it failed: a code, or omp's words.
    pub error: Option<String>,
    /// The account it connected.
    pub account: Option<Uuid>,
}

/// What starts a sign-in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartSignIn {
    pub way: String,
    /// The account this sign-in connects again.
    #[serde(default)]
    pub replaces: Option<Uuid>,
    /// The person's yes to what omp says of the risk to their account.
    #[serde(default)]
    pub accept_risk: bool,
}

/// What the person typed into a sign-in. It can be a key, or the code of a return: never written to a log.
#[derive(Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum SignInTyped {
    Answer(String),
    Paste(String),
}

/// The name a person gives an account of theirs; nothing takes it away.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountLabel {
    pub label: Option<String>,
}
