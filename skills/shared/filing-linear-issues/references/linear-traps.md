# Linear traps, and auditing a workspace through the MCP server

Detail of `skill://filing-linear-issues`. Several are the same shape: **a write returns success
and does nothing**, so the safe habit is to read the field back.

## On write

- **`milestone`, not `projectMilestone`.** `save_issue` takes `milestone` (name or id).
  `projectMilestone` is what the issue reads back as, so writing the name you just read looks
  right: it is accepted, dropped and reported as success. If an issue you just filed audits as
  having no milestone, suspect the field name before the milestone. A third spelling,
  `projectMilestoneId`, belongs to the raw API's `IssueUpdateInput`, and a project's own field
  is `projectMilestones`.
- **`milestone` is accepted on write and not echoed by `get_issue`.** Verify through
  `list_milestones` or the project's milestone progress.
- **One label per group, and the rest of the write is dropped.** A family that must allow two
  values at once (areas in a monorepo) cannot be a group; `type` and `repo` want exactly one.
  The raw API refuses a same-group clash outright (`labelIds not exclusive child labels`); the
  MCP surface drops one silently. On update an exclusive group is replaced, not unioned.
- **Label names are case-insensitive workspace-wide, and retiring one does not free the name.**
  Creating `feature` beside the default `Feature` resolves onto the default. Reuse the
  colliding label: `save_issue_label` with its `id`, the new lowercase `name` and the `parent`
  group (restore it first if it was retired). Linear's three defaults are `Improvement`,
  `Feature` and `Bug`, so `feature` and `fix` versus `Bug` is where this bites.
- **A `null` is silently ignored on several fields.** `parent: null` on a label answers
  unchanged, so a label cannot leave a group from this surface; `assignee: null` leaves the
  assignee. A retired group still parents its children while hidden from the settings list.
  Decide group versus flat before creating a label family: the only way back is deleting the
  group, which takes the children with it.
- **Bulk writes keyed on identifiers (`ABC-12`) have landed on the wrong issue** (all
  successes, payloads shuffled). Resolve to uuids first, send project, milestone and label
  ids rather than names, and read back. Names are a convenience for one-off calls.
- **Linear rewrites the markdown you write**: a blank line after a heading, `* item` for
  `- item`, a bold span wrapped across lines split in two, a bare domain turned into a link,
  inline code inside bold split out, table separators normalised. A description never compares
  byte for byte, so a sync script compares a canonical form and the source avoids the
  constructs that change rendered text.
- **There is no tool that deletes an issue.** Throwaway issues are set to a `canceled` status
  and left for the archive.
- **The GitHub connection moves issue states on its own** (PR activity drives the workflow
  state). Do not build a status sync; check the field before concluding a state is wrong.

## On read

- **`includeArchived` decides whether a project reads as finished.** `list_issues` filtered by
  `project` defaults to `includeArchived: false`; a project whose issues already archived
  answers an empty call that reads like nobody touched it. Requery with `includeArchived:
  true` before trusting a project's `status` or a milestone's `progress`. A project whose
  issues are all `Canceled` or `Duplicate`, with nothing `Done`, shipped nothing and is itself
  `Canceled`, not `Completed`.
- **A graph query that batches several top-level collections is refused for complexity, not
  size** (`Query too complex ... Maximum allowed complexity: 10000`, a 400 that reads like a
  malformed query). One collection per request, `first: 50` when nodes carry long text.
- **`Project` has no `milestones` field**: asking for it dies with `Cannot query field
  "milestones"`, which in a script that only prints results looks like a project with none.

## Auditing without a script

Everything runs on `list_issues`:

```
list_issues { limit: 100, cursor: <from the previous page>,
              fields: ["title","project","projectMilestone","priority","labels","statusType"] }
```

Drop `statusType` `completed` and `canceled`, then flag an issue when `project` or
`projectMilestone` is null, `priority.value` is 0, it has no `area:` label, or it carries
anything other than exactly one `type` and one `repo` label (skip the `repo` check in a
workspace with no such group). Empty output is the passing state. Four traps:

- The response is double-encoded: `{ "text": "<json string>" }` needs a second parse.
- Paging lives inside that payload (`hasNextPage`, `cursor`). One call audits one page and
  quietly looks clean.
- `limit: 250` with that field list is truncated mid-array and fails to parse like a malformed
  response. Page at 100.
- Labels come back flat, without their group: only `area:` carries a prefix. Build the `type`
  and `repo` sets from the workspace's own label groups (`isGroup`, `parent` on the raw API)
  and never hardcode one workspace's taxonomy: a predicate that flags every issue is a bug in
  the query, not a catastrophe in the workspace.

An active-issues listing never sees an issue filed and closed inside the same run. Also fetch,
by identifier, every issue the run filed, whatever state it ended in.
