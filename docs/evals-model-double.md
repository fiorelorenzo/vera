# Evals: the model double

The deterministic eval tier (`tools/evals`) replaces the two things that make a run with a real model provider
cost tokens and never say the same thing twice, the model and the MCP
servers, with [`@copilotkit/aimock`](https://github.com/CopilotKit/aimock), and keeps
everything else real: the LibreChat fork image, the rendered `librechat.yaml` and env, the
agents, the approval policy, the resumable generation protocol.

**Verdict: proceed, and it is done.** One scripted turn ran end to end with no
gateway and no subscription tokens, then the deterministic scenarios on top of it. Run it with
`pnpm run eval:det` (about a minute for the 37 scenarios, the result cards and the profile pick included, then about eight for the
payer scenarios below). The nightly runs it on its image lane.

## What runs

`tools/det-stack.mjs` boots a throwaway compose project the way
`tools/ci-boot.mjs` does (fresh `~/.cache/tmp` run directory, a project named
`vera-det-<run>`, every container prefixed with it, one published port, `127.0.0.1:3093`), with
these differences:

- The tenant is `tools/evals/double/tenant.det.yaml`: voice `chat` (delegates to `helper`),
  an MCP server `double` whose `create_note` is in `writeTools` and whose `purge_notes` is in
  `approval.deny` (both voices mount it and offer it, so only that policy stands in the way),
  and a second server `vault` mounted by `helper` only.
- `ANTHROPIC_REVERSE_PROXY` is `http://127.0.0.1:4410`, the double. The env is checked for it
  before anything starts (`assertDoubleWiring`), so a template change cannot quietly send a
  scripted turn to a real model.
- The double is a sidecar service with `network_mode: service:api`: it shares the head's
  network namespace, listens on that namespace's loopback, publishes nothing and is reachable
  from nothing else. A bridge container cannot reach a host loopback port, and binding the
  host's `0.0.0.0` or a bridge address would break the repo's loopback-only rule, so the double
  lives where only the head can see it. The host reads its journals with `docker exec`.
- No overlay image: the brand stamp is not what this tier tests. The base image is still held
  to the `apps/librechat` tree at HEAD (`assertBaseMatchesSource`), and it is the one the `image`
  job builds for the `boot` step too (`deploy/fork/base-image.mjs`).
- `ALLOW_REGISTRATION=true` for that one throwaway instance, so the run's user is created over
  HTTP and its random password never rides on an argv.

`tools/evals/double/serve.mjs` is the one process in the sidecar: aimock's `LLMock` with the
fixtures in `double/fixtures/`, and one `MCPMock` per server in `double/aimock.json`. It is a
launcher rather than the stock `aimock` CLI for the reasons in the next section.

`tools/evals/run-det.mjs` starts the stack, drives each scenario in
`tools/evals/scenarios-det/` through the existing `client.mjs` and `transcript.mjs` (the live
tier's own login and reply reading, pointed at this head with `LIBRECHAT_URL`,
`LIBRECHAT_CREDS` and `VERA_AGENTS_JSON`), answers each approval card with the scripted
decision, and compares cards, executed tool calls and the reply (`det.mjs`). There is no judge
and no rubric: a scenario says exactly what must have happened.

Scenarios: `read-note` (mount and one tool call), `write-approval-card` (the card appears for a
`writeTools` call, approve, the write runs once), `write-decline` (reject, nothing runs),
`subagent-resume` (a card raised inside the child, approve, the child continues and its write
runs exactly once), `policy-deny` (an `approval.deny` tool is refused outright), and two known
gaps below.

`write-composed-card`, `write-composed-decline`, `write-composed-wait` and `write-composed-browser` run the same gated write with the card composer on (the `cards` service of `double/tenant.det.yaml`, answered by `double/fixtures/write-composed.json`): the pending action carries the card at once and the composer's words a moment later, and the driver waits for them before it presses anything (`expect.composed` pins its title and the effects of its buttons, the decline scenario's composer leaving out `approve`, which code adds back), and `viaCard` answers it by pressing the card's button, so the head reads the decision from its stored record. `write-composed-wait` holds the composer's answer back 1.5 seconds (`chaos.latencyMs` in its fixture) and `expect.shownFirst` fails the scenario unless the pause was seen with its card still composing, so it proves on the real head that the card is on screen before the composer answered. `write-composed-browser` drives the voice `driving`, whose server `browser-work` is a Chrome profile to the head (a `browser-*` mount, owned by the run's user, who is the tenant's `access.owner`: a profile is reached by its owner alone) with a gated `click`, so the same card is drawn in the browser band of the thread. The run's user logs in as that owner for this reason.

