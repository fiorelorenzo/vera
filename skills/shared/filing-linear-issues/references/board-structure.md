# Choosing between initiative, project, milestone and parent issue

Detail of `skill://filing-linear-issues`.

## From another tracker

| Elsewhere | In Linear | Why |
| --- | --- | --- |
| a repo, or a product | an **initiative** | permanent by nature |
| a release, a body of work with an end | a **project** | finite and closable, so its issues can archive |
| a group of people | a **team** | a team is people, not a body of code |
| an epic issue with children, or a milestone | a **project milestone**, or a parent issue | a milestone is not an issue, so it costs no slot |
| a `type:*` label | a **template** | the type decides the body shape |
| a `priority:*` label | native **priority** (0 to 4) | a field, not a label |
| an `area:*` label | a label | the one label family that survives |
| a status column | the **workflow state** | native |
| an effort field | the native **estimate** | the scale has to be switched on first |
| a project update post | a **project status update** | |

## The mistakes that get made anyway

**Thematic projects.** A backlog written from a spec arrives grouped by area, and turning those
groups into projects feels natural. A project has to be closable and an area never closes. The
shape that holds is initiative = the product, project = a release, milestone = a workstream
inside the release, plus one unscheduled-scope project per initiative. Remapping is cheap
(an issue identifier is team-scoped and survives a project move) as long as the script matches
issues team-wide by title and not inside the target project: matched per project, the same run
creates a duplicate of every issue it meant to move.

**A permanent project for a permanent repo.** A project that is never completed keeps all of
its closed issues out of the archive for good, and its `progress`, `targetDate`, `health` and
`completedAt` stop meaning anything. Below roughly 20 closed issues a month one permanent project
is fine and the initiative is ceremony; above that, use an initiative over finite projects.

**Milestones, not epic issues.** An epic issue costs a slot and needs a second call to parent
its children. Keep parent issues for one deliverable that really splits into sub-deliverables
inside a single run.

## Mechanics

- The MCP surface has no tool that creates an initiative (`save_project` attaches one with
  `addInitiatives`, `list_projects` filters by one). Initiatives are created once, by hand or
  through the API; automation only creates projects and issues.
- Initiatives are behind a workspace feature toggle, not behind the plan: a disabled *New
  initiative* button reads like a plan limit and is not one (Settings, Features, Initiatives).
- A project milestone name is capped at 80 characters; a longer one fails with a bare
  `Argument Validation Error`. Shorten the name deliberately rather than truncating mid-word.
- The **estimate** scale is off by default and the API stores a value written to it anyway, so
  a field reads filled from the API and empty in the UI. Switch it on first
  (`teamUpdate(id, input: { issueEstimationType: "fibonacci" })` or the team's settings) and
  read it back. Map the repo's own effort words onto the scale the workspace already uses.
- A team's `key` is writable: rewriting it renames every identifier at once with the numbers
  intact. A script that finds its team by key finds nothing afterwards and will create a second
  team, so a rename needs an explicit previous-key input.
- Project statuses and issue statuses are two different settings pages. A `started` state such
  as `In Review` (where an issue sits while its PR is open) belongs to the team's issue
  statuses, not to the project statuses page.
- Project members are not a `save_project` field (an invented `addMembers` is accepted and
  ignored). The UI adds them, and the API's `projectCreate` accepts `leadId` and `memberIds`.
  Every project should carry a lead.
- Board state from another tracker does not travel with the issue: a GitHub Project's status
  and effort live on the board item, so a migration that reads only the issues lands everything
  in the default status. Read the item fields separately and apply them after.
