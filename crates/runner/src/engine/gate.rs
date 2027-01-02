//! What is done with each call before it runs, by the mode of its conversation at that moment: asked of the person as
//! [`Mode::Ask`] does, let through in yolo, or in auto decided by [`crate::permission`]. Whatever auto or yolo decide
//! is said as [`Event::Judged`].

use super::{Conversation, Engine, Error, locked};
use crate::link::visible;
use crate::{
    Job,
    journal::Journal,
    link::consent::plain,
    permission::{self, Context, Facts, LOOK_WITHIN, Look, Verdict},
    wall::Place,
};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
    time::Instant,
};
use tokio::sync::mpsc::UnboundedSender;
use vera_omp::{
    Approval, Asked, Decision, EDITING, Event, Gate, Judged, LOOKING, Outside, Permission,
    Question, Session, Step,
};
use vera_protocol::{Grounds, Mode, Permissions, Publication, RuleId, Same};

/// The tool of ours that publishes.
const PUBLISH: &str = vera_omp::OWN_TOOLS[2];
/// How many commands that defined something are shown with the calls after them, and how much of each.
const DEFINED: usize = 10;
const LONGEST_DEFINED: usize = 1024;
/// The longest summary of a call in the record, in bytes.
const SUMMARY: usize = 400;

/// What a running process gives its gates.
pub(super) struct Gated {
    pub session: Weak<Session>,
    pub place: Arc<Place>,
    pub job: Arc<Job>,
}

/// What is decided of the calls of a conversation.
#[derive(Default)]
pub(super) struct Gates {
    /// Calls let through, whose own prompt by omp is answered by itself, and who let them.
    allowed: HashMap<String, By>,
    /// Calls asked of the person here, by the id of their gate.
    asked: HashMap<String, Pending>,
    /// Steps said before omp said them, to be dropped when it does.
    told: HashSet<String>,
    /// What a yes could be repeated for, by the id of a call that omp may still ask about.
    same: HashMap<String, Same>,
    /// The commands run in the shell of this process that defined something in it, the latest last: after one, no rule
    /// passes a command on its own.
    defined: Vec<String>,
    /// What the agent asks the person and has no answer to yet, by the id of its question.
    questions: HashMap<String, Vec<Asked>>,
    /// Where the pull request of a call asked of the person would go, by the call.
    plans: HashMap<String, crate::wall::Plan>,
    /// The pull request the person said yes to, not published yet, or why there is none to ask about.
    publishing: Option<Result<Approved, String>>,
}

/// A pull request the person said yes to: its words and where it goes.
pub(super) struct Approved {
    pub title: String,
    pub body: String,
    pub plan: crate::wall::Plan,
}

impl Gates {
    /// Nothing waits any more for what a process asked.
    pub(super) fn forget(&mut self) {
        self.allowed.clear();
        self.asked.clear();
        self.told.clear();
        self.same.clear();
        self.questions.clear();
        self.plans.clear();
        self.publishing = None;
    }

    /// What was said yes to is published once.
    pub(super) fn publishing(&mut self) -> Option<Result<Approved, String>> {
        self.publishing.take()
    }

    /// What was weighed of a call that omp asks about now.
    pub(super) fn same(&mut self, call: &str) -> Option<Same> {
        self.same.remove(call)
    }

    /// A process with a shell of its own starts: nothing is defined in it.
    pub(super) fn new_shell(&mut self) {
        self.defined.clear();
    }

    fn ran(&mut self, facts: &Facts) {
        let Some(command) = facts.input["command"].as_str() else {
            return;
        };
        if facts.tool != "bash" || !permission::defines(command) {
            return;
        }
        if self.defined.len() == DEFINED {
            self.defined.remove(0);
        }
        self.defined
            .push(permission::ends(command, LONGEST_DEFINED).0);
    }

    pub(super) fn asks(&mut self, question: &Question) {
        self.questions
            .insert(question.id.clone(), question.questions.clone());
    }

    /// The text of one of the questions of `id`, which has its answer now.
    pub(super) fn question(&self, id: &str, part: &str) -> String {
        self.questions
            .get(id)
            .and_then(|asked| asked.iter().find(|one| one.id == part))
            .map(|one| one.text.clone())
            .unwrap_or_default()
    }

    pub(super) fn told(&mut self, call: &str) -> bool {
        self.told.remove(call)
    }

