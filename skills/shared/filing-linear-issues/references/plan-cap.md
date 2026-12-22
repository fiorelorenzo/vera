# The free-plan ceiling, archiving, and what is missing

Detail of `skill://filing-linear-issues`. Plan limits change: confirm against the workspace's
own billing page when the answer matters.

Exceeding the cap does not degrade, it stops issue creation, and the refusal is a bare `usage
limit exceeded` from `issueCreate` that names nothing. The free plan allows **250 issues** and
**2 teams**.

**The 250 counts every non-archived issue, not the active ones.** A closed issue keeps its slot
until it is archived, a third state the active/closed reading does not have. An audit query that
filters out completed and canceled states can report 142 active in a workspace that holds 275
non-archived, with creation already failing. The number to watch is the unfiltered page count:

```graphql
{ issues(first: 250, after: <cursor>) { pageInfo { hasNextPage endCursor } nodes { identifier } } }
```

**Manual archiving exists**, contrary to Linear's own documentation: `issueArchive(id:)`
returns `success: true`, is reversible (`issueUnarchive`), and took a workspace from 275 to 201
in one pass. Archived issues stay readable through `includeArchived` (`archiveMode: "all"` on the MCP server). It is the lever for a
full free workspace, not a rewrite of the backlog.

Auto-archiving works as documented, and it is why the count creeps:

- A closed issue archives only after it has stayed closed for the team's auto-archive period
  (documented default: one month).
- **An issue inside an unfinished project, or an open cycle, never archives.** A project at
  100% progress is not closed: its state stays `backlog` or `planned` until somebody sets it
  to `completed`. `projectUpdate(state: "completed")` and `issueArchive` are two separate acts,
  and both are the run's to make.

The steady-state count is roughly open issues, plus issues closed per month times the
auto-archive period, plus every closed issue whose project was never marked complete. The last
term is unbounded, which is why it is the one that fills a workspace.

Plan-gated features worth knowing before designing around one: pull-request review inside
Linear and the `Releases` feature are on a higher plan than free, so PRs are reviewed on the
git host and a release is modelled as a project or milestone. Projects, milestones, cycles,
initiatives, project status updates, the API and webhooks work on free. A fresh workspace has
no templates; an empty `ListIssueTemplates` means nobody created any, not that they are unavailable.
