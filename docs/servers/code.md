# Vera Code

Vera Code works the tracker cards a person delegates to Vera, and where a project says so its ready cards, on that person's own machines (`docs/decisions.md`, "Vera Code will work delegated tracker cards"). This page is its service: the one holder of a tracker's tokens, of the claims and of the queue. A card delegated to the Vera agent in Linear is received, answered and queued here, and one of those machines runs it ("Runners"). How Linear's agent sessions and webhooks behave, as measured, is in `linear-agent-sessions.md`.

Settings, Code edits its projects, models, limits and delivery (`docs/decisions.md`). It offers the models a run can call (of an Anthropic or OpenAI key, or a Claude or ChatGPT plan), written as a run takes them, and as a project's token no key of the installation's own, which the Settings service refuses too. It reads two things from this service through the head (`GET /api/tenant/code/setup`, `settings.read`): whether each tracker answers, and, for who holds `users.manage`, the paired machines with whether each is online and how many cards it holds (`GET /status`).

## Where it runs

| | |
| --- | --- |
| Compose service | `code` (container `vera-code`, profile `code`), on `features.code` (default off). Always on while the flag is on: a tracker wants an answer to a webhook within seconds |
| Code | `src/services/code/` |
| Port | 8329 on `127.0.0.1` (`code.port`) |
| State | `VERA_STATE_DIR` under the services' home (`.local/state/vera/<tenant>/code/`), carried by the installation's backup |
| Health | `GET /health`, which the container's healthcheck and so `veractl doctor` read; `GET /status` for its trackers and runners |

With the flag off the compose project has no profile, no variable and no container of it, and it is given no credential.

## Configuration in `tenant.yaml`

```yaml
features:
  code: true
code:
  installations:
    - id: personal-linear
      tracker: linear
      app:                       # Vera's own app in that workspace; each a name in `credentials`, never the value
        clientId: LINEAR_CLIENT_ID
        clientSecret: LINEAR_CLIENT_SECRET
        webhookSecret: LINEAR_WEBHOOK_SECRET
      delegators:                # optional: who may start work, by the address of their Linear account. Unset, the owner alone
        - { email: owner@example.com }
        - { email: ada@tracker.example.com, person: ada@example.com }   # `person` when their Vera address differs
      archiveDone: { at: 240, downTo: 220 }   # optional, for a plan with a cap on unarchived cards
  projects:
    - id: app
      installation: personal-linear
      team: APP                  # optional: the Linear team key of this project's cards; unset, those no other project names
      # label: repo/app          # optional: when several projects share a team ("Which project a card is")
      repos:
        - { repo: example/app, branch: main }
      credential: GITHUB_TOKEN_APP
      takeReady: false           # optional: take the project's ready cards without anybody delegating them ("Ready cards")
      checks: [pnpm test]        # optional: run on the last commit of a handoff
      proofs: { ui: screenshots } # optional
      ci: true                    # false for a repository with no checks on GitHub
      memoryMb: 12000             # optional: what a run needs; only a machine with as much takes it ("Which machine takes a card")
      runners: [desk, laptop]     # optional: the machines that take these cards first, by their name in Vera
      pays: { provider: claude }  # optional: the provider a run's calls are spent on, on a plan with `account` for one account
      findings: { feature: ask, improvement: never }   # optional: what happens to what a run finds, per kind
      delivery:                   # optional: these are the defaults, but for the triggers
        merge: auto
        method: merge
        preview: { trigger: branch:preview, mode: auto }
        production:
          trigger: workflow:deploy.yml
          mode: ask
          verify: { check: "https://app.example.com/health" }   # optional: see "Verification"
credentials:
  LINEAR_CLIENT_ID: linear.client-id
  LINEAR_CLIENT_SECRET: linear.client-secret
  LINEAR_WEBHOOK_SECRET: linear.webhook-secret
  GITHUB_TOKEN_APP: github-app.token
```

The service is given a copy of the credentials its installations and projects name and no other, and the head's environment carries none of them (one that a server or a provider also names stays the head's as any other). A GitHub App's private key is its PEM file as GitHub gave it.

### Which project a card is

A project takes the cards of a tracker's team (`team`; the Jira project's key in Jira). A workspace with one team for several repositories tells them apart by a label: each of those projects names one with `label`, by its name, or `group/name` for a label of a group, as `repo/app`. Names are compared without regard to case. Then:

| The delegated card has | What happens |
| --- | --- |
| the label of one project of its team | it is that project's |
| none of them | refused in the session (in Jira, on the status comment), with the labels named; nothing is queued |
| two or more | refused the same way |

Projects that share a team need a label each, and no two the same: a configuration that leaves a card with two possible projects does not load. A project with a `label` takes only cards that carry it, also when it is alone on its team. Without labels a team has one project. The card's project is chosen when it is delegated: a label changed later moves nothing. A GitHub project takes no label, since an issue is its repository's.

## Vera's app in Linear

One OAuth application per workspace, made by an administrator in Linear's settings (API, New OAuth application):

| Field | Value |
| --- | --- |
| Name and icon | how the agent appears in Linear |
| Redirect URI | `http://localhost/vera/linear` (nothing listens there: the address is copied from the browser) |
| Public | off: private to the workspace |
| Webhook URL | `https://<domain>/hooks/linear` |
| Webhook categories | Agent session events, Inbox notifications, Permission changes; Issues too where a project takes ready cards, which only makes it quicker |

Its client id, client secret and webhook signing secret go into the three credentials, then `veractl up`. Installing it is one command, run twice:

```sh
docker exec -it vera-code node src/services/code/linear-app.mjs connect personal-linear            # prints the page to open
docker exec -it vera-code node src/services/code/linear-app.mjs connect personal-linear '<address the browser was sent to>'
```

The first prints the authorization page (`actor=app`; scopes `read,write,app:assignable,app:mentionable`), where the administrator picks the teams the app may see. The tokens are the service's own file, sealed under a key derived from the client secret, so a copy of the state alone holds no usable token. An access token lasts a day: it is renewed when it has less than an hour left, or when Linear refuses it, one renewal at a time, because each one replaces the refresh token. A new client secret means connecting again. With `archiveDone`, the count covers only the teams the app may see.

## Setting it up from Settings

An administrator (`settings.write`, `credentials.write` and `users.manage`) sets the service up from Settings, Code: the keys, the GitHub App,
the delivery tokens and the voices are written by the Settings service (`docs/servers/settings.md`, "Setting up Vera Code"), and the service
starts again with them. The app in Linear then has `https://<domain>/api/tenant/code/linear/callback` as a redirect URI, beside or instead of
the command line's `http://localhost/vera/linear`.

Connecting it is a trip through the browser, held by the service (`src/services/code/setup.mjs`, asked by the head with its key in the person's
name, `POST /head/setup/<op>`):

The trip starts only on the installation's main domain, where Linear sends the browser back; from a domain alias `linear/start` answers
`main_domain` with the address to use.

1. `linear/start` answers the approval page of Linear for an installation, with a state of its own, kept in memory for that person and for the
   value the head put in the browser's HttpOnly cookie.
2. Linear sends the browser to the head's `/api/tenant/code/linear/callback`, which holds no session and does nothing but hand `state`, `code`
   and `error` to the Settings page in the address's fragment.