    /// omp waits no more for the answer of a gate.
    pub(super) fn withdrawn(&mut self, id: &str) {
        self.asked.remove(id);
    }
}

/// Who let a call through.
#[derive(Debug, Clone, Copy)]
enum By {
    /// The person, on a card: also what omp would ask over again.
    Person,
    /// Auto or yolo.
    Rule(Mode),
}

struct Pending {
    facts: Facts,
    /// A yes covers omp's own prompt for the call too: it was shown whole.
    approves: bool,
}

pub(super) struct Decided {
    id: String,
    facts: Facts,
    ruling: Ruling,
    same: Option<Same>,
    ms: u64,
}

enum Ruling {
    /// It runs. `by` answers omp's prompt for it, when it has one.
    Go {
        by: Option<By>,
        verdict: Option<Verdict>,
    },
    Deny,
    /// Asked as [`Mode::Ask`] asks a way outside the job.
    Outside,
    Ask(Verdict),
}

/// What omp prompts for beyond its approval mode, which the person's own rules or omp's safety checks put there.
fn forced(title: &str) -> bool {
    title.lines().nth(1).is_some_and(|line| {
        line.starts_with("Reason: Prompt required by bash pattern")
            || line.starts_with("Reason: Critical pattern")
    }) || title.contains("\nProvider safety checks:")
}

/// The command, the path or the address of a call, or else its whole input, shortened: what the record shows. A
/// command's own variables and the folder it starts in change what it does, and are shown with it.
fn summary(facts: &Facts) -> String {
    let named = ["command", "path", "url", "code", "query"]
        .iter()
        .find_map(|name| facts.input[name].as_str());
    let mut text = match named {
        Some(text) => plain(text),
        None => plain(&facts.input.to_string()),
    };
    if named.is_some() {
        if let Some(cwd) = facts.input["cwd"]
            .as_str()
            .filter(|c| !matches!(*c, "" | "."))
        {
            text.push_str(&format!(" (in {})", plain(cwd)));
        }
        if let Some(env) = facts.input["env"].as_object().filter(|e| !e.is_empty()) {
            let env = Value::Object(env.clone());
            text.push_str(&format!(" (with {})", plain(&env.to_string())));
        }
    }
    if text.len() <= SUMMARY {
        return text;
    }
    let mut end = SUMMARY;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

/// Remembers the files a call that runs writes.
fn wrote(journal: &mut Journal, facts: &Facts) {
    let edits = matches!(facts.tool.as_str(), "edit" | "ast_edit");
    for path in permission::written(facts) {
        if edits {
            let mut texts = Vec::new();
            strings(&facts.input, &mut texts);
            permission::remember_added(&mut journal.added, &path, texts.into_iter());
        }
        permission::remember(&mut journal.written, path);
    }
}

/// Every text a call is given.
fn strings<'a>(value: &'a Value, into: &mut Vec<&'a str>) {
    match value {
        Value::String(text) => into.push(text),
        Value::Array(many) => many.iter().for_each(|one| strings(one, into)),
        Value::Object(named) => named.values().for_each(|one| strings(one, into)),
        _ => {}
    }
}

impl Engine {
    /// The mode of a conversation, which is ask where no wall holds its commands.
    fn permissions(&self, conversation: &Conversation, walled: bool) -> Permissions {
        let told = locked(&self.0.permissions).get(&conversation.id).cloned();
        let mut permissions = told.unwrap_or(Permissions { mode: Mode::Ask });
        if !walled {
            permissions.mode = Mode::Ask;
        }
        permissions
    }

