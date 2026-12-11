# Tenants: where they live, how to get them, and what happens when they are missing

A tenant is one deployment of the assistant: persona, brand, domain, mounted servers, voices,
and which credential names each server needs. Its files live in **a directory of their own,
outside this repository**: the tenants are private to whoever operates them, so this product
never carries one. This repository holds the loader and the schema (`packages/core/tenant.mjs`),
the documented placeholder for the shape (`packages/core/tenant.example.yaml`), and a complete,
invented example directory (`examples/tenants/example/`: `tenant.yaml`, `prompts/`, `legal/`,
brand assets) to copy from. This document is about that boundary, not about the schema fields
(the rest of it).

## Install-time settings: what belongs to the box

Where a box keeps things is not part of any tenant and not part of the code. Each of these has a
neutral default and one environment variable that overrides it (`packages/core/install.mjs`):

| Variable | Meaning | Default |
| --- | --- | --- |
| `ASSISTANT_CONFIG_HOME` | where the box's assistant config lives | `$XDG_CONFIG_HOME/assistant`, `~/.config/assistant` |
| `ASSISTANT_TENANTS_ROOT` | the directory holding one `<tenant id>/tenant.yaml` per tenant | `<config home>/tenants` |
| `ASSISTANT_CLIENTS_DIR` | the directory a tenant's credential files live under, one subdirectory per tenant | `<config home>/credentials` |
| `ASSISTANT_TENANT_DIR` | one tenant's own directory, when a process serves exactly that one: it wins over the tenants root (the compose project's services set it) | unset |

A box that keeps these elsewhere sets them once in **`<config home>/install.env`** (`KEY=value`
lines, `#` comments, one pair of surrounding quotes stripped) or in the environment. The CLI's
entry point reads the file before anything else; a variable already in the environment is never
overwritten by it. A missing file is the normal case. The compose render hands the same file to every service that reads the tenant or credentials, so a
service sees the same `ASSISTANT_PUSH_STATE`, `ASSISTANT_CLIENTS_DIR` and the rest as
the CLI that rendered it (never set `ASSISTANT_TENANT_DIR` in it). Write absolute paths: a container does not expand `~` or `$HOME`. Other settings that go in it:

| Variable | What it is |
| --- | --- |
| `ASSISTANT_DATA`, `ASSISTANT_PUSH_STATE` | the head's data and Web Push directories (default `<state dir>/data`, `<state dir>/push`); a service that pushes and the head's container must agree on the latter, and a push with the directory missing says so |
| `ASSISTANT_REGISTRY` | the registry prefix an overlay image is pushed under |
| `ASSISTANT_PROJECT_UPDATE_COMMAND` | an executable a dispatched worker runs for a project's closing update; unset, the worker is told this installation has none |
| `ASSISTANT_NEUTRALITY_TERMS` | extra comma-separated names the product skills must not carry (`node packages/skills/lint-trees.mjs` also reads every tenant under the tenants root) |

There is **no default tenant id** anywhere. A process with neither `ASSISTANT_TENANT_DIR` nor a
tenant id (`--tenant <id>`) fails with a message saying so.

## Getting the tenants onto a box

The tenants are a separate private repository that the operator keeps (one directory per
tenant, `<id>/tenant.yaml` and its siblings). On a new box, clone it where the tenants root
points:

```bash
git clone <your tenants repository> ~/.config/assistant/tenants
```

or clone it anywhere and set `ASSISTANT_TENANTS_ROOT` (in `install.env`) to that directory. Changing a
tenant is a normal commit in that repository; this repository carries no pointer to it, so
there is nothing to bump here. To start a tenant from nothing, run `assistant install` (`docs/install.md`), or copy `examples/tenants/example/`. A client's own deployment can live in a
tenants repository of its own, on its own box.

## What "the tenant is absent" means, concretely

Three distinct states, all reachable from an ordinary day, and all different from "a tenant is
misconfigured":

1. **No tenants root at all, or an empty one.** The directory `ASSISTANT_TENANTS_ROOT` (or the
   default) names does not exist or holds no tenant directory.
2. **The root is populated, but the requested tenant id has no directory under it.** A typo, or a
   tenant that has not been cloned or created on this box yet.
3. **The directory exists, but `tenant.yaml` fails schema validation.**

## The CLI says so, it does not crash (LOR-373)

The CLI (`packages/cli/lib/tenant-resolve.mjs`, the one place every command resolves `--tenant`
through) distinguishes the three states and prints a message naming which happened and the exact
command that fixes it:

- No tenants root, or no tenant directories in it → names the root it looked at, tells the
  operator to point `ASSISTANT_TENANTS_ROOT` (or `install.env`) at the directory holding their
  tenants, or to run `assistant install`. It does not
  read anything under the root first and fail on a generic ENOENT.
- The id has no directory under a populated root → lists the tenant ids that *do* exist there
  (reading the directory costs nothing and turns a typo into a one-line fix) and names the
  path to create it at.
- The file exists but fails the zod schema → surfaces the loader's own field-and-line error,
  not a generic parse failure.

None of these is a crash (uncaught exception, stack trace, non-zero exit with no message a human
can act on). `ASSISTANT_TENANT_DIR` skips the first two checks on purpose: it points at one
tenant directory, so "is the tenants root populated" no longer applies.

## Why credentials are refs, never values

A `tenant.yaml` never contains a credential value. It contains the credential's NAME, and the
runtime resolves that name to an actual secret under `<clients dir>/<tenant>/<name>`
(`ASSISTANT_CLIENTS_DIR`, default `~/.config/assistant/credentials`) on the box that runs it,
the same convention this product uses for the dispatch bearer token, the tunnel secret, and
every MCP server's API key. This is what lets a tenants repository be cloned, diffed and read
without ever exposing a secret: there is structurally nothing secret in it to expose. It is also
why the loader (LOR-370) rejects a tenant file containing something that matches a known
credential shape (Linear API keys, personal tokens, Slack-style bot/user tokens, and similar)
outright, rather than trusting that nobody will ever paste one in by accident. The exact set of
shapes checked lives in the loader itself, not here, so this document does not repeat a pattern
that would otherwise trip the same check.