3. The page, signed in, asks `linear/finish`. The state is spent whatever happens: it works once, within ten minutes, for the person who
   started and in the same browser. The answer is `connected` with the workspace, or `denied`, `keys` (Linear refused the client id or secret)
   or `unreachable`.

`checks` answers what Settings cannot read from the tenant file: whether each app is connected, when a delivery last arrived that no signing
secret signed (kept in memory), and of GitHub whether the App's key is taken, and per repository whether the App is installed, whether a
ruleset protects the base branch and whether the delivery token may write. GitHub is asked at most once a minute.

## Delegation

A tracker's webhook is the one path of this service that the installation's proxy passes on (one per kind of tracker installed, GitHub's below). Linear's: `POST /hooks/linear`, of at most 1 MB.

The proxy is started again by `veractl up` when its routes change. A delivery is refused unless an installation's signing secret signed it and it was sent in the last 60 seconds. One already seen (by its `Linear-Delivery`, which a retry keeps, or by the very bytes that were signed, since that id is not signed; kept seven days) is answered and dropped. What it asks is written down, answered with 200, and only then done, so a restart loses nothing; what fails because Linear did not answer is tried again, in order for its card.

| What happens | What the service does |
| --- | --- |
| A card is delegated | a first thought in the session and the card queued, with no runner needed. The card is read from Linear first |
| A delegation that makes no session (through the API, or of a card that had one) | only an Inbox notification arrives: the service takes the session Linear made or one still open, or creates one |
| The delegator is not on the list, or no project takes the team | a refusal in the session; nothing is queued |
| The card is taken back, closed or cancelled | the queued or running card is cancelled and the session told so; a running claim's next heartbeat is refused |
| Stop, in the session | the same; a delivery that has not merged yet merges nothing, and says so on the card. After the merge, the delivery goes on |
| The app loses a team | that team's cards are cancelled |
| A reply in the session | the answer to the run's open question, where it was asked in that session and the reply is written after it, by whom it was put to or the installation's owner; another delegator is told who was asked, and one after the answer that it is already answered. Else, on a card whose pull request waits, one more round; anywhere else a note that a question is answered in Vera |

What the service says is a `thought`, which leaves the session at work, only where the card is in hand; everywhere else it is a `response`, which closes it. It is written ahead of whatever else waits for the tracker.

## Issues of GitHub

A repository tracked in its own issues is an installation with `tracker: github`, through a GitHub App of the owner's:

```yaml
code:
  installations:
    - id: issues
      tracker: github
      app:
        appId: 123456                         # the App's id, not a credential
        privateKey: GITHUB_ISSUES_APP_KEY
        webhookSecret: GITHUB_ISSUES_WEBHOOK_SECRET
      delegators:                             # required: GitHub says a login, not who it is in Vera
        - { login: octocat, person: owner@example.com }
  projects:
    - id: app
      installation: issues                    # no `team`: a repository has one project
      repos: [{ repo: example/app, branch: main }]
      credential: GITHUB_TOKEN_APP
```

The App has the repository permission Issues (read and write), subscribes to the `Issues` event, and sends its webhook to `https://<domain>/hooks/github`, the second path the proxy passes on. It is installed on the repositories the projects name.

| What happens | What the service does |
| --- | --- |
| A listed person adds the label `vera` | the issue is queued, and one comment of the App says where it stands; each thing the run says rewrites it |
| Somebody else adds it | the comment refuses; nothing is queued |
| The label is taken off, the issue closed or transferred | the run is cancelled |
| Somebody who is not listed edits the title or body | the run is stopped and the comment says so; a listed person's edit is what the next run reads |
| The pull request is merged by the delivery | the issue is closed |

A run reads the title and body as the delegation had them, and only the comments of listed people and of the repository's owner, members and collaborators: on a public repository anybody can write the rest. On a public repository a finding is asked before anything of it is published, unless the project sets `findings.<kind>: auto`. In Linear, the comments of guests and of people a sync brought in do not reach a run either.

An issue is named `app#12`, its branch `vera/app-12`. A run's findings become issues with the repository's labels (`bug`, or `enhancement` for a feature or an improvement), linked to the source by a comment, never with the label that delegates. What the App wrote is recognised only in comments and issues the App itself posted.

Questions are answered in Vera, not in the issue: a comment is not read yet.

## Who is asked

A run's questions, a delivery's and a finding's go to the person who delegated the card, on their own devices, while the card's installation still lists them and Vera knows which user they are (a machine of theirs says it). Otherwise they go to the owner. A release to production, and a merge that changes workflows or actions, is asked of the delegator only when they hold `users.manage`; else the owner is asked and told whose card it is.

## What a question carries

`GET /api/tenant/asks` says `code: true` of every question Vera Code asked. Each has its plain `question` and, beside it, `about`: the same question as data, which `GET /api/tenant/asks` returns for a surface to draw (the head draws it as a row, on the Approvals page among the other places). The plain text stands on its own for who reads only that (the push, an older app): its first paragraph, which is all a push shows, is the title, then one sentence that names the card and asks, with no address. Under it a plan lists its cards, and a finding has what was observed, what is needed and when it is done, as the run wrote them. A run's own question is as the run wrote it.

No question of Vera Code expires (`gates.pendingTtlHours` is not theirs): it stays until it is answered, or withdrawn with what it asked about, as when its card is cancelled in the tracker or its run stopped. A withdrawn one is closed as `withdrawn`, so the head says it is no longer needed, not that it was answered. One that expired before this was so is asked again. A pull request merged or closed by hand takes its question away too, looked at every minute for a delivery and every five for another round: merged, the delivery goes on, still only with the commit that passed the handoff; closed, it stops.

| Field of `about` | What it is |
| --- | --- |
| `v` | the version of this shape, 1; a surface that does not know it reads `question` |
| `kind` | `merge`, `workflows` (a merge that changes workflows or actions), `preview`, `release`, `revert`, `round`, `plan`, `finding`, `choice` (a run's own question) |
| `title` | the run's short name of its change, else the card's or finding's whole title, else the card's id |
| `summary` | optional: what the change does, in one or two sentences of the run's; for a finding what was observed, for a `choice` the run's question |
| `card` | optional: the card's id |
| `facts` | typed facts, below |
| `links` | `{ type, url }`, `type` one of `change` (the pull request, or the revert's), `card`, `preview` (a preview that passed its check); https only |
| `answers` | `{ value, label, consequence?, text? }` in the order to offer them |

`value` is what is sent back as `content.answer`, one of the gate's options, and the first is the yes. `label` says the action. `consequence` is what follows: `merged`, `merged-and-released`, `left-open`, `new-round`, `preview-made`, `no-preview`, `released`, `not-released`, `reverted`, `revert-left-open`, `cards-created`, `nothing-created`, `filed`, `discarded`. `text` (`{ name, label, required, maxLength }`) is a field that goes with that answer, as `content.text`; a required one left empty is refused, as are words sent with an answer that takes none, and the question stays open. A `choice` with no `answers` is answered with a line of text.

| `facts[].type` | Its other fields |
| --- | --- |
| `again` | `code` (`conflict`, `checks`, `review`, `reply`, `changed`, `correction`), `yes` (the person had said yes), `base` for a conflict, `words` for a correction |
| `size` | `files`, `additions`, `deletions` |
| `checks` | `passed`, `failed`, at the handoff |
| `base` | `branch` |
| `preview` | `state`: `pull-request`, `after-merge`, `started`, `ready`, `skipped` |
| `workflows`, `review-standing` | none |
| `deploys-base` | `workflow`, `branch` |
| `release-failed` | `detail`: what the check found, with no address |
| `rounds` | `done` |
| `reason` | `text`: why another round would start |
| `run-stopped` | none: a run waits for the answer |
| `finding` | `kind`, `severity` |
| `public` | none: what is filed is read by others |
| `cards` | `titles` |

The run writes `askTitle` and `askSummary` in `handoff_ready`, in the installation's language (`locale.default`), which its brief names. Each round's words name it too. A handoff without them, or with a blank one, is sent back with that language named, at most twice; then it passes with the card's title, and as summary the first sentence of the card where that is one short sentence of plain text.

A merge asked after a round, or after a yes that no longer holds, says why: the fact `again`, and in the plain question a sentence of the service's own between the title and what is asked. Every word a run or a tracker wrote is made plain text with no markup and no address, and bounded; an address in `links` is only one the service holds.

## Two languages

What a person is asked or told in Vera and by push is in their language (the installation's `locale.default`): questions and `about`, pushes, the status the chat draws. What is written where a card lives is in the card's: its comments and session messages, Jira's status comment, the sentences on a pull request, a filed finding, and what the run is told to write in (commit messages, pull request, comments, the `summary` of a handoff). `askTitle` and `askSummary` are the person's. So is `ask_owner`'s question; where the card's language is another, the run gives it in both (`cardQuestion`, `cardOptions`: as many options, in the same order), the person is asked in theirs and the card's session shows the card's. One that leaves them out is refused once, then the session only says, in the card's language, to answer it in Vera, with the link. A reply on the card answers it: in the Linear session it was asked in, or as a mention in Jira, written after the question, by whom it was put to or the installation's owner. No other question is ever answered from a tracker. Words that name one option and no other, in either language, give the run that option and the words. On a GitHub issue the session's sentence links to Vera and nothing of the question. A plan's cards are as the voice wrote them, and it is asked to write in the language of the card beside.

A card's language is, in order:

1. `code.projects[].language`, where it is not `auto` (the default);
2. what its title and description are written in, by counting function words with code, addresses and identifiers left out: at least two, and twice as many as of any other language, else it says nothing (hyphenated words and words that are also English ones count for no other language);
3. what most of the project's cards on the board are written in;
4. English.

It is kept on the card once decided, so a card never changes half way; one that was only fallen back on may still be read again until the first comment is written there. Vera's own sentences exist in English and Italian: a card in another language gets the English ones, and its run is told to write in that language.

## After the handoff

A pull request a run opened brings its card back, as one more round on the same branch and, on the runner that has it, the same session:

| What the service sees | The round is told |
| --- | --- |
| A check of the last commit failed, once every check has ended | the check's name and the last 60 lines of its job's log, or what the check says of itself where the token may not read logs (`actions: read`) |
| A review of the owner, a member or a collaborator asks for changes | who, and what they wrote |
| New comments on an open review thread, from the same people | each with its file and line |
| A listed person replies in the card's Linear session, or mentions the account on a Jira card | their words |
| The person asked to merge asks for a correction | their words; the merge question ends there and the next handoff asks again. It counts as one of the rounds but is never refused by the limit |
| The merge cannot be made as it is ("Merging on top of what is there") | the files both sides changed, the checks that failed, or that the branch has to be rebased or checked again |

The service looks at a pull request every five minutes while it waits (the card is done with it still open, or its merge waits for a yes): one GraphQL request each look, so ten open pull requests cost 120 requests an hour, and no webhook of GitHub is needed. What one look finds makes one round. Bots start nothing, the runs' own App among them, and neither does a stranger's comment on a public repository, a closed or merged pull request, or a card that was stopped, taken back or closed. After `rounds` rounds (`code.projects[].rounds`, 3) the person is asked once whether to have one more.

A run cannot withdraw a review that asked for changes, so a round made for one may hand off with it standing, and the merge is then asked.

## Starting over

A project may name a rework state of its tracker (`code.projects[].states.rework`, Linear or Jira). When somebody who may delegate moves a delegated card there, the run in hand ends, its pull request is closed with a sentence and later told where the new one is, and the card is queued on a new branch (`vera/app-1-r2`) with a new session, given the card and what was said on it since the delegation. A card whose work is already merged is not started over. Without the state, a move changes nothing.

## Cards of Jira

A project tracked in Jira Cloud is an installation with `tracker: jira`, through a [service account](https://support.atlassian.com/user-management/docs/understand-service-accounts/) the site's administrator creates:

```yaml
code:
  installations:
    - id: client-jira
      tracker: jira
      site: https://acme.atlassian.net
      app:
        token: JIRA_API_TOKEN                 # the service account's scoped API token
      delegators:                             # required: an account id, and who it is in Vera
        - { accountId: "712020:00000000-0000-4000-8000-000000000001", person: owner@example.com }
  projects:
    - id: shop
      installation: client-jira
      team: SHOP                              # required: the Jira project's key
      states: { started: In Progress, review: In Review, done: Done }   # each optional: a transition, or the status it leads to, by name
      language: it                            # auto (default: each card's own), en or it
      repos: [{ repo: example/shop, branch: main }]
      credential: GITHUB_TOKEN_SHOP
```

The administrator creates the service account, gives it the project roles to browse, comment, edit its own comments, transition, create and link issues (and, for ready cards, assign them), and makes an [API token with scopes](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/) `read:jira-work`, `write:jira-work` and `read:jira-user`. The token lasts at most a year. It works only through `https://api.atlassian.com/ex/jira/<cloud id>`, sent as a bearer; the service reads the cloud id from the site's `/_edge/tenant_info`.

Jira is asked every minute, so the installation needs no public address; there is no webhook. Each poll is one [JQL search](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/#api-rest-api-3-search-jql-get) of the issues the account has or had that changed since the last poll, plus five minutes, since [search lags behind a change](https://developer.atlassian.com/cloud/jira/platform/search-and-reconcile/); the first reads every open issue assigned to the account. What was acted on is kept in the state, so two polls seeing one change, or a restart, do nothing twice. A `429` is waited out for its [`Retry-After`](https://developer.atlassian.com/cloud/jira/platform/rate-limiting/), and a refused token stops the site's reads and writes and fails its `doctor` row.

| What happens | What the service does |
| --- | --- |
| A listed person assigns the issue to the account | the card is queued; who assigned it is read from the issue's changelog |
| Somebody else assigns it | the status comment refuses; nothing is queued |
| The issue is assigned away, moved to a status of the done category, or moved to another project | the run is cancelled; assigning it to the account again starts it |
| A listed person mentions the account while a question is open | the comment, without the mention, is the answer |
| A listed person mentions the account on a finished or stopped card still assigned to it | the card is queued again |
| Anybody else comments, mention or not | nothing, and no run reads it |
| A listed person changes the title or description of a card in hand | the run reads the new words the next time it reads the card |
| Anybody else changes them | the run keeps the words of the delegation, and the owner is told |

A mention made while a run works is not sent to it: the run sees it only if it reads its card again.

A client reads these cards, so nothing of a run's words is written on them. An issue has one status comment, rewritten as the card moves (received, working, waiting for an answer, ready or merged with the pull request, stopped and why, could not finish), in the project's language; the pull request is also a [remote link](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-remote-links/). Questions are asked in Vera. Why a run failed, and a transition the project does not have from the issue's status, are pushed to the owner. The project's [transitions](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-issueidorkey-transitions-post) are taken when a run starts, at the handoff and after the merge. What a run finds is in the run's own words and the client reads it, so it is asked first, whatever its severity, unless the project sets `findings.<kind>: auto`; it is then filed as a linked issue, and a repeat adds a comment to the open one.

## Ready cards

With `code.projects[].takeReady` (Settings, Code; off by default), Vera takes the project's ready cards by herself, as if the installation's person had delegated them: the owner where they are in `delegators`, else the first one listed. They wait in the same queue, in the same order, under the same limits, their runs ask the same questions, and the person pays as for a card they delegated.

A ready card is an open card of the project (its team and, where it names one, its label) that is:

| Tracker | Ready | Never |
| --- | --- | --- |
| Linear | in a state of type `unstarted` (Todo) | backlog, triage, started |
| Jira | in the status `states.ready` names; unset, any status of the To Do category but `Backlog` and `Triage`, in a project that has a `Backlog` status | the other categories |
| GitHub | labelled with the project's `readyLabel` (required, and not `vera`), where the latest time the label was added it was by somebody in `delegators`, and nobody else has changed the title or body since | |

In a Jira project with no `Backlog` status nothing is told apart from the backlog, so nothing is taken until `states.ready` names the status. Only a status tells: a Scrum board's backlog of issues in no sprint is not recognised. Nor is a card taken that is assigned to anybody but that person (or, in Jira, the service account), or delegated to another agent. A blocked one waits in the queue like any other.

On a public repository anybody may open an issue, and a template or a bot may label it as they do: such an issue is not taken until somebody in `delegators` adds the ready label themselves. A label a template or a bot put on has to be taken off and added again by one of them: adding a label that is already there does nothing.

Turning the switch on takes `users.manage`, and so does changing what says which cards it takes: `readyLabel` and `states.ready` at any time, and `team`, `label`, `repos` and the tracker of a project while its switch is on (or the other projects' teams, for one with no team).

**Looking.** A tracker is looked at every two minutes, or 30 seconds after one of its events says something moved, and only while a machine of the person has a free place for a card of such a project; a choice made when a place frees is preceded by a look that is due. A look is one request for 25 cards in Linear (at most 100 cards), one search for 100 issues in Jira (at most 200), and in GitHub one GraphQL query a repository (at most 100 issues each); past those numbers some cards are not seen until others leave. With nothing ready and a machine free that is 30 requests an hour a tracker (GitHub: a repository), and no more than 120 however many events arrive; with 50 ready cards in Linear 60. With every place taken, or no project with the switch on, nothing is asked.

**Until it is started** a ready card is only in the queue (`taken: "ready"`): nothing is written on it, and at most 20 a project are listed, the first in the queue's order. One that leaves the ready state, is assigned to somebody else, loses its label or belongs to a project whose switch is turned off leaves the queue without a word.

**Taking it.** When a runner is given one, the service first asks the tracker's history whether Vera already had it where it stands (in Linear delegated to the app since it last entered its state, in Jira assigned to the account since it last changed status, on GitHub labelled `vera` since the ready label was last added), and checks a GitHub issue's approval again: one request. Then it marks it: in Linear it delegates the card to its own app and opens the session, in Jira it assigns the issue to the account, in GitHub it adds the label `vera`. The card says once that Vera took it by herself and how to take it back. A card that cannot be marked stays in the queue and is tried again after five minutes. From then on it is a delegated card: taking it back, closing it or cancelling it does what it does to any other. One stopped while it is being marked is told so, and the delegation is given back.

**Never twice by itself.** A card Vera is done with, whether she took it or it was delegated (merged, taken back, stopped, or a run or delivery that ended without a merge), is not taken again by herself until it is seen out of the ready state, or somebody delegates it. A card a run filed without asking is held the same way, since nobody has seen it. That also holds for a card finished longer ago than the service remembers, which the history above says. To have a card worked again, move it out of Todo and back (on GitHub, remove the ready label and add it again), or delegate it. A move made and undone between two looks is seen only where the tracker sends it as an event (Linear's Issues category, GitHub's labels).

**The words.** A run reads a card as it is when it is taken. An issue of GitHub that somebody who may not give work rewrites before it starts leaves the queue, and is not taken until somebody who may adds the ready label again.

## State

One file, `board.json`, replaced atomically: the cards and their claims, the writes owed to the tracker, the keys already sent, the writes the tracker refused, and the webhook deliveries seen and still to be handled. A change that touches two of these is one rename, so a crash leaves all of it or none.

## Claims

A delegation is queued once: the event that said it is remembered, and a replay starts nothing. A runner with room is given the first card of the queue it can run ("The order of the queue"), after the service reads it again: a card closed or taken back while it waited is dropped.

A claim carries an epoch and a lease of three heartbeats (30 s each, so 90 s; never under a minute). A runner that lets it run out is presumed lost: the card is queued again, the next claim has a higher epoch, and the old runner's heartbeats, messages and release are refused. A restart of the service changes nothing: the claims are on disk.

## The order of the queue

Every time a runner asks and could take a card, the waiting cards are ordered by what their trackers say then, not by what was true when they were delegated:

1. the ones a person put first, the latest put first;
2. then priority, 1 (urgent) to 4 (low), none last. A card that blocks a waiting card of a higher priority takes that one's priority, through a chain of waiting cards;
3. then the due date, the nearest first, none last;
4. then the order of the tracker's board, among cards of one tracker and of one priority of their own (a card raised by one it blocks has a place among others, so it takes its turn by age);
5. then age, the oldest first.

The board is followed as it is, because it is what the person sees and can change. Linear puts a new card at the top of its priority unless the team is set otherwise, so among equal cards that nobody moved, **the newest comes first**, not the oldest.

A card blocked by one that is not finished is not taken, whether or not that one was delegated. It says which: on the card (as soon as the service learns it), in `code_status` and in the queue. Cards that block each other in a circle all wait until the tracker breaks it.

The person of a card, or an administrator (`users.manage`), can put it first and take that back: `POST /head/first` with `{ email, card, on }` on the service's port, `card` being its identifier or the queue's `key`, while the card waits: one that has started is refused (409). The head's queue page calls it (`docs/head/code-queue.md`).

**Reading the trackers.** What an event carries of a card is kept when it arrives (in Linear every event the card is read for, in Jira every poll). Before a choice the waiting cards are read again: Linear in one query per 25 cards and Jira in one JQL search, at most 100 per tracker; GitHub one by one, at most 30, and it is asked for an issue's blockers only where the issue says it has open ones. Past those numbers the longest unread are read, so every card has its turn. The card about to be taken is then read once more on its own, and if that changes the order the choice is made again.

The requests are bounded, whatever the machines ask:

| | Linear and Jira | GitHub |
| --- | --- | --- |
| Every card the machine could take is blocked: the waiting cards are read again | every 30 seconds | every 5 minutes |
| A card that could not be read is left where it is for | 30 seconds | 5 minutes |
| A tracker that answers neither for one card nor for all, or refuses its token, is asked nothing for | 30 seconds | 5 minutes |

A spent request budget is waited out. A tracker that does not answer leaves the last known order and every card in the queue. A card known to be blocked is never taken, and neither is one that cannot be read at that moment: a run reads its card from the tracker.

| | Linear | Jira | GitHub |
| --- | --- | --- | --- |
| Priority | the issue's | Highest 1, High 2, Medium 3, Low and Lowest 4 | none |
| Due date | the issue's | the issue's | none (a milestone's date is not read) |
| Order of the board | the place within the priority (`prioritySortOrder`), which dragging in a board ordered by priority changes; not the manual order of other lists (`sortOrder`) | `Rank`, only where the site has Jira Software | none |
| What blocks | a "blocks" relation | an "is blocked by" link | the issue's dependencies ("blocked by") |
| A blocker is finished | completed, cancelled, duplicate or archived | a status of the done category | closed |

A Jira card says nothing of its blocker, since a client reads what is written there and Jira shows the link itself. Linear's fields and the cost of the query have been measured on its API: the read of 25 cards costs 181 points, of 3,000,000 points and 2,500 requests an hour allowed. Jira's and GitHub's are taken from their documentation and not measured.

`POST /head/queue` with `{ email }`, under the key the head shares with the service, answers `{ queue, working, atOnce, all }`, the person's own cards, or everyone's for an administrator, which `all` says. `queue` is the waiting cards in the order they are taken. Each is:

```json
{
  "key": "personal-linear:9a1f…",
  "card": "APP-12",
  "title": "Export the invoices",
  "project": "app",
  "person": "ada@example.com",
  "priority": 3,
  "raisedTo": 1,
  "raisedBy": "APP-15",
  "due": "2026-05-01",
  "first": true,
  "pr": "https://github.com/acme/app/pull/41",
  "reasons": [{ "code": "blocked", "by": ["APP-9"] }]
}
```

`title`, `raisedTo` and `raisedBy` (the priority it has from a card it blocks), `due`, `first`, `pr` (the pull request of an earlier round) and `gate` (the open question of a card with the `question` reason) are there only when there is something to say, as is `taken: "ready"` on a card Vera took by herself. `reasons` says why it does not start now; with none, the next machine that asks may take it.

| `code` | With | The card waits for |
| --- | --- | --- |
| `question` | | an answer to its run's question |
| `unread` | | its tracker to answer for it, or to accept the mark of a card Vera would take by herself |
| `usage-limit` | `until` | a provider's limit to reset |
| `blocked` | `by` | those cards to be finished |
| `no-machine` | | a machine of its person to be online |
| `unable` | `lacks`: `{ machine, what }`, `what` one of `cannot`, `arch`, `browser`, `nested`, `memory` | a machine that can run it |
| `pinned-unable` | `machine`, `lacks` | the machine with its session to be able to run it |
| `total-limit`, `project-limit` | `limit` | fewer cards to be worked, in all or of its project |
| `machine-full` | `machine` | that machine to have room |
| `machines-full` | | any of its person's machines to have room |

`working` is the cards past the queue, with `key`, `card`, `title`, `project`, `person`, `pr` and `first` as above, a `stage`, the `machine` of one a run holds, and `gate` when it waits for a person's answer:

| `stage` | The card |
| --- | --- |
| `running` | is held by a run; with a `gate`, the run asked and its turn has not ended |
| `merge`, `preview`, `production` | is at that step of its delivery, the question that step asks in `gate` |
| `verify` | has a release being checked |
| `round` | is finished and waits for a yes to one more round |

`atOnce` is `{ held, limit }`: the cards runs hold now, everyone's, and `code.limits.atOnce`. `POST /head/link` with `{ email, card }` answers `{ url }`, the card's address in its tracker, asked of the tracker then, or `{}` where it does not answer.

## Which machine takes a card

There is no scheduler: it is decided when a runner asks for work, from what each runner last said of itself. A card goes to a machine of its person that can run it:

| The card needs | A machine cannot run it when |
| --- | --- |
| any card | it has no container engine that answers |
| the run image | the engine's architecture is none of `code.imageArchitectures` (the release's images are built for amd64 and arm64; say so there for an image of your own built for one) |
| a browser (`chrome: true`) | it was enabled with `--without-browser` |
| containers of its own (`nestedContainers: true`) | it was enabled with `--without-nested`, or its runner is not user 1000, which the run's container needs (a Mac is not) |
| memory (`memoryMb`) | its engine has less in all. The run's container gets that limit, and a machine takes no more cards than their `memoryMb` add up to within its engine's memory |

Among the ones that can and have a free slot ("How many at once"):

1. the machines the project names in `runners`, by their name in Vera (Settings, Machines), in that order;
2. then the least loaded, as cards held out of capacity;
3. then, when equal, the one that had the card and has its clone and session.

A runner is not given a card that another, asking for work too (its request is open, or ended less than five seconds ago), should have: that one takes it on its own request. A machine that is not asking is never waited for.

A queued card that no online machine of its person can run says why on the card, after a minute of it: which machine lacks what, or that none is online. It says it again only when the why changes, and `code_status` carries it. A card that is only waiting for a free slot says nothing.

A card whose runner is lost goes to another. A lease that runs out queues the card at once. A card whose question is out, or was answered, waits for the machine that has its session while that one is heard from; three minutes without a word from it, stopped or not, and another takes it. The same when it is heard from and has been unable to run the card for three minutes (its container engine stopped answering, say): the card says so meanwhile, and that machine goes on in its session if it recovers and takes it first. The one that takes over starts a session of its own on the branch as it was pushed, and is told that an earlier run may have left commits and a pull request there; what the lost machine had not pushed stays on it. A machine that gets back a card another worked meanwhile does not go on in its old clone: it clones again, and keeps the old clone aside when something in it was never pushed.

## How many at once

| Number | Where | Unset |
| --- | --- | --- |
| in all | `code.limits.atOnce` (Settings, Code) | 1 |
| on a project | `code.projects[].atOnce` | only the total limits it |
| on a machine, by its name in Vera | `code.limits.machines: [{ name, atOnce }]` | up to the total |
| the machine's own ceiling | `vera code enable --capacity <n>` on it | none: it takes what Settings says |

The lowest applies at each choice, so a new number counts at the next one, with nothing to do on a machine. Lowering a number stops no card in hand: none starts until fewer are held than it allows. A card is held while a run works on it: one waiting for an answer, or being delivered, holds no slot. Names are compared without regard to case, and two machines with the same name share the number each. Memory still limits a machine: cards of projects with `memoryMb` must fit its engine's memory together, and Settings, Code says when a machine's memory holds fewer cards than the number asked for.

**The default of 1 is in all.** An installation with several machines, or several people, works one card at a time until `code.limits.atOnce` is raised, whatever each machine's `--capacity` says. With more, cards of one repository still merge one at a time, each on top of what the last one merged ("Merging on top of what is there").

A machine enabled before Settings had these numbers, with no `--capacity` or `--capacity 1`, follows Settings once its client has updated; one enabled with a higher `--capacity` keeps it as its ceiling. A client that has not updated keeps its own number as its ceiling.

The queue also says `total-limit` and `project-limit` (with `limit`) for a card a limit holds.

## Tracker writes

Everything a run says is stored before the runner is answered, and leaves in order within its card. Each write has a key (the card, the delegation and the runner's name for the event); the tracker creates the comment or activity under an id derived from that key, and a write that was already tried is looked up before it is sent again, so a lost answer or a restart posts nothing twice.

Writes are paced (at most 3000 an hour for a workspace, bursts of 30). Only the latest unsent ephemeral activity of a card is kept. A spent request budget (until Linear's reset) or a refused token (retried each minute) stops the workspace's writes and keeps them; a network failure is retried with a growing delay up to five minutes; a write the tracker refuses for good is dropped and recorded.

## Archiving

With `archiveDone`, the service counts the workspace's unarchived cards once an hour and, at `at` or more, archives the oldest finished or cancelled ones until `downTo` are left.

## Asking where the work stands

A voice with the `code` server reads the delegated cards of the person asking, and may propose new ones (`POST /mcp` on the service's port, `src/services/code/mcp.mjs`):

| Tool | What it answers, and what is drawn under the call |
| --- | --- |
| `code_status` | every delegated card, what waits for the person first, with pull requests, runners and a tracker that is not answering: counts, a table, what a run asks |
| `code_run` | one card's run, finished long ago or not: a card the head draws live (`vera.CodeRun`), with its state, runner, delivery, pull request and a stop |
| `code_ticket` | one delegated card as the tracker has it: title, state, description, a button to the tracker |
| `code_plan` | a plan of new cards beside a delegated one: its table, and one question (create or drop). Nothing is written to the tracker until the answer is yes. Each card gets the labels a finding's card gets ("What a run finds"), from the `kind` and `area` the voice names; a plan with a card that would get no area, on a team that has area labels, is refused with their names |

A card is named by what it does, with its id beside. The live card asks the head (`/api/tenant/code/runs/<card>`), which asks the service in the signed-in person's name; it follows the run while it is on screen. Stop names the delegation on screen: a run that changed since is left alone and the card says so. A card filed by a run without asking is a ticket card on the new chat screen for a week, and no push of its own; a switch, off by default, asks to be told once a day, at six in the evening on your own clock, with one push of their titles to your devices. A run's questions, a drafted card and a plan are answered on the new chat screen, on the Approvals page or from the phone; in a chat that has begun one line above the composer says how many wait and opens them in the right panel.

It is optional, and needs a server entry, its bearer and a voice that mounts it:

```yaml
servers:
  - name: code
    transport: { kind: streamable-http, url: http://127.0.0.1:8329/mcp }
    auth: { kind: header, header: Authorization, ref: CODE_API_KEY, scheme: Bearer }
    healthcheck: { tool: code_status, args: {} }
    writeTools: []
credentials:
  CODE_API_KEY: code.token
voices:
  - id: chat
    servers: [code]
```

The credential's file holds any long random value. Who is asking comes from the head's signed identity of each call, never from an argument.

## What a run can do

A run holds no tracker token. It has five tools the runner executes (`runner/host-tools.mjs`), each carried to the service under the run's claim:

| Tool | What happens |
| --- | --- |
| `ask_owner` | the question becomes a card in Vera, pushed to the phone, and is said on the tracker's card; the agent is told to end its turn |
| `handoff_ready` | the handoff is checked (below); what is missing comes back to the run, and a pass ends the claim and posts the summary |
| `tracker_read_card` | the run's own card: title, description, state and its last comments |
| `tracker_link` | a link on the card, once per address |
| `report_finding` | a bug or idea found beside the card is filed by the project's policy ("What a run finds") |

A project needs `features.escalation`, which pushes the question. While a question is unanswered the run cannot hand off, and a second question is refused. A run with a question out is stopped and holds no slot (a usage limit included): the card waits, with no lease to lose. When the answer is there, the runner that has the session is given the card again, with the same session and the answer as its next message. A runner that dies with a question out leaves the card waiting the same way; if it is not heard from for three minutes, or is removed for good, another starts afresh with the question and its answer. The question waits as long as it takes ("What a question carries").

## What a run finds

A run reports a bug, a missing feature, an improvement or a debt it met beside its card, and never fixes it there. Each project says per kind what happens, under `code.projects[].findings`: `auto` files a card, `ask` puts the drafted card to the owner as a question, whose title and description they may change before filing, `never` only records it. Unset, a `high` or `blocking` bug is filed and everything else is asked.

- An open card of the team with a near title gets a comment and a relation instead of a second card.
- A finding is asked about, whatever the policy says, when it belongs to a repository that is not the project's, when it rests only on a note or document in the repository, or past `perRun` (3) or `perDay` (10) cards filed without asking.
- The new card takes the source card's team, project, milestone, `repo` label and the label that makes it the project's (`code.projects[].label`), a label for its kind and one for its area when the team has them (see below), a priority from its severity and, where the team estimates, an estimate. It is related to the source card, which is told in a comment what became of each finding. A card filed without asking is told with no push of its own: it is a ticket card in the chat, and a person who asked for it gets the day's titles in one push, through a notice the code service leaves beside the gates and the escalation service sends.
- Where the workspace keeps kinds in a label group (one named `type`, else the group of the source card's own kind label), the kind is a label of that group: a bug is `bug` or `fix`, a feature `feature` or `enhancement`, an improvement `improvement`, `refactor` or `chore`, a debt `refactor` or `chore`. Without such a group it is the loose label named after the kind (`enhancement` also stands for a feature or an improvement). The area is the one the run named when the team has it, else the source card's `area:` labels. Where the project's label is in one of those groups, the card gets no second label of that group.
- The question has two answers, file and discard. Until it is answered nothing is filed or discarded.
- A run reports at most 10 findings; more are refused.
- A tracker that does not answer is asked again after 30 seconds, then twice as long each time, up to an hour; nothing is asked while its token is refused or its budget spent.
- With `archiveDone`, a card waits while finished ones are archived to make room.

## Handoff

A run that says it is done is checked before anything is merged, and goes back with one sentence for each thing missing:

- the branch is on GitHub at the commit the run is at, with an open pull request to the project's base branch from the same repository;
- the pull request is not a draft, no review asks for changes and every review thread is resolved;
- every check and status of the last commit passed (skipped and neutral count), at least one reported (unless the project says `ci: false`), and every check the base branch requires is among them;
- each of the project's `checks` passed on that commit, and, where the project asks for `proofs`, a screenshot of that commit exists as an artifact;
- the run's plan has no open item.

GitHub's side is read with the project's token, which needs to read the repository's contents, pull requests, checks and statuses. A pull request that touches `.github/workflows/**` or `.github/actions/**` could have made its own checks pass: the gate notes it, and such a change is never merged without a yes. `proofs: { ui: screenshots }` needs `features.artifacts`. The rest comes from the runner, which observes it: nothing the agent writes counts, and a fact that was not reported is missing.

## Delivery

A handoff that passes ends the run's claim, and the service delivers with the project's token, a step at a time: **merge**, **preview**, **production**. Each is `auto`, `ask` or `never`; merge and preview default to `auto`, production to `ask`.

| Trigger | Preview | Production | What the service does |
| --- | --- | --- | --- |
| `none` (default) | yes | yes | nothing: there is no such step, or the repository does it by itself on merge |
| `pr` | yes | | nothing: the pull request has its own preview |
| `branch:<name>` | yes | yes | moves the branch to the merged commit, fast-forward only |
| `workflow:<file>` | yes | yes | dispatches the workflow on the base branch |
| `tag:<pattern>` | | yes | tags the merged commit; `{sha}` and `{date}` are filled in |

Only what passed the handoff is delivered, apart from the base merged into it (below): a pull request with another base, or merged with other commits, ends the delivery, and GitHub refuses a merge whose head moved. A pull request that changes `.github/workflows/**` or `.github/actions/**` is asked about even with `merge: auto`, saying why. A card cancelled in the tracker before the merge stops it, and one cancelled while a later question waits stops what is left, and a card delegated again during a delivery is queued when the delivery ends. A `workflow:` production step deploys the head of the base branch, and its question says so. An `ask` is a question in Vera ("What a question carries"), pushed like any other, so a project needs `features.escalation`; a merge can also be answered with a correction ("After the handoff"). Nobody answering is never a no ("What a question carries"). Each outcome is a comment on the card. A refusal from GitHub ends the delivery with its reason; an outage, an expired token or a base branch that moved under the merge is retried. `never` for merge stops there and leaves the pull request to you.

### Merging on top of what is there

A branch whose base has moved since its checks ran is brought up to date before it is merged, so a card is checked on top of the cards merged before it. The deliveries into one repository do this one at a time, in the order they got there, from the update to the merge. A `merge: ask` is asked first, and the yes is kept.

1. The service merges the base's last commit into the card's branch with GitHub's merge API, with the project's `credential`. The push starts the pull request's workflows again.
2. It waits for the checks: those the base branch requires by name, or where it requires none, those that reported at the handoff and run on a push, for ten minutes at most for one that never shows up. Every check that reports must pass, and where the handoff had checks, none at all is never enough.
3. It merges. If the base moved again meanwhile, it starts over, five times at most.

A project with `method: rebase` gets no merge commit: the run is asked to rebase its branch, and what it hands off is a new handoff, so a `merge: ask` asks again.

The token needs **Contents** read and write for this, as for the merge itself, and **Workflows** read and write where the base branch may change `.github/workflows/**` while a card waits: GitHub lets no token without it write those files, and the delivery then leaves the pull request open and says so. **Actions** read, where the token has it, keeps checks of workflows that do not run on a push (on a review or a comment) from being waited for.

**What a yes covers.** The commit that was asked about, or the one GitHub answered the service's own update with, checked to be that commit and the base and nothing else. Any other head (a push, the "Update branch" button, or an update the service made and was stopped before writing down) is first held to what a handoff is held to: its checks, or, where the project has `checks` or `proofs` of its own, a run that checks it and hands off again. Then a `merge: ask` asks again and says the branch changed after the approval; a `merge: auto` merges it. An approval belongs to one handoff: any new round or handoff ends it, apart from a round the service makes only to run the project's checks on its own update, when the run hands that very commit off.

It also ends, and nothing is merged, when somebody who may review (the owner, a member or a collaborator, never a bot) asks for changes after the handoff or has an open comment thread they did not have at the yes (the card's next round starts as in "After the handoff"), and when the person presses Stop, at any point before the merge.

| What happens | What the service does |
| --- | --- |
| The base conflicts with the branch | a round, with the files both sides changed; the next handoff is delivered as a new one, so a `merge: ask` asks again |
| A check fails | a round, with the check and its log |
| The project has `ci: false` and `checks` of its own | after an update, a round that has the run check the branch |
| A turn has no check running and nothing new from them for 30 minutes, lasts two hours, or fails five times in a row | the card goes behind the others waiting and tries again; the person is told once |
| The base moved under five updates, the branch kept changing, or the token lacks Workflows | the pull request stays open and the person is told |
| Nothing got it merged in 24 hours, counted anew from each update of the branch and not while a person's answer is waited for | the pull request stays open, the delivery ends and the person is told |

A round made only to rebase or to check the branch again is not one of the card's `rounds` (these and the updates are five at most), and the card keeps its repository's turn for up to 30 minutes of it. The others count, and once they are used up the person is asked for one more while the delivery ends with the pull request open. A yes to the merge while that question is open merges, and takes the question away. Every end or wait that needs the person is pushed to their devices as well as written on the card.

## Verification

A `preview` or a `production` step with `verify` does not end when its trigger is accepted. The service first waits for what the trigger started on GitHub, then asks the project's address.

```yaml
delivery:
  production:
    trigger: tag:v{date}-{sha}
    verify:
      check: https://app.example.com/health
      status: 200         # default
      version: true       # the answer must contain the tag, or the released commit's first seven characters
      withinMin: 10       # default: how long the address is tried after the runs end
      onFail: revert-pr   # default; `notify` only tells
```

| Trigger | The runs waited for |
| --- | --- |
| `workflow:<file>` | the dispatched run of that workflow |
| `tag:<pattern>`, `branch:<name>` | the workflow runs the push of the tag or the branch started on the merged commit |
| `none` | the workflow runs the push to the base branch started on the merged commit |

A run cancelled because a newer one of the same workflow took its place is not a failure: the newer one is waited for. Any other run that ends with anything but success, neutral or skipped fails the release, as does one still running after an hour. Two minutes with no run at all means there is none to wait for, and the address is asked at once; a dispatched workflow that never started is a failure. The address is read as `web_fetch` reads a page (public addresses only, every redirect judged again, 10 seconds and 256 KiB at most) every 30 seconds until it answers `status` or `withinMin` is over. `version` is looked for in a text, JSON or XML answer. Nothing else of the answer is kept or told.

With `onFail: revert-pr`, a failed release gets the revert of its merge opened as a pull request, as GitHub's own revert button does, and a question in Vera: merge it? The revert is never merged without a yes from someone who may publish (`users.manage`), and merging it releases nothing by itself unless the repository releases on merge. A yes given before the base branch's checks finished is waited on for 30 minutes. With `notify`, the person is told and nothing is opened. Either way the delivery ends there: a failed preview asks for no production. The card's comment, the question and `code_status` say what was checked and what it answered. A restart of the service goes on where it was.

The project's token also needs to read Actions; opening and merging a revert needs pull requests and contents write.

## Runners

A runner is a paired machine that takes cards. It is off until asked twice: the person switches "Code runner" on for the machine (Settings, Machines, "What it can reach"), and runs `vera code enable [--capacity <n>] [--without-browser] [--without-nested]` on it, which installs a user service (`systemd --user` or launchd) running `vera code run`. `--capacity` is a ceiling of the machine's own, under what Settings says ("How many at once"). The two `--without` flags leave cards that need a browser or containers of their own to other machines; running it again without them takes those back. `vera code disable` removes it.

The runner listens on nothing. It talks to the head, `/api/machines/remote/code/<op>`, with the machine's key; the head refuses a machine whose switch is off, or whose person cannot see their machines, and passes the request to this service's `POST /runner/<op>` under a key the two share (`code-service.key`, beside the installation's other credentials). The head writes who is asking over whatever the body says, so a machine's key is good for its person's cards only; a card that names no person is the owner's.

- A request for work (`poll`) says the capacity, whether the machine can run a card, why not, its engine's memory and architecture, whether it takes browser and nested cards, and its free memory (one with no `--capacity` says it follows Settings), and is held for up to 25 seconds. The machine's name is the head's to say.
- A claim is kept alive by a heartbeat every 30 seconds; a run token lost with a service restart is given again.
- A runner that stops gives its claims back. A machine whose switch is turned off, which is removed or which disconnects is forgotten, and its cards are queued again.

In a run's container (`runner/container.mjs`), omp and every git that reads a checkout the run wrote are started in the runner image, with only the run's directory, the checkout and the natives directory mounted, at the same paths. The natives directory is read-only, since every run of the machine loads from it, and so is the checkout when the runner only reads it. The engine's environment files stay in a directory the run cannot write, a runner started again removes the containers of the runs it left (they carry its directory as a label, so another runner sharing the engine keeps its own), and a link the run planted where the runner writes is removed rather than followed.

For each card the client takes the runner out of the job's run image (`/opt/vera/runner`, into `~/.local/share/vera/runner/`), pulling the image by its digest when the machine does not have it (with the machine's own registry login where the registry is private). That runner clones the repository under `~/.local/share/vera/code/`, runs the card in its container, runs the project's checks, each on a fresh clone of the commit in a container of its own (a check installs what it needs), and hands off. The clone is removed once all of it is on the remote; `vera code disable` leaves the clones. A run that breaks, or ends on something that may pass (the head or a provider away, GitHub not answering), gives its card back; after five times on a machine, with the waits doubling, the card fails with what broke it. A runner that hears nothing for a whole lease ends the run, and one that starts removes the run containers left behind. A project with `proofs.ui` is refused at the claim: a run publishes no screenshots yet.

## When something stops

`veractl doctor` and the installation's own check (`features.selfMonitor`, which pushes the owner when a row fails twice) add, beside the container's row:

| Row | Fails when | What to do |
| --- | --- | --- |
| `code` | the service does not answer, its work is failing or its state cannot be written | `docker logs vera-code` |
| `code tracker <id>` | the app is not connected, Linear refuses its token or cannot be reached (checked every two minutes; an unreachable one is checked again after thirty seconds and fails the row the second time) | run the `connect` command above |
| `code runner <id>` | the runner has not asked for work or heartbeated for three minutes | check that the machine is on and its runner service is running |

A runner removed on purpose is forgotten, and no longer missed. The webhook has no row of its own: a delivery that does not arrive leaves no trace to judge.

## What a repository cannot do, and what it still can

A repository is untrusted. The pinned omp is held to that by `runner/hostile-repo.test.mjs`; what is left open:

- the run's shell can reach the run's own `models.yml`, which holds its model key, by a command the gate cannot read (`find … -name models.yml -exec cat {} +`). The key is the run's own token: it spends only that run's calls and dies with its claim;
- the instruction files loaded into a run are bounded: past 96 KiB a file is named for the agent to read instead.

## What a run is given

With its claim a runner asks for the job (`job`): the card as the agent's brief, the project's first repository and base branch, the card's branch, the project's checks, the agent's settings (`code.agent`, and `code.projects[].agent` over it; the runner compiles them and refuses a key it does not know) and the run image. The image is the release's `vera-runner`, `vera-runner-chrome` for a project with `chrome: true`, or `code.image` and `code.imageChrome`. `nestedContainers: true` gives the run the wider posture of docs/servers/run-container.md.

A model is written `anthropic/<id>` or `openai/<id>`: the protocol its calls take through the relay below. Any other is refused when Settings saves it, with a sentence saying so.

```yaml
code:
  agent:
    models: { roles: { default: anthropic/claude-sonnet-5 } }
    limits: { maxCostUsd: 5, wallClockMin: 60 }
```

Runs have a GitHub identity of their own, a GitHub App you create and install on the projects' repositories with **Contents** and **Pull requests** read and write (no Actions, no Workflows):

```yaml
code:
  # The same App reads the repositories projects link (docs/servers/code-access.md).
  githubApp: { appId: 123456, privateKey: GITHUB_APP_KEY }
credentials:
  GITHUB_APP_KEY: github-app.pem
```

Only the code service is given that key. A run holds no token when it starts: the runner leases `git-read` to clone, and git asks `vera-lease` for `git-push` when it needs it, which reaches the head as `/api/machines/remote/run/...` with the run's token. Each read mints a new token of the App for the one repository, which GitHub ends after an hour, and is written in the service's log; no read is answered once the claim is over. A token already read lives out its hour.

The project's `credential`, which checks, merges and releases, is another identity and never reaches a run; the tenant file refuses one that is the App's key. What keeps a run from doing the service's work is the repository's rulesets, which must stop the App on:

- the base branch, and a branch whose push delivers to preview or production: a ruleset that **restricts updates**, with the App in no bypass list (the delivery identity is the one that bypasses it). A required approval is not enough: the App can approve a pull request somebody else opened;

  Give the bypass the mode `exempt`: with `always`, GitHub reports every pull request as blocked, so `gh pr merge` refuses even for someone who may bypass, and `--admin`, the way past it, also skips the required checks. This makes the ruleset on the default branch of `OWNER/REPO`, exempting the repository role admin (id 5), so the delivery identity has to hold that role:

  ```sh
  gh api --method POST repos/OWNER/REPO/rulesets --input - <<'JSON'
  {
    "name": "base branch",
    "target": "branch",
    "enforcement": "active",
    "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
    "rules": [{ "type": "update" }],
    "bypass_actors": [{ "actor_type": "RepositoryRole", "actor_id": 5, "bypass_mode": "exempt" }]
  }
  JSON
  ```
- the tags that deliver: a tag ruleset that **restricts creation and updates**, covering the whole pattern (`refs/tags/v*` for `tag:v{date}`), and any other tag that starts a workflow of yours.

A claim whose base, delivering branch or delivering tag no such ruleset covers is not run: the card says which. Classic branch protection is not read, and whether the App is a bypass actor cannot be seen from the service.

**Contents** write also lets the App send `repository_dispatch` events: a workflow of the repository that runs on one, and does something a run must not, has to check who sent it or go.

## Model calls

A run has no login and no key. With its claim it is given a token, and its model calls go to the head's machine relay, `/api/machines/remote/models/anthropic/v1/messages` or `.../openai/v1/responses`, with the token where a provider key would go. The head asks the service whose run it is, and then:

- the run's machine must still be paired to the person who delegated the card, that person's access not ended, they must still see their machines, and the machine's `models` switch must be on;
- the model must be one the person may pick (the Settings service's answer, so `features.settings`), and of the project's `pays.provider` when it names one;
- a plan is spent through the subscription proxy on the person's accounts, or on `pays.account` **and no other**: its limit is the run's limit. An API-key provider is called with the head's key for it;
- only the request fields omp sends are passed on: no tool that runs at the provider, no stored response or file;
- every call is logged (run, person, project, model, account, outcome) and written in the spend ledger (a stream cut before the provider states its count, by estimate), and where the installation has a per-person allowance a spent one refuses;
- a run has at most 8 calls open and 3000 in a claim;
- a usage limit is answered `429` with `retry-after` and `resets_at`. A reset the provider states, more than two minutes away, on the model the run was configured with (until its runner says which, the one it has called most) parks the run (at most seven days): its claim ends and the card waits in the queue. A side model's limit parks nothing.

A token is good while its claim lasts and at most eight hours, and an hour before that a heartbeat hands the runner a new one; released, handed off, parked or lapsed it is refused, and a stream still open is cut within seconds. Only its hash is stored.