    /// Decides a call apart from the reading of the session, and sends it back to [`Engine::rule`].
    pub(super) fn weigh(
        &self,
        conversation: &Arc<Conversation>,
        gated: &Gated,
        gate: Gate,
        back: UnboundedSender<Decided>,
    ) {
        let engine = self.clone();
        let conversation = conversation.clone();
        let (place, job) = (gated.place.clone(), gated.job.clone());
        tokio::spawn(async move {
            let began = Instant::now();
            let Gate { id, facts } = gate;
            // Before the call runs, what it is about to write in a folder worked in as it is: nothing else keeps how
            // it was, and the person is to see the difference.
            if place.branch.is_none() {
                let writes = permission::written(&facts);
                if !writes.is_empty() {
                    let (into, folder) = (conversation.folder.clone(), place.folder.clone());
                    let kept = tokio::task::spawn_blocking(move || {
                        crate::review::noted(&into, &folder, &writes);
                        let whole: Vec<String> = writes
                            .iter()
                            .map(|write| folder.join(write).display().to_string())
                            .collect();
                        permission::keep(&into.join(crate::review::BEFORE), &folder, &whole);
                    });
                    let _ = kept.await;
                }
            }
            let same = engine.same(&conversation, &place, &job, &facts).await;
            let ruling = engine
                .ruling(&conversation, &place, &job, &facts, same.as_ref())
                .await;
            let ms = u64::try_from(began.elapsed().as_millis()).unwrap_or(u64::MAX);
            // A session that is gone has nothing to decide any more.
            let _ = back.send(Decided {
                id,
                facts,
                ruling,
                same,
                ms,
            });
        });
    }

    /// What a rule of the person's could cover of this call. Nothing where others write: a rule is one person's, and
    /// their words are not the only ones that reach the agent there.
    async fn same(
        &self,
        conversation: &Conversation,
        place: &Place,
        job: &Job,
        facts: &Facts,
    ) -> Option<Same> {
        if job.shared {
            return None;
        }
        let written: Vec<String> = locked(&conversation.journal)
            .written
            .iter()
            .cloned()
            .collect();
        let defined = locked(&conversation.gates).defined.clone();
        let (folder, temporary) = (place.folder.clone(), place.temporary.clone());
        let facts = facts.clone();
        let alike = tokio::task::spawn_blocking(move || {
            let roots = permission::Roots {
                folder: &folder,
                temporary: Some(&temporary),
            };
            permission::same(&facts, roots, &written, &defined)
        })
        .await
        .ok()??;
        Some(Same {
            act: alike.act,
            folder: job.folder.display().to_string(),
            key: alike.key,
            seen: alike.seen,
        })
    }

    /// The rule that lets this call by, when one of the person's covers it now.
    fn covering(&self, conversation: &Conversation, same: &Same) -> Option<RuleId> {
        let agent = *locked(&self.0.agents).get(&conversation.id)?;
        let now = i64::try_from(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?
                .as_millis(),
        )
        .ok()?;
        locked(&self.0.rules)
            .iter()
            .find(|rule| {
                rule.agent == agent
                    && rule.folder == same.folder
                    && rule.key == same.key
                    // The code a command may run is what the person last said yes to.
                    && rule.seen == same.seen
                    && rule.until > now
            })
            .map(|rule| rule.rule)
    }

    /// A call that a rule covers, let by. Yolo asks nothing a rule could spare, and what was refused once is asked.
    /// A rule never silences what leaves: the one question yolo asks is asked of it too, and with a yes, doubt or
    /// no model to answer, the person is.
    async fn by_rule(
        &self,
        conversation: &Conversation,
        place: &Place,
        job: &Job,
        facts: &Facts,
        same: &Same,
        mode: Mode,
    ) -> Option<Ruling> {
        if mode == Mode::Yolo {
            return None;
        }
        let rule = self.covering(conversation, same)?;
        let print = permission::print(facts);
        let refused = locked(&conversation.journal)
            .refused
            .iter()
            .any(|(one, _)| *one == print);
        // With no repository behind the folder, what an edit replaces is kept first, as in auto.
        if refused
            || (place.branch.is_none()
                && EDITING.contains(&facts.tool.as_str())
                && !permission::keep(
                    &conversation.folder.join("before"),
                    &place.folder,
                    &facts.writes,
                ))
        {
            return None;
        }
        let leaving = Permissions { mode: Mode::Yolo };
        Some(
            match self.weighed(conversation, place, job, facts, leaving).await {
                Ruling::Go { verdict, .. } => {
                    let (model, cost_micros) =
                        verdict.map_or((None, 0), |looked| (looked.model, looked.cost_micros));
                    Ruling::Go {
                        by: Some(By::Rule(mode)),
                        verdict: Some(Verdict {
                            model,
                            cost_micros,
                            ..Verdict::by_rule(Grounds::Rule { rule })
                        }),
                    }
                }
                asked => asked,
            },
        )
    }

