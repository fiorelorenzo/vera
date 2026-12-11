# Project status updates

Detail of `skill://filing-linear-issues`. An update answers "where does this stand" without
reading the issue list. It exists on every plan and costs no issue.

## The three moments

They always get one, and a run that leaves one out has a defect, the same as an issue filed
with no project:

1. **The project starts.** It moves to `started`. What it delivers, and the first card.
2. **A milestone merges or a release ships.** What landed, the health word and why, the next
   visible thing.
3. **The last card is Done.** The closing update: what was verified and on which surface, and
   the project moved to Completed in the same step. If it must stay open, the update says what
   keeps it open (recurring work, a release still to come).

Between those, write one when something changed that a reader would not infer from the issue
list: a milestone slipped, the health changed, a decision was taken. An update that only
restates the board is noise, but the three moments are never skipped on that argument.

Three sentences: what moved, the health word (`onTrack`, `atRisk`, `offTrack`) and why, the
next visible thing. Written in the workspace's own language.

## Writing one

- `save_status_update` with `type: "project"`, the project id in a key called `project`, and
  `health`. Omitting `type` fails on `type: is required`; `projectId` fails on `project is
  required when creating a project status update`.
- Whoever merges the last open card writes the closing update, because a worktree agent never
  sees the other cards merge. List the project's cards neither Done nor Canceled (with
  `includeArchived: true`); nothing left means yours was the last. A project that still has
  open cards gets no update from that run.
- Claims in an update come from the cards, the PRs and a command, never from a title. A card
  closed by a merge is not proof that a deploy ran: check the tag, the run or the URL.
- Linear's issue queries leave out archived cards, and a Done card archives days after it
  closes. Count with `includeArchived: true`, or a finished project reads as one with no
  cards and an update says so.
- A project that is not Completed although every card is Done or Canceled and each milestone
  has cards is stale: complete it, or write an update whose body starts with `Held open:` and
  says what keeps it open. A rule nobody measures stops being followed.
