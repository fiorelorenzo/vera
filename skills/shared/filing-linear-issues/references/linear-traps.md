# Linear traps, and auditing a workspace through the MCP server

Detail of `skill://filing-linear-issues`. Several are the same shape: **a write returns success
and does nothing**, so the safe habit is to read the field back.

## On write

- **A write takes `milestone`, a read answers `projectMilestone`.** `CreateIssue` and
  `UpdateIssue` take relations as objects (`project: { id }`, `milestone: { id }`, `parent:
  { id }`). If an issue you just filed audits as having no milestone, suspect the field name
  before the milestone; `projectMilestoneId` is the raw API's spelling.
- **One label per group, and the rest of the write is dropped.** A family that must allow two
  values at once (areas in a monorepo) cannot be a group; `type` and `repo` want exactly one.
  The raw API refuses a same-group clash outright (`labelIds not exclusive child labels`); the
  MCP surface drops one silently. On update an exclusive group is replaced, not unioned.
- **Label names are case-insensitive workspace-wide, and retiring one does not free the name.**
  Creating `feature` beside the default `Feature` resolves onto the default. Reuse the
  colliding label: `UpdateIssueLabel` with `label: { id }`, the new lowercase `name` and the
  `parent` group (`RestoreIssueLabel` first if it was retired). Linear's three defaults are `Improvement`,
  `Feature` and `Bug`, so `feature` and `fix` versus `Bug` is where this bites.
- **A `null` is not a way to clear a field.** Read the field back after trying: a label that
  cannot leave its group and an assignee that stays put both answered success. A retired group
  still parents its children while hidden from the settings list. Decide group versus flat
  before creating a label family: the way back is deleting the group, which takes the children
  with it.
- **Bulk writes keyed on identifiers (`ABC-12`) have landed on the wrong issue** (all
  successes, payloads shuffled). Resolve to uuids first, send project, milestone and label
  ids rather than names, and read back. Names are a convenience for one-off calls.
- **Linear rewrites the markdown you write**: a blank line after a heading, `* item` for
  `- item`, a bold span wrapped across lines split in two, a bare domain turned into a link,
  inline code inside bold split out, table separators normalised. A description never compares
  byte for byte, so a sync script compares a canonical form and the source avoids the
  constructs that change rendered text.
- **Cancel rather than delete.** `DeleteIssue` exists and asks first where the workspace's
  rules say so; a throwaway issue is set to a `canceled` status and left for the archive.
- **The GitHub connection moves issue states on its own** (PR activity drives the workflow
  state). Do not build a status sync; check the field before concluding a state is wrong.

## On read

- **`archiveMode` decides whether a project reads as finished.** `ListIssues` with `view: {
  type: "Project", projectId }` lists only `active` issues by default; a project whose issues
  already archived answers an empty call that reads like nobody touched it. Requery with
  `archiveMode: "all"` before trusting a project's `status` or a milestone's `progress`. A project whose
  issues are all `Canceled` or `Duplicate`, with nothing `Done`, shipped nothing and is itself
  `Canceled`, not `Completed`.
- **A graph query that batches several top-level collections is refused for complexity, not
  size** (`Query too complex ... Maximum allowed complexity: 10000`, a 400 that reads like a
  malformed query). One collection per request, `first: 50` when nodes carry long text.
- **`Project` has no `milestones` field**: asking for it dies with `Cannot query field
  "milestones"`, which in a script that only prints results looks like a project with none.

## Auditing without a script

Everything runs on `ListIssues`:

```
ListIssues { view: { type: "All" }, archiveMode: "active", limit: 50, skip: <50 per page>,
             select: <title, project, projectMilestone, priority, labels, status> }
```

The field names of `select` come from `DescribeEntityTypes`; an unknown one is refused. Leave out
completed and canceled issues, then flag an issue with no project or no milestone, priority 0, no
`area:` label, or anything other than exactly one `type` and one `repo` label (skip the `repo`
check in a workspace with no such group). Empty output is the passing state. Three traps:

- `limit` stops at 50: page with `skip` until `page.hasMore` is false. One call audits one page
  and quietly looks clean.
- Labels may come back without their group: only `area:` carries a prefix. Build the `type` and
  `repo` sets from the workspace's own label groups (`ListIssueLabels` with `includeGroups`) and
  never hardcode one workspace's taxonomy: a predicate that flags every issue is a bug in the
  query, not a catastrophe in the workspace.
- An active-issues listing never sees an issue filed and closed inside the same run. Also fetch,
  by identifier (`RetrieveEntities`), every issue the run filed, whatever state it ended in.
