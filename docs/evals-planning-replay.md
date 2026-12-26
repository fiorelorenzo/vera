# Evals: replaying past plans

A replay starts from a person's first message, on the code and the board of that day, lets the product plan it with a real
model, and scores what it would propose against the cards the person filed in the end. Run twice, it shows what a change to
the planning skill, the planning tools or the model changes. Everything is in `tools/evals/planning/replay/`.

A replay **files nothing**. A case holds what a person said and filed, so cases and runs live outside the repository; only
invented cases are here (`tools/evals/planning/cases/`).

## Running one

```
node tools/evals/planning/replay/cli.mjs run <case dir> --out <runs>/<label>
node tools/evals/planning/replay/cli.mjs report <runs>/<label>
node tools/evals/planning/replay/cli.mjs report <runs>/<before> <runs>/<after>
```

`PLAN_REPLAY_CASES` names a directory of cases, so that a case can be named by its name. `run` plays the case and scores it
(`--no-score` to play only, `score` to score a saved run again); each case writes `run.json`, `transcript.jsonl` and
`score.json` under `<out>/<case>/`. A report of two runs gives each number side by side, the filed cards only one of them
found, the doubles only the newer one has and the false claims of each.

The models are reached through `omp auth-gateway stdio`, on the credentials and the plan of whoever runs it: the replay reads
and writes no key. `--model` is the planner, `--research` the readers of `repo_research`, `--overlap` the comparison with the
board, `--owner` the scripted person, `--judge` the score; the defaults are in `model.mjs`. `--max-input` and
`--max-judge-input` stop a run or a score once that many input tokens, cached ones too, were read. The price in a report is
the list price of those tokens, not what a subscription is charged.

## A case

```
<case>/case.json     the date, the repositories and their commits, the first message, the later ones, the person's facts
<case>/board.json    the cards that existed then, open and recently closed, with their projects, milestones and labels
<case>/filed.json    the cards filed in the end
<case>/<repo>.git    a bare repository holding the commit (or `files/`, committed when the case runs)
```

`case.json`: `at`, `language`, `project`, `repositories: [{ name, commit, git }]` (empty for work with no code),
`messages: { first, later }`, `facts`. `later` are messages the person sent on their own, delivered one at a time when the
planner has nothing open; `facts` are what they answered when asked, given only to a question they cover.

Loading a case refuses what would give the answer away: a commit newer than the case, a card of the board made after it, or
a card that names a filed one. The run reads a bare repository fetched at the commit, so nothing newer can be read.

### Making a case

`snapshot.mjs` reads Linear (never writes) and makes `board.json` and `filed.json`: `--at`, `--team`, `--initiative` or
`--label` for the cards in scope, `--filed` for the keys filed afterwards, the key in `LINEAR_API_KEY` (or the variable
`--key-env` names). State, title and project are wound back through each card's history. Linear keeps no history of a
description, so it is cut to its start and what names a later card or a later date is taken out: check the board for what
else a later edit may have said. `case.json` is written by hand, from the session: the messages verbatim, the answers as
facts.

Cards archived by the day of the case are kept and marked: the run sees them only where the product asks for archived cards
(the closed ones of the board), and the score judges doubles against all of them.

## What a run is

The planner gets the product's own `planning-a-piece-of-work` skill through a `skill` tool (beside the other skills of
`skills/head` and `skills/shared`), the code reader's tools (`repo_tree`, `repo_search`, `repo_read`, `repo_history`,
`repo_research`) and the planning service's tools (`plan_start`, `plan_note`, `plan_ask`, `plan_status`, `plan_board`,
`plan_propose`), all of them the services' code: the reading of the repository, the research readers, the board reader,
the comparison of the proposal with the board, the proposal's validation and the tracker's checks on where it would go. The
tracker is the case's board, held in memory and read only. A question asked with `plan_ask` is answered by a model that
knows only the case's facts, and the plan goes on with the answer the way the service resumes it; so is a question asked in
the chat. `save_issue` stands for the tracker's connector, so that cards the planner would create at once are seen, and kept
for the score.

### What a replay leaves out

It reuses the services, not a head, so these are not measured:

- **The head itself**: its system prompt and the voice's instructions, its model settings (no effort or thinking is set
  here), deferred tools and `tool_search` (every tool is loaded), context pruning, the agent's memory, project pages,
  `AGENTS.md` loaded into the chat, the other connectors and the voice's subagents.
- **The person's side**: the tree they edit and approve, and what they would change on it. A run ends at the proposal.
- **Web search, artifacts and `present`**: a choice about a screen is asked in words.
- **What runs**: `repo_check`, pull requests, the running installation and any rendered page. A card the person filed after
  looking at a screen or a live log is likely missed, and that says the product cannot see it too.
- **The real tracker**: its connector's fields, the free plan's cap and filing itself.

## The score

| Measure | How |
| --- | --- |
| Cards found, missed, added | A judge matches the proposed cards (and those created at once) with the filed ones by outcome, in full or in part; an added one is marked as asked for or not. Code checks every id it answers |
| False claims about the code | The judge lists what the cards, the notes and the replies state about the code, leaving out what only repeats the person, and checks each with the `repo_` tools at the commit: true, false, imprecise (the point holds, a detail does not) or unverifiable. A verdict counts only when the line it quotes, or the absence it searched, is at the commit; else it is "not proven" |
| Broken citations | Code: every `path:line` in the cards, notes and replies names a file of the commit with that many lines |
| Doubles | The judge reads the whole board of the case, archived cards too, and says which proposed cards repeat one. Code tells a double the plan marked (update or link) from one it did not |
| Questions | How many were asked, in the plan or the chat, how many a fact answered, and how many the code already answers (same evidence check) |
| Tokens, price, time | Of the run, by role; of the judge apart |

The judge is told no run label, model or date, and the cards it reads are named and ordered by their own words, so it cannot
tell which run is newer. It is still a model, and so is the planner: how much either moves between two identical runs has not
been measured, so repeat before believing a difference of a card or two.

## Tests

`tools/evals/planning/replay.test.mjs` runs two invented cases with the model double as planner, person and judge: a perfect
plan, one that misses a card, one that files a card the board holds, one that states something false, the report of two
runs, the commit boundary and the refusal of a case that gives its answer away. It proves what code counts from the models'
answers, not that a real model judges well.
