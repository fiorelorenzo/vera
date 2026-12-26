# Plans

A plan is work a person wants done that lasts longer than one answer: what a voice found, what it asked and was told, what it drew and what it proposes, kept in a project for days. The chat can be closed; an answer given anywhere makes the plan go on by itself in its chat. The `planning` service (`src/services/planning`) holds the plans. `features.planning`, off by default.

## Turning it on

It needs `features.escalation` (the questions reach the person through it), a server entry, its bearer and a voice that mounts it. A plan is started from a chat that is in a project, so it is of use to voices people open in their projects.

```yaml
features:
  escalation: true
  planning: true
servers:
  - name: planning
    transport: { kind: streamable-http, url: http://127.0.0.1:8338/mcp }
    auth: { kind: header, header: Authorization, ref: PLANNING_API_KEY, scheme: Bearer }
    healthcheck: { tool: plan_status, args: {} }
    writeTools: []
credentials:
  PLANNING_API_KEY: planning.token
voices:
  - id: chat
    servers: [planning]
```

With `features.code` and `features.escalation` on, a voice on the `code` server and `features.planning` not written, all of this is there: the feature is on, the server and the credential are added where the file declares none, every voice with the `code` server has `planning` too, and `render` makes the key. `planning: false` turns it off.

`features.artifacts` lets a plan take in the answers given on a drawing; without it that part is absent and the rest works. Filing an approved proposal needs nothing else: it goes to the tracker the project links, or to the project's pages (`features.projects`).

## How a voice plans

The method is the product skill `planning-a-piece-of-work` (`skills/head`, [skills.md](../skills.md)): what to read and verify before answering, what to ask, when to draw, what to check before proposing, what a card holds, and when no plan is needed. Cards a person dictates are not planned: the skill `filing-dictated-cards` says how they are filed at once, after a look at the board, the code and the board's own fields. It is a skill of its own so that a plan does not carry it. The head shows every voice its one-line description, the voice loads the body when a request matches it, and `plan_start` points to it; loading it brings in the deferred tools it names. It works without the planning service too.

`tools/evals/planning/` checks the mechanical half: the tools the skill names exist and fit what one skill may load. Its `requests.json` holds invented requests with what a proposal must ask or state, for a run on a real model: the model double only repeats its script, so it cannot judge a plan.

## A plan