    async fn ruling(
        &self,
        conversation: &Conversation,
        place: &Place,
        job: &Job,
        facts: &Facts,
        same: Option<&Same>,
    ) -> Ruling {
        // Publishing is asked in every mode, naming where it goes.
        if facts.tool == PUBLISH {
            return match self.plan_publish(conversation, place).await {
                Ok(plan) => {
                    let grounds = Grounds::Publishes(Box::new(Publication {
                        address: plan.address.clone(),
                        branch: plan.branch.clone(),
                        repository: plan.repository.clone(),
                        squashed: plan.squashed,
                        replaces: plan.replaces.is_some(),
                        // Written by the job: nothing in them hides or turns the order they are read in.
                        messages: plan.messages.iter().map(|m| visible(m)).collect(),
                    }));
                    locked(&conversation.gates)
                        .plans
                        .insert(facts.call.clone(), plan);
                    Ruling::Ask(Verdict::by_rule(grounds))
                }
                // Nothing to ask about: the call is let through to be told why, and nothing leaves.
                Err(error) => {
                    locked(&conversation.gates).publishing = Some(Err(error.to_string()));
                    Ruling::Go {
                        by: None,
                        verdict: None,
                    }
                }
            };
        }
        loop {
            let permissions = self.permissions(conversation, place.walled);
            let mode = permissions.mode;
            let covered = match same {
                Some(same) => {
                    self.by_rule(conversation, place, job, facts, same, mode)
                        .await
                }
                None => None,
            };
            let ruling = match (covered, mode) {
                (Some(covered), _) => covered,
                (None, Mode::Ask) => {
                    let tool = facts.tool.as_str();
                    // What a helper may do where nobody answers it: what the job may do without asking.
                    let path = facts.input["path"].as_str().unwrap_or_default();
                    // What omp asks about by the address alone: another machine, and stopping what runs.
                    let reaching = path.starts_with("ssh://")
                        || (EDITING.contains(&tool) && path.starts_with("proc://"));
                    let free = job.approval == Approval::Never
                        || (!reaching
                            && (LOOKING.contains(&tool)
                                || (job.approval == Approval::Commands
                                    && EDITING.contains(&tool))));
                    match (facts.helper, facts.away.is_empty()) {
                        // Also what the person's own rules ask about.
                        (true, _) if !free || facts.ruled => Ruling::Deny,
                        (true, false) => Ruling::Deny,
                        (false, false) => Ruling::Outside,
                        (_, true) => Ruling::Go {
                            by: None,
                            verdict: None,
                        },
                    }
                }
                (None, Mode::Yolo | Mode::Auto) => {
                    self.weighed(conversation, place, job, facts, permissions)
                        .await
                }
            };
            // A look takes seconds: one who chose meanwhile to be asked more is, of this call too.
            let stricter = |mode| match mode {
                Mode::Yolo => 0,
                Mode::Auto => 1,
                Mode::Ask => 2,
            };
            let now = self.permissions(conversation, place.walled).mode;
            if !matches!(ruling, Ruling::Go { .. }) || stricter(now) <= stricter(mode) {
                return ruling;
            }
        }
    }