A value typed in the head's Settings area (`features.settings`, LOR-635) is stored in that same file, but encrypted: one line,
`assistant-vault:v1:<...>`, AES-256-GCM bound to the tenant and the credential's name, under a key in
`ASSISTANT_VAULT_KEY_FILE` (default `<config home>/vault.key`, 0600, never in the head's database or a git history).
`readCredential` (`packages/core/vault.mjs`) reads both that and a bare hand-made file, which is what the renderer
uses, so nothing existing changes. Back the key up beside `install.env`: without it those credentials are typed again.
`docs/servers/settings.md` has the rules and what this does not cover.

## Securing the tenants repository

The tenants repository is private and holds real client configuration, so apply the baseline to
it the same way as to any private repository the operator owns: Dependabot vulnerability alerts
and security updates on, the workflow token read-only by default and unable to approve its own
pull requests. Where the hosting plan carries them, add repository rulesets and secret scanning
with push protection; on a plan that does not, the loader's credential-shape check above is the
only gate, so keep real values out of the repository by habit as well. The product repository
itself runs gitleaks on every pull request (`AGENTS.md`, "CI") with an allowlist for the invented
`example.com`/`example.test` values only.

## The example tenants

Three tenants ship with the product, all invented:

- `examples/tenants/example/`: a complete tenant directory (`tenant.yaml`, `prompts/`, `legal/`,
  brand assets) to copy and edit. Every example in these docs points at it.
- `packages/core/tenant.example.yaml`: the same shape with every field commented; the schema's own test fixture.
- `packages/core/tenant.homebase.fixture.yaml` and `packages/core/tenant.acme.fixture.yaml`: the
  test fixtures, a personal-shape tenant (`homebase`, persona Aria, agents and browsers in containers, email-only
  auth) and a client-shape one (`acme`, persona Ivy, no agents and no browser, Google SSO, several
  users). The tests and the CI `boot` job run on them, so the shapes below are exercised, not
  just described.

## What an installation runs: `features.dispatch` and `features.browser`

There is no `harness` field: a tenant file that names one does not load. What a tenant runs is set by its features. `features.dispatch` runs each coding agent in a container of
the worker image, with the gate store the escalation service owns (the `containerHarness` block gives the agents their environment). `features.browser` runs a voice's Chrome
in a hardened container of its own, configured by the required `containerBrowser` block (`docs/servers/browser-container.md`). A tenant with neither (the `acme` fixture) needs
no worktree, gate or browser substrate to name. A voice of a tenant that mounts `dispatch` is told it hands work to workers. See `AGENTS.md`'s "Reaching the box's own tools"
for why every call to `docker`, `git worktree` and `omp` lives in `packages/harness-local` and `packages/harness-container`.

## The prompt's first two blocks: where the rules and the profile live now (LOR-768, LOR-920)

A rendered prompt opens with BLOCK 1 (the rules that hold regardless) and BLOCK 2 (who the assistant works
for). Every tenant renders the same two bodies, between markers: a small built-in rules block and its own
`persona.description`. The head replaces each, per run, with **the signed-in person's own** always-on files, `rules/rules.md` plus
`rules/writing.md` for BLOCK 1 and `rules/profile.md` for BLOCK 2, from their library (`docs/skills.md`, "Each person's
library"); a person with none reads the built-in text unchanged.

The tenant fields that used to name that text, `rulesFile`, `profileFile` and `corpus`, are **retired**. A tenant file that
still names one loads, with a warning that says where it went, and the field changes nothing in the render: the skills service copies
`profileFile` and `rulesFile` into the owner's `rules/profile.md` and `rules/rules.md` when it starts, when the owner has none
(`docs/skills.md`, "The cutover"). The corpus is no longer read: a tenant that took its rules and profile from a corpus puts them in the
owner's library (the person writes them, or an agent proposes them). A later release (LOR-925) turns the warning into a refusal, so delete the
lines.

## The `gates` settings

How long the escalation service keeps the questions it holds (`gates:` in `tenant.yaml`, all optional):
`pendingTtlHours` (default 48): an unanswered question is closed as `expired` after this many hours, so a
dead question stops being answerable; `resolvedTtlDays` (default 7): an answered question is deleted after
this many days. A question whose dispatch run has ended is closed at once, whatever these say. The store
itself is a directory of files under `~/.local/state/agent-escalation/gates/` (`ESCALATION_GATES_DIR`
moves it); see `AGENTS.md`, "A worker can ask back".

`gates.publicUrl` (LOR-645) is retired with the pages it served (LOR-673, LOR-674): a question, a password and the screen of a
handoff are answered inside the head over the signed-in session, so no gate page is served on a public hostname. A tenant file
that still names it loads and the value is ignored; delete the line, and the ingress rule for that hostname.

## The `servers[].logo` field (LOR-935): a mark of the tenant's own

`logo: brand/logos/<name>.svg` gives one server its own mark: a plain SVG file inside the tenant directory (a relative path with no `..`, like a voice's
`avatar.logo`; a file that is missing, over 128 KB, not a plain drawing or resolving outside the directory is ignored and the mark falls back to the
product's own rules). It wins over every mark the product recognises and is served by the same logo routes as any other (`/logos/connector/<name>`), so
a service the product ships no mark for (a client's own hub) is shown with its own. The example tenant gives `example-notes` an invented one.

## The `servers[].writeTools` field (LOR-422): the click a tenant without the gate still gets

A tenant with no browser feature has no phone-home gate: the escalation service's
browser shim needs `features.browser` to reach, and without it a mutating tool call
would reach the server with no confirmation at all. `writeTools` is the tenant's answer: each
entry names one of the server's mutating tools (a bare name or glob, same convention as
`approval`, no `_mcp_<server>` suffix), and `render-librechat.mjs` merges every server's list
into the endpoint-level `endpoints.agents.toolApproval.ask` that LibreChat's own HITL
machinery evaluates outside the model. A matching call suspends the run to the checkpointer
(the app's own Mongo by default) and shows an in-chat approve/reject/edit card, with the
renderer's `reason` text naming the tool. This is not a `deny` fallback: upstream per-tool
approval exists (the spike behind this issue verified the SDK's `decide()` order, `deny -> ask
-> allow -> bypass`, by running it), so the write happens once a human clicks, rather than
being refused outright.

Two curation rules the field shares with LOR-342's hand-written lists, since both render into
the same block: a tool the browser shim already phones home for must not appear in
`writeTools` either (the same click would be confirmed through two UIs), and a pattern in both
`approval.ask` and `writeTools` is emitted once, never twice. A tenant with a curated gate keeps naming its
gate in `approval.ask` (and so renders no `reason`); `writeTools` is the declarative shape a
new tenant without a curated deny list writes instead.

### `gateUnclassified` and `readTools` (LOR-510): a tool nobody listed is a write

`writeTools` fails open: under `mode: bypass` a tool the file never named runs with no card,
so a server that gains a tool is a silent write until someone edits the list. A server that
sets `gateUnclassified: true` inverts that. Every one of its tools not matched by `readTools`
(same pattern shape as `writeTools`, no `_mcp_<server>` suffix) raises the same card, with no
list edit when the server ships a new tool. `readTools` without `gateUnclassified` is a load
error, and so is naming the same pattern in `readTools` and in `writeTools`/`approval`.

How it renders, because the obvious encoding does not work: the SDK ranks `deny -> ask ->
allow -> bypass`, so an `*_mcp_<server>` ask rule cannot be reopened for the reads with an
`allow` entry, and `globToRegex` has no negation. The renderer cannot ask the server for its
tool list either. So when any server opts in, `toolApproval` leaves `mode: bypass` for
`mode: default` (an unmatched name asks) and carries an `allow` list: every server that did
not opt in whole (`*_mcp_<name>`, exactly its behaviour under bypass), each opted-in server's
`readTools`, and LibreChat's own tool names (`tool_search`, `subagent`, `execute_code`, ...,
`render-librechat.mjs`'s `LIBRECHAT_OWN_TOOL_PATTERNS`). A built-in tool missing from that
list fails closed with a card; re-read it when the fork rebases. `deny` and `writeTools` keep
working unchanged, and a tenant with no opted-in server renders the same bypass block as
before.

MCP's `readOnlyHint: true` annotation is not consulted by the renderer, which never talks to
the server. The check that does is `assistant doctor` (LOR-511): it lists the server's tools
and fails on any that neither `readTools` nor `writeTools`/`approval` classifies, including
one that advertises the hint, so promoting it to `readTools` is a deliberate edit.

A server that signs each person in themselves (`auth.kind: oauth` or `oauth-user`), sets `gateUnclassified: true` and is narrowed by no voice (`deny`, `keep`) may
be mounted before anyone has signed in to it (LOR-772, LOR-773: the wizards add a connector first and sign in after, because adding one restarts the head).
`assistant sync` lists its tools through the sync account's own connection; where that account has not signed in and the list stays empty it no longer stops:
it warns and gives each voice the server's pin (`sys__all__sys_mcp_<name>`, `packages/core/open-ended-server.mjs`), which the head expands at run time into
the tools of the connection of whoever is asking. Any other server with an empty list still stops the sync, because writing it would strip the voices' tools.

## The `servers[].memory` and `voices[].client` fields (LOR-638, LOR-934): two archives, one server each

A memory server says what it is by `memory`, whatever its name. `memory: personal` mounts the signed-in person's own archive: scope `user`,
one bank in the URL (the gate's, `http://127.0.0.1:8333/mcp/<identity>/`, rendered with `{{ASSISTANT_USER_BANK}}`). `memory: group` mounts
the installation's shared archive: scope `install`, a fixed bank, and every tool that is not a read asks for the approval card. A tenant has
**exactly one server per memory role**: one `memory: personal` server (the examples and fixtures call it `memory`) and at most one group server
(`team-memory`), each mounted by every voice that needs it; `loadTenant` refuses a second personal server and names both. There is no per-server
`tags` field. A voice that works for a client says so with `voices[].client: <slug>` (`acme`), and the memory gate adds the tag `client:<slug>` to
every memory that voice writes, in code and never by the model, whatever server it writes through; the memory server is the same one the chat voice
mounts, so what the client voice writes is in the person's one archive, tagged. The gate learns which voice is calling from the agent the head names in
each tool call (`docs/fork.md`, "Which voice is calling a memory server") and maps it to the voice through `agents.json` and to the tags through
`tenant.yaml`, so a voice added, renamed or given a client takes effect without restarting the gate. A voice with `client` is also a client voice for
a person's own connectors (a new one is not put on it unless its owner picks it, LOR-839). The group server's mount sends `by:{{ASSISTANT_USER_KEY}}`, the
verified user. Both servers send `Authorization: Bearer ${MEMORY_GATE_KEY}`; the real Hindsight key stays behind the gate (`docs/servers/hindsight.md`).
A dispatched worker's memory is its person's archive; whether a run is given it, and how it recalls and retains, are `dispatch.agent.memory` (below).

## The `servers[].fileLinks` field (LOR-683): a link a server hands back becomes a file of the conversation

Some servers save a file and answer with a link only they can open: workspace-mcp's `get_gmail_attachment_content` and
`get_drive_file_download_url` say `Download URL: http://localhost:8771/attachments/<id>`, a loopback address neither the model
nor the owner's phone can reach. A server that lists the path prefixes its file links sit under gets each such link fetched by
the head, stored as a file of the person who asked, attached to the assistant message (one chip that opens it, on desktop and
phone) and read back to the model in the same turn, with the link removed from what both see. The same server then takes such a
file back by its id, `{"file_id": "<id>"}` in a call's `attachments` (LOR-911):

```yaml
servers:
  - name: gws-personal
    transport: { kind: streamable-http, url: http://127.0.0.1:8771/mcp }
    fileLinks:
      - /attachments/
```

Each prefix starts and ends with `/` and has no query, fragment, `%`, backslash or `..`; a stdio server cannot declare any (it
has no origin), and the head's own MCP Builder cannot set the field. The fetch goes to the server's transport origin only,
under these prefixes only, follows no redirect and sends no credential; size and type are the agents endpoint's `fileConfig`,
bounded by 50 MB. A fetch that fails leaves a plain line, never the link. The mechanism, what it does not cover and the specs
are in `docs/fork.md`, "A file a tool hands back by link" and "A file of the conversation sent by a tool". Unset (the default) a link stays as the server wrote it, and the
rendered `librechat.yaml` of every other server is unchanged.

## The `servers[].hosted` field (LOR-766): a server the install runs itself

An entry of `servers:` names where the head reaches a server (`transport`). On a box that is only Docker (`deploy.profile: compose`) that place must be something the install provides, not a unit, a path or a package of the box underneath. For three kinds of server the
install provides the container: set `hosted` on the entry, and `assistant render` turns the container's compose profile on and writes what it reads (`docs/install.md`, "Servers the install hosts"):

| `hosted.kind` | Entry | Other keys | Container | Doc |
| --- | --- | --- | --- | --- |
| `google-workspace` | `streamable-http`, `http://127.0.0.1:<port>/mcp` (a port of 1024 or more, one per account, not 8780, 2785, 2786, 3080 or 27018; the Settings area gives 8771 to 8779), `auth: none` | `clientFile` (the account's Google OAuth client, a file under the credential root; `google-client-<server name>.secret`, sealed by the vault, when made from Settings), `email` (the pin; the Settings area always sets it) | `gws-accounts` | `docs/servers/gws.md` |
| `openwa` | `streamable-http`, `http://127.0.0.1:2785/mcp`, `auth: header` | `account` and an `owner` on the server (one per person); `adminKeyFile` (optional, the one installation key a first start is seeded with) | `openwa` | `docs/servers/openwa.md` |
| `telegram` | `streamable-http`, `http://127.0.0.1:2786/mcp`, `auth: header` | `account` and an `owner` on the server (one per person); `apiIdFile`, `apiHashFile` (the installation's one Telegram application), `userTokenFile`, `expectedUsername` (optional) | `telegram-mcp`, `telegram-gate` | `docs/servers/telegram.md` |

Each file key is a name under `<clients dir>/<tenant>/`: letters, digits, dot, dash and underscore, never a directory, `..` or a path of the box, and never a value. A tenant carries at most one OpenWA and one Telegram server for each person (LOR-937), each with its own `account`, and no two Google accounts share a port.
No `hosted` key means the entry names an address the install does not run (a vendor's, or a process of the box), as before; a stdio server (a database connector, a browser mount) is hosted by the head's own image, not by this key, and names `/app/mcp/...` and
`/app/browser-guard/...`. `assistant doctor` fails a compose tenant whose server names a port or a path outside the install, by server name (`docs/install.md`).

## A stdio server that runs a package: name its version (LOR-1161)

A `stdio` server is a command the head starts. When the command is a package runner (`npx`, `npm exec`, `pnpm dlx`, `bunx`, `uvx` or `pipx run`) the package is fetched from a registry, and `loadTenant` refuses
the file unless the package names one version, so a start of the head never depends on what is newest that day:

```yaml
servers:
  - name: discord-notes
    transport:
      kind: stdio
      command: npx
      args:
        - -y
        - mcp-discord@1.5.4      # not `mcp-discord`, `mcp-discord@latest` or `mcp-discord@^1.5.0`
```

- npm runners take `name@1.2.3` (a scoped name too: `@scope/name@1.2.3`; `npm view <name> version` prints the newest). `uvx` takes `name==1.2.3` or `name@1.2.3`, and `pipx run` takes `name==1.2.3`. The package is the first argument that is not an option, or what `--package`/`-p` (`--from` for `uvx`, `--spec` for `pipx`)
  names, and every `uvx --with` one; whatever comes after the package is the program's own.
- A git or tarball location is accepted when it carries a full commit id (40 hexadecimal characters: `github:owner/repo#<commit>`, `git+https://host/owner/repo.git#<commit>`, `https://codeload.github.com/owner/repo/tar.gz/<commit>`), never a branch or a tag. A path is not a download and is not judged.
- The message names the server, the runner and the package and says what to write. A range, `latest` and a bare name are all refused: they are what made two starts of the head download the same package into one cache at the same moment (the update to 0.1.0-rc.76, 2026-12-03, failed with `ERR_MODULE_NOT_FOUND` under `/home/node/.npm/_npx/`).
- The head's image carries the `npx` packages (and `npm exec`'s): `node deploy/overlay/build.mjs` fetches each one into the head's `npx` cache while it builds the image, so the head, the next head an update starts beside it and a restart start the server with no download and no install (npm still reads the package's metadata from the registry, which writes nothing). Only npm's runner is in the head's image; a `uvx`, `pnpm dlx`, `bunx` or `pipx run` server needs that runner there and still downloads at its start.
  A package that cannot be fetched fails the build, which an update reports (and undoes) before the next head starts. `docs/install.md`, "A stdio package is a pin of the installation", says how to move to another version.

## `--page-frames` in a browser mount's `args` (LOR-533): a picture of each page, per mount

A stdio server that is fronted by the browser guard (`/app/browser-guard/mcp-shim.mjs`) can keep a picture of each page its
page-changing calls leave, for the head to draw as a card under the call. It is a flag in that mount's own `args`, before
the `--`, the way `--secret-tools` is, and a switch of no other kind: there is no `tenant.yaml` key, no schema change, and
the renderer copies `args` through unchanged (`packages/core/render-librechat.test.mjs` pins both flags and that a mount that
does not name it stays as it was). `env:` takes credential names and never values, which is why it is not an environment
variable in a tenant file.

```yaml
servers:
  - name: browser
    transport:
      kind: stdio
      command: node
      args:
        - /app/browser-guard/mcp-shim.mjs
        - --page-frames        # this mount keeps a picture of each page it changes
        - "--"
        - node
        # ...
```

The `homebase` fixture's `browser` server is the only mount that carries it (an owner's choice, 2026-10-07); the client
mounts (`browser-studio`, `browser-acme`) must not, and a client tenant's own browser mount stays
off unless its owner decides it the same way: the frame is a copy of a page the voice browsed, kept in the head's container
for 15 minutes. What it stores, when it is withheld and who can fetch it is `docs/servers/browser.md`, "A picture of each
page the agent changed". A new value is picked up by recreating the `api` container (`assistant up`), like any mount
change; the head's route and card need a base image built from a fork commit with the read-only browser card, `3012ca944` or later (`docs/fork.md`), and a head without it
simply never draws the card (the extra line in the result is inert text). A tenant with `features.browser` off or no `browser` server has
nothing to switch.

## `--handoff-tools` in a browser mount's `args` (LOR-832): the screen handoff is a tool of the mount

A client voice hands its own Chrome profile's screen to the person (a login wall, a one-time code, a CAPTCHA) through two tools of
its own browser mount, `request_handoff` and `end_handoff`, which the mount offers when its shim flags carry `--handoff-tools`
(before the `--`, like `--secret-tools` and `--page-frames`). There is no `handoff` server kind any more: `loadTenant` refuses a
tenant that still declares a server at `http://127.0.0.1:<dispatch port>/handoff/<profile>`, naming the server and saying to add the
flag to the browser mount instead. The mount needs a `dispatch` server (`streamable-http`, `auth: header`) to ask, and `render-librechat.mjs`
gives it the profile, the dispatch address, the dispatch credential by name and the person as environment variables, never as
arguments. What it does and why it adds no authority is `docs/servers/handoff.md`.

### Handoff servers: migrating an existing tenant

For each `handoff-<name>` server of an existing `tenant.yaml`:

1. Delete the `handoff-<name>` entry from `servers:`.
2. Delete `handoff-<name>` from the `servers:` list of the voice that mounted it, from that voice's `deny:` and `keep:` maps, and from `roles[].connectors`
   or `access.member.connectors` if a list names it (a name that is not a server fails the load).
3. In the `args` of the voice's own browser mount (`browser-<name>`), add `--handoff-tools` between the shim's path and the `--`:

   ```yaml
   args:
     - /app/browser-guard/mcp-shim.mjs
     - --handoff-tools
     - "--"
     - node
     # ...
   ```

4. Rename the voice's eager tools: `request_handoff_mcp_handoff-<name>` and `end_handoff_mcp_handoff-<name>` become
   `request_handoff_mcp_browser-<name>` and `end_handoff_mcp_browser-<name>`, and a `deny` entry that named them moves to the browser mount's key.
5. Run `assistant render`, then `assistant up` (not `sync` alone: the tools must exist on the running head before they are priced), and
   `assistant doctor`.

The `chat` voice needs nothing: it keeps `request_handoff` and `end_handoff` from `dispatch`, for any profile it may use. Do not add the flag to
its browser mount, which would offer the same two names a second time.

### Migrating a tenant that mounted one memory server per client (LOR-934)

Until LOR-934 a client voice that must write `client:<slug>` mounted its own tagged copy of the personal server (`tags: ["client:<slug>"]`, often named
`hindsight-<client>`), because the gate added tags per mount and the head could not tell it which voice was calling. The field is gone, and so is the copy.
To migrate: delete every personal server but one (the one with no tags); put `client: <slug>` on the voices that used a tagged copy; mount the remaining
server on those voices (`voices[].servers`, `keep` and `eager`, renaming `<tool>_mcp_<copy>` to `<tool>_mcp_<kept>`); remove any other `tags` field, which
the schema no longer knows. A tenant that still declares two personal servers is refused with both names. The scaffold declares one personal server
(`memory`) and the group server, and nothing creates a copy.

## The `voices[].owner` field: a voice that belongs to one person (LOR-1122)

`voices[].owner` is an email. A voice with an owner is that person's alone: nobody else sees it in the picker, in Settings, in a run or in the
agent the head keeps for it, and an administrator, the installation's owner included, is nobody else (`docs/multi-user.md`, "A voice and its
connectors that belong to one person"). Such a voice mounts only servers with the same `owner` and the installation's own services (memory,
dispatch, escalation, skills, watch, pages, artifacts); any other server is a load error naming the voice, the server and its owner. A server
may name its `owner` as before (a browser profile, a mailbox, a connector a person added), and then only that person reaches it. A shared
voice cannot list an owned voice in `subagents.childVoices`. `examples/tenants/example/tenant.yaml` carries one owned voice and its connector.

## The `voices[].asks` field: a voice that may ask and show cards (LOR-995)

Off by default. On, `sync-agents.mjs` puts `ask_user_question` in the voice's agent tools, which equips the voice with two tools that stop a run
for the person: `ask_user_question` (a question, with options if the answers can be listed) and `present_card` (a card with a title, a note and up
to four buttons that reply, ask the voice to call one of its own tools, open a page or close the card; `docs/write-approval-gate.md`, "Cards a voice
presents"). A button never approves anything and never runs a tool by itself: a tool the voice calls afterwards asks the person again when it
is in `approval.ask` or `writeTools`. It is opted into per voice because a voice that works unattended (a scheduled chat, a client voice) must not stop
to ask. Applies with the next agent sync (`assistant sync --write`, or `up`).

## The `voices[].describeIntent` field: the tool card speaks the tenant's language

Off by default. On, the voice's agent gets `tool_options: { "*": { describe_intent: true } }`
(`sync-agents.mjs`) and `render-librechat.mjs` adds the `tool_intents` capability to
`endpoints.agents.capabilities`, restating LibreChat's whole default set because that key
replaces it. Every tool call then carries a first `intent` argument the model writes as a
one-sentence live status, shown on the tool card instead of the raw tool name, the way ChatGPT
and Claude label their steps. The head's own description of that field is English with an English
example, so `render-prompt.mjs` appends one line telling the voice to write it in the tenant's
language. It costs one parameter per eager tool schema, so it is opted into per voice: the
`chat` voice of the `homebase` fixture has it, the client voices (already at 98-100% of their ceilings) do
not. Deferred tools carry it too once `tool_search` loads them.

## `persona.personality` and `features.face` (LOR-1011, LOR-1012, LOR-1015): the root voice's character and its face

The root voice is the voice a new chat opens on (`voices[].softDefault`), or a tenant's only voice. Its character is `persona.personality`, optional, and
every field has the product's neutral default (calm and precise), so a tenant that writes none of it still has one, and a tenant that writes one field keeps
the default of the others:

- `tone`: how the voice sounds, in a few words.
- `traits`: one to five words for what it is like.
- `status`: how it words what it says it is doing while it works.

`render-prompt.mjs` writes the three into that voice's prompt as one paragraph ("Your manner is ..."), in the language of the file, like `description`; a client
voice carries none, because it speaks in the client's own register (`personality.mjs`). `statusWords` is a map from an expression of the face (`idle`,
`listening`, `thinking`, `working`, `browsing`, `waiting`, `done`, `sorry`, `asleep`) to the line the face says for it, a text or one per language like
`welcome`; an expression left out says the head's own plain word in the person's language (`com_face_line_*`).

The face itself is drawn from the palette: the tile of the mark family with two eyes and the open check as the mouth, in the hue of the root voice's avatar
(`brand/face.mjs` writes the stills, the head's `Face` draws the live one). `features.face` is the tenant's switch, on by default; `render-env.mjs` writes
`TENANT_FACE` (`{ default, palette, words? }`) only with it on, `/api/config` carries it as `face`, and without it the head draws the mark as before. Each
person can also turn the face off on their device (Settings, accessibility); with either switch off a surface shows its mark. The installed PWA icon, the
maskable icon and the favicon are not the face (LOR-1064).

## The `auth.kind: oauth-user` server arm (LOR-411): a connector this deployment runs itself

`ServerAuthSchema` takes a third per-user shape next to `header` and `oauth`. On `oauth` the
authorization server is someone else's (Slack, Atlassian, a notetaker) and LibreChat is only the
client storing each user's token; on `oauth-user` the compose service IS its own OAuth 2.1
authorization server (DCR, PKCE, each MCP session bound immutably to the Google account that
authorized it), and declaring one is the gate that starts it: `render.mjs` adds the `gws`
profile to `compose.env`, the proxy's Caddyfile routes the AS, `doctor` checks
the container's health. No `features` flag is involved; the server list is the switch. The arm
requires two credential refs (`clientIdRef`/`clientSecretRef`, the SERVER's own upstream OAuth
client, never the head's `GOOGLE_CLIENT_ID` pair) and takes an optional `scope`; leaving
`scope` unset lets LibreChat's DCR request ask for exactly the scopes the AS advertises.
`docs/servers/gws.md` owns the live instance, the provisioning steps, and the two-account
isolation runbook that gates a client tenant's block.

## The `deploy` key (LOR-641, LOR-1126): the compose installation

Vera has one way to run: the compose installation (`docs/install.md`). Every service of the product is a service of one compose project
(`deploy/compose/compose.yml`, a Compose profile per service the tenant's features turn on), a proxy of its own terminates TLS. `tenant.yaml`'s `deploy` object therefore has one profile, `compose`, which is also the default, so a tenant file with no
`deploy:` block is a compose installation (`packages/core/tenant.mjs`):

- `profile: compose`. The host profiles that came before it are gone: `tunnel` (`docker compose` plus `systemd --user` units and a `cloudflared` unit on the host) and
  `ec2-nginx` (an nginx vhost and a system unit). A tenant file that names either, or the old `devbox-tunnel`, fails to load and says to use `compose`.
- `ingress`, optional: how the head is reached from outside (`acme`, `internal`, `tunnel`, `none`; `docs/install.md`, "Reaching the head"). `ingress.kind: tunnel`
  is a `cloudflared` container of the project, not a unit of the host.
- `credentialRoot` is gone too: it named a host path, which a container does not have. Each credential file is kept under `<clients dir>/<tenant>/`
  (`ASSISTANT_CLIENTS_DIR`) and every service is given its own copy of the files it uses. A tenant file that still names it fails to load.

A `credentials:` ref containing a `..` path segment, either shape, fails to load, naming the ref.

### What a fresh box must carry by hand

Extends `architecture.md`'s "State that lives outside the repo" table: the credentials directory (`<clients dir>/<id>/`, plain files or vault-sealed ones, the vault key beside the
config home) is irrecoverable from this repo, because nothing in git can regenerate a real credential, so it is what a migration carries across (`assistant backup`, `docs/install.md`).

## The `features` flags: one owner per renderer (LOR-397)

`tenant.mjs`'s `FeaturesSchema` names the booleans. Each has exactly one owner in
`service-values.mjs` (which service), one in `render-librechat.mjs` (which MCP server
mount), one in `render-env.mjs` (which env block), and one in `doctor.mjs` (which
check it skips when the flag is off, reported as `feature <name>: skipped (feature
disabled)`, one line per disabled flag, from the pure `planFeatureChecks(tenant)`).
A cell reading "none" is not a gap in this table: nothing in that renderer's output
depends on that flag today.

| Flag | compose service | librechat.yaml mount | env block | doctor |
| --- | --- | --- | --- | --- |
| `dispatch` | the `dispatch` service, and with it the `reap` service + its `.timer` (LOR-784: hourly, `reap.sh`, removes the worktrees of finished runs; no flag of its own) | the `dispatch` server | `TENANT_DISPATCH_ENABLED=true` in `librechat.env` (LOR-597): `/api/config` says `dispatchEnabled`, and the head's tasks tray and run references exist and poll `/api/tenant/runs`; a tenant without `dispatch` renders no line and its head never polls. The credential lives in `secrets.env`, never in `librechat.env` | the unit's `is-active`; the server's own healthcheck if it declares one |
| `escalation` | the `escalation` service | a server literally named `escalation`, if one is ever declared (none is today) | the head's key `BROWSER_GATE_KEY` in `secrets.env` (rendered for a tenant with the flag on or a browser mount): the head's question cards (LOR-673) call the service with it | the unit's `is-active` |
| `browser` | the `browser-broker` service | the server literally named `browser` (a client voice's own `browser-studio` is a separate identity's instance, not gated by this flag) | none | the unit's `is-active`; fails outright, before that, if `harness: none` (LOR-395: "browser profiles need a harness that provides them") |
| `memory` | the `memory-gate` and `hindsight` services of the install (LOR-763) (the model it extracts with is `models.routing.memoryAgent`, `docs/servers/hindsight.md`). The gate also cleans every archive on the schedule of `memory.cleanup` (LOR-873: `schedule` `daily`, `weekly` or `off`, weekly by default; `at`, `HH:MM` in `locale.timezone`, 04:30 by default; `staleExperienceDays`, 180 by default), which an administrator sets in Settings and which applies without a restart | the primary personal memory server (`memory: personal`, LOR-638) | `TENANT_MEMORY_URL` (`librechat.env`, LOR-575): the server's origin plus `/v1/default/banks/<its identity>`, the one bank the head's memory page (`/memory`) reads; `TENANT_MEMORY_API_KEY` in `secrets.env`, the same value as the server's own header credential under a fixed name; `TENANT_MEMORY_CLEANUP_URL`, the gate's `/cleanup/<bank>` the page starts a cleanup at, with `MEMORY_GATE_KEY`. None is rendered for a tenant with the flag off, and the page's route then answers 404 | the server's own healthcheck if it declares one |
| `inboxPush` | none | none | `TENANT_INBOX_TOKENS` (LOR-405; token -> userId, one row per `tenant.inbox.senders` entry) rendered by `renderSecrets` into `secrets.env`; a tenant with `inbox` unset (or the flag off) configures no senders and the route answers 503 | none yet |
| `budgetGuard` | the `budget-guard` service + its `.timer` (every 10 minutes), rendered when there is a window to read: a `subscription` provider (or the proxy alone, `subscriptionProxy`), or `spend.perUser` (LOR-706). It reads every provider's windows (each person's own subscription accounts through the proxy) and tells the administrators (an account's owner, for a subscription) once per window at `spend.alerts` (`docs/usage.md`, "Limit windows"). Measure, log and notify only: it never pauses or limits the chat (LOR-440), and the one-generation-at-a-time cap it used to pair with was removed 2026-09-30 | none | none | the service's `is-failed` (its `.timer` checked as a normal unit) |
| `meilisearch` | none (a compose service, gated by a Compose profile instead: `packages/cli/lib/render.mjs` writes `COMPOSE_PROFILES=meilisearch` when the flag is on) | none (search is over chat history already in Mongo, never an MCP server) | `SEARCH` (`render-env.mjs`); `MEILI_HOST`/`MEILI_NO_ANALYTICS`/the master key live in `compose.yml`/`secrets.env` directly, never the rendered template | the compose service's own healthcheck, read via `docker compose ps` (`checkMeilisearch`, LOR-401) |
| `skills` | the `skills` service (LOR-497: the tenant's skills repo working copy, the reflection loop, the owner's skills tools; MCP and, for the team's skills (LOR-707, `docs/skills.md`), an HTTP API on `skills.port`, default 8323). Default `false`: every tenant that predates it renders nothing new. Needs the `skills` block, the `SKILLS_API_KEY` credential and a model gateway (the loop needs one) | the `skills` server (`SERVER_FEATURE`), mountable on a voice only with the flag on; its bearer is `SKILLS_API_KEY`. `render.mjs` also bind-mounts the working copy read-only at `/skills` (`ASSISTANT_SKILLS` in `compose.env`) | `DEPLOYMENT_SKILLS_DIR=/skills` and `DEPLOYMENT_SKILLS_WATCH_INTERVAL_MS=5000` (a `{{#if skills}}` block), which make the head load and hot-reload it | the `skills` row: `/status` on the service (repo pushes, working copy clean, every voice's agent scoped, learner running), plus the server's real `list_skills` call and the unit's `is-active`. `planFeatureChecks` fails the flag under `harness: none` |
| `routineNotify` | the `routine-notify` service (LOR-560: tells the owner on their phone what their scheduled chats did, `packages/routine-notify`; no port). Default `false`. Needs `inbox.senders` with exactly one distinct user (several are refused at load and at render, the token reaches one phone); the unit pins `ROUTINE_NOTIFY_USER_ID` to that user | none | none | the unit's `is-active` |
| `selfMonitor` | the `self-monitor` service + its `.timer` (LOR-783: `assistant self-monitor` once a minute, `packages/cli/lib/self-monitor.mjs`; a compose service with a read-only Docker guard of its own, `docs/install.md`, "The installation tells you when a part stops working"). Default `false`; `standard` and `full` turn it on. The check asks the compose project what runs; refused at load otherwise) and, to tell anyone anything, `access.ownerUserId` | none | none | the unit's `is-failed`; the `self-monitor` and `docker-guard-monitor` containers |
| `watch` | the `watch` service (LOR-560: `packages/watch-mcp`, the URL and price watcher, MCP on the port of the `watch` server entry, default 8324). Default `false`. Needs the `WATCH_API_KEY` credential, a `watch` server entry on `http://127.0.0.1:<port>/mcp` with header auth on that ref and healthcheck `watch_list`, and one inbox user | the `watch` server (`SERVER_FEATURE`), mountable on a voice only with the flag on; list `create` and `delete` in its `writeTools` | none | the unit's `is-active`; the `watch` server row, a real `watch_list` call |
| `pages` | the `pages` service (LOR-545: `packages/pages-mcp`, saved drafts and documents with version-checked writes, MCP on the port of the `pages` server entry, default 8325). Default `false`. Needs the `PAGES_API_KEY` credential and a `pages` server entry on `http://127.0.0.1:<port>/mcp` with header auth on that ref and healthcheck `page_list`; no inbox user. Each page is its creator's (the head signs the person into the mount, audience `pages`; `docs/multi-user.md`) | the `pages` server (`SERVER_FEATURE`), mountable on a voice only with the flag on; list `page_create`, `page_edit`, `page_delete` and `page_restore` in its `writeTools` (the tool names do not start with `pages_`, so the head keeps them whole in the approval key) | none | the unit's `is-active`; the `pages` server row, a real `page_list` call |
| `artifacts` | the `artifacts` service (LOR-649: `packages/artifacts`, the one writer of the artifacts directory with an HTTP API and an MCP endpoint over it, on the port of the `artifacts` server entry, default 8327; `docs/servers/artifacts.md`). Needs the `ARTIFACTS_API_KEY` credential and an `artifacts` server entry on `http://127.0.0.1:<port>/mcp` with header auth on that ref, healthcheck `list_artifacts` and `close_artifact` in `writeTools`. The unit also reads the escalation service's directory, so a publish is pushed like any other. Each artifact is the person's it was published for (audience `artifacts`), and its push goes to that person's devices only (`docs/multi-user.md`) | the `artifacts` server (`SERVER_FEATURE`), mountable on a voice only with the flag on; deferred unless a measured reason makes a tool eager | `TENANT_ARTIFACTS_DIR=/artifacts`, `TENANT_ARTIFACTS_RETENTION_DAYS`, `TENANT_ARTIFACTS_NOTICE_DAYS` and `TENANT_ARTIFACTS_URL` in `librechat.env` (LOR-617, LOR-649), `ARTIFACTS_API_KEY` in `secrets.env` (the service's one bearer, written like every declared credential) and `ASSISTANT_ARTIFACTS` in `compose.env`, which compose bind-mounts read-only at `/artifacts` (an empty folder in the state dir without the flag). Default `false`; on in the `homebase` fixture. The directory is `artifacts.dir` (default `~/.local/state/agent-artifacts`), the days come from `artifacts.retentionDays` (14) and `artifacts.noticeDays` (10, must be less), and `artifacts.maxBytes` (32 MiB) caps one request and one artifact decoded. On: the head's Artifacts page (`/artifacts`, `/artifacts/<slug>`) and its nav entry, one push per new artifact (the push needs `escalation`, the page does not), and the service every publisher goes through. Off: the routes answer 404 and nothing is mounted | the unit's `is-active`; the `artifacts` server row, a real `list_artifacts` call |
| `browserPanel` | the `browser-live` service (LOR-601: `packages/browser-guard/live-server.mjs`, the live reader behind the head's browser panel, loopback `127.0.0.1:8326`, `BROWSER_LIVE_PORT` to override). Default `false`: the chat draws the per-profile browser card as before. Needs `browser`, `escalation` and `dispatch` (take control goes through dispatch's head surface), and **`auth.kind: email-only`**: the panel shows every profile to every signed-in user and there is no per-user scoping yet (LOR-637, LOR-638), so a `google-sso` tenant is refused at load. Its settings are the `browserPanel:` block (`neverPicture` host patterns added to the built-in list of password managers, banks, account pages and QR pairing pages; `neverPictureWords`; `pictures: {<mount>: on|off}`; `machineProfiles`, every profile of the box's registry and not only the mounted and Settings-made ones), all defaulted | none | `TENANT_BROWSER_PANEL=true` and `TENANT_BROWSER_LIVE_URL=http://127.0.0.1:8326` in `librechat.env` (a `{{#if browserPanel}}` block); the head's existing key `BROWSER_GATE_KEY` authenticates its requests, and `/api/config` carries `browserPanelEnabled`. `docs/servers/browser.md`, "The browser panel" | the unit's `is-active` |
| `settings` | the `settings` service (LOR-634: `packages/settings`, the host side of the head's Settings area, loopback `127.0.0.1:<settings.port>`, default 8328; `docs/servers/settings.md`). Default `false`. Needs the `SETTINGS_API_KEY` credential (the head's bearer; `render` creates the file) and someone holding the `settings.*` capabilities (`access.owner`, an `admin` role, or a role's `grants`) | none (not an MCP server) | `TENANT_SETTINGS_URL` in `librechat.env` (`settings.url`, else the loopback port) and `TENANT_SETTINGS_API_KEY` in `secrets.env` | the unit's `is-active` |
| `quickPrompts` | none (the job runs in the head's process, beside the scheduler; no unit). LOR-762, `docs/design/brief-quick-prompts.md`. Default `false`. Needs no credential and no server entry: it reads the person's own conversations, schedules, runs and memory through what the head already reaches, and writes the model call through the endpoint of `models.services.quickPrompts` (by default the title model). The `quickPrompts:` block and `models.services.quickPrompts` are below | none | `TENANT_QUICK_PROMPTS` in `librechat.env`: `{ max, model, fallback }` (`/api/config` says `quickPromptsEnabled`; with the flag off the variable is absent, `/api/tenant/quick-prompts` answers 404 and no job runs) | none |
| `face` | none (the face is drawn in the head). LOR-1012, LOR-1015. Default `true`: every installation's root voice has one. Needs no credential and no server entry; it is drawn from `brand.palette` (the hue of the root voice's avatar) and `persona.personality.statusWords` is what it says | none | `TENANT_FACE` in `librechat.env`: `{ default, palette, words? }` (`/api/config` carries it as `face`; with the flag off the variable is absent and the head draws the mark) | none |
| `subscriptionProxy` | none (a compose service, gated by a Compose profile like `meilisearch`: `packages/cli/lib/render.mjs` writes `COMPOSE_PROFILES=subscription-proxy` when the flag is on; LOR-701, LOR-720; `docs/servers/subscription-proxy.md`). Default `false`. A `subscription` provider needs it (the loader refuses the provider otherwise); the flag alone runs the proxy so a person can sign in to their account before any provider exists. Needs no credential in `tenant.yaml`: `render` makes the proxy's two keys under the tenant's credential root | the `subscription` providers' endpoints (`providers`, above) | `TENANT_SUBSCRIPTION_PROXY_URL` in `librechat.env`; `SUBSCRIPTION_PROXY_API_KEY` in `secrets.env` (only with a subscription provider) | the compose service's health and a real management call (`assistant doctor`) |

`features.answerFromHead` (LOR-598) is retired (LOR-673): the head's own question and answer path is the only one for
every tenant, so there is nothing to switch. A tenant file that still names the key loads and the value is ignored
(`tenant.mjs` accepts it so an old file does not fail the strict schema; delete the line). It no longer needs
`dispatch` and `escalation`, renders no `TENANT_ANSWER_FROM_HEAD`, and is not offered in Settings. What the head's
question cards need is on the `escalation` row: the key.

`meilisearch` is the one flag this table's four columns do not fully
cover: it gates a `docker compose` profile through `packages/cli/lib/render.mjs`, not a service of the table (LOR-401).
That module writes the profile name into the rendered `compose.env` only when the flag is
on; `docker compose up -d` never starts a profiled service whose profile is inactive, so the
`meilisearch` container in `deploy/compose/compose.yml` does not exist at all
for a tenant that leaves the flag off, the same "absent, not merely unreachable" posture
`SEARCH=false` already gives LibreChat's own side.

The proxy (or the `cloudflared` container of `ingress.kind: tunnel`) has no `features` flag at all: the public door is not something any tenant turns off, and `compose.env` always turns on the profile `deploy.ingress` asks for.

A voice that mounts `dispatch`, `escalation`, `browser`, a memory server (`memory: personal | group`), `skills`, `watch` or
`pages` while that server's own feature is off fails to load, naming the voice, the server and the
feature (`tenant.mjs`'s `SERVER_FEATURE` map and `featureOf`, plus its `superRefine` cross-check).

## `models.providers[]`: which providers LibreChat speaks, and how each renders (LOR-698, LOR-398)

`models.providers[]` lists every provider the head speaks to. Each entry has an `id`, a `kind`, a `label`, a
`credential` (the NAME of an entry in `credentials`, never a value), a `baseURL` or a `region` where the kind needs
one, and `models[]` (`id`, `label`, an optional `price` per million tokens: `input`, `output`, `cacheRead?`,
`cacheWrite?`). `models.endpoint` and `models.whitelist` are gone: the providers' own model lists are what a picker
offers and what a reference may name.

A model is always addressed as `<provider id>/<model id>` (split at the first `/`, so a model id may hold one):
`voices[].model`, `models.routing.chat`, `models.routing.memoryAgent` and every `models.services.<id>.model`. The loader refuses a
reference to an undeclared provider, to a model the provider does not list, and a provider whose credential is not in
`credentials`, two providers with one id, and one model id served twice on one LibreChat endpoint (the ledger tells providers apart by endpoint and model id: `TENANT_MODEL_PROVIDERS` below; the same id under providers on different endpoints is fine). `models.routing.titles` is gone too: `services.titles`
is the title model.

| `kind` | needs | env (`render-env.mjs`) | librechat.yaml (`render-librechat.mjs`) | credential (default name) |
| --- | --- | --- | --- | --- |
| `anthropic` | optional `baseURL`: an Anthropic-compatible endpoint in front of the key (a proxy, a test double) | `ANTHROPIC_MODELS`, `ANTHROPIC_REVERSE_PROXY` with a `baseURL`; the key lives in `secrets.env` | `endpoints.anthropic` (title wiring) | `ANTHROPIC_API_KEY` |
| `bedrock` | `region` | `BEDROCK_AWS_MODELS`, `BEDROCK_AWS_DEFAULT_REGION`; no static AWS key, the instance role is the credential | `endpoints.bedrock` (a different provider identity from `anthropic`), `guardrail`/`inferenceProfileArn` below | none |
| `vertex` | `region` | `ANTHROPIC_USE_VERTEX=true`, `ANTHROPIC_VERTEX_REGION` (not `GOOGLE_LOC`, see below), `ANTHROPIC_MODELS` | `endpoints.anthropic` | `GOOGLE_SERVICE_KEY_FILE` (the service-account JSON; `loadServiceKey` in the fork accepts the literal JSON content as the env var's value) |
| `openai` | nothing else | `OPENAI_MODELS` | `endpoints.openAI` | `OPENAI_API_KEY` |
| `google` | nothing else | `GOOGLE_MODELS` | `endpoints.google` | `GOOGLE_KEY` |
| `openai-compatible` | `baseURL`, a `credential` | none | one `endpoints.custom[]` entry named by the provider's `id`: `apiKey: ${<credential variable>}`, `baseURL`, `models.default`, `fetch: false`, `modelDisplayLabel`, and a model's `price` as LibreChat's own `tokenConfig` | any name, required |
| `subscription` | `service`: `claude` or `codex`; no `credential`, no `baseURL`, no `region` | none for either service | one `endpoints.custom[]` entry named by the provider's `id`, keyed by the proxy's client key: `codex` at `<proxy url>/v1`; `claude` at `<proxy url>` with `provider: anthropic` (the head speaks Anthropic Messages to it) and `titleMethod: structured` | none (the proxy's client key is made by `render`; each person's own account is signed in under Settings, Accounts) |

Rules the loader enforces: a field a kind does not take is refused (a `region` on `anthropic`, a `baseURL` on
`openai`, a `credential` on `bedrock`); `anthropic` and `vertex` both render LibreChat's one `anthropic`
endpoint, so a tenant declares at most one of them; two providers of one built-in endpoint are refused. A Claude plan is not one of them (LOR-960): it is a custom endpoint, so
it can sit beside an Anthropic key or Vertex, and a tenant with only a plan renders no built-in `anthropic` endpoint and no `ANTHROPIC_*` variable. A custom-endpoint
provider (`openai-compatible` and a `subscription` of either service) cannot take an id LibreChat keeps for its own endpoints (`google`,
`anthropic`, `bedrock`, `agents`, ...). A credential that is not named `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GOOGLE_KEY` or `GOOGLE_SERVICE_KEY_FILE` still works: `renderSecrets` writes the same value under the variable
LibreChat reads as well. Credential values reach `secrets.env` only.

A `subscription` provider spends the Claude or ChatGPT plan of **the person whose turn it is**, never a shared one: each person
signs in to their own account under Settings, Accounts, and the head adds that person's private prefix to the model of every turn on the
provider (`docs/servers/subscription-proxy.md`). A person with no account for the service is not offered those models and a turn that
still reaches one fails with a message that says to connect one. Titles, the memory agent and summaries run inside the person's own
request and use their account; a service that has no person (`models.services.translation`, `skills`, `research`) pays with the accounts given to it, never a person's (`models.services`, below).
The proxy's port
is an install setting, `ASSISTANT_SUBSCRIPTION_PROXY_PORT` (default 8331, loopback only). The budget-guard unit is rendered when there is a window to read (a subscription proxy or a per-user allowance, LOR-706): an API key
without an allowance has none.

Every agent is written with the LibreChat provider of its voice's model (`sync-agents.mjs`: `anthropic`, `openAI`,
`google`, `bedrock`, or a custom endpoint's name) and that model's id; `web_search: false` and every other
Anthropic-only parameter go only to an agent whose client speaks Anthropic (`speaksAnthropic`: the built-in `anthropic` endpoint or a Claude plan). The head's own memory agent runs on the
`routing.memoryAgent` model's provider.
Each endpoint carries `titleConvo` and `titlePrompt`, and `titleModel` only on the endpoint of `services.titles`'s own
provider. A Claude `subscription` provider's custom endpoint also carries `titleMethod: structured` (a forced tool call, so the
proxy's Claude Code system prompt cannot turn a title into a chat answer; not a tenant setting, `docs/servers/subscription-proxy.md`,
"Titles and cloaking"); every other endpoint keeps the default `completion`.

`librechat.yaml` always carries `transactions: { enabled: true }` (the spend ledger; `balance` stays opt-in with
`spend`), and `librechat.env` carries `TENANT_MODEL_PROVIDERS`, a JSON map `{ "<endpoint>": { "<model id>": { providerId, providerKind } } }` (the endpoint is LibreChat's name for the agent's provider: `anthropic`, `openAI`, `google`, `bedrock`, or the custom endpoint's name)
the head's ledger reads to tag each spend with its provider. `TENANT_MODEL_CHOICES` is the same providers with the names a person reads, a JSON array
`[{ id, label, kind, endpoint, models: [{ id, label }] }]` (`modelChoices` in `packages/core/model-providers.mjs`); the head's model picker (LOR-703)
lists from it what the person's role allows and resolves a reference `<provider id>/<model id>` to an agent's `provider` and `model` through
`TENANT_MODEL_PROVIDERS`. Anthropic-only parameters (`web_search: false`, prompt caching, thinking) go only to an agent whose client speaks Anthropic (the `anthropic` endpoint or a Claude plan's custom one),
for an override as for a stored voice (`parametersFor` in the fork's `tenantModel.js` reads the kind and service the map carries).

`GOOGLE_LOC` does not drive Vertex routing for the `anthropic`/Claude provider, despite driving
it for LibreChat's separate Gemini/`google` endpoint: the fork's own
`packages/api/src/endpoints/google/llm.ts:507` reads `GOOGLE_LOC` for that endpoint's own
multi-region REP mapping, while `packages/api/src/endpoints/anthropic/vertex.ts:195` reads
`ANTHROPIC_VERTEX_REGION` (falling back to `us-east5`) for the Claude-on-Vertex client instead.
Both resolve `eu`/`us`/`global` to the same multi-region REP hostname
(`aiplatform.<region>.rep.googleapis.com`, confirmed for the Anthropic client by
`packages/api/src/endpoints/anthropic/vertex.spec.ts`), so the residency guarantee is identical;
only the env var that sets it differs by endpoint.

### Changing it from the head (LOR-699)

The Models and accounts area of the Settings page edits all of `models` (providers, their model lists and prices, `routing`, `defaults`, `titles`, `services`) under
`settings.write`, and a provider's key through the vault under `credentials.write`, with the refusals in `docs/servers/settings.md` ("What the
head may change"): nothing a voice, a routing entry, an internal service's model or a role's list still uses is removed, a kind's required fields must be
there, an `openai-compatible` address is a public https address, a key never moves to another host unseen, and `models` is restart class `render`. A provider's **test call** (`POST /v1/models/test`) sends one tiny
completion with its key and lists the models the provider offers.

`models.providers[].grants` (LOR-835) says who uses an API key (any provider but a `subscription` one) and with which models: `[{ who, models }]` with `who` a lowercase email or
`role:<role name>` (`role:member` is everyone in no declared role) and `models` the ids the provider lists, `["*"]` (the default) for all. An administrator may use every model of every key.
A plan's people are given on each account in Settings instead (`docs/servers/settings.md`, "Models per account"), so a `subscription` provider takes no `grants`. Editing `grants` takes `users.manage`.

`roles[].models` and `access.member.models` are lists of `<provider id>/<model id>`: the models, besides their voice's own, that the
role's people may pick (empty: the voice's own only; refused on the admin role, which may pick every model). Each must be a model a provider
lists. They still count, for an API key, as grants of those models to that role (the Settings area writes `grants` and empties the lists it migrates); for a plan they are only what
`reachesService` reads to let a role sign in. The Settings service builds each person's picker from them and from the accounts' grants (`GET /v1/accounts/choices`), the head draws it as `modelChoices`
and enforces it at execution (LOR-703, LOR-835: a turn whose
conversation or project names a model the person was not granted runs the voice's own, and the routes refuse it with 403 `model_not_allowed`).

A provider's `models[]` is also the **enabled** set of the model catalog (LOR-723, LOR-726): the account's Manage panel shows every model its provider
lists, read daily by the settings service into a state file (`docs/servers/settings.md`, "The model catalog"), and enabling one is an edit
of that list. A model the provider no longer lists stays in the file, flagged *retired* in the catalog with what uses it. `models.fetch` is never set
on a LibreChat endpoint.
`roles[].agents`, `roles[].defaultAgent`, `access.member.agents`, `access.member.defaultAgent`, `dispatch.harnesses`, `dispatch.defaultHarness` and `dispatch.claudeConfigDir` were removed (LOR-1111): omp is the only coding agent. A tenant file that still names one does not load; the message names the key to delete.

## `dispatch.agent` (LOR-1125)

What the coding agent does in an assignment is set here and in Settings, Coding agent, never read from a machine. Every field is optional; the dispatch service reads the block as each run starts, so a change applies to the next run (`docs/servers/dispatch.md`, "What omp does is set in Vera").

```yaml
dispatch:
  agent:
    models:                      # a model of models.providers[], <provider id>/<model id>, per role
      default: claude/claude-opus-5
      smol: claude/claude-haiku-4-5
      plan: claude/claude-opus-5
    thinking: high               # minimal | low | medium | high | xhigh | max | auto
    memory:
      enabled: true              # off: a run is given no archive
      recallBudget: mid          # low | mid | high
      recallTimeoutMs: 120000
    rules: |                     # standing instructions at the top of every brief
      Keep commits small.
    skills:
      enabled: true
      ignored: [hallmark]        # skills the agent does not use
```

`models` takes the roles `default`, `smol`, `slow`, `plan`, `commit`, `task` and `vision`. A role names a model one of the providers lists and the agent can reach (an `anthropic`, `openai` or `google` key, a `subscription` provider of either plan); a model the providers do not list, a `bedrock`, `vertex` or `openai-compatible` provider, or a role not in that list **does not load**,
and a change in Settings that would do it is refused at save. A role left out is the agent's own choice among the models the run can spend. `memory` also takes `autoRecall` and `autoRetain` (omp's own keys; on by default) and `skills.enabled: false` gives the agent no skills at all.

## `dispatch.repos`, `dispatch.repoHost` and the GitHub App (LOR-794, LOR-813)

The repositories the coding agents work on are `dispatch.repos`, a list of `{ url, roles? }` or `{ url, owners }` the Settings area and each person's Connections page write (an `https` address of a GitHub repository, or of the one host
`dispatch.repoHost` names, and either the roles whose people are offered it, none being everyone, or, LOR-940, the `owners` (emails) it is theirs alone; an entry has `roles` or `owners`, never both, and a personal one goes with its last owner). `dispatch.repoHost` is the operator's: one GitHub Enterprise host, besides github.com, that the
installation's GitHub App and its repositories may be on. Nothing about GitHub access is a credential of the tenant file: the installation has **one GitHub App**, made from the
Repositories area, and each person connects their own GitHub account to it (`docs/install.md`, "Coding agents"; `docs/servers/dispatch.md`, "The GitHub App"). The app's id, secrets and
private key and the people's tokens are sealed by the vault in the Settings service's own state (`<state>/settings/github`, in the backup, not in this file), so a connection made or a token
renewed is no change of the tenant file. The app's three addresses are made from `domain` (`https://<domain>/api/tenant/github/...`): `domain` must be the address people's browsers reach the
installation at.

**Removed in LOR-813**: `dispatch.github` (the token connection of LOR-781, with its credential `CONN_GITHUB`) and `dispatch.repos[].credential` (the per-repository key of LOR-794, with its
`CONN_REPO_*` credentials). A file that still names either **does not load**, and the message names the key and says to delete it and the credential it names. A migration only adds
(`packages/install/update/migrations.mjs`), and this file is the owner's, so nothing rewrites it. A repository the app is not installed on cannot be used by any run, so a key that
only cloned it had nothing left to do.

## `models.services`: the internal services and the account that pays for each (LOR-700, LOR-721, 2026-10-27)

Five services run with no person at the keyboard, and each has a model of its own, chosen in Settings, Models and accounts, "Servizi
interni" (`docs/servers/settings.md`). Each is `models.services.<id>.model`, a `<provider id>/<model id>` reference a provider lists, and a
service left out is **off**:

```yaml
models:
  services:
    translation: { model: claude/claude-haiku-4-5 }   # a coding agent's narration and final reports, in locale.default
    skills:      { model: claude/claude-sonnet-5 }    # the learner's reflection and review (needs features.skills)
    research:    { model: openai/gpt-5 }              # the websearch service's web_search, for a voice that cannot search itself
    titles:      { model: claude/claude-haiku-4-5 }   # conversation titles (models.titles.language is how they are written)
    quickPrompts: { model: openai/gpt-5-mini }        # each person's quick prompts (features.quickPrompts); unset, the title model
    cards:       { model: claude/claude-haiku-4-5 }   # the title, note and button labels of an approval card (LOR-992); unset, the title model
```

`models.routing.translation`, `models.routing.research`, `models.titles.model` and `skills.learner.model` are gone, with no alias: a tenant file
that still has one is refused at load. `models.routing` keeps `chat` and `memoryAgent`, which follow the person.

| Service | What it does | Off means |
| --- | --- | --- |
| `translation` | `translate` (`modelGatewayFor(tenant)`): the milestone lines and final reports a run posts, in `locale.default` | the original text is posted (said once on the service's stderr) |
| `skills` | `complete` (`modelGatewayFor(tenant)`): the learner's tool loop (`docs/skills.md`) | the learner does not run |
| `research` | the websearch server's `web_search` tool, for a voice whose own model cannot search | no voice is offered `web_search` |
| `titles` | `titleModel` on the endpoint of the model's own provider (`render-librechat.mjs`) | each provider titles with the conversation's own model |
| `quickPrompts` | the head's quick prompts job (LOR-762, below): one short completion per person per active day, through the LibreChat endpoint the reference names. Unset it is the `titles` model, so a tenant that never touches it gets the title model. On a `subscription` provider the call is routed like that person's own chat turn: through the proxy, with an account the Settings service gives that person (their signed identity, `GET /v1/accounts/route`), never one given to someone else; a person with no account for that plan is skipped, with a log line and nothing shown to them | the title model writes them; with neither set no prompt is written and the tenant's fixed ones still show |
| `cards` | the card composer (LOR-993, `docs/write-approval-gate.md`, "Cards a model composes"): when a call pauses for approval the card is drawn at once from the call (the facts band and a plain yes and no), and the head asks this model for its title, note and button labels from the paused call alone, within 4 seconds; the card shows them when they arrive. Unset it is the `titles` model; with neither, every approval keeps its fixed wording. It runs inside the person's turn, so on a `subscription` provider the person's own account pays, and a person with none gets the fixed wording. | the fixed approval wording (the call waits either way) |

**Who pays.** A service whose model is on an API-key provider (`anthropic`, `openai`, `google`, `openai-compatible`) pays with that provider's
key, read through the vault (a key typed in Settings works). A service whose model is on a `subscription` provider pays with **the plan accounts given to
that service**, exactly as accounts are given to a person: an account's holders list may name `service:translation`, `service:skills` or
`service:research` next to people's emails (Settings, Models and accounts, "Manage" on the account; `docs/servers/subscription-proxy.md`, "A service holds an account").
The service reads the proxy's credential list with the management key (a file the render makes, which the service is given a copy of), keeps the
signed-in accounts of the provider's plan that name it, and calls the proxy with the client key and the model `<account prefix>/<model id>`
(`packages/core/service-subscription.mjs`, `provider-client.mjs`). **No account given is a refusal, never a fallback**: translation posts the original,
the learner skips and tries again when an account is given, research answers a tool error, and Settings lists the service under "Una cosa richiede la
tua attenzione". `titles` is the exception: a title is made inside a person's turn, so that person's own accounts pay and its row chooses only the model.

**Where a model is called.** By where the model sits (`provider-gateway.mjs`): `anthropic`, `openai`, `google` and `openai-compatible` through
the provider client with the provider's key; `subscription` through the proxy as above (a Claude plan speaks Anthropic Messages, a ChatGPT plan
OpenAI Chat Completions, and the Responses API for a web search); any other kind (`bedrock`, `vertex`) is refused with
the reason. Nothing in the product shells out to `omp` for any of the four. The configured
model is the one used.

**Web search.** A voice whose model sits on a provider that searches the web itself (`anthropic`, `openai`, or a Claude or ChatGPT
`subscription`) is given the model's own search: `sync-agents` writes `model_parameters.web_search: true` on its agent and the model
searches and cites with no MCP call (`hasNativeWebSearch`, `packages/core/model-providers.mjs`, `docs/servers/websearch.md`). That
needs the person's role to hold the `WEB_SEARCH.USE` bit, which follows the websearch connector in the role's `connectors` (`sync-roles`;
a role that lists none holds every connector). A voice whose model cannot search
(`openai-compatible`, `vertex`, `bedrock`, `google`) is instead offered the websearch server's `web_search` tool, answered by the
`research` service's model, when there is one. That model must sit on `anthropic`, `openai`, `google` or a `subscription` (`NATIVE_SEARCH_KINDS`; a Claude
plan sends Anthropic's `web_search_20250305` server tool through the proxy, answered 2026-10-23, a ChatGPT plan `{ type: "web_search" }` to `/v1/responses`,
answered 2026-10-26): the service calls its provider's own search tool. A `research` model on any other kind is refused at load; with none set, no voice is
offered `web_search` (a tool that could only answer an error is not mounted). The `websearch` block
(`backend`, `deepResearch`) and `deep_research` are gone: a tenant file that still has the block is refused. Research that needs several
sources is a `dispatch_research` run (`docs/servers/dispatch.md`).

## `features.quickPrompts` and the `quickPrompts` block (LOR-762): suggested first messages

With `features.quickPrompts` on, the new chat screen shows a few prompts under the greeting, written for each person from what that person
already does with the assistant (`docs/design/brief-quick-prompts.md`, `docs/fork.md` "Quick prompts"). A tap fills the composer and never sends.
The voice's description no longer shows on that screen, with the feature on or off.

```yaml
features:
  quickPrompts: true
quickPrompts:
  max: 4                                  # the most prompts one person sees, 1 to 8; the job returns only as many as that person's data supports
  fallback:                               # for a person with no conversation yet, the same for everyone, up to 8, at most 120 characters each
    - What should I look at first today?
    - Help me plan the week
models:
  services:
    quickPrompts: { model: openai/gpt-5-mini }   # optional; unset, the title model
```

| Field | Default | Meaning | Applies with |
| --- | --- | --- | --- |
| `quickPrompts.max` | `4` | The most prompts shown to one person. Lowering it takes effect on the next read, with no recompute; raising it takes effect at the next job run (the digest's hash includes it). Never padded: a person whose data supports two sees two | re-render |
| `quickPrompts.fallback` | none | Fixed prompts for a person with no conversation at all. A person with history and no set yet sees none, never these. Written in the tenant's language (the person's own prompts are in the language they wrote in) | re-render |
| `models.services.quickPrompts.model` | the title model | The model that writes the prompts. On an API-key provider it is paid with that key; on a `subscription` provider each person's own account pays, and a person with none is skipped | re-render |

Nothing else is configured: the job runs when a person's last conversation has been quiet for 30 minutes, at most once an hour, only for people with a
conversation in the last 7 days, and not at all when the digest of what it would read is the same as last time. A person clears their own set from
Account settings, "Clear suggestions", which deletes it and stops the job for them. All of these fields are in the Settings area (`quickPrompts` under
Features, the model in Models and accounts, Internal services).

## `guardrail` / `inferenceProfileArn` (LOR-399): a Bedrock provider's options, refused elsewhere

Both fields live on a `bedrock` provider in `models.providers[]`, both optional, and `tenant.mjs`'s own `superRefine`
refuses each on any other kind, naming the provider and its kind.

`guardrail: { id, version, trace }` renders `endpoints.bedrock.guardrailConfig` in
`librechat.yaml` (`guardrailIdentifier`/`guardrailVersion`/`trace`, mapped from the tenant's
plain boolean to the fork's own `"enabled"`/`"disabled"`), applied on every Converse call by the
fork's `initializeBedrock` (`packages/api/src/endpoints/bedrock/initialize.ts:243-248`). For
a client tenant handling health or similar data, the guardrail must mask PII and block identifiable clinical data before a response
ever leaves the model; `trace` stays `true` so that masking is provable from the trace record
the Converse API logs, not merely asserted. Creating the guardrail itself, in AWS, is
the client's own work, tracked for v7 (this issue only wires the tenant field and its render).

`inferenceProfileArn` renders `endpoints.bedrock.inferenceProfiles`, a map from every
model id of the provider to that one ARN, not a rewrite of the ids themselves: the fork's
`initializeBedrock` (same file, lines 251-255) looks the chosen model up in that map at request
time and assigns the result to a separate `applicationInferenceProfile` field, leaving
`BEDROCK_AWS_MODELS` and the picker's own model ids untouched. This is what makes the tenant's
whole Bedrock spend its own line in AWS Cost Explorer: one profile per tenant, not one per
model, matching this schema naming a single ARN rather than a per-model map.

## `auth.kind: google-sso` (LOR-400): the OAuth client the client's admin has to create

`tenant.mjs`'s `AuthSchema` accepts `{ kind: google-sso, allowedDomain }` next to
`email-only`. It renders `ALLOW_EMAIL_LOGIN=false`, `ALLOW_REGISTRATION=false`,
`ALLOW_SOCIAL_REGISTRATION=true` (auto-provisioning on first sign-in replaces the direct signup
form), and `registration.allowedDomains: [allowedDomain]` in `librechat.yaml`
(`render-librechat.mjs`'s `buildRegistration`): not an `ALLOWED_DOMAINS` env var, which does not
exist anywhere in the fork; the domain restriction is enforced by
`api/strategies/openidStrategy.js` and `api/middleware/checkDomainAllowed.js`, both reading
`appConfig.registration.allowedDomains`.

The schema requires two credential refs, named for what they hold rather than for LibreChat's
own terser env var names: `GOOGLE_OIDC_CLIENT_ID` and `GOOGLE_OIDC_CLIENT_SECRET`
(`tenant.mjs`'s `GOOGLE_SSO_CREDENTIAL_REFS`). A tenant missing either fails to load, naming
both. `render-env.mjs`'s `renderSecrets` aliases them to LibreChat's own `OPENID_CLIENT_ID` /
`OPENID_CLIENT_SECRET` when it writes `secrets.env`, since `env_file` entries are isolated
sources Docker Compose never cross-interpolates (confirmed against
[docker/compose#9980](https://github.com/docker/compose/issues/9980): a later `env_file` can
only override an earlier one's value for the SAME key, never expand another file's `${VAR}`).

To register the client in Google Cloud Console, the client's admin needs exactly one redirect URI:

```
https://<tenant.domain>/oauth/openid/callback
```

`/oauth/openid/callback` is not a convention this repo invented: it is the exact path
`api/routes/oauth.js` mounts in the fork (`router.get("/openid/callback", ...)` under the
app's own `/oauth` prefix), and `api/strategies/openidStrategy.js` builds the callback URL it
registers with the provider as `process.env.DOMAIN_SERVER + process.env.OPENID_CALLBACK_URL`:
`DOMAIN_SERVER` is this tenant's own `https://<domain>` (`render-env.mjs`), and
`OPENID_CALLBACK_URL` is rendered as that literal path. `doctor` fetches the issuer's own
`/.well-known/openid-configuration` for a `google-sso` tenant and reports its
`authorization_endpoint` (`checkOpenIdConfig`, `packages/cli/lib/doctor.mjs`); unreachable
(offline) skips with one line rather than failing the run, since the issuer is third-party
infrastructure this deployment does not control.

## `spend`: the per-user cap, rendered into LibreChat's `balance:` (LOR-419)

`tenant.mjs`'s optional `spend.perUser` (`{ start, refill, interval: { value, unit } }`) is
the tenant's spend ceiling, and `render-librechat.mjs`'s `buildBalance` writes it as
LibreChat's own top-level `balance:` block (`enabled`, `startBalance`, `autoRefillEnabled`,
`refillAmount`, `refillIntervalValue`, `refillIntervalUnit` (fork
`packages/data-provider/src/config.ts:2511-2524`; the key is read back through
`getBalanceConfig`, `packages/api/src/app/config.ts:20-31`). Two properties of it are worth
stating because they surprise:

- The unit is LibreChat credits, not euros. A turn costs prompt tokens times the model's
  price multiplier (fork `packages/api/src/middleware/checkBalance.ts:216-223`), so a cap
  that reads sane for Haiku is five times tighter for Opus. Start loose, measure a week of
  `Transaction` rows against the model mix, then tighten `refill`.
- `start` is a grant, not a clamp: it initializes a user who has no balance record and never
  claws one back, and auto-refill adds `refill` to whatever is left (fork
  `packages/data-schemas/src/methods/transaction.ts:362-396`,
  `packages/api/src/middleware/balance.ts:70-77`). The number that behaves like a ceiling is
  the sustained one: `refill` per `interval`, enforced because a turn whose estimated cost
  exceeds the remaining balance is refused before the model call.

The message at the cap is LibreChat's own `com_error_token_balance` locale string, an
Italian sentence in the fork (`client/src/locales/it/translation.json:425`, "Fondi
insufficienti. Saldo: ..."), rendered by the client's own error component rather than an
HTTP error; there is nothing for `render-librechat.mjs` to set. The `homebase` fixture leaves
`spend` unset on purpose, its cost guard is `features.budgetGuard` (LOR-396); a tenant that
omits the key renders no `balance:` block at all, LibreChat's off default. The shape is
exercised by `packages/core/tenant.acme.fixture.yaml` (LOR-419); a live client tenant adds the
block once its refill value is tuned on measurements.

`spend.alerts` (LOR-706) is the one other key of `spend`, and it is independent of `perUser`: a list of one to four fractions in `(0, 1]`,
strictly ascending (`[0.8, 0.95]` when absent), the shares of a limit window at which the budget guard tells the administrators, once per
window. It is editable from the head's Models and accounts area, under Spend (`settings.write`); `perUser` stays the operator's. A list that is empty, longer than four, out of
range or not ascending fails the load, naming `spend.alerts`.

## A client tenant (LOR-408): no agents, vendor connectors (LOR-412)

`packages/core/tenant.acme.fixture.yaml` is the shape of a client deployment: a shared internal
tool for a few dozen non-technical people, not a second copy of a single-owner assistant. What
such a tenant file says:

- every delegation feature (`dispatch`/`escalation`/`browser`/`budgetGuard`)
  off: the deployment has no worker infrastructure at all, because it is not a tool for software
  development.
- `auth: { kind: google-sso, allowedDomain: acme.example.com }`: see the `google-sso` section above
  for exactly what this renders and which redirect URI the OAuth client needs.
- `models.providers`: one `bedrock` provider in `eu-west-1`, its model list closed to the three `eu.`
  cross-region inference profiles (the bare `anthropic.…` id and a `global.…` profile both route
  inference outside the EU, a trap the closed list exists for). `routing` sends a normal
  turn to Sonnet 5 and the memory agent (and the titles) to the cheaper Haiku.
- `servers:` carries three vendor connectors (`crm-acme`, `slack-acme`, `campaigns-acme`) plus
  LOR-411's Google Workspace one (`gws`), which is gated on `docs/servers/gws.md`'s two-account
  isolation runbook (declaring it turns the connector on). The CRM and Slack are per-user OAuth
  (`auth.kind: oauth`, each user signs in as themselves and the token lives in Mongo under their
  own id); the campaigns server is one shared API key and is mounted read-only because per-user
  isolation is impossible on it (see the table below and
  `docs/servers/shared-key-readonly.md`); Google Workspace is `auth.kind: oauth-user`, a server
  this deployment runs itself (`docs/servers/per-user-server.md` is the map of the three).
  `assistant doctor --tenant acme --offline` still passes on this shape, and `render all` stops
  at `secrets.env` with a named ENOENT until the credential files exist, the honest state of a
  tenant nobody has provisioned yet.
- `features.meilisearch: true`, the one feature such a tenant turns on (search over chat history
  already in Mongo, port 7700 never published).
- `locale: it`, `models.titles.language: locale` (not the `conversation` default a single-owner
  tenant uses): every user reads Italian, so a title never drifts into whatever language a
  message happened to be typed in. The legal texts and the one voice's own prompt are in Italian
  for the same reason.
- `brand.mark: { kind: logo, logo: brand/logos/acme.svg }` and the same logo on the one voice's
  avatar (LOR-409): the client's own mark on the tinted square, generated into the PWA set, the
  favicons, the login-page logo and the picker avatar with no designer step:
  `assistant render avatars --tenant acme` and the overlay build both run from the tenant file
  alone.
- `helpUrl: "/"`: no help page exists yet, and `/` is the one value the fork's client hides
  the account menu's Help/FAQ entry for; leaving the field unset keeps the fork's own
  `https://librechat.ai` standing in that menu (see the whitelabel section below).
- `domain: assistant.acme.example.com` is a decision that stays with the client (their own DNS), not
  something the file commits to sight unseen. Confirm it before such a tenant ever goes live.

## `locale`: the head's default language (LOR-565)

```yaml
locale:
  default: it          # what a person with no choice of their own opens the head in
  supported: [it, en]  # the languages this tenant claims the head and its text are fit for
  timezone: Europe/Rome  # optional (LOR-729): the zone a new schedule starts in; absent, the person's browser's
```

The old string form (`locale: it-IT`) still loads and means `{ default: it-IT, supported: [it-IT] }`.
Every tag, in `default` and in `supported`, is resolved the way the head resolves one
(`packages/core/client-locales.mjs`, a copy of `client/src/locales/i18n.ts`: `it-IT` is `it`, `pt` is
`pt-PT`), and a tag the head ships no language for fails `assistant render` and `loadTenant`
with the list it ships. The default must be one of the supported languages. `timezone` is an IANA name; `render-env` writes
`TENANT_TIMEZONE`, `/api/config` carries it as `defaultTimezone`, and the schedule form starts in it (a zone the person's browser does not
know falls back to the browser's own).

What `locale.default` drives: the head's language for a person who has not chosen one (below), the
persona prompt's "answer in", `chatStrings` (the announcements and the secret-entry page), the PWA
manifest `lang`, and the title language where `models.titles.language` is `locale`. It does **not**
decide the language of a conversation: the voice answers in the language the person writes. It
never drove a picker, whatever an older comment in a tenant file said.

**How the head gets it.** `render-env` writes `TENANT_DEFAULT_LOCALE=<code>` (`it`, not `it-IT`).
The fork serves the shell with `window.__LIBRECHAT_CONFIG__.defaultLocale`, and the client reads it
after the cookie and the stored setting and before the browser's language (`docs/fork.md`, "The head
opens in the tenant's language"). A person who picked a language, English included, keeps it. Only
the first load of a person with no choice differs from before.

`supported` is validated and kept. The language picker still lists every language the head ships;
what reads `supported` is the text a tenant gives in several languages, below.

## Text in more than one language (LOR-571)

Each of these fields is either a string, which is the text in `locale.default` and the only text
there is, or a map keyed by language tag that adds the others. A tenant that writes strings
everywhere, and every tenant that lists one language, loads and renders exactly as before
(`tenant-text.test.mjs` pins it, and a before/after render of both fixtures is byte for byte the
same).

| Field | Map form |
| --- | --- |
| `welcome`, `footer` | `{ it: "...", en: "..." }` |
| `voices[].label`, `voices[].description` | the same |
| `brand.pwa.name`, `.shortName`, `.description` | the same |
| `legal.privacy`, `legal.terms` | `{ it: legal/it/privacy.md, en: legal/en/privacy.md }`, the path being `legal/<language>/<privacy or terms>.md` exactly |

```yaml
locale: { default: it, supported: [it, en] }
welcome:
  it: "Ciao, due righe e ricordo quello che mi dici."
  en: "Hi, two lines and I remember what you tell me."
brand:
  pwa:
    name: Aria
    shortName: Aria
    description:
      it: "Memoria, agenda, deleghe, le tue superfici."
      en: "Memory, calendar, delegation, your surfaces."
legal:
  privacy: { it: legal/it/privacy.md, en: legal/en/privacy.md }
  terms: { it: legal/it/terms.md, en: legal/en/terms.md }
```

A key must be one of the languages in `locale.supported` (spelled as the head spells it: `en-US` is
`en`), two keys may not be one language, and the map must hold the `locale.default` entry, because
that is the text a reader whose language the map lacks falls back to. A tenant that lists a second
language and translates nothing is valid: that language reads the default text. `loadTenant`
refuses a violation naming the field and the key. A third language is a key in `supported` and in
each map; nothing else changes.

**The persona text is not translated, and is no longer the page's text.** `persona.description` is
what the model reads about who it is (`render-prompt.mjs`), one string, because the voice answers in
the language the person writes. What a person reads about the product, the manifest `description` and
the page's description meta, is `brand.pwa.description`: optional, translatable, and when unset it is
`persona.description`, which is what every tenant showed before. A tenant opts in by writing the
field; there is nothing to migrate.

**What each surface does with it.**

- **Legal pages: per reader, with no fork patch.** A map writes one page per language
  (`legal/it/privacy.html`, `legal/en/privacy.html`, each with `<html lang>`, its own title words and
  a link to the other language) and the page the head's one policy link names (`legal/privacy.html`,
  `legal/terms.html`): the default language's text plus a short script that opens the reader's
  language. It reads what the head reads, in the head's order: the `lang` cookie the picker sets, then
  the stored `lang` choice, then the default. The browser's language is not read, for the reason the
  head does not (`docs/fork.md`, "The head opens in the tenant's language"). With no script, or with
  the default language, the text on screen is the default's. The string form writes the single page it
  always wrote, with no switch and no script. The CI `boot` job requests the link's page and every
  language page.
- **Manifest: the files exist, nothing links the extra ones yet.** Every language that has its own
  `name`, `shortName` or `description` gets `manifest.<language>.webmanifest` and its dark twin beside
  the default pair (the overlay copies `manifest*.webmanifest`). `manifest.webmanifest`,
  `patch-index.json`, `APP_TITLE` and the page `<title>` stay the default language's, because the
  head links one manifest.
- **Welcome, footer, voice label and description: per reader, with the fork's `tenantTexts` change.** `librechat.yaml`
  (`interface.customWelcome`, each `modelSpecs` label and description), `CUSTOM_FOOTER` and the agent
  records stay the default language's text, as `textIn(tenant, value)` returns it: that is what the
  head serves on its own, what a reader whose language the tenant lacks sees, and what `sync` writes.
  A field written as a map adds the other languages in one more variable, `TENANT_TEXTS` in
  `librechat.env`: a JSON object of the default language's code and, for each translated field, the
  text per language code (`welcome`, `footer`, and `voices.<id>.label` / `.description`; a voice is
  keyed by its `id`, the modelSpec's `name`). A field written as a string is left out, so the head's
  text for it stands. A tenant that translates none of them has no line at all, and `librechat.yaml`,
  `librechat.env` and `/api/config` are byte for byte what they were.

  The fork carries it in `/api/config` as `tenantTexts` and the **client** picks, not the config
  route: the reader's language is the one the head already resolved for the interface (the `lang`
  cookie, then the stored choice, then `TENANT_DEFAULT_LOCALE`; never the browser's unless the person picks Automatic in Settings, which sets their language from the browser the same way for the interface; a tenant with several languages always has a default), the cookie is written only when a person changes
  language and the stored choice is in localStorage where a server cannot read it, and a change of
  language then re-reads the text with no second request. `useGetStartupConfig` lays the reader's
  welcome, footer and each spec's label and description over the head's, and the two agent hooks lay a
  voice's name and description over the agent record (matched to its spec by agent id), so the picker,
  the landing, the author of a message and the mention list cannot disagree. **The agent's
  instructions are never touched**: the persona text is one string and the model's voice does not
  change per reader, and the expanded record the agent builder edits is not overlaid, so a save never
  writes a translation back. A language the tenant lacks, and a language that has no entry in a
  field's map, read the default language's text (`docs/fork.md`, "Welcome, footer and voices in the
  reader's language"). The client matches a reader's tag to a map key by the key itself, then its
  primary subtag (`en-US` reads `en`, a bare `pt` reads `pt-PT`); a script the tenant did not list
  (`zh-Hant` against `zh-Hans`) reads the default.

  Not covered, because a person does not read them in the head: the push notification text, a
  scheduled chat's title and any text a voice writes itself. A tenant's `chatStrings` are not
  translated either (LOR-571's scope names welcome, footer, voices, manifest and legal).

## Whitelabel runtime keys (LOR-409): where the footer and the Help link actually live

`tenant.footer` renders as `CUSTOM_FOOTER` in `librechat.env`, never as an `interface` key in
`librechat.yaml`: the fork's `interfaceSchema` (packages/data-provider/src/config.ts) has no
`customFooter` key and strips one that a rendered config would carry (verified against
`product`: `interfaceSchema.parse({ customFooter: "x" })` returns no such key), while
`interface.customWelcome`/`.privacyPolicy`/`.termsOfService` lines `render-librechat.mjs` writes
are real keys of that schema and stay there.

`tenant.helpUrl` (optional) renders as `HELP_AND_FAQ_URL` under a `{{#if helpUrl}}` block, the
same conditional machinery `render-env.mjs` uses for provider blocks. Unset, the block is
dropped and the fork's own `https://librechat.ai` answers `/api/config`
(`api/server/routes/config.js:146`) and shows in the account menu; `/` is the one value the
client hides the entry for (`hasHelpFaq`, `client/src/components/Nav/AccountSettings.tsx:34`),
which is what a tenant with no help page of its own yet wants.

### The connector apps a client's admin registers (LOR-412)

Two of the three connectors are per-user OAuth and exist only once the vendor-side app is
registered; the third needs one shared key. The redirect URLs are the ones `assistant render
librechat --tenant acme` prints (they match the fork's own derivation from `DOMAIN_SERVER`
plus the server name, `packages/api/src/mcp/oauth/handler.ts:1558-1563`):

| Server | The vendor-side thing the client's admin creates | Credential refs (in the tenant's credentials directory) | Redirect URL |
| --- | --- | --- | --- |
| `crm-acme` | an MCP connector in the CRM vendor's developer console | `CRM_ACME_CLIENT_ID` / `CRM_ACME_CLIENT_SECRET` | `https://assistant.acme.example.com/api/mcp/crm-acme/oauth/callback` |
| `slack-acme` | an internal Slack app in the client's workspace, with the 20 read-only user scopes in the tenant file and nothing else | `SLACK_ACME_CLIENT_ID` / `SLACK_ACME_CLIENT_SECRET` | `https://assistant.acme.example.com/api/mcp/slack-acme/oauth/callback` |
| `campaigns-acme` | no app: one MCP API key at account level | `CAMPAIGNS_ACME_MCP_TOKEN` | none (there is no per-user sign-in; this is the shared-key server, `docs/servers/shared-key-readonly.md`) |

Registering the two OAuth apps is the client's own work. Until each exists and a user has
signed in, its connector answers `tools/call` with an auth error, and the voice's mount
still renders: the tenant is correct, the credential is simply not there yet. After the
first registration, `assistant sync --record --tenant acme` (against a signed-in user)
is what prices the three servers and fills `measurements.json`; the voice's `ceiling: 5000`
is provisional until then.

Verification per connector, each a real `tools/call` naming the server's own healthcheck
tool, never the `Initialized` banner (`initialize` succeeding proves nothing, `docs/cli.md`):

- `campaigns-acme`: `assistant doctor --tenant acme` runs it from the host (header auth,
  `brevo_get_account`), so doctor's own line is the proof.
- `crm-acme` (`get_user_details`) and `slack-acme` (`slack_search_emojis`): the
  token is in Mongo under the user's id, so doctor reports them `skipped` with that reason.
  The human step: sign into the connector from the chat's MCP picker once, then ask the
  voice the question each call answers on its own - "which CRM account am I connected
  to" (and what it says must be that user's own account, not the one who registered the
  connector) and "what custom emoji does the workspace have". Two users, two different
  answers, on the same agent, is the property the whole per-user shape exists for.

## What only a client's admin can supply

Three things `tenant.mjs`'s schema does not model today, all real prerequisites of a client
deployment, none of them a credential this repo could ever hold a value for:

1. **The Google Cloud OAuth client** the `google-sso` section above describes: it must be
   created inside the client's own Google Workspace organization, never under a
   personal account (a project created outside the org makes the app "third-party" for the
   domain and exposes it to an Admin Console block). The two resulting values are named, never
   pasted, into `tenant.credentials` as `GOOGLE_OIDC_CLIENT_ID` / `GOOGLE_OIDC_CLIENT_SECRET`.
2. **The Bedrock guardrail and application inference profile** (PII masking and forbidden
   topics applied to every call regardless of the prompt, and per-team cost attribution in Cost
   Explorer): AWS resources provisioned in `eu-west-1` alongside the EC2 instance.
   a bedrock provider's `guardrail` / `inferenceProfileArn` (LOR-399) are where their ids go once they
   exist; both stay unset in the tenant file until the resources are real, since a guardrail id
   that names nothing fails at the first call rather than at load.
3. **The EC2 instance's own IAM role**, which is the credential for Bedrock access
   (`docs/tenants.md`'s own endpoint table above: "none (instance role)"): granted when
   the client's admin stands up the instance (LOR-413/LOR-414's own deployment issues), never a
   static key anywhere in this repo.

## `skillTrees` (LOR-630, LOR-644)

`skillTrees` decides which of the product's own skill trees (`skills/shared`, `skills/head`, `skills/worker`,
`docs/skills.md`) this tenant loads. Every field has a default, so the block exists only to narrow:

| Field | Default | Effect |
| --- | --- | --- |
| `head` | `true` | the head mounts `shared` and `head` (compose `/skills-product`, `DEPLOYMENT_SKILLS_DIR`, each eligible voice's `skills` allowlist). `false` removes all three. Needs `assistant up`, then `assistant sync --write` |
| `workers` | `true` | a dispatched worker gets `shared` and `worker` in the form omp reads. Read when a run starts: restart the `dispatch` service |
| `voices` | omitted: every voice | the voices that see the head's product skills at all (an empty list means none); a skill's own `metadata.voices` narrows it further. Must name voices the tenant has |

A dispatched worker's bank is its person's own archive (LOR-638, `docs/design/design-memory-per-person.md`); there is no per-repository
bank setting any more.

## `retention` (LOR-421): how long a conversation survives

`tenant.retention: { conversationsDays, mode }` is the retention decision written down before
the data exists, rendered by `render-librechat.mjs` into LibreChat's own two `interface` keys:
`temporaryChatRetention` (the fork's unit is hours, min 1 and max 8760, hence the schema's
365-day cap; `packages/data-provider/src/config.ts:2006` in the fork checkout) and
`retentionMode` (the same `temporary | all` enum the fork defines at config.ts:1961-1964).
Under `mode: all` one hours value covers every conversation and message, not just temporary
ones: the fork's `createChatExpirationDate`
(`packages/data-schemas/src/utils/tempChatRetention.ts:81-97`) falls back to
`temporaryChatRetention` when `generalChatRetention` is unset, which is exactly what the
renderer leaves unset. The deadline rides a MongoDB TTL index (`schema/message.ts:310`:
`expireAfterSeconds: 0`), so expiry is the database's own doing, not a cron.

The block is optional with no rendered default: a tenant that omits it gets LibreChat's own
(`retentionMode: temporary`, 720 hours), which for a single-user personal box is a fine
non-decision, and for a company tenant is precisely the non-decision this field exists to
force. `{{retentionDays}}` in a legal page is filled from this block by `render-legal.mjs`
before the Markdown pass, so the number an employee reads on the privacy page is the same
number the rendered config enforces; a page using the token on a tenant with no `retention`
block fails the render naming both, rather than printing a hole.

The audit log's own retention is deliberately NOT a field here. The spike that came with this
issue (commands and full output in the LOR-421 PR) shows why the fork's audit log needs no
purge policy from us: every Mongoose write path into `AuditLog` is refused by append-only
hooks (`packages/data-schemas/src/schema/auditLog.ts:111-166` in the fork), the one
privileged removal path is `purgeAuditLogEntries` behind an explicit `confirm`
(`methods/auditLog.ts:651-655`), and a raw-driver edit or delete that bypasses Mongoose
anywhere is exposed by the hash chain's `verifyAuditChain` as a hash mismatch, a sequence
gap, or an untrusted non-genesis start (`methods/auditLog.ts:529-649`). Deciding an audit
purge age is a separate, deliberate act, not a rendered line.

Reading the log is likewise upstream's gate, not ours: the admin audit router requires the
pair `access:admin` + `read:audit_log` (`api/server/routes/admin/audit.js:10-27`, capabilities
from `packages/data-schemas/src/admin/capabilities.ts:17,48`), and the fork has no
`manage:audit_log` counterpart by design (capabilities.ts:43-48). When `tenant.roles` (LOR-418)
lands, the tenant's `admin` role is the one that names `read:audit_log`; no other role gets
it.
## `access.agents` and `sections` (LOR-695, LOR-696)

`access.agents: central | personal` (default `central`) says where agents are made; `sections` on a role and on `access.member` lists
what its people see of Vera (`agents`, `skills`, `schedules`, `files`, `connections`, `artifacts`, `memory`, `approvals`). Unset
sections are every section. Both are settings of People and roles (restart class `render`; `access` and `roles` also run the roles
sync). With `central` a role naming AGENTS.CREATE or MARKETPLACE.USE in `capabilities` is refused at load. The full model is in
`docs/multi-user.md`.

## `voicePicker` on a role and on `access.member` (LOR-761)

`roles[].voicePicker` and `access.member.voicePicker` (booleans, default `false`) decide whether a person sees the voice picker. **Off**:
the person sees no picker, no `@` mention of a voice and no `?spec=` link that works, every new chat starts on their start voice (the
voice marked `softDefault` when their role holds it, else the first voice the role holds), and the head refuses (403
`tenant_voice_picker_off`) a request that starts a new conversation on any other voice, rather than moving it to the default one. A
conversation already on another voice keeps working, and the client voices stay reachable as the default voice's subagents. **On**: the
picker lists the voices in the role's `voices`, as before. A change applies on the next load of the head (restart class `render`). A routine
the head's scheduler fires is not a new chat from the picker and keeps running on its voice; a routine can only be saved on the start voice
with the picker off, and a pinned voice is not drawn (it stays stored).

It is a switch of the role that lists the person, the `admin: true` role included (its members hold every voice either way; this is
the only thing the switch decides for them). The owner (`access.owner`) follows the role whose `members` list their email, so the owner
keeps the picker for themself, and only themself, with `voicePicker: true` on that role and every other role left off; an owner listed
in no role follows `access.member`. The role is read from this file by the verified email, never from what the browser sends. Settings
shows it as "Show the voice picker" on each role card and on "everyone else", a `users.manage` change.

```yaml
roles:
  - name: owners
    admin: true
    capabilities: {}
    members: [owner@example.com]
    voicePicker: true     # the owner keeps the picker; the roles below stay off
  - name: sales
    capabilities: {}
    members: [sam@example.com]
    voices: [support]     # sam starts every chat on support, the first voice the role holds
```

## `roles`: one entry per area, applied by sync (LOR-418)

`tenant.roles` is a list of `{ name, capabilities, system, members, admin }`, the tenant's
own roles: what the client calls sales, CS, marketing, HR, ops. Names and grants only, never a
person's account, and `members` carries email addresses, never user ids.

LibreChat has no yaml for this. `configSchema.strict()` refuses an unknown top-level key in
`librechat.yaml` (`api/server/services/Config/loadCustomConfig.js:119` in the fork), and the
only yaml that reaches permissions is the `interface:` block, which seeds exactly the two
system roles USER and ADMIN (`packages/api/src/app/permissions.ts:132`). A custom role lives
only in the database. The file is the source of truth;
`node packages/core/sync-roles.mjs` (dry run) / `--write` (apply) is what converges an
instance onto it, over the admin HTTP API the panel uses. The sync refuses to run as a
non-admin (the grants route will not let a caller assign what they do not hold), and it
never moves the syncing account out of ADMIN: a run that locked its own operator out
mid-flight would stop half-applied, so that removal is a hand edit to the roster plus a
second admin account.

`capabilities` is a map of permission type to granted bits, e.g.
`{ AGENTS: [USE], MEMORIES: [USE, READ] }`. Both the type names and the bit names are
validated against the fork's own lists at load (`PERMISSION_CAPABILITIES` in `tenant.mjs`,
transcribed from `packages/data-provider/src/permissions.ts`), because the upstream write
path silently drops an unknown type and an unknown bit rather than rejecting them: a typo
that loaded would quietly grant nothing. A role holds exactly what it names: the sync writes
all 17 types with every undeclared bit false, because the fork's read path resolves an
absent type to its zod default, which is mostly true.

`system` is the other axis: the admin-surface capabilities (`access:admin`, `read:audit_log`
and the rest of `SYSTEM_CAPABILITIES`), which are grants on the role principal, not
feature permissions. A nonempty list must include `access:admin` or the load fails, because
every admin router in the fork checks `access:admin` first and answers 403 without it.
`admin: true` on a role means its members are assigned LibreChat's ADMIN system role:
carrying grants is refused (they resolve against the ADMIN principal, which holds
everything), and at most one role in the file may set it.

An email may appear in at most one roster: `user.role` is a single string, so "sales and
also ops" has no satisfying instance; the load check refuses the file, and
Settings refuses the edit before it is written.

The tenant file cannot express per-user overrides of anything `interface:` seeds, and USER
and ADMIN themselves remain seeded by the fixed `STATIC_INTERFACE` block
(`render-librechat.mjs`, LOR-372): `roles` is for the named areas between those two, which
is where the twenty-person maintenance problem actually lives.

## The settings schema (LOR-633): every field describes itself

`tenantJsonSchema()` (`packages/core/tenant-json-schema.mjs`) returns the tenant schema as a JSON Schema (draft
2020-12) from which a settings screen can be generated. Every property of every object, at any depth, carries
`x-assistant`:

| key | meaning |
| --- | --- |
| `label`, `help` | `{ en, it }`: the name on a form and a sentence or two on what it does |
| `group` | the area of a settings screen: `identity`, `brand`, `locale`, `auth`, `access`, `models`, `voices`, `servers`, `credentials`, `features`, `dispatch`, `browser`, `gates`, `skills`, `memory`, `artifacts`, `deploy` |
| `restart` | what it takes for a change to take effect, one of the five classes below |
| `services` | the host units to restart (or, for a timer, re-enable) once the class has run; present for `service`, and for `render` where a unit reads the field |

`title` and `description` repeat the English label and help for a consumer that knows only standard keywords. The root's
own `x-assistant` lists the groups and restart classes, labelled in both languages, in display order.

| `restart` | what to do | reads it |
| --- | --- | --- |
| `live` | nothing: read each time it is used | `assistant doctor` (`servers[].healthcheck`), a validation-only input (`domainAliases`) |
| `sync` | `assistant sync --write` (and `sync-roles --write`), then restart the head's api container | the agent sync: a voice, its mounts, its prompt, its avatar, `roles` (but not a role's name, admin mark, sections or members: `TENANT_ACCESS` carries them, so they are `render`, LOR-780), `corpus` |
| `service` | restart the named host units | a long-running service that loads `tenant.yaml` once at start: every `dispatch.*`, `gates.*` TTLs, `browserPanel.*`, `skills.limits`/`learner`, `owner` |
| `render` | `assistant up` (re-render env, units and head config, recreate the container, sync), then restart the named units | what a renderer writes into `librechat.yaml`, `librechat.env`, `secrets.env`, a unit or the compose environment |
| `rebuild` | build the image, then `assistant up` | what is baked into the image: the brand, the legal pages, the locale, the persona's name |

When a field needs several steps it takes the broadest class (`render` includes `sync`, `rebuild` includes `render`).
No long-running service re-reads `tenant.yaml` while it runs, so `live` is only what a fresh process reads.

The metadata is a table keyed by field path in `packages/core/tenant-fields.mjs`, not part of the zod schema: the
label and help are in two languages, with a group and a restart class, which zod's `.meta()` and `z.toJSONSchema` have no
place for, so the walker in `tenant-json-schema.mjs` is a small converter for the zod types this schema uses. A field's English help falls back to its `.describe()` text, which is
where `dispatch.*` and `gates.*` already keep it. Paths are `a.b` for a property, `a[].b` for a property of every array
element, `a.*.b` for a property of every record value; a property under several arms of a union (`auth.kind`) has one
entry. `group`, `restart` and `services` are inherited from the nearest parent entry, so a section sets them once.

`tenant-json-schema.test.mjs` fails for a field with no entry (a new field in `tenant.mjs` needs its entry in the same
change), for an entry whose field is gone, and for a missing label, help in either language, group or restart class.

Fields that were hard to classify, and what was chosen: `id` (it names the directory, units, containers and image:
`rebuild`); `persona.name` and `persona.description` (the prompt is `sync`, but the legal title, the default icon and the
app description fallback are baked in: `rebuild`); `locale.*` (the env default is `render`, the manifest language and
legal pages are baked in: `rebuild`); `domain` (rendered into env, the Caddyfile and the head config, and read by the dispatch
service for links: `render` plus that unit); `voices[].describeIntent` (the prompt is `sync`, the head config is
`render`); `servers[].transport.url` (`render`, and the unit of a service this deployment runs itself follows the port);
`credentials`
(the map is `render`, but rotating a credential file's content is not a tenant change at all); `domainAliases` (read by nothing since `gates.publicUrl` was retired: `live`); `features.*` (the flag changes which unit renders: `render`, with the unit listed).

## Approval of assignments (LOR-1120)

`dispatch.approval` is what a person's assignments ask for until they choose otherwise from their own settings page, field by field: `mode` (omp's approval mode: `always-ask-cached`, `always-ask`, `write` or `yolo`, default `yolo`), `ask` (shell commands that always ask, `*` the only wildcard; the default lists what changes something outside the branch or the machine: `gh pr merge*`, `npm publish*`, `sudo *`, `ssh *`, ...), `allow` (commands that never ask, default none) and `restrictedFolders` (folders that always ask, default none). `roles[].approval` and `access.member.approval` hold what a role leaves of it: `maxMode` and `allowPatterns` (`docs/multi-user.md`). Replaced: `dispatch.askBeforeRisky` and `dispatch.protectedBranches`, which no longer load (a run pushes its own branch and no other, whatever anyone chooses; `docs/servers/dispatch.md`).