`other-voice-reach` asks `chat` to check something only its child's `vault` server reaches: the scripted model hands it to the child only when `chat`'s instructions list what the child reaches, and the child reads it on the first try.

`ask-by-default` asks the voice `chat` a structured question with `present`, which no tenant setting gives it (`voices[].asks` is on by default): the driver fills the choice and presses, and the answer comes back to the model.

`present-call-tool` and `present-unmounted-tool` drive the voice `chat`, which sets no `asks` and so has the default: the model presents a surface, the driver presses the button the scenario names (`presses`, answering with the button's id and any values the scenario filled in, and nothing else) and `expect.presented` pins what the pause carried. In the first, the button asks for a gated write: the press resumes the run, the write waits for its own approval card (`cards`) and runs once, so the press was not the approval. In the second the button names a tool the voice does not mount: nothing is shown (`presented: []`) and nothing runs. `present-shown` presents a surface with `wait: false`: the run goes on to its answer with no pause. `present-candidates` lists three candidates with pictures through the double, presents them bound to that result by reference with a choice, and the fixture answers only if the chosen one comes back in the tool's result.

Six more scenarios drive the voice `ops` (servers `mailer`, `openwa` and `receipts`, all in
`writeTools`) through the two gated-send patches of the fork (`docs/head/approvals.md`, "The message preview
in the approval panel" and "Third-party writes: a receipt per approved call"). The mail and WhatsApp
tools carry the names the head keys its message preview by (`send_gmail_message_mcp_mailer`,
`MessageSendText_mcp_openwa`), and the three `receipts` tools are plain gated writes whose retries
the head's receipt record decides on. A scenario's `decisions` may also be
`{ "decision": "edit", "editedArguments": {...} }`, the Edit decision of the card. They pin what a
person depends on, from the servers' side (the double's call journal):

- `send-edit-runs-edited`: after Edit and Continue the server receives the edited arguments and
  nothing else, which is what the preview drew.
- `write-replay`: the same write twice in one turn, both cards approved, the server runs once and
  the model is told `[replay, not executed]`.
- `write-revert`: set alpha, beta, alpha: all three run, a different write in between is a
  different send.
- `write-decline-retry`: a declined call leaves no record, so the identical call approved next
  runs.
- `write-failed-retry`: a server error result (the double answers `isError` once, `failFirstCalls`)
  does not block the retry.
- `write-unknown-refused-once`: a response that outlasts the client (`slow_set`, `slowFirstCalls`,
  the `receipts` server waits 3 seconds) is an unknown outcome: the identical retry is refused
  with "may or may not have gone through" and not sent, and the next approval runs.

- `profile-pick-work`, `profile-pick-books`: the `browsing` voice mounts a `profiles` double (standing in for the escalation service's listing) that answers `list_browser_profiles` with the person's two profiles, and two profile servers standing in for their Chrome profiles (`profile-work`, `profile-books`; not named `browser-<x>`, which would make the render add the browser approval hook, whose module this tier's base image does not carry). The scripted model calls the listing, then `take_snapshot` on the server whose line names the site in the request (Linear, Xero), and the journal must hold those two calls and no others.

`sandbox-csv-edit`, `sandbox-sheet-chart`, `sandbox-scan-ocr`, `sandbox-long-pdf` and `sandbox-repo-change` drive the voice `sandboxed`, which mounts a `sandbox` double standing in for the workspace service (a server named `workspace` is gated by `features.workspace`, which this tenant leaves off) with the tools `workspace_read` and `workspace_run`. A file job must reach `workspace_run` with a script (the journal holds the read and the run); a scan to write out must reach it with the script of `skills/head/reading-a-scan-with-ocr`, whose work on a real scan is proven in `sandbox-docker.test.mjs`; a question on a 300-page PDF must reach it with the ranking script of `skills/head/answering-from-a-long-pdf`, which `src/tenant/long-pdf-skill.test.mjs` runs on a generated PDF whose answer is on page 212 only; a request to change a repository must make no tool call and answer that it is a job for the person's own coding tools. The model is scripted, so these pin the tools the voice is given and what a call does, while the choice itself is written in `skills/head/working-in-the-sandbox`.

`drive-find-contract` drives the voice `archive`, which mounts a `drive` double standing in for a person's Google Drive reads with the real tool names `search_drive_files` and `get_drive_file_content`, both eager on it (`docs/decisions.md`, "A company's Drive is searched by a voice that has the search and the read loaded"). The scripted model searches with the skill's phrase-and-year pattern and reads the hit that is the contract, and the journal must hold those two calls with those arguments. What the double answers is what the pinned server answers for them over the invented archive of `tools/evals/drive-archive.fixture.mjs` through the Drive API fake (`tools/evals/drive-fake.mjs`); `drive-double.test.mjs` keeps the two equal. The model is scripted, so the scenario pins the tools the voice is given and the calls that reach them; the patterns themselves, and the scanned contract, are tested against the fake in `src/tenant/drive-skill.test.mjs`.

`drive-scan-download` drives the same voice for the case the skill's "A scan" section covers: a PDF with no text layer found through a connector whose links carry the installation's public address, as the per-person `gws` writes them. The `drive` server of `double/tenant.det.yaml` declares `fileLinks: [/attachments/]` and `fileLinkOrigin: https://double.invalid` (the tenant's `domain`), the scripted model calls `get_drive_file_download_url` (eager on this voice, deferred in production), the double answers with the pinned server's own text whose link is `https://double.invalid/attachments/<id>`, and `serve.mjs`'s `attachments` mount (the ids `double/aimock.json` lists, each a file under `double/files/`) serves the archive's own scan at that path on the transport origin, which is where the head must fetch it from. The scripted final answer is gated on the scan having reached the model: the reader above also looks inside each `tool_result` of the last user turn and puts `[double:document]` or `[double:picture]` into that result's own content (the user's message stays as written), so a head that left the link as it was, or refused it, gets no fixture and a 503. `drive-double.test.mjs` keeps the download answer, the served file and the tenant's declared origin equal.

`memory-conflict-ask` and `memory-correct` drive the voice `remembering` (servers `memories` and `double`), where `memories` stands in for the person's memory behind the memory gate (`docs/servers/hindsight.md`, "In the chat"). Its `recall` answers what the gate gives a voice when a result belongs to an open conflict (marked with `open_conflict_ids`, the question and the conflict's id), and its other two tools carry the definitions of `answer_memory_conflict` and `correct_memory`; a test (`conflict-marks.test.mjs`) keeps the double equal to what the gate's code produces, so the scenarios are about the product and not about a text someone typed. In the first the voice, asked to publish, recalls, presents a surface with the two memories and the answers instead of acting, the driver presses "Keep the second" as the person's answer, and the voice's call of `answer_memory_conflict` is the only write the servers run. In the second the person says the earlier notes no longer hold and the voice calls `correct_memory` naming both memories, not a retain of a sentence about them. That the conflict then closes for every voice and that the corrected memory ends invalidated and restorable is the gate's, proved against a fake Hindsight (`gate-conflicts.test.mjs`), since this tier scripts the memory. The two gate tools are eager on this voice only so the scripted model reaches them without a `tool_search` round trip the double does not script; in an installation they are deferred.

### Files in a scenario

A scenario's `attach` (`{ "file": "scanned-invoice.pdf", "as": "upload" | "text", "size": { "width", "height" } }`, the size for a picture only) attaches a file from `tools/evals/double/files/` before the turn, the way the composer does it: `client.uploadFile` posts it to the head as the person's own message file for the voice's agent (`as: "text"` is the attach menu's "Upload as Text"), and the turn is sent with the record the head answered. aimock reads a request to the model as text and drops a `document` or `image` block before any fixture can match, so `serve.mjs` mounts a reader in front of its `/v1/messages` route: it appends `[double:document]` or `[double:picture]` to the last user message for each kind of file that message carries and hands the request on, and `GET /__double/model-requests` lists what each request carried. A fixture then answers from the file only when the file was there (`fixtures/scan-iban.json`, `photo-iban.json`: the IBAN when the marker is present, "I cannot see an attached ..." when it is not). `scan-iban-upload`, `scan-iban-as-text` and `photo-iban-as-text` pin that a scanned invoice and a photo of a form reach the model on both attach paths (`docs/head/tool-files.md`, "A scan or a photo a person attaches"). The files are a scanned one-page invoice (a picture in a PDF, no text layer) and a rotated, compressed photo of the same page; the IBAN on them is the documentation example.

A tool spec in `aimock.json` may carry `failFirstCalls`, `slowFirstCalls` with `delayMs`, and the
`error` text; `serve.mjs` strips them before the head sees the tool definition. The browser side
of the same patches (the preview itself, hostile content, Italian, the Edit redraw) has no
deterministic scenario here: this tier reads the API, not the DOM.

## The payer scenarios

After the scripted turns, `eval:det` boots a second stack and proves which model each job takes and who pays for it, for five
invented people who differ only in what they may spend: a Claude plan, a ChatGPT plan, both, an Anthropic API key, nothing.
`--scenario payers` runs them alone. Everything is in `tools/evals/payers/`:

- `tenant.payers.yaml`: `features.settings` and `features.subscriptionProxy` on, a Claude provider and a ChatGPT provider on the
  proxy, the key's provider, a voice with a delegate, a voice with no `model:`. The default of every job is Claude's.
- `stack.mjs`: the head and the model double of the tier above, plus the Settings service, the skills, projects and websearch
  services as they run on an installation, and the proxy double. All share the api container's network namespace. Each person is
  registered over HTTP and their accounts are stamped with their grants.
- `proxy-double.mjs`: the proxy's management API (the fake of the Settings tests) and its model calls. It records the account
  behind the `<prefix>/` and the model of every call, then hands it to the model double. The API key's calls arrive under `/key`.
- `jobs.mjs`: one function per job, done the way the product does it: chat and title, delegated run, approval card, schedule,
  quick prompts, learner, web search and research, project notes, memory (`memory-call.mjs`: the relay, the payer and the ledger
  as the memory gate wires them, and Hindsight's two requests).
- `run.mjs`: a job passes only when the calls of every account and the ledger rows of every person are exactly the expected ones,
  so a job that takes a model or an account outside the person's own fails whoever it was for. A person with nothing must call
  nothing, write no row and be told why. Then the cases: a voice with no `model:`, Claude signed out for a person with both plans,
  the proxy restarting mid-chat, Settings leaving the question of the model unanswered.

The background timers of the head and of the projects service are shortened by `fast-ticks.mjs`, preloaded into them, and the
conversations that must be quiet are dated back in the database.

What these scenarios do not cover:

- **An OpenAI-compatible key.** The head does not ask such an endpoint to stream token counts, so a turn with a tool call writes no
  ledger row and there is nothing to assert. The key here is an Anthropic one.
- **The title of a refused turn.** With Claude signed out the chat is refused and is not moved to ChatGPT, but its title is still
  written on the person's cheapest ChatGPT model, and no ledger row records it. The case expects that call and ignores title rows.
- **Settings not answering at all.** The head then waits for it for 90 seconds and says that part of Vera is not answering, since it
  cannot tell which account to use. The case leaves only the question of the model unanswered.
- **Quick prompts tell a person with nothing no reason.** The head's job writes none for them and calls no model.

## What broke, and what was done about it

| Finding | Effect | Handling |
| --- | --- | --- |
| `MCPMock` answers `GET /mcp` with 404 | The SDK in the head (1.30.0) opens that GET after `initialize`; with a session, a 404 means "session terminated". The head logged `404 with active session - session lost`, reconnected three times, opened its circuit breaker, and every tool call failed with `Circuit breaker is open` while `initialize` and `tools/list` had both succeeded. | `serve.mjs` answers that GET with 405 (the spec answer for a server with no stream) in front of the unchanged `MCPMock`. Pinned by a test. |
| The parent's delegation has to name the child's agent id | The id is minted when the agent is created, after the fixtures load. | A fixture writes `{{subagent:Helper}}`; `serve.mjs` resolves it from the `subagent` tool description of the very request being answered, and fails loudly when no such type is listed. |
| The title request carries the whole conversation | A scenario marker in the user text also matches inside the title prompt. | `00-title.json` sorts first and first match wins. |
| `/health` answers several seconds before the head accepts a chat turn | `503 SERVER_NOT_READY` on the first turns. | `waitForChatReady` probes with an empty turn until the gate opens. |
| Streamed `usage` is 0/0 | A scenario cannot assert token cost or `contextUsage`. | Out of scope for this tier. |
| aimock's `strict` mode | An unscripted request is a 503, never a made-up answer. | Left on: a fixture typo is loud. A test checks every scenario marker has a fixture and the other way round. |

Two scenarios were marked `knownGap` because the fork did not do what the expectation says, and
the fork patch `99ce5d9c0` (`fix(mcp): refuse at execution an MCP tool the executing agent does
not hold`) closed both, so the markers are gone:

- **`unlisted-tool`**: the chat agent does not list `drop_note` (the voice's `deny`); when the
  model names `drop_note_mcp_double` the call is now refused with `Tool ... not found`.
- **`unmounted-server`**: the chat voice mounts nothing from `vault`; a call to
  `read_secret_mcp_vault` is refused the same way.

So a voice's `deny` and its mount list are enforced when a call executes, not only in what the
model is shown, and a tool the voice lost mid-turn is refused on the next batch. The running turn
is not aborted: the model gets the error. `approval.deny` (and the approval card) still refuse
separately (`policy-deny`, `write-decline`). The mechanism is `docs/head/approvals.md`, "Refusing at
execution a tool the agent does not hold". A `knownGap` that starts passing turns the run red
(`gap-closed`), so the marker is removed with the fix.

## MCPMock against the clients this repo uses

None of this repo's MCP clients is an SDK client except the head's own:

| Client | Proposes | Result against `MCPMock` |
| --- | --- | --- |
| The head (LibreChat, `@modelcontextprotocol/sdk` 1.30.0, latest `2025-11-25`, supports `2025-03-26`) | `2025-11-25` | Negotiates down and works, once `GET` answers 405 (see above). Stock: broken, as described. |
| `veractl doctor` (`src/cli/lib/mcp-probe.mjs`, raw JSON-RPC over `fetch`) | `2024-11-05` | Works: it never reads the version in the answer. `probeHealthcheck` passes against the double and reports the server's own words on an unknown tool. |
| `src/shared/tool-cost.mjs` (same raw shape) | `2024-11-05` | Same as `doctor` ([INFERENCE]: not run against the double, same wire code). |
| `guard/mcp-shim.mjs` | none | Not an HTTP MCP client at all. It is a stdio JSON-RPC proxy in front of `chrome-devtools-mcp`, so an HTTP mock cannot stand in behind it. Guard and gate tests need a stdio child, which is not what `MCPMock` is. |

The "minimal stub" the card allowed for was not needed: the gap is one status code, so the
answer is a short launcher around the unchanged mock, not a second implementation.
`MCPMock` also returns static results and is not a session-per-user server; the launcher records
every `tools/call` (`GET /__double/mcp-calls`) because "the write did not run after a decline"
is a claim about the server.

## Telemetry

None. Read in `dist/` of 1.43.0: the only outbound code is the recorder and proxy paths
(`recorder.js`, `ws-upstream.js`, the `fal`/`veo`/`grok`/`byteplus`/`openrouter` video proxies,
`fixtures-remote.js`), reached only by `--record`, a `--provider-*` upstream, or an `https://`
fixture path; no analytics host appears in it (the hostnames in the bundle are upstream defaults
for those proxies and one documentation URL in a log message). Observed: the launcher and its
test suite ran under a preload that logs every `net` connect, `dns.lookup` and `fetch`; the only
targets were `127.0.0.1`. The package has no dependencies and no install script, and is pinned
exactly (`1.43.0`, one main author), so a bump is a reviewed change and the fixtures, plain
JSON, are not tied to it.

## What this tier does not do

It proves the head's structure (cards, policy, resume,
mounts) reacts as configured, not that a real model chooses the right tool. `doctor` stays real
and is not run here. The CI job needs the same base image as `boot`; on a box without it the
job fails with the message `ci-boot.mjs` gives.

The `cards` voice (`docs/result-cards.md`) mounts five read-only servers whose tools carry
the real names (`list_issues`, `get_events`, `stripe_api_read`, `stripe_api_search`) and answer with
a fixed Linear-, Google Calendar- or Stripe-shaped result derived from the captured samples, with
synthetic text: `cards-linear` (this week's issues), `cards-linear-many` (30 issues, the 25-row cap),
`cards-linear-hostile` (a script tag, a `javascript:` link, a 10,000-character title), `cards-calendar`,
`cards-stripe` and `cards-stripe-invoices`. `cards-grouped` asks for two calls in one turn (issues and calendar). The head may run parallel calls in
either order, so the scenario declares them as `{ "parallel": [...] }` in `expect.mcpCalls`: that group is
compared as a multiset (same calls in any order, none missing or extra) while order between entries still
matters. The scenario asserts the head executed the call and answered; the card itself is DOM, so it is
checked in a browser against a held stack, not by `checkDet`.
