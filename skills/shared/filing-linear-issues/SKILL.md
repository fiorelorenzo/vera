---
name: filing-linear-issues
description: Use when an issue is about to be filed, parented, moved to another status, commented on or closed in Linear, when a project, milestone or initiative has to be chosen, or when a project needs a status update.
metadata:
  audience: shared
---

# Filing and keeping Linear issues true

The workspace's own conventions outrank this skill: the repo's `AGENTS.md` section on its
tracker, and the label groups, templates and projects the workspace already has. Read them
before the first write (`ListIssueLabels`, `ListIssueTemplates`, `ListProjects`). What follows
is the shape they are normally a variant of, plus the traps that cost a debugging round each.
The tool names are those of Linear's own MCP server; a workspace whose server still lists the
former `list_projects` or `save_issue` takes the same content under those names.
Linear is the durable record of a run: what was asked, the branch, the PR and the evidence
hang off one card. It is a record, never a trigger: no label, state or comment starts or
resumes work, and nothing polls the board. Work starts from Vera.

## Where work belongs

- **Initiative = the product** (permanent). **Project = a release**: finite, closable, moved
  to Completed when its last card is Done. **Milestone = a workstream inside a release**: it
  is not an issue, costs no slot and shows progress by itself.
- A **parent issue** is only for one deliverable that splits into sub-deliverables inside a
  single run's reach. An epic modelled as an issue duplicates what a milestone already is.
- **Never turn an area into a project** (infrastructure, models, connectors): an area never
  closes, so its closed issues never archive. A long-lived repo is an initiative, not a
  never-completed project. Work that belongs to no release can sit in the workspace's
  unscheduled-scope project, or in none.
- Where a decision between these is not obvious: `skill://filing-linear-issues/references/board-structure.md`.

## What every issue carries, in the same create call

`CreateIssue` takes parent, project, milestone, labels, priority and estimate at once. An issue
that needed a follow-up call to be complete is an issue that will sometimes stay incomplete.
Where the workspace has the group, an issue carries:

- **a project and a milestone**, no exceptions: an issue filed in the middle of another
  issue's run is not exempt. When no milestone fits, create one in the project that owns the
  work; never leave the issue loose;
- a **priority** (a field, not a label) and an **estimate** (switch the team's scale on first,
  see the traps);
- **exactly one `type` label**, exactly one `repo` label where the workspace has that group,
  and at least one `area:` label from the repo's own vocabulary (its `AGENTS.md` lists it);
- an **observable outcome** in the body, never a list of files to touch, and a body that
  stands alone: a fresh agent in a clean worktree, with no access to this conversation,
  can act on it;
- **the language the workspace decided**, in title, body, project, milestone and label
  description alike. It is the language of the workspace's existing issues, not the language
  the current conversation happens to be in.

File through the Linear server's `CreateIssue`, with the project, milestone, priority and
labels set in that same call: a call that leaves one of them out files a loose issue.

## Names and bodies

Every title, project and milestone is a verb and the work it does, under 80 characters, one
clause (or two when the second only names what makes the first visible). No `type(scope):`
prefix on a card (commits and PR titles keep Conventional Commits), no product prefix or `vN`
on a project, no state word. The body fits one screen: **Observed.** **Needed.** **Done when.**
(one line), and **Not here.** or **Adjacent.** when they speak, two or three sentences each.
Use the workspace's template for the body shape.

## Status is a claim about reality

- `In Progress` before the first line of code, not after. Work with no card gets one first.
- `In Review` only once its PR is open. The GitHub connection links the branch by itself, and
  that link is not a state change, so move the card unless the repo says its automation is on.
- `Done` only once merged and verified, never when the code is written. Close with evidence:
  run ids, the merge sha, test counts, what you opened and saw. "Done" alone is not evidence.
- Something real and out of scope found mid-run becomes a new card in the same project and
  milestone, with a line on the current card naming it. Never a second fix in the same branch.
  Where a note is all the session can send, `tell_owner` carries title, body, project and
  milestone so the card can be filed whole.

## Comments

Comment when a reader would want to know: a decision taken, a blocker hit, a scope change, a
finding that invalidates the card as written. One comment per meaningful turn, never one per
commit and never "working on it". Two or three sentences plus the evidence bullets.

A comment written through the owner's key is the owner's own, and Linear never notifies the
author of an action. So a comment is the card's history and reaches nobody. A question, or
anything the owner has to see, goes through Vera's channel (`tell_owner`, or the
blocking question of an agent), never through a comment.

## Read it back

Several writes return success and do nothing, so a write you depend on is read back:

- `CreateIssue` and `UpdateIssue` take `project`, `milestone` and the other relations as objects
  (`milestone: { id }`); the issue reads the milestone back as `projectMilestone`, which is not
  what a write takes.
- Only one label per group survives on an issue. Decide group versus flat before creating a
  family.
- Label names are case-insensitive workspace-wide: creating `feature` beside Linear's
  default `Feature` resolves onto the default.
- Estimates written while the team's scale is off are stored and never shown.

All of them, and the credential-free audit: `skill://filing-linear-issues/references/linear-traps.md`.

**A run that filed issues ends by reading them back**: every issue it created, whatever state
it ended in (an issue filed and closed in the same run never shows in an active listing), with
project, milestone, priority, labels and language checked. A subagent that filed on your behalf
did not inherit the duty.

## Before anything bulk, and when a project moves

- A free workspace stops creating issues at its cap (250 non-archived issues, 2 teams) with a
  bare `usage limit exceeded`. A closed issue holds its slot until archived. Count with an
  unfiltered paged query, never with an active-only filter:
  `skill://filing-linear-issues/references/plan-cap.md`.
- **Three moments always get a project status update**: the project starts, a milestone merges
  or a release ships, the last card is Done. Three sentences. Shape and traps:
  `skill://filing-linear-issues/references/project-updates.md`.
- Count cards with `archiveMode: "all"`: a finished project whose cards archived answers an
  empty call that reads like nobody touched it.
