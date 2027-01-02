//! What the runner has to remember of a conversation to go on after it is stopped: what omp saved says what was said,
//! not what was still to happen. Whatever somebody said is written here first, and stays until what omp saved holds it.

use crate::{
    Job,
    files::Attached,
    permission::{Added, Said},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, VecDeque},
    io,
    path::{Path, PathBuf},
};
use uuid::Uuid;
use vera_omp::{Note, Saved};
use vera_protocol::Grounds;

/// How many ids of words are remembered, to take the same words once.
const REMEMBERED: usize = 1000;
/// How many of the person's messages are kept for [`crate::permission`].
const WORDS: usize = 50;
/// How many calls the person was asked about are remembered.
const CALLS: usize = 100;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Journal {
    pub job: Job,
    /// A turn is running.
    pub working: bool,
    /// Words of the person that what omp saved does not hold yet.
    pub pending: Vec<Words>,
    /// Messages of other jobs that what omp saved does not hold yet.
    pub notes: Vec<Note>,
    /// Helpers at work.
    pub helpers: Vec<String>,
    /// How many times in a row the work was taken up after a crash and nothing new came of it.
    pub lost: u8,
    /// How many calls had ended when the work was last taken up: more now, and it went on since.
    #[serde(default)]
    pub ended: usize,
    /// The calls found cut when the work was taken up, whose end omp writes by itself.
    #[serde(default)]
    pub cut: BTreeSet<String>,
    /// The runner was stopped in good order: taking the work up again is not a try.
    #[serde(default)]
    pub stopped: bool,
    /// The ids of the last words taken, so that the same again changes nothing.
    #[serde(default)]
    pub given: VecDeque<Uuid>,
    /// A call or a question waits for the person, and nothing of it has happened.
    #[serde(default)]
    pub waiting: bool,
    /// What the person wrote, the latest last: their words as auto takes them, from here and never from what the job
    /// saved, which it can write.
    #[serde(default)]
    pub person: VecDeque<Said>,
    /// The calls the person said no to: their print, and what was shown of them.
    #[serde(default)]
    pub refused: VecDeque<(String, String)>,
    /// The calls asked of the person and not answered yet, with why.
    #[serde(default)]
    pub asking: VecDeque<(String, Grounds)>,
    /// The files the agent wrote, by path, as [`crate::permission::remember`] keeps them: a later call may run one.
    #[serde(default)]
    pub written: VecDeque<String>,
    /// The lines the agent put in those files by editing them: shown also from the middle of a large one.
    #[serde(default)]
    pub added: VecDeque<Added>,
    /// Where what the person sent was put in the folders of the job: it goes when the conversation does.
    #[serde(default)]
    pub laid: BTreeSet<(PathBuf, PathBuf)>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Words {
    pub text: String,
    /// How many times the conversation already had the same words, so that these are told from them.
    before: usize,
    /// The agent took them in. It saves them with its first answer.
    pub heard: bool,
    /// Theirs, when whoever said them gave them one.
    #[serde(default)]
    pub id: Option<Uuid>,
    /// What came with them.
    #[serde(default)]
    pub files: Vec<Attached>,
    /// Something of the runner's own that the agent reads before them: said again, they take it again.
    #[serde(default)]
    pub told: Option<String>,
}

impl Journal {
    pub(crate) fn new(job: Job) -> Self {
        Self {
            job,
            working: false,
            pending: Vec::new(),
            notes: Vec::new(),
            helpers: Vec::new(),
            lost: 0,
            ended: 0,
            cut: BTreeSet::new(),
            stopped: false,
            given: VecDeque::new(),
            waiting: false,
            person: VecDeque::new(),
            refused: VecDeque::new(),
            asking: VecDeque::new(),
            written: VecDeque::new(),
            added: VecDeque::new(),
            laid: BTreeSet::new(),
        }
    }

    /// Words of the person, as auto takes them.
    pub(crate) fn wrote(&mut self, text: &str) {
        self.keep_words(Said::new(text));
    }

    /// What the person typed to a question of the agent, kept with the question: alone it may read as an order.
    pub(crate) fn typed(&mut self, question: &str, text: &str) {
        let question = Said::new(question).text;
        self.keep_words(Said {
            question: Some(question),
            ..Said::new(text)
        });
    }

    fn keep_words(&mut self, said: Said) {
        if self.person.len() == WORDS {
            self.person.pop_front();
        }
        self.person.push_back(said);
    }

    /// A turn ended: the words the agent had taken in were for work that is over. Those still to be read are not.
    pub(crate) fn turned(&mut self) {
        let waiting: Vec<&str> = self
            .pending
            .iter()
            .filter(|w| !w.heard)
            .map(|w| w.text.as_str())
            .collect();
        for said in &mut self.person {
            said.earlier |= !waiting.iter().any(|text| text.starts_with(&said.text));
        }
    }

    /// Words that were never read are not the person's words to auto.
    fn unwrote(&mut self, text: &str) {
        let said = |kept: &Said| kept.question.is_none() && text.starts_with(&kept.text);
        if let Some(at) = self.person.iter().rposition(said) {
            self.person.remove(at);
        }
    }

    pub(crate) fn asked(&mut self, print: String, why: Grounds) {
        if self.asking.len() == CALLS {
            self.asking.pop_front();
        }
        self.asking.push_back((print, why));
    }

    pub(crate) fn answered(&mut self, print: &str, shown: &str, allowed: bool) {
        self.asking.retain(|(asked, _)| asked != print);
        self.refused.retain(|(refused, _)| refused != print);
        if !allowed {
            if self.refused.len() == CALLS {
                self.refused.pop_front();
            }
            self.refused.push_back((print.to_owned(), shown.to_owned()));
        }
    }

    /// Something is being done or still to be done. Words the agent took into a turn that is over are neither: omp
    /// can write them after it has said the turn is over, and nothing is told when it has.
    pub(crate) fn at_work(&self) -> bool {
        self.working || self.pending.iter().any(|w| !w.heard) || self.notes.iter().any(|n| n.asks)
    }

    /// Something is not yet in what omp saved as it should be: a process lost now would leave it to be taken up.
    pub(crate) fn unfinished(&self) -> bool {
        self.working || !self.pending.is_empty() || self.notes.iter().any(|n| n.asks)
    }

    /// Writes down words that are about to be said to a conversation that holds `saved`. `written` is what of `text`
    /// the person wrote themselves, which is all auto takes as their words.
    pub(crate) fn said(
        &mut self,
        text: &str,
        written: &str,
        saved: &Saved,
        id: Option<Uuid>,
        files: &[Attached],
    ) {
        let held = saved.words.iter().filter(|w| *w == text).count();
        let earlier = self.pending.iter().filter(|w| w.text == text);
        let before = told_by(held, earlier.map(|w| w.before));
        self.wrote(written);
        self.pending.push(Words {
            text: text.to_owned(),
            before,
            heard: false,
            id,
            files: files.to_vec(),
            told: None,
        });
        if let Some(id) = id {
            self.give(id);
        }
    }

    /// The words just written down go with `told`. It is known by its own id from now on, so that it is not said by
    /// itself as well.
    pub(crate) fn told(&mut self, id: Uuid, told: &str) {
        if let Some(words) = self.pending.last_mut() {
            words.told = Some(told.to_owned());
        }
        self.give(id);
    }

    fn give(&mut self, id: Uuid) {
        if self.given.len() == REMEMBERED {
            self.given.pop_front();
        }
        self.given.push_back(id);
    }

    /// The words of this id that the agent has not read.
    pub(crate) fn unread(&self, id: Uuid) -> Option<&Words> {
        self.pending.iter().find(|w| w.id == Some(id) && !w.heard)
    }

    pub(crate) fn heard(&mut self, text: &str) {
        if let Some(words) = self.pending.iter_mut().find(|w| !w.heard && w.text == text) {
            words.heard = true;
        }
    }

    /// Forgets all the words that were still to be said. Those the agent had not taken in may be given again: what
    /// `saved` holds it has, marked so or not.
    /// Where what omp saved cannot be read it is not known which it has: all stay as taken.
    pub(crate) fn drop_words(&mut self, saved: Option<&Saved>) {
        if let Some(saved) = saved {
            self.held(saved);
        }
        let pending = std::mem::take(&mut self.pending);
        if saved.is_none() {
            return;
        }
        for words in pending.iter().filter(|words| !words.heard) {
            self.unwrote(&words.text);
        }
        self.given.retain(|given| {
            !pending
                .iter()
                .any(|words| words.id == Some(*given) && !words.heard)
        });
    }

    /// Words without an id that are not to be said after all: the last of that text.
    pub(crate) fn forget(&mut self, text: &str) {
        if let Some(at) = self.pending.iter().rposition(|w| w.text == text) {
            self.remove(at);
        }
    }

    /// The words of this id are not to be said after all.
    pub(crate) fn forget_id(&mut self, id: Uuid) {
        if let Some(at) = self.pending.iter().position(|w| w.id == Some(id)) {
            self.remove(at);
        }
    }

    /// One of the same words leaves without being saved: those after it are now told by one copy fewer.
    fn remove(&mut self, at: usize) {
        let gone = self.pending.remove(at);
        self.unwrote(&gone.text);
        for words in &mut self.pending {
            if words.text == gone.text && words.before > gone.before {
                words.before -= 1;
            }
        }
    }

    /// Something is here that `saved` may hold by now.
    pub(crate) fn waits_for_omp(&self) -> bool {
        !self.notes.is_empty() || self.pending.iter().any(|w| w.heard)
    }

    /// Lets go of what the conversation holds: from here on omp keeps it.
    pub(crate) fn held(&mut self, saved: &Saved) {
        self.pending
            .retain(|w| saved.words.iter().filter(|s| **s == w.text).count() <= w.before);
        self.notes.retain(|n| !saved.notes.contains(&n.id));
    }

    pub(crate) fn read(folder: &Path) -> io::Result<Self> {
        Ok(serde_json::from_slice(&std::fs::read(
            folder.join("journal.json"),
        )?)?)
    }

    /// Whole or not at all: the runner can be stopped at any moment. For the runner's own user alone: the job it
    /// keeps names its models with the token that asks the server for them.
    pub(crate) fn write(&self, folder: &Path) -> io::Result<()> {
        vera_omp::leftovers::keep(&folder.join("journal.json"), &serde_json::to_vec(self)?)
    }
}

/// How many copies of the same words what omp saves holds before these: those it `held` when they were said, and
/// one for each said earlier that it does not hold yet. One it holds already is not counted again.
pub(crate) fn told_by(held: usize, earlier: impl Iterator<Item = usize>) -> usize {
    earlier.map(|before| before + 1).fold(held, usize::max)
}

#[cfg(all(test, unix))]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use std::{os::unix::fs::PermissionsExt, path::PathBuf};

    #[test]
    fn the_same_words_saved_before_the_runner_heard_of_them_are_not_counted_twice() {
        let job = Job {
            folder: PathBuf::new(),
            settings: None,
            models: None,
            model: None,
            chains: Default::default(),
            tools: Vec::new(),
            reach: Vec::new(),
            branch: None,
            in_place: true,
            project: None,
            shared: false,
            approval: vera_omp::Approval::Always,
        };
        let mut journal = Journal::new(job);
        journal.said("ok", "ok", &Saved::default(), None, &[]);
        // omp has saved the first, which still waits here to be marked.
        let saved = Saved {
            words: vec!["ok".into()],
            ..Saved::default()
        };
        journal.said("ok", "ok", &saved, None, &[]);
        let places: Vec<usize> = journal.pending.iter().map(|w| w.before).collect();
        assert_eq!(places, [0, 1]);
    }

    #[test]
    fn what_a_job_keeps_is_for_the_runners_user_alone() {
        let folder = std::env::temp_dir().join(format!("vera-journal-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("journal.new"), "left behind").unwrap();
        let job = Job {
            folder: folder.clone(),
            settings: None,
            models: Some("the token".into()),
            model: None,
            chains: Default::default(),
            tools: Vec::new(),
            reach: Vec::new(),
            branch: None,
            in_place: true,
            project: None,
            shared: false,
            approval: vera_omp::Approval::Always,
        };
        Journal::new(job).write(&folder).unwrap();
        let mode = std::fs::metadata(folder.join("journal.json"))
            .unwrap()
            .permissions()
            .mode();
        std::fs::remove_dir_all(&folder).unwrap();
        assert_eq!(mode & 0o777, 0o600);
    }
}
