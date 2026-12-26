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

`features.artifacts` lets a plan take in the answers given on a drawing, and `features.code` lets it file an approved proposal; without either, that part is absent and the rest works.

## How a voice plans

The method is the product skill `planning-a-piece-of-work` (`skills/head`, [skills.md](../skills.md)): what to read and verify before answering, what to ask, when to draw, what to check before proposing, what a card holds, and when no plan is needed (a dictated card is created at once). The head shows every voice its one-line description, the voice loads the body when a request matches it, and `plan_start` points to it; loading it brings in the deferred tools it names. It works without the planning service too.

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
| `proposal` | the cards proposed beside a delegated card, what was answered and the card each became |
| `waitsFor` | `answers`, `drawing`, `approval`, `filing`, `turn` or `stopped` with why (`allowance`, `gone`, `moved`, `drawing`, `error`, `access`, `filing`); empty when the next move is in the chat |

## Tools

| Tool | What it does |
| --- | --- |
| `plan_start` | starts the plan of this chat, or answers the one it has. Loaded with the voice; the others are found by `tool_search` |
| `plan_note` | records findings (or, with `research`, those of a `repo_research` report, by its id), says the voice is drawing, takes back questions no longer needed |
| `plan_ask` | asks up to six questions at once; the voice ends its turn |
| `plan_status` | the plan, or the plans of the project |
| `plan_propose` | proposes up to 20 cards beside one of the person's delegated cards, with `features.code`: one question, create or drop |

A plan never leaves its project: a voice reads and writes it only from a chat of that project, and acts only on the person's own. Naming a plan from another chat of the project moves it there; the voice reads what was answered in the meantime with that call.

## Asking and answering

A question is a question of the head like any other: a file in the gate store, stamped with the plan's person, drawn as a row in the plan's chat, on the project's page, on the new chat screen and on Approvals, and pushed to the phone (one push for the questions asked together, titled by the plan). It never lapses. Only its person can answer it, whatever their role says; two devices answering give one answer.

A drawing that asks is an artifact with questions published from the plan's chat ([artifacts.md](artifacts.md)). Its answers count when the page has sent them into the chat, which is when they can no longer change. Published again, it asks again. Closed or expired with a question unanswered, and nothing else to move the plan, it stops the plan, which says so; Try again tells the voice.

The plan goes on when something new was answered and every question that must be answered is. Questions that may be skipped are waited for five minutes after the last answer, then taken back and left to the voice. A plan whose questions nobody answers does nothing and costs nothing.

## Going on

1. The service claims the round and writes down, with it, what the voice will be told: the answers, what was found, the drawings.
2. It asks the head (`POST /api/tenant/plan-turn`, with `PLANNING_API_KEY`) where that round stands, as often as it likes. The first time, the head admits one `continue` delivery of its agent trigger service, kept in the database; the delivery is made only of the round, so asking again names the same one.
3. When the delivery runs, the head waits for whatever the chat is answering, follows the chat's newest message, and never runs a round whose note is already there. The turn's input is drawn as a system line, not as words the person wrote.

A restart of the head or of the service at any step loses nothing and runs nothing twice. A turn that ends in the model's refusal (no allowance left in the person's plan, key or credit), in an error or cut off by a restart stops the plan: its person is told once, and nothing more is spent until they press Try again or answer something new. Dropping a plan takes back a turn still waiting for the chat.

A person who can no longer read the project gets no turn, and a chat moved to another project gets none either. A plan that waits is checked once an hour: with its project gone its questions are withdrawn, with its chat deleted or moved it stops and says once where to go on, a new chat of the project.

## A proposal

`plan_propose` asks one question with the cards' titles. On a yes the service asks Vera Code's service, the one holder of the trackers' tokens, to create them one at a time (`plan-card` on its head API), each under an id made of the plan and its place, so a lost answer or a restart makes no second card. Each card gets the labels a finding's card gets ([code.md](code.md), "What a run finds"), from the `kind` and `area` the voice names; a plan with a card that would get no area, on a team that has area labels, is refused with their names before anyone is asked. A tracker that does not answer is asked again with a growing delay; one that refuses stops the plan until Try again.

The proposals `code_plan` had put to a person before `plan_propose` replaced it are finished by Vera Code's service: asked, answered while it was down or being created, a yes creates each card once.

## Who sees what

Everyone who reads the project sees its plans on the project's page, with what they rest on and what was answered. Only the person who started a plan is asked, told, given its chat and drawings, and can try it again or drop it.

## What it keeps, and erasing a person

| Store | Holds | Erased |
| --- | --- | --- |
| the head's database, `veraplans` | each plan, with its person's user id and email | `erasePerson(userId)` of the service removes their plans and takes back the questions still out |
| the gate store | the questions, stamped with the person | answered ones are removed after `gates.resolvedTtlDays` |
| the head's trigger deliveries | the turn's input | with the account, as every delivery |

The backup carries the plans with the head's database.