| Field | What it is |
| --- | --- |
| `project`, `by`, `voice`, `conversationId` | from the head's signed identity and the call's own metadata, never from a tool argument |
| `title`, `goal` | what is being planned |
| `stage` | `reading`, `asking`, `drawing`, `proposed`, `filing`, `filed`, `dropped`; it follows from what the plan holds |
| `findings` | claims, each with its sources (`{ repository, commit, path, line }`, `{ repository, commit, command }` for a [check](code-reader.md#running-a-check) run on it, `{ url }` or `{ page }`) and whether it was verified; a claim with no source is not verified |
| `questions` | each with its options, the recommended one, whether it may be skipped, the answer, who gave it and where (`chat` for a question row, `artifact`) |
| `drawings` | the artifacts published from the plan's chat since it started |
| `proposal` | the tree of the cards proposed (see "A proposal"), what was answered and the card each became |
| `requests` | the changes the person asked of the proposal |
| `waitsFor` | `answers`, `drawing`, `approval`, `filing`, `turn` or `stopped` with why (`allowance`, `gone`, `moved`, `drawing`, `error`, `access`, `filing`); empty when the next move is in the chat |

## Tools

| Tool | What it does |
| --- | --- |
| `plan_start` | starts the plan of this chat, or answers the one it has. Loaded with the voice; the others are found by `tool_search` |
| `plan_note` | records findings (or, with `research`, those of a `repo_research` report, by its id), says the voice is drawing, takes back questions no longer needed |
| `plan_ask` | asks up to six questions at once; the voice ends its turn |
| `plan_status` | the plan, or the plans of the project; a card's text only when the voice names it |
| `plan_board` | searches the cards of the project's board, read once for the plan |
| `plan_propose` | proposes the tree, or redoes a part of it by id, beside one of the person's delegated cards, with `features.code` |

A plan never leaves its project: a voice reads and writes it only from a chat of that project, and acts only on the person's own. Naming a plan from another chat of the project moves it there; the voice reads what was answered in the meantime with that call.

## Asking and answering

A question is a question of the head like any other: a file in the gate store, stamped with the plan's person, drawn as a row in the plan's chat, on the project's page, on the new chat screen and on Approvals, and pushed to the phone (one push for the questions asked together, titled by the plan). It never lapses. Only its person can answer it, whatever their role says; two devices answering give one answer.

A drawing that asks is an artifact with questions published from the plan's chat ([artifacts.md](artifacts.md)). Its answers count when the page has sent them into the chat, which is when they can no longer change. Published again, it asks again. Closed or expired with a question unanswered, and nothing else to move the plan, it stops the plan, which says so; Try again tells the voice.

The plan goes on when something new was answered, or a change was asked of the proposal, and every question that must be answered is. Questions that may be skipped are waited for five minutes after the last answer, then taken back and left to the voice. A plan whose questions nobody answers does nothing and costs nothing.

## Going on

1. The service claims the round and writes down, with it, what the voice will be told: the answers, what was found, the drawings.
2. It asks the head (`POST /api/tenant/plan-turn`, with `PLANNING_API_KEY`) where that round stands, as often as it likes. The first time, the head admits one `continue` delivery of its agent trigger service, kept in the database; the delivery is made only of the round, so asking again names the same one.
3. When the delivery runs, the head waits for whatever the chat is answering, follows the chat's newest message, and never runs a round whose note is already there. The turn's input is drawn as a system line, not as words the person wrote.

A restart of the head or of the service at any step loses nothing and runs nothing twice. A turn that ends in the model's refusal (no allowance left in the person's plan, key or credit), in an error or cut off by a restart stops the plan: its person is told once, and nothing more is spent until they press Try again or answer something new. Dropping a plan takes back a turn still waiting for the chat.

A person who can no longer read the project gets no turn, and a chat moved to another project gets none either. A plan that waits is checked once an hour: with its project gone its questions are withdrawn, with its chat deleted or moved it stops and says once where to go on, a new chat of the project.

## A proposal

A tree: the project (new or existing), at most 20 milestones and 100 cards with title, text, points, order and the cards each waits for, what is left out, and on a card the existing one it repeats or touches, with the choice to update it, link it or create anyway. Every card and milestone has an id the voice chose.

The voice writes it with `plan_propose` and redoes a part with the same tool: what it names by id changes in the fields given, a new id adds, `remove` takes away, the rest stays. What is wrong (an unknown id, a circle among what cards wait for, a text too long, too many cards) is answered with what to correct, and nothing is taken.

A list of plans carries no card's text; a page reads the plan it shows.

It is drawn the same in the plan's chat, on the project's page and in Approvals. Its person drops and keeps cards, opens one, edits its title, text and points, moves it, picks what to do with an overlap, and asks in words for a change to a card or to the whole. What they changed is theirs: a redo leaves it and the voice is told. What a redo added, changed or removed since they last looked is marked. A change asked in words starts one turn in the plan's chat, as an answer does. Other members of the project read the tree and change nothing.

Before the button the tree says where the cards go and what that tracker cannot hold. One button says how many cards it creates and updates. It approves the version of the tree the person has looked at: a tree that changed meanwhile is pointed at first, and the service refuses a yes to any version but the newest, or while a change that was asked is not made yet; where its turn failed, the tree says so and offers to try again or to leave the plan as it is, which takes the request back. A yes also sets going a plan that had stopped, since filing needs no chat. The head also gets a question (a row, a push) that says a proposal waits, opens the plan and can only drop it.

## Filing

One yes files the whole plan, as its person (`filing/`).

**Where.** The trackers the project links (`trackerLinks`): the one the voice names (`destination`), else the one whose name is the plan's project, else the first Linear, Jira or GitHub link the person reaches (a GitHub repository's issues before a board). With no linked tracker the plan is written as a page of the project (`plans/<title>-<id>.md`); an installation with neither says so. The tree names the destination (tracker, Linear team, project or repository, new or existing), and a yes is given to it: filing writes there and nowhere else, and stops if the linked project left that team or repository. `beside`, a card of the linked project, is optional: the new cards then take its team, repository and area labels, and milestone or epic, which the tree shows ("Like APP-12, they get …"); a card of any other project is refused. What it has when the person says yes is what they get.