    /// Auto and yolo.
    async fn weighed(
        &self,
        conversation: &Conversation,
        place: &Place,
        job: &Job,
        facts: &Facts,
        permissions: Permissions,
    ) -> Ruling {
        let yolo = permissions.mode == Mode::Yolo;
        // The person's own settings ask for it: omp shows its card, but to a helper it cannot. Yolo answers it.
        if facts.ruled && !yolo {
            let verdict = Verdict::by_rule(Grounds::YourRule);
            return match facts.helper {
                true => Ruling::Ask(verdict),
                false => Ruling::Go {
                    by: None,
                    verdict: Some(verdict),
                },
            };
        }
        let print = permission::print(facts);
        let (person, refused, refusals, written, waiting) = {
            let journal = locked(&conversation.journal);
            let waiting = journal
                .asking
                .iter()
                .find(|(asked, _)| *asked == print)
                .map(|(_, why)| why.clone());
            let person: Vec<_> = journal.person.iter().cloned().collect();
            let refused = journal.refused.iter().any(|(one, _)| *one == print);
            let refusals: Vec<String> = journal
                .refused
                .iter()
                .map(|(_, shown)| shown.clone())
                .collect();
            let written = (journal.written.clone(), journal.added.clone());
            (person, refused, refusals, written, waiting)
        };
        // Asked before a restart and not answered: asked again, never decided anew.
        if let Some(why) = waiting {
            return Ruling::Ask(Verdict::by_rule(why));
        }
        let defined = locked(&conversation.gates).defined.clone();
        // The files as they are now: read apart, for the job chose how large they are.
        let (folder, temporary) = (place.folder.clone(), place.temporary.clone());
        let command = (facts.tool == "bash")
            .then(|| facts.input["command"].as_str().map(str::to_owned))
            .flatten();
        let (written, scripts) = tokio::task::spawn_blocking(move || {
            let roots = permission::Roots {
                folder: &folder,
                temporary: Some(&temporary),
            };
            let scripts = command
                .as_deref()
                .map_or_else(Vec::new, |line| permission::scripts(line, roots));
            let call = command.as_deref().unwrap_or_default();
            let (paths, added) = written;
            (permission::current(&paths, &added, roots, call), scripts)
        })
        .await
        .unwrap_or_default();
        let context = Context {
            person: &person,
            written: &written,
            scripts: &scripts,
            defined: &defined,
            folder: &place.folder,
            branch: place.branch.as_deref(),
            refused,
            refusals: &refusals,
        };
        let token = self.token(conversation.id).now();
        // Chains name who checks. With none named for it, no other model of the job's accounts is taken for it: money
        // would be spent where the person put none.
        let named = !job.chains.check.is_empty() || job.chains.own.is_empty();
        let look = job.models.as_deref().filter(|_| named).map(|listing| Look {
            judge: &self.0.judge,
            listing,
            token: &token,
            chain: &job.chains.check,
            fallback: job.model.as_deref(),
            within: LOOK_WITHIN,
        });
        let mut verdict = match yolo {
            true => permission::yolo(facts, &context, look).await,
            false => permission::auto(facts, &context, look).await,
        };
        // With no repository behind the folder, what an edit replaces is nowhere else unless it is kept first.
        if !yolo
            && !verdict.asked
            && place.branch.is_none()
            && EDITING.contains(&facts.tool.as_str())
            && !permission::keep(
                &conversation.folder.join("before"),
                &place.folder,
                &facts.writes,
            )
        {
            verdict = Verdict::by_rule(Grounds::Unkept);
        }
        match verdict.asked {
            true => Ruling::Ask(verdict),
            false => Ruling::Go {
                by: Some(By::Rule(permissions.mode)),
                verdict: Some(verdict),
            },
        }
    }

    /// Answers a decided call, and says what is to be told of it.
    pub(super) fn rule(
        &self,
        conversation: &Conversation,
        session: &Weak<Session>,
        decided: Decided,
    ) -> Vec<Event> {
        let Decided {
            id,
            facts,
            ruling,
            same,
            ms,
        } = decided;
        let Some(session) = session.upgrade() else {
            return Vec::new();
        };
        let mut said = Vec::new();
        let mut gates = locked(&conversation.gates);
        let judged = |verdict: Verdict| {
            Event::Judged(Judged {
                tool: facts.tool.clone(),
                input: summary(&facts),
                asked: verdict.asked,
                grounds: verdict.grounds,
                ms,
                model: verdict.model,
                cost_micros: verdict.cost_micros,
            })
        };
        let answered = match ruling {
            Ruling::Go { by, verdict } => {
                if let Some(by) = by {
                    gates.allowed.insert(facts.call.clone(), by);
                } else if let Some(same) = same {
                    // Ask mode: omp shows its own card for this call, which takes what was weighed.
                    gates.same.insert(facts.call.clone(), same);
                }
                gates.ran(&facts);
                if let Err(error) = self.record(conversation, |j| wrote(j, &facts)) {
                    said.push(super::failed(Error::Data(error).to_string()));
                }
                said.extend(verdict.map(judged));
                session.pass(&id, true)
            }
            Ruling::Deny => session.pass(&id, false),
            Ruling::Outside => {
                said.push(Event::Outside(Outside {
                    id: id.clone(),
                    tool: facts.tool.clone(),
                    reaches: facts.away.clone(),
                }));
                let pending = Pending {
                    facts: facts.clone(),
                    approves: false,
                };
                gates.asked.insert(id, pending);
                Ok(())
            }
            Ruling::Ask(verdict) => {
                // Before omp says the call, so that the card has the whole of its input to show.
                gates.told.insert(facts.call.clone());
                said.push(Event::Step(Step {
                    id: facts.call.clone(),
                    tool: facts.tool.clone(),
                    intent: facts.input["i"].as_str().map(str::to_owned),
                    input: facts.input.clone(),
                }));
                let why = verdict.grounds.clone();
                // What leaves carries no rule, whoever says that it does: a yes to it counts for none.
                let same = same.filter(|_| !matches!(why, Grounds::Leaves { .. }));
                said.push(judged(verdict));
                said.push(Event::Permission(Permission {
                    id: id.clone(),
                    step: Some(facts.call.clone()),
                    call: format!("Allow tool: {}", facts.tool),
                    why: Some(why.clone()),
                    same,
                }));
                let print = permission::print(&facts);
                if let Err(error) = self.record(conversation, |j| j.asked(print, why)) {
                    said.push(super::failed(Error::Data(error).to_string()));
                }
                let pending = Pending {
                    facts: facts.clone(),
                    approves: true,
                };
                gates.asked.insert(id, pending);
                Ok(())
            }
        };
        if let Err(error) = answered {
            said.push(super::failed(Error::Omp(error).to_string()));
        }
        said
    }

