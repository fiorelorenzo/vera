//! What a job changed, for its person to look at. The list of the files and the agent's description are kept by the
//! server. The content of a file goes through it only when somebody opens that file.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The files listed of one job. What is over is counted and not named.
pub const MOST_LISTED: usize = 2000;
/// The longest line of a difference, in bytes: what is over is cut and said.
pub const LONGEST_LINE: usize = 2000;
/// The lines of one difference that travel, in bytes of text.
pub const LONGEST_DIFF: usize = 384 * 1024;
/// The largest picture shown, in bytes.
pub const LARGEST_PICTURE: u64 = 1024 * 1024;

/// What a job changed as its computer last saw it: names and counts, never the content of a file.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Review {
    /// Of a copy: what the commits of the job change, which is what is brought into the project or published.
    pub files: Vec<ChangedFile>,
    /// Of a copy: what its folder holds and no commit does. It is not part of the work until the agent commits it.
    pub unsaved: Vec<ChangedFile>,
    /// How many more there are than are listed.
    pub more: u32,
    /// What the agent says of it, when it has.
    pub described: Option<Described>,
    /// Of a copy of a git project: where its commits are.
    pub branch: Option<Branch>,
    /// The folder is worked in as it is: what a command changed there by itself is not listed.
    pub in_place: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct ChangedFile {
    /// Named from the folder of the job.
    pub path: String,
    /// The name it had, when it was renamed.
    pub from: Option<String>,
    pub state: FileState,
    /// Lines, when they can be counted.
    pub added: Option<u32>,
    pub removed: Option<u32>,
    pub content: Content,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum FileState {
    Added,
    Changed,
    Removed,
    Renamed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum Content {
    Text,
    Picture,
    Binary,
}

/// The agent's description of its changes, in plain words.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Described {
    pub summary: String,
    pub parts: Vec<Subject>,
}

/// The changes that go together, with why.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Subject {
    pub title: String,
    pub why: String,
    pub files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Branch {
    /// The branch of the person's repository that holds the commits of the job, once it has one.
    pub name: String,
    /// The branch checked out in the project, which the commits can be brought into.
    pub into: Option<String>,
    /// The commits of the job that are not in the project yet.
    pub ahead: u32,
    /// All of its commits.
    pub commits: u32,
    /// The commit that is merged or published, whose changes to the project the list shows. None while the job has
    /// none, or while it cannot go.
    pub commit: Option<String>,
    /// That commit was made out of the job's, which held more than the list shows.
    pub squashed: bool,
    /// The project's history no longer holds what the job built on: the commit it is at now, for the job to take in.
    pub rewritten: Option<String>,
    /// The address of the pull request, or of the branch pushed, once published.
    pub published: Option<String>,
}

/// The difference of one file, made when somebody looks.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct FileDiff {
    pub hunks: Vec<Hunk>,
    /// Lines that did not change are left out: the whole can be asked for.
    pub folded: bool,
    /// The difference is longer than what travels: only its start is here.
    pub cut: bool,
    /// It was there before and how it was is not kept.
    pub unknown_before: bool,
    /// In bytes, when the file is there.
    #[ts(type = "number | null")]
    pub size_before: Option<u64>,
    #[ts(type = "number | null")]
    pub size: Option<u64>,
    pub before: Option<Picture>,
    pub after: Option<Picture>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Picture {
    pub mime: String,
    /// In base64.
    pub data: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Hunk {
    /// The number of its first line before and after.
    pub old: u32,
    pub new: u32,
    pub lines: Vec<Line>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export)]
pub struct Line {
    pub kind: LineKind,
    pub text: String,
    /// The end of the line is not here.
    pub cut: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
#[ts(export)]
pub enum LineKind {
    Same,
    Added,
    Removed,
}

/// Why the commits of a job were not brought into the project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "why", content = "error", rename_all = "snake_case")]
#[ts(export)]
pub enum NotMerged {
    /// The project changed the same lines: nothing of it was touched.
    Conflict,
    /// The person has changes in the project that it would write over.
    Dirty,
    /// No branch is checked out in the project.
    Detached,
    /// The job committed more since the list was shown: look again.
    Moved,
    /// The project is on another branch than when the person looked.
    Switched,
    /// The project's history was rewritten since the job began.
    Rewritten,
    /// A merge of the person's own is under way.
    Busy,
    /// The project keeps large files with Git LFS, which this does not move.
    Lfs,
    /// A setting of the project's git runs a program of the project, named here: merging would run the job's version.
    Runs(String),
    Failed(String),
}