**What each tracker holds**, said on the tree before the yes:

| | Linear | Jira | GitHub |
| --- | --- | --- | --- |
| New project | made, in the linked project's team | one epic that holds the cards, where there are no milestones | not made |
| Milestones | milestones | each an epic | milestones, for who may triage |
| Points | where the team estimates | where the screen has a points field | written on the card |
| Dependencies | blocking relations | `Blocks` links; written on the card where an administrator denies `executeWrite` | issue dependencies |
| Link to an existing card | related | `Relates`, else written on the card | written on the card |
| Labels | the kind's and area's from the team's own | the area's where the board has it; the kind is the issue type | the kind's and area's, for who may triage |

Order is the order the cards are made in. Titles and text are the tree's, in the board's language; what Vera adds (points, links, the line back to the plan) is in the language the cards are written in. A card to update gets a comment with the plan's text for it, and the fields the plan has that it lacks (labels, milestone) and the points; its title and description are never replaced. On a team with area labels, a plan with a new card that would get none is refused to the voice with their names.

**Only cards read from the destination's board are written on.** An overlap is updated or linked to only when the comparison, or a card the voice marked at its own address, found it on the board of the very project or repository the plan goes to (by the tracker's own id, and checked against its address before writing). Any other is shown, and the new card is created.

**Never taken by Vera Code by itself.** A new card goes to the backlog: the Backlog state on Linear, the Backlog status on Jira where the workflow has one, and on GitHub with no label but a kind or an area, so never a ready label.

**Checked before anything is written**: that the person reaches the tracker, that the GitHub App may write issues, that a free Linear workspace has room for the new cards (250 issues not archived), and that GitHub's hourly calls are not nearly spent (then it waits for them). What stands in the way is said on the tree and looked at again on the yes.

**Once.** Each step is written on the plan as it is done. Each card carries its marker (`plan-…/c1`) in a line linking back to the plan (on GitHub also in a hidden comment, on Jira also the plan's label), and is searched by it before it is made: a crash, a lost or late answer or a second process makes nothing twice. A tracker's connector takes no id of the caller's choosing (Linear's `CreateIssue` neither: a client id is the GraphQL API's, which a connector's sign-in does not reach), so the marker is the name. One process at a time holds a plan's filing (a lease of five minutes, renewed at each step). Then everything is read back and compared, the cards written into too (their comment, labels, points, milestone, dependencies) and the links: title, text, points, milestone, labels, dependencies; a second copy that landed late is closed where this filing made it and nobody touched it, else left and listed; what differs is listed on the tree. What was decided and why is also written as a page of the project.

**A failure** stops where it is. A tracker that does not answer is asked again with a growing delay, eight times; a refusal, a sign-in that ended or access lost stops the plan, which says at which card, why and what is missing. Try again goes on from there. A card the tracker refuses can be corrected or left out first.

**Undo**, for a day after filing, or after the last write of a filing that stopped. It touches only what this filing created and nobody has had a hand on since: each card's state and last change are written down when the run that made it ends (also where it stops), and a card is cancelled (closed on GitHub as not planned) only if it still matches, has no delegate and nobody assigned but whom the tracker gave it to as it was made (a Jira default assignee), no comment or link of anybody else's, and the plan's words. A card with nothing written down, as after a crash, stays. On Jira a card goes to a status that says it was not done; where the workflow has none it is listed, never marked done. Its milestones (closed on GitHub) and new project are removed only where the tracker, asked for everything in them, finds nothing else. The rest is listed with why.

**Whose access.** The planning service holds no tracker token. It asks the head (`POST /api/tenant/plan-tracker`, with `PLANNING_API_KEY`), naming the person and the project; the head checks that the person still has access, reads the project's links, and calls the tool on that person's own connector (Linear, Jira), or asks the Settings service, which calls GitHub with that person's own sign-in to the installation's App (`POST /v1/github/tracker-call`). Only the tools a filing uses are run, in the shapes it uses them (`tenantPlanBounds.js`): every write names the plan, goes into the linked project or onto what the plan made, and nothing is deleted or cancelled that the plan did not make. A tool an administrator denied is never run; one that asks in a chat runs, since the yes to the plan is the yes to it. A member of a shared project writes only where their own connector shows the linked project. A plan is never filed as anybody else.