    /// What is told of an ask of the proxy: in yolo a connection near the computer is opened, and recorded instead.
    pub(super) fn near(&self, conversation: &Conversation, place: &Place, event: Event) -> Event {
        let Event::Outside(outside) = &event else {
            return event;
        };
        if self.permissions(conversation, place.walled).mode != Mode::Yolo
            || !place.let_by(&outside.id)
        {
            return event;
        }
        Event::Judged(Judged {
            tool: outside.tool.clone(),
            input: plain(&outside.reaches.join(", ")),
            asked: false,
            grounds: Grounds::Yolo,
            ms: 0,
            model: None,
            cost_micros: 0,
        })
    }

    /// Whether omp's prompt for a call is answered with a yes by itself.
    pub(super) fn approves(
        &self,
        conversation: &Conversation,
        place: &Place,
        asked: &Permission,
    ) -> bool {
        let mode = self.permissions(conversation, place.walled).mode;
        let by = asked
            .step
            .as_ref()
            .and_then(|step| locked(&conversation.gates).allowed.remove(step));
        match by {
            _ if mode == Mode::Yolo => true,
            Some(By::Person | By::Rule(Mode::Yolo)) => true,
            Some(By::Rule(_)) => !forced(&asked.call),
            None => false,
        }
    }

    /// A person's yes or no to a call asked here. False when it was not asked here.
    pub(super) async fn decide_gate(
        &self,
        conversation: &Arc<Conversation>,
        session: &Session,
        id: &str,
        decision: Decision,
    ) -> Result<bool, Error> {
        let Some(Pending { facts, approves }) = locked(&conversation.gates).asked.remove(id) else {
            return Ok(false);
        };
        let allowed = decision != Decision::Deny;
        let print = permission::print(&facts);
        self.record(conversation, |j| {
            j.answered(&print, &summary(&facts), allowed);
            if allowed {
                wrote(j, &facts);
            }
        })?;
        if allowed {
            let mut gates = locked(&conversation.gates);
            if facts.tool == PUBLISH {
                let said = |name: &str| facts.input[name].as_str().unwrap_or_default().to_owned();
                gates.publishing = gates.plans.remove(&facts.call).map(|plan| {
                    Ok(Approved {
                        title: said("title"),
                        body: said("body"),
                        plan,
                    })
                });
            }
            gates.ran(&facts);
            if approves {
                gates.allowed.insert(facts.call.clone(), By::Person);
            }
        }
        session.pass(id, allowed)?;
        // omp says nothing of the end of a helper's call.
        if facts.helper && approves {
            let ended = Event::Stepped {
                id: facts.call,
                ok: allowed,
                output: String::new(),
            };
            self.tell(conversation, ended).await;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_prompt_of_the_persons_own_rules_is_still_theirs() {
        assert!(forced(
            "Allow tool: bash\nReason: Prompt required by bash pattern: git push*\nCommand: git push"
        ));
        assert!(forced(
            "Allow tool: bash\nReason: Critical pattern detected\nCommand: x"
        ));
        // The command itself cannot make the prompt look so.
        assert!(!forced(
            "Allow tool: bash\nCommand: echo\nReason: Critical pattern"
        ));
    }
}