A flat proposal that 1.0.0-rc.90 wrote is read as a tree with no milestones; a yes to its question still counts, and the cards Vera Code had already made for it are kept.

The proposals `code_plan` had put to a person before `plan_propose` replaced it are finished by Vera Code's service: asked, answered while it was down or being created, a yes creates each card once.

## What the board already holds

Each card a proposal adds, or whose title or text a redo changes, is compared with the cards of the trackers the project links (`trackerLinks`), open ones and those closed in the last 90 days, read as the plan's person (`board.mjs`, through the head: nobody else's sign-in is used). The tree shows beside a card the one it repeats or touches, why in a few words, and a suggestion:

| The comparison finds | Suggested |
| --- | --- |
| the same outcome, still open | update it |
| related work with another outcome, or the same outcome done already | link to it |
| only words or a title alike | create |

A card whose work was done already is shown as done with its date and comes unticked, so that it is not filed twice; ticking it creates it. A suggestion never overrides the person: what they chose or ticked stays through every redo. A card that was to be compared and was not (the board not read whole, the model not answering) keeps no suggestion of the comparison and says "not compared"; it is compared again at the next change. Only the plan's person sees which card is meant: the other members see that there is one already, never its title, address or reason.

Neither code nor a model decides alone. Code picks, for each new card, at most five cards of the board that share enough of its words and names (Italian and English words of software work are read as one), and a card with none is not asked about. One model question for each ten new cards judges those pairs, at most three at once and 30 seconds in all, on the research job's model and account of the person, through the websearch service's relay ([websearch.md](websearch.md#the-research-relay)): this service holds no provider's key, so without a research job model nothing is marked. The cards' text is the tracker's: the model is told it is data, and only a verdict on a pair it was asked about is taken. When a tracker is not read or the model does not answer, the proposal is made all the same and the voice is told what was not compared.

The board is read in pages (Linear 50 cards a request with the current tools, Jira 100, GitHub 100), at most 1,000 cards and within 20 seconds of a proposal: the open ones and those closed in the last 90 days, archived or not on Linear (`archiveMode: "all"`), and where the limit leaves some out the read says so. Jira's archive is not searched. It is read again before each tree is offered for a yes, and a card whose words did not change is judged again when one of the board that could be meant has changed since. `plan_board` searches it by words, keys, or open and closed, 15 cards at a time, from a reading kept in memory for ten minutes while the project's links stay the same; it only reads, so the plan stays in its chat, and it needs no plan: any chat of the project searches the board with it, for a card the person dictates, reading the tracker anew each time.

A board of 1,000 cards is at most about 30 requests to Linear or 10 to Jira. A proposal of 100 cards is at most 10 model questions, about 35,000 tokens in and 4,000 out; a redo of one card is one.

`tools/evals/planning/overlap-pairs.json` holds twenty invented pairs and what a model is expected to answer; `overlap.test.mjs` beside it scores the part done in code.

## Who sees what

Everyone who reads the project sees its plans on the project's page, with what they rest on and what was answered. Only the person who started a plan is asked, told, given its chat and drawings, and can edit or approve its proposal, try it again or drop it.

## What it keeps, and erasing a person

| Store | Holds | Erased |
| --- | --- | --- |
| the head's database, `veraplans` | each plan, with its person's user id and email | `erasePerson(userId)` of the service removes their plans (filing state included) and takes back the questions still out; the board kept in memory goes with it |
| the tracker the project links, and the project's pages | the cards a yes made, under the person's own account, and the plan's page | they are the project's work, like any card or page: not removed with the account |
| the gate store | the questions, stamped with the person, and the one that says a proposal waits | answered ones are removed after `gates.resolvedTtlDays` |
| the head's trigger deliveries | the turn's input | with the account, as every delivery |

The backup carries the plans with the head's database.
