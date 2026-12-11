# settings

LOR-634 (the versioned configuration and the service that applies it), LOR-635 (credentials typed in the head), LOR-636 (the
Settings area, drawn from the schema). `assistant-settings.service`, `packages/settings`, `features.settings` (default
`false`). The head side, the Settings area an administrator uses, is in `docs/design/settings-area.md`.

An administrator changes features, voices (name, prompt, avatar, tools), connectors, credentials, roles and the look from the
head. The head never writes a host file: it sends each change to this service, on loopback, with a key and the signed identity
of the person. The service checks who they are and what they may change, validates the result with the same schema
`assistant render` starts from, renders it once in a scratch copy, commits it to the tenant's own history with the person as
author, and applies what needs applying, the same steps as `assistant up`. Everything it does is in an audit trail.

## What is stored where

| What | Where | Versioned |
| --- | --- | --- |
| The configuration: `tenant.yaml`, `prompts/`, `legal/`, `brand/` | the tenant directory, in git | yes, one commit per change |
| A credential typed in the head | `<credentials dir>/<tenant>/<file the tenant names>`, encrypted | no, never |
| The key those are encrypted with | `ASSISTANT_VAULT_KEY_FILE`, default `<config home>/vault.key` | no |
| The audit trail | `<state>/settings/audit.jsonl`, append only, hash chained | no |
| The jobs (applying a change) | `<state>/settings/jobs/<id>.json`, the last 60 | no |
| The last test call of each model provider | `<state>/settings/model-tests.json`, 0600: per provider id `{ at, ok, code?, latencyMs?, models? }`, never anything a provider said | no |
| What was made and imported in the browser flow | `<state>/settings/browser-profiles.json`, 0600, written by temp file and rename: per profile `{ owner, createdBy, createdAt, imports: [{ at, by, domains[] }], accounts: { checkedAt, items: [{ key, name, site, account, known, expiresAt, since }] } }` (the last ten imports; `accounts` is what the profile is signed in to, LOR-775, below). Names of cookies and their values are never in it | no |

`tenant.yaml` stays what it was: the file the loader reads and a person can edit. The service is one more writer of it, and
git is what makes the two safe together.

### The history is git

A tenant directory that is already in a repository of its own, or directly under a repository's top (the tenants-root layout in
`docs/tenants.md`), keeps it: a change is one more commit there, touching only that tenant's `tenant.yaml`, `prompts/`,
`legal/` and `brand/`. A tenant directory in no repository gets one made in it on first use. A repository further up is never
used. The operator pushes the commits as they push anything else; the service never pushes.

- The **author** of a commit is the person who made the change (name and email from the signed identity), the **committer** is
  `Assistant Settings <settings@assistant.invalid>`. Hooks and signing are switched off for the service's own commits.
- The message carries the reason the person gave and trailers the service reads back: `Settings-Kind` (`change`, `undo`,
  `import`, `snapshot`), `Settings-Fields` (the changed paths), `Settings-Restart` (the class), `Settings-Undoes` (the commit an
  undo undid).
- **A hand edit is never lost and never credited to an administrator.** Before anything else, files changed outside the
  service are committed as `Changes made outside Settings` by `Edited by hand <operator@assistant.invalid>`; the next change
  starts from a clean tree. `git log -- tenant.yaml` shows who did what whichever way it was done.
- An **undo** is a three-way merge of the reverse of one commit with everything made since, per file (`git merge-file`), then a
  new commit. If later changes overlap the same lines the undo is refused and says which file. Undoing a change is itself
  undoable.
- The comments and layout of everything a change does not touch survive: the file is edited as a YAML document, and every line
  that the library's serialiser would only re-lay-out (flow-map padding such as `{ id: x }`, a list's indent under its key, the
  indent of a comment after a blank line) is put back as it was written (`keepLayout` in `packages/settings/ops.mjs`), so a
  commit's diff holds the changed lines and nothing else. What a change adds is written in the library's style, with padded flow
  collections. A result whose meaning would differ from the serialised document falls back to the serialiser's text whole.

## Capabilities and the identity

A request needs two things, and neither comes from its body:

1. the **bearer**, `SETTINGS_API_KEY`'s value (a credential file `assistant render` creates, 0600, and gives the head as
   `TENANT_SETTINGS_API_KEY`): the caller is the head;
2. the **signed identity** (`x-assistant-identity`, `packages/core/identity.mjs`, audience `settings`): on whose behalf. A
   request with none is refused even on an installation with one user, because every change has an author.

What the person may do is what their role grants (`packages/core/capabilities.mjs`, `docs/multi-user.md`): the installation's
owner (`access.owner`) and the members of the `admin` role hold everything, a role holds what its `grants` lists, everyone else
nothing.

| Capability | Lets the person |
| --- | --- |
| `settings.read` | see the Settings area: the configuration, history, audit trail, jobs |
| `settings.write` | change features, voices, connectors, the look, texts; undo |
| `credentials.write` | set, replace and remove a credential |
| `users.manage` | change roles and the `access` block |
| `skills.create` | write personal skills on the head's skills page (LOR-708); the Settings service itself asks nothing of it, the head and `docs/multi-user.md` do |
| `browser.use` | see and manage one's own browser profiles (the ones whose owner they are); holds `browsers.add` |
| `connectors.add_supported` | add a connector the catalog lists (LOR-770): the catalog, its logos and the test of an entry; not an edit of anything that exists, not a connector by address |
| `connectors.add_custom` | add a connector by its address (LOR-770): the probe, the default proposal and the test of an address, and classify the tools of one just added; likewise |
| `browsers.add` | make a new, empty browser profile (LOR-770): `POST /v1/browsers`, and `canCreate` in the list |
| `repositories.add` | add a repository of one's own (LOR-940): `POST /v1/repos` without `roles`; held by `dispatch.use`; leaving one is the owner's, whatever they hold |

`settings.write` holds the three additions, `browser.use` holds `browsers.add` and `dispatch.use` holds `repositories.add` (`IMPLIED`, `packages/core/capabilities.mjs`), so what a role could do
before it can still do. The capabilities a person holds among `settings.*`, `credentials.write`, the three additions and `repositories.add` are in `GET /v1/state`'s
`capabilities`, which is what the head draws its doors from.

`settings.write` also lets a person see and manage every browser profile of the tenant and test a connector's address (every door of the connector wizards, "The connector wizards" below). The whole
rule for a profile is one helper (`mayManage` in `packages/settings/browsers.mjs`): `settings.write`, or
`browser.use` and being the profile's owner.

A change is checked against the capability of **every path it changes** (a change that touches a voice and a role needs both).
A refusal is a 403 and an audit entry; a person who holds none of the writing capabilities learns nothing else about what would
have been refused. The capabilities of a change are asked before anything else is said about it (no address resolved, no problem found, no schema message), so a person who may not make a change gets a 403 even when the change is also invalid.

## What the head may change

A short allowlist (`packages/settings/fields.mjs`). Anything else is the operator's, shown read-only and refused whatever the
capability:

| The head may change | Needs |
| --- | --- |
| `features.*` (not `features.settings`), `persona.{name,pronoun,description}`, `owner`, `welcome`, `footer`, `helpUrl`, `locale`, `brand`, `legal`, `voices`, `servers`, `models` (LOR-699: the providers, their model lists and prices, the routing, the defaults, the title model), `spend.alerts` (LOR-706: the shares of a limit window at which the administrators are told), `dispatch.repos` (LOR-794: the repositories the coding agents work on, and the roles each is offered to, LOR-781), `dispatch.agent` (LOR-1125: what the coding agent does in an assignment, below), `dispatch.github` (LOR-781: the GitHub connection; saving or removing its token is `credentials.write` as well) | `settings.write` |
| `credentials` (the names and file names, and the values through the vault) | `credentials.write` |
| `roles`, `access` | `users.manage` |

The operator's: `id`, `domain`, `domainAliases`, `auth`, `harness`, `deploy`, `containerBrowser`, `gates`, `dispatch` (but `dispatch.repos` and `dispatch.agent`; `dispatch.repoHost`, the one host besides GitHub they may come from, is the operator's),
`skills`, `skillTrees`, `artifacts`, `inbox`, `corpus`, `retention`, `spend` (but `spend.alerts`), `settings`, `features.settings`. They decide where
and as whom the deployment runs, who may sign in, what is spent, or name paths and commands of the host. Rules beyond the
allowlist, each a refusal with the reason:

- **Connectors.** A connector added or changed from the head is plain HTTPS to a public address, judged by the page reader's own
  policy (`packages/websearch-mcp/url-guard.mjs`, one policy for both): not `http`, not a name of this machine or its network
  (`localhost`, `.local`, `.internal`), not an IP literal outside global unicast (an allowlist: every IPv4-mapped, NAT64, 6to4,
  link-local, unique-local and loopback IPv6 form is out, and the IPv4 special ranges), and a name must resolve, at the time of the
  change, to public addresses only. No user name or password in the URL. **Re-pointing** an existing connector to another host would
  send its stored key there, so it is refused unless the key is typed again in the same change (or the host is the same). A server that starts a process on
  the machine (`stdio`), a server the installation runs (`dispatch`, `escalation`, a memory server, `skills`, `watch`, `pages`,
  `artifacts`, `websearch`, a browser mount) and a local address are the operator's. The address is resolved when the change
  is made, not on every call. The same goes for a sign-in address (`authorizationUrl`, `tokenUrl`, `redirectUri`): the token
  endpoint is where a client secret is sent.
- **Who may add one (LOR-770, `packages/settings/connector-adds.mjs`).** An addition is read from the change, never from what the request says it
  is: a server entry whose name the configuration did not have, appended after the ones it had, and that name's mount on a voice that already
  existed (`voices[].servers`, `eager`, `deny.<name>`, `keep.<name>`). Those paths need the capability of the kind of the connector, not
  `settings.write`: `connectors.add_supported` when the catalog recognises the server, `connectors.add_custom` otherwise. A change that adds
  one of each needs both, and a change that adds a connector and edits anything else (another voice field, a connector that exists, a role)
  needs what that edit needs as well, so an addition cannot carry an edit with it. A refusal is a 403 naming the capability and an audit entry
  (`outcome: denied`, `detail.capability`). The kind is the service's reading of the server: `createSettings({ connectorCatalog })` takes the
  catalog (LOR-772, `connector-catalog/index.mjs`; the product's own unless a test stands in one) as `{ match(server) }`, which answers the entry's id only when the server is exactly what a catalog entry produces (its address, its
  sign-in, its classification), so a custom address cannot pass for a supported one by carrying a catalog name. A catalog that recognises
  nothing makes every addition custom. `mayAddConnector({ tenant, can, email, kind })` is the same question for a client that draws the
  doors: the catalog's cards need `supported`, "Another service, by address" needs `custom`; a person who holds neither sees Add disabled. A new connector needs
  `credentials.write` only when it names a key; one that signs in with the person's own account names none.
- **A connector's key is its own.** A key given to a connector is a `CONN_` credential created for it: never one the installation
  uses, one another connector uses, or an orphan, so no stored credential can be sent to an address the writer chose. Any
  change to an existing connector's address or sign-in also takes `credentials.write`, and so does adding one that names a key.
- **A connector is used by a voice.** A change that leaves a connector mounted by no voice is a 422 naming it: the sync every
  apply runs refuses such a server, and it runs after the head was recreated, so the change has to add it to a voice in the
  same change (or remove it). Measured 2026-10-20, before this rule: the apply failed at the sync and the head's voices lost
  their agent ids until they were put back by hand.
- **Roles.** Whoever holds `users.manage` can give only what they hold: no new grant they lack, no membership of a role that holds
  more, no promotion to the `admin` role, no new owner. The administrators can give anything.
- **Values.** A changed text with a line break or a NUL is a 422 naming the field (`welcome`, `persona.description` and a voice's
  description may have lines); `assistant render` refuses it as well, for a hand edit.
- **Models (LOR-699, `packages/settings/models.mjs`).** `models` and `roles[].models`/`access.member.models` are changed from the head under these rules, each a
  refusal with the reason in words:
  - *A running installation is not broken.* A voice, `routing.chat`, `routing.memoryAgent`, any `services.<id>.model`, a role's or the member
    role's `models` that still names a provider or a model the change removes is a 422 naming who ("the voice "Aria" still uses
    claude/opus, but the provider "Claude" is removed by this change"); the change has to move them in the same change. A reference
    that never resolved is the schema's to name, not blamed on the change. A kind whose required field is missing (`openai-compatible`
    without an address, `bedrock`/`vertex` without a region, a key-taking kind without a credential, a provider with no model) is a 422
    saying what it needs, and a provider whose key is not set yet (and not typed in the same change) is a 422 too, before anything is saved.
  - *A key goes only where it was pointed.* A provider's `baseURL` (`openai-compatible`) is judged by the connector policy above (public
    https, a name that resolves to public addresses only), the `subscription` kind having no typed address at all (its endpoint is the installation's own proxy,
    rendered from an install setting). Re-pointing a provider to another host is refused unless its key is typed again in the same change. The credential
    a provider names is made for providers: a new one is `CONN_...` (or the kind's usual name, when it already exists), never one the
    installation uses, another connector's or another provider's. Adding a provider, or changing its kind, address or credential, takes
    `credentials.write` as well as `settings.write`; changing a label, a price, a model list or the defaults takes `settings.write` only.
  - *What each role may pick.* `roles[].models` and `access.member.models` are lists of `<provider id>/<model id>`, each a model a provider
    lists, written under `users.manage`; empty means the voice's own model only; the admin role carries none (it may pick every
    model, and a list there is a 422). `/api/config` carries `allowedModels` for the signed-in person (`["*"]` for an administrator) and `modelChoices` (the providers and models the person may pick, by name); a project's and a conversation's
    model is checked against it at execution (LOR-703, `docs/multi-user.md`).
  - *Applying it.* `models` is the `render` class (`assistant up`: render, `docker compose up -d`, sync, restart the api, then the doctor): the
    plan is `apply:render`, `units`, `doctor`. `roles[].models` and `access.member.models` are `render` too (the head reads them from `TENANT_ACCESS`).
- **Credentials.**
  - A credential's name becomes an environment variable of the head (`secrets.env`), so a new one is named `CONN_` followed by
    capitals, digits or `_`: `JWT_SECRET`, `NODE_OPTIONS` or `TENANT_ACCESS` cannot be created from here. A value is one line (a line
    break or a NUL is refused, here and by the renderer).
  - Its file is a plain name (no path, never a `{ path }` into another tenant's folder), no other credential's file, and a file that
    does not exist yet (a new credential never takes over a token somebody keeps). It is typed in the same change that creates it.
    An existing credential is never re-pointed at another file.
  - The head writes only a credential that is the key of a connector of its own or of a model provider (LOR-699). It never writes one a host service reads
    straight from its file (`SETTINGS_API_KEY`, the bearers of the installation's own servers, an inbox sender's token), a
    sign-in's, an orphan's, one that shares its file with another credential, or one that is a `{ path }` into another folder of
    the clients directory: those are listed as set or not set, with the reason.
  - A `{ path }` entry (a file another folder of the clients directory keeps: the installation's, put there by hand or by the
    installer) is listed with `shared: true`, `source: "file"` and `editable: false`, and is `set` when the file exists and has
    bytes. `list` only stats it (existence, size, time); a path that would leave the clients directory is never looked at and
    reads as not set. Its value is read by exactly two things: the saved-connector test and the saved-provider test below, each of which sends it to that connector's or provider's own address.
- **Files.** Only `prompts/**.md`, `legal/**.md` (64 KB) and `brand/**` images (png, jpg, webp, svg; 1 MB; a real image by its
  first bytes; an SVG that is not a plain drawing is refused with the reason in words (script, an event handler, a foreign object, a reference that leaves the file, a DOCTYPE or entity, `@import`; "A voice's picture" below)). A voice's prompt, the legal
  pages and a logo may only name files in those folders. A PNG, JPEG or WebP is also measured from its own header
  (`image-size.mjs`) and must be from 64 to 4096 pixels on each side (413 `too_large` above, 422 below); an SVG is judged by its text
  and must carry a `viewBox`, which the avatar drawing fits the logo by (without one it stops after the change is saved, LOR-688).
  SVG is accepted because a client's logo is usually one and it stays sharp at every size: it is only ever shown through an `<img>`
  (which cannot run script) and drawn by the avatar pipeline, never put into the page.
- **The palette.** Ink on its surface measures at least 4.5:1, light and dark (`packages/core/brand/contrast.mjs`); a change that breaks it is refused with the entry named.
- **The result is a valid tenant**: the schema and every cross-check `assistant render` runs, with the field named.
- **It renders.** A scratch copy of the tenant is rendered (`assistant render all --preflight`, which writes no credential)
  before anything is saved; a change that would not render is refused and the tenant is untouched.

## Credentials (LOR-635)

A value typed in the head is encrypted with AES-256-GCM, a fresh 96-bit IV each time and the additional authenticated data
`<tenant id>/<ref>`, so the ciphertext of one credential cannot be copied under another name or tenant and still open. It is
written (mode 0600, by temp file and rename) to the file the renderer already reads credentials from, as one line, an envelope,
`assistant-vault:v2:<key id>:<base64url>` (LOR-1148: it names the key it was sealed with; the `assistant-vault:v1:<base64url>` of every earlier release names none and keeps opening, "The vault, the index and rekey" below). The key is 32 random bytes in `ASSISTANT_VAULT_KEY_FILE` (default `<config home>/vault.key`,
mode 0600, a group- or world-readable key is refused), created the first time a value is sealed, whole, by a temp file linked into place (a racing process gets the same key; an empty or partial file an older version left is replaced once, under a lock), in neither the head's database
nor any git history.

- `readCredential(path, { aad })` (`packages/core/vault.mjs`) reads both a hand-made file (the bare value, as every deployment
  has) and a vault file, so the renderer needs no flag day and nothing existing breaks. `renderSecrets` reads through it.
- The head learns, per credential, **set or not set**, when it changed, whether it is the vault's or a file's, what uses it and
  whether it is the head's to change. No request or response path carries a value back, except the one read of a `secrets:` key
  below (LOR-975); the request log never holds a body and the audit trail never holds a value.
- **Replace** overwrites the file; **remove** deletes it and the credential's entry in the configuration in one change (refused,
  with the schema's message, while a connector still uses it). Both are audited by name.
- A credential written from the head reaches the head container through a render (`secrets.env`), so it is a `render` change.

What this does not do, said once: `secrets.env` and the head container's environment hold a value in the clear, exactly as
before (the head needs it); the vault protects the stored copy against a backup, a copied directory or a read of the database,
not against a process that already runs as the box's user with the key file in reach. **Lose the key and the vault's credentials
are typed again** (nothing else breaks); back it up beside `install.env`.

### The vault, the index and rekey (LOR-1148)

**One index of every secret.** Five stores held secrets and nothing listed them: the credential files, the machine keys' sealed files, the GitHub App's records, the hosted accounts' files and
sign-ins, and the containers' own volumes. `<state>/settings/secret-index.sealed` is the one list (`packages/core/secret-index.mjs`, found by `packages/settings/secret-census.mjs`): a record per
secret with its **type** and **class** (the words of the typed schema above, `github-app`, `github-token` and `hosted-account` being the types the installation holds for itself), its owner or
roles, what found it, and **where its value is and how to open it** (a `sealed-file`, a `sealed-field` of a JSON record, an `alias`, or a `container`'s own file). The records are: every credential of the
tenant (`credential/<ref>`, a person's own connector key being that person's), every machine key (`machine-key/<name>`; one that is a credential is an alias and has no value of its own), a sealed
file under `secrets/` that no key names (`orphan/<name>`, so a rekey still moves it), the GitHub App and each person's tokens (`github/app`, `github/user/<hash>`), and for each hosted account its Google
client file, the key files its container is started with, and its sign-in or session (`hosted/<server>/...`; these last are the containers' own, listed and never touched).

The index holds **no value and no envelope**, so nothing is stored twice: a value is in the store its record names, once. It holds nothing a write changes either (the version of an envelope, the key it
names): those are read from the store when asked (`assistant vault status`), so it is never stale because someone set a credential. It is itself one sealed file (a v2 envelope bound to
`<tenant>/secret-index`), in the Settings state that a backup already carries. **The migration is the index**: the service writes it at every start and after a key is made from Settings (and
`assistant vault` before it uses it), and an index that already says what the installation holds is left alone. It changes no value, no envelope and no key, so a release before keeps reading everything.

**The envelope and the ring.** A v2 envelope names its key by a hash of it (`keyId`), so more than one key can be held and each value opens with its own: `openSealed` takes the active key (`vault.key`)
when that is the one named, else the retired key of that id from the ring, `vault-keys/<key id>.key` beside it (0600 in a 0700 directory); a v1 envelope names none, so the active key and then each retired one
are tried. New values are sealed v2 with the active key; an old v1 value stays v1 until it is written again or rekeyed. **A release before LOR-1148 cannot read a v2 envelope** (it would take the text for the value
itself): a rollback past this release keeps the values it had and loses the ones written after it, until it is updated again.

**Rekey.** `assistant vault rekey --tenant <id>` makes a new key and moves every sealed value, and the index, to it; `--same-key` only turns every v1 envelope into a v2 one under the active key;
`assistant vault status --tenant <id>` lists every secret and how it is sealed; `assistant vault drop-old-keys --tenant <id>` removes the retired keys once no value and not the index names one (it
refuses, naming what does), and `rekey --drop-old` does the same at the end of a rekey that moved everything. The order is what makes it safe to stop (`packages/core/secret-rekey.mjs`): the new key and the
old are written to the ring, a marker says a rekey is under way, the new key becomes the active one (so what is left to move only shrinks), and each value is opened with its own key, sealed again, opened again and replaced
atomically (a file a service wrote meanwhile is left for the next run). Stopped at any point, every value still opens, and running it again **finishes the same rekey** instead of starting another. A bare value, an alias
and what a container keeps are not the vault's and are not touched. The retired key is kept by default: a backup made before the rekey needs it.

## Machine keys: `secrets:` (LOR-975, LOR-1147)

A key a paired machine may read is declared by name in the tenant file's `secrets:` section, never by value (`SecretSchema` in `packages/core/secret-schema.mjs`):

```yaml
secrets:
  linear-vortex:
    credential: CONN_LINEAR_VORTEX_KEY   # an entry of `credentials:`: one value, two uses, rotated together
    note: Linear API key, Vortex Labs workspace
    owner: owner@example.com
    machines: [desktop-2]
  pitchbox-env:
    file: secrets/pitchbox-env.secret   # a value of its own, sealed, bound to `<tenant>/secrets/<name>`
    kind: env                           # a whole .env: KEY=value lines (`value`, the default, is one line)
    path: ~/projects/pitchbox/.env      # where `vera env with` writes it on the machine; only for kind env
    owner: owner@example.com
    machines: [desktop-2]
```

A name is lowercase letters, digits and hyphens. Exactly one of `credential` and `file` is given; a `file` stays under the tenant's credentials folder and no
two secrets share one. `owner` is the person whose machines may hold a grant (lowercase email) and `machines` lists machine ids; an empty list grants nobody.
Both are decided at read time from the file, so a change takes effect on the next call.

**Every secret is a typed entry (LOR-1147, `packages/core/secret-schema.mjs`).** One schema describes all of them: a **type** (what the value is), an owner **class** and
**grants**. The entries above are the legacy spelling, and they still load unchanged: an entry with none of the new fields is a `personal` key of its `owner`, of type `env`
when its `kind` is `env` and `token` otherwise, with one grant per machine, `{ person: <owner>, surface: machine:<id> }`: the machine and the person, which is what the
rule always said. The new fields are optional:

```yaml
secrets:
  deploy-key:
    file: secrets/deploy-key.secret
    type: ssh-key               # token (default), env, ssh-key, dsn, cloud or file
    owner: owner@example.com    # a personal key (the default class): its owner's alone
    grants:                     # more than `machines`: every field a grant names must match the read
      - { surface: machine:desktop-2 }
      - { surface: run, mode: ask }   # lent to a run only when the person says yes (LOR-1151)
  team-token:
    file: secrets/team-token.secret
    class: shared               # held by the roles it names, not by one person
    roles: [ops]                # a role of this tenant, or admin or member
    machines: [ci-1]            # a shared key's machine is a grant of the machine alone
```

- **`inject`** (LOR-1170, a `token` only): `inject: { hosts: [api.linear.app, alt.example.com:8443], header: Authorization, prefix: "Bearer " }` makes the key one that a run uses **without ever holding it**.
  The run's egress proxy adds `<prefix><value>` as `header` to the run's HTTPS requests for exactly those hosts (a host is a lower-case name with a dot, `:443` unless it says another port; no
  address, no wildcard, at most eight) and to no others; the run itself is refused a lease on the key (`egress_only`) and is told where the proxy adds it. `docs/servers/secrets-broker.md`,
  "Injected into a run's requests". A paired machine reads the key as it always did. `Host`, `Content-Length` and the other headers that frame a request cannot carry a key.
- **Type** is what the value is: `token` and `dsn` are one line, `env` (a whole .env), `ssh-key`, `cloud` (cloud credentials) and `file` may have several. `kind` stays the way a
  machine delivers a value (`env` writes the file `path` names for the time of a command) and is `env` for the type `env` only; a read answers both `kind` and `type`.
  `github-app`, `github-token` and `hosted-account` are types the installation holds for itself (the index of every secret, "The vault, the index and rekey" above), never declared here.
- **Class `personal`** (the default): the key is its owner's alone. An administrator is not shown it: not in `GET /v1/secrets`, not in the configuration Settings returns, not in the
  patch of the history entry that made it (the same `Personal` trailer a personal connector's has), and a read, a value, a grant or a change from anyone else answers as if the name did
  not exist (404, or 403 for a change, which does not name it). **Class `shared`**: the people of its `roles` see it and read it where a grant allows; an administrator sees it
  and reads it only when a role of theirs is one of them.
- **A grant** names any of `person` (an email), `role`, `surface` (`machine:<id>`; later the sandbox or a container) and `run`; a read must match every field the grant names, and a
  personal key is first of all its owner's. `legacy machines` and `grants` add up. A grant's `mode` is not a condition: `auto` (the default) lends the key at once, `ask` only against the person's
  approval, once or standing for one key and one host or repository for 30 days (LOR-1151, `docs/servers/secrets-broker.md`).

A stored value leaves the installation only as a **lease** from the secrets broker (LOR-1149, `docs/servers/secrets-broker.md`), which reverses, for `secrets:` alone, the rule that no route carries a value back
(`docs/design/DECISIONS.md`, 2026-12-01). This service never opens a sealed value to give it on: it checks the request, asks the broker (`packages/core/broker-client.mjs`) for a lease on the key as the machine and the person, and
returns what the broker hands back with the lease's id and end. The rules, in `packages/settings/secrets.mjs` and the broker:

- **A lease** (`POST /v1/machine/secrets/:name/lease`, `{ machineId, owner, ttlSec? }`; `POST /v1/secrets/:name/read` is the same call under the route an older client uses, with a 60 s lease) answers only when the key lists
  `machineId` and `owner`, and `owner` is the person the request's signed identity names; the broker decides the grant and writes its own entry. Any other pair is a 404 that looks like a name that does not exist. Every attempt is an
  audit entry of this service too, `secret.read` (the name, `machine`, `person`, the lease, how it ended: `ok`, `denied` or `failed`), and the value is not answered if the entry cannot be written. The machine gives the lease back
  (`POST /v1/machine/leases/:id/release`, audited as `secret.release`) when its command ended. The newest read of each key is kept in `<state>/settings/secret-reads.json` for the list's "last read". A broker that does not answer is
  a 503 `unavailable` (the head's 502): there is no other way to a value.
- **The Settings area sees the leases** (`GET /v1/leases`, `settings.read`, never a value) **and ends one** (`POST /v1/leases/:id/revoke`, `secrets.write`); a lease on another person's personal key is not shown to an administrator and
  is a 404 to revoke.
- **The Access views and the standing approvals** (LOR-1150, LOR-1151): `GET /v1/access` says who held which key and when, from the broker's audit chain (rows and counts per key and per person, never a value);
  `GET /v1/lease-approvals` lists the approvals people gave for keys that ask first; `POST /v1/lease-approvals/:id/withdraw` takes one back, which ends the leases lent under it. Whoever signs in sees their own rows and approvals, with no
  capability; whoever reads settings also sees those of every key they may see, so a personal key of someone else is nowhere in them for an administrator. Asking for another person's rows without `settings.read` is a 403;
  withdrawing an approval of another person takes `secrets.write` and a key the caller may see, and is otherwise a 404 that looks like an approval that does not exist. A withdrawal is audited as `approval.withdraw`.
- **A `credential:` key is limited to what the head may itself write**: the key of a connector or of a model provider, or a new `CONN_` key, and a plain file of the tenant's own
  credentials folder. The installation's own credentials (`managedRefs`), the head's variables and sign-in secrets, an orphan, a `{ path }` file in another folder and the key
  of a person's own connector are never given to a machine, whoever names them: a read answers 403, a machine's own list leaves the key out, and a change that names one is refused
  (`secret-rules.mjs`). A stored value that does not open with the vault's key is a `failed` read in the audit (500 `unreadable`), not a missing value.
- **A grant names a machine id**, and an id is the slug of the name the person gave the machine, so one removed in Connections (its row deleted) can be given again to a later
  machine of the same name. When a machine is removed for good, take its id out of `machines`.
- **Setting a value** (`PUT /v1/secrets/:name`) takes `secrets.write`. A name that exists keeps its note, kind, type, roles and path and, from a machine, must be granted to it
  (a personal key of someone else is not there for the caller: 404);
  a value for a `credential:` key goes through the credential's own rules (it needs `credentials.write` too, and is applied like any key change). A new name is made as one change
  (`secret.create`): a `file` of `secrets/<name>.secret`, owner the caller, personal (or, with `roles`, shared by those roles), of the `type` asked (`token` by default), granted to the
  machine that asked; the value is then sealed into that file.
- **Granting** is an ordinary change on `secrets.*` through `POST /v1/changes`, held by `secrets.write`: notes, `machines`, `grants`, `owner`, and new names, for the keys the caller may
  see (a personal key is changed by its owner alone, an administrator included: `foreignProblems`, `personal.mjs`). What an existing name points at (`file`, `credential`) is not re-pointed from the head.
- **Removing a name** from `secrets:` does not delete its sealed file; the operator removes it under `<credentials folder>/secrets/`.

A leaked machine key now yields every key granted to that machine; see the threat model in the DECISIONS row.

## Applying a change

The class of each changed field (`restart` in `packages/core/tenant-fields.mjs`) decides the plan; the broadest class of the
change wins. A credential change is at least `render`.

| Class | Steps |
| --- | --- |
| `live` | none: read the next time it is used |
| `sync` | `assistant apply --class sync`: `sync --write`, restart the head's api container, wait for it |
| `service` | restart the named host units |
| `render` | `assistant apply --class render --skip-doctor --skip-sync` (= `assistant up` up to the head running what was rendered: render, recreate), install and start the units a feature switch added and stop and remove the ones it took away, restart the named units, `assistant apply --class sync` (after the restarts: a sync inside `up` asked the head for a new browser's tools while the broker still ran the old tenant), and **last** `assistant apply --class doctor` (a doctor run inside `up` would report a new unit inactive before it is installed, LOR-659) |
| `rebuild` | baked into the head's image (the brand, the legal pages). `settings.rebuild: queue` (default): does the `render` steps and says the image must be rebuilt, which an operator does (`deploy/overlay/build.mjs`, several minutes). `run`: builds first |

`roles` and `access` changes add `sync-roles --write`. A job is one at a time, in order; each step's result and the last of its
output (credential-shaped text removed) is on the job, which the head polls. **A failed step stops the job, the change stays
saved, and the job says what failed**; the Settings area offers a retry or an undo. A service that stopped mid-job shows it as
failed on restart rather than running forever.

The history is written in the tenant's language (`locale.default`, Italian or English): the subject of a change names the field with its `tenant-fields.mjs` label, lower-cased as part of the sentence unless its first word is an acronym (`Modifica pannello del browser`, `Modifica URL`; a change of several fields reads `Modifica 2 impostazioni`; `Annulla: ...` for an undo), and a hand edit is credited to `Modificato a mano` (`packages/settings/text.mjs`).

The executor is a small interface (`packages/settings/executors.mjs`): a step is `preflight`, `apply`, `units`, `restartUnit`
or `rebuild`, chosen from a fixed list, never a command: a request can only pick a step, never what runs. `restartUnit` and
`units` touch only the units the product renders (not this service's own). The compose executor is the only one (`packages/install/settings-executor.mjs`).

## The audit trail

The chain is keyed: each entry's MAC is `HMAC-SHA256(key, entry)` with a key in a file of its own (`ASSISTANT_AUDIT_KEY_FILE`, default `<config home>/audit/<tenant>.key`, 0600), so someone who can write the audit file but not read the key cannot forge or re-chain it. The service and `assistant config` both append, under a lock on the file that re-reads the last line, so two writers make one chain. An entry records the user id of the actor.

One JSON line per event (`<state>/settings/audit.jsonl`, 0600, appended and fsynced): sequence, time, who (email, user id), what
(`change`, `undo`, `credential.set`, `credential.remove`, `secret.read`, `secret.set`, `secret.create`, `apply`, `read`/`change` denied), the target (a commit, a credential
name), how it ended (`ok`, `denied`, `refused`, `failed`) and names and counts as detail. Each line carries the hash of the one
before it, so a deleted or edited line is a break the Settings area shows (`GET /v1/audit` returns `chain`). A value is never
recorded: not a credential's, not a setting's (the commit holds those).

## API

Loopback (`127.0.0.1:<settings.port>`, default 8328; any other `SETTINGS_HOST` also needs `SETTINGS_ALLOW_NON_LOOPBACK=1`),
JSON, bodies at most 4 MB and never logged, responses never cached. `Authorization: Bearer <key>` and `x-assistant-identity` on
every `/v1` call.

| | |
| --- | --- |
| `GET /health` | liveness, no auth |
| `GET /v1/state` | `{ revision, config, credentials[], jobs[], capabilities[] }` |
| `GET /v1/file?path=` | `{ path, exists, content }` of a `prompts/` or `legal/` markdown file, for the editor |
| `GET /v1/image?path=` | `{ path, exists, type?, base64? }` of a `brand/` image, for a voice's picture; answered with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and `Content-Disposition: inline; filename="<basename>"` (the head's proxy passes those three on for this route only) |
| `GET /v1/tools` | per server, its tools and each one's cost in the eager budget (from the tenant's `tool-costs.json`), plus LibreChat's own two; read only |
| `GET /v1/schema` | the tenant JSON Schema (`tenantJsonSchema()`) with `x-assistant.{label,help,group,restart,services,editable,capability}` on every property |
| `POST /v1/changes` | `{ ops, files, credentials, expectedRevision, note }`: ops are `{op: set\|unset\|append, path, value}`; a stale `expectedRevision` is a 409 |
| `PUT /v1/credentials/:ref` | `{ value }` |
| `DELETE /v1/credentials/:ref` | removes the value and the entry |
| `POST /v1/undo` | `{ commit, expectedRevision }` |
| `GET /v1/history`, `/v1/history/:id` | the versions; one with its patch |
| `GET /v1/audit` | the trail and `chain` |
| `GET /v1/jobs`, `/v1/jobs/:id`, `POST /v1/jobs/:id/retry` | applying |
| `GET /v1/connections` | for any signed-in person (no capability): `{ revision, config, credentials[], connectorChecks, capabilities[], mine[], signIns[], may, browsers, jobs: [], ownServices: [] }`: their own connectors, the installation's connectors they sign in to with their own account, their own browsers, and the part of the configuration the wizards address them by (see "Connectors and browsers of one's own") |
| `POST /v1/connections/changes` | `{ ops, credentials, expectedRevision (required), note }`: the one change a person makes to their own connectors; the service stamps `owner` and mounts or unmounts the connector on their voices; 403 for anything else, 409 `name_taken`, 422 `no_voice` |
| `POST /v1/connections/undo` | `{ commit, expectedRevision }`: takes back a change the caller made that way, and none other (404) |
| `POST /v1/connections/checks/:name` | the last check of a connector as the head's check route posts it: recorded for whoever manages it, accepted and not recorded (`{ ok: true, recorded: false }`) for a person who only signs in to a shared connector with their own account |
| `GET /v1/connections/jobs/:id` | the apply job of the caller's own change, without the output of its steps; 404 for anyone else's |
| `GET /v1/connections/browsers` | the caller's own browser profiles (an administrator's too), without `settings.read` |
| `GET /v1/machine/connectors` | for any signed-in person (no capability): `{ connectors: [{ name, voices: [{ id, label, client, deny, keep }] }] }`, the servers of the tenant file that are not an installation service or a browser mount, that the caller reaches, and that a voice they may use mounts (`machine-connectors.mjs`, LOR-936); `client` is the client a voice works for or null, `deny` and `keep` are that voice's tool lists for the connector. The head's machine relay asks it on every call, as the person a machine's key names (`docs/fork.md`, "Machines: the connectors") |
| `GET /v1/machine/secrets?machineId=` | for any signed-in person (no capability): `{ secrets: [{ name, kind, type, note, path }] }`, the keys that grant the caller on that machine (a personal key to its owner, a shared one to the people of its roles); never a value (`secrets.mjs`, LOR-975). The head's machine relay asks it, as the person a machine's key names |
| `GET /v1/secrets` | needs `settings.read`: `{ secrets: [{ name, note, kind, type, class, path, owner, roles[], source, credential, machines[], grants[], set, updatedAt, lastRead }] }` for the keys the caller may see (never another person's personal key); never a value |
| `PUT /v1/secrets/:name` | needs `secrets.write`: `{ value, machineId?, note?, kind?, type?, roles?, path? }`, 201 for a new name and 200 for a replaced value: `{ name, created, set, job? }`; 409 when `note`, `kind` or `path` come with a name that exists |
| `POST /v1/machine/secrets/:name/lease` | `{ machineId, owner, ttlSec? }`: `{ name, kind, type, path, value, lease: { id, expiresAt } }`, `Cache-Control: no-store`; 404 for a pair the key does not list, 403 when `owner` is not the signed person or the key is the installation's, 409 `not_set` without a value, 429 at 32 live leases. Audited as `secret.read` (LOR-1149) |
| `POST /v1/secrets/:name/read` | `{ machineId, owner }`: the same answer, under a 60 s lease the machine does not give back, for a client that does not know the lease route |
| `POST /v1/machine/leases/:id/release` | `{ machineId, owner }`: `{ released, lease }`, the machine gives its lease back. Audited as `secret.release` |
| `GET /v1/leases` | needs `settings.read`: `{ leases: [{ id, name, type, kind, holder, issuedAt, expiresAt, state, uses }] }`, never a value and never a lease on another person's personal key; `?state=active` |
| `POST /v1/leases/:id/revoke` | needs `secrets.write`: `{ revoked }`, ends the lease, wherever it is held |
| `GET /v1/access` | `?secret=&person=&since=&limit=`: `{ rows, keys, summary: { secrets, people }, truncated }`, who held which key and when (`keys`: what each key is, for the ones the caller may see); needs no capability for one's own rows, `settings.read` for others' (LOR-1150) |
| `GET /v1/lease-approvals` | `?state=active`: `{ approvals: [{ id, kind, secret, scope, person, state, createdAt, expiresAt, uses, lastUsedAt }] }`, one's own and, with `settings.read`, those of keys the caller may see (LOR-1151) |
| `POST /v1/lease-approvals/:id/withdraw` | `{ approval }`: ends it and the leases lent under it; its giver, or `secrets.write` for a key the caller may see |
| `GET /v1/browsers` | `{ enabled, reason?, profiles[] }`: the browser profiles of the tenant the caller may manage (see "Browser profiles and cookie import") |
| `POST /v1/browsers` | `{ name, purpose?, owner? }` makes an empty profile for `owner` (a person of the installation; default the caller); 201 with the profile |
| `PATCH /v1/browsers/:name` | `{ owner?, voices?, purpose?, label? }`: who has the profile, which voices use it, what it is for and its display name (LOR-932, "Who has a browser profile and which voices use it"); `{ profile, change }`, where `change` is `{ commit, job }` when the tenant file changed and null otherwise. A body of `label` alone is the display name (LOR-844) and answers `{ profile }` |
| `POST /v1/browsers/:name/accounts/confirm` | `{ host, account? }` a site the person says they are signed in to and the browser could not show (LOR-774): kept in the profile's record as a note, `{ profile }` back; 422 `bad_site` for a host that is not a site |
| `POST /v1/browsers/:name/accounts` | reads the profile's browser now for what it is signed in to (never starts it): `{ checked, profile }`; `checked` is false for a profile that is not running |
| `DELETE /v1/browsers/:name` | removes a profile made here, with its data: `{ name, removed: true }`; 409 `mounted` (a connector names it), `operators` (the tenant file's), `profile_busy` (a person is in it) |
| `POST /v1/browsers/:name/cookies/preview` | `{ text }` what an import would do: format and counts, never a name or a value |
| `POST /v1/browsers/:name/cookies` | `{ text }` puts the cookies in the profile: `{ total, landed, rejectedDomains[], domains[] }` |
| `GET /v1/health` | `{ enabled, checkedAt?, stale?, ok?, checks?[] }` (`settings.read`): the last result of the installation's own check (`features.selfMonitor`, `docs/install.md`, "The installation tells you when a part stops working"), read from `<state>/self-monitor/state.json`: each part it looked at with `status` (`ok`, `broken`), the check's own sentence in `reason`, `since` and whether the owner was `told`, broken parts first; `stale` when the last pass is over five minutes old (the check is not running); `{ enabled: false }` where the feature is off (LOR-783) |
| `GET /v1/linked-accounts` | the caller's own WhatsApp and Telegram accounts (LOR-782, LOR-937, see "Linked accounts"), each with its state read from the server (`linked`, `not-linked`, `expired`, `not-running`), who it is linked as, what the caller may do (`canLink`, `canRemove`) and the caller's own open flow; with `settings.read` every other person's too, read only (`mine: false`, the `owner`, no `as`, no flow); `may.add` (what the caller may add) and `telegram` (`needsKey`, `keyPending`, `canSaveKey`: the installation's one Telegram application) |
| `POST /v1/linked-accounts/accounts` | `{ kind: "whatsapp" \| "telegram" }` adds the caller's own account: their server (`whatsapp-<key>`), mounted on their voices, applied by a job: `{ account, job }`; needs `connectors.add_supported`; 409 `already_added`, `needs_key` |
| `DELETE /v1/linked-accounts/accounts/:server` | signs the caller's own account out, deletes its session, takes its server and door out of the configuration: `{ removed, job }`; another person's is 404 `not_found`, an administrator's included |
| `PUT /v1/linked-accounts/telegram/key` | `{ apiId, apiHash }` the installation's Telegram application, written where the render reads it; the install is rendered with it when a Telegram account exists: `{ saved, job }` (needs `settings.write` and `credentials.write`; 422 `bad_key`) |
| `POST /v1/linked-accounts/flows` | `{ kind: "whatsapp", method: "qr" \| "code", phone?, replace? }` or `{ kind: "telegram", replace? }` starts a link: `{ flow }`; 409 `already_linked`, `flow_busy`, `no_admin_key`, `needs_key`, `not_running` |
| `GET /v1/linked-accounts/flows/:id` | `{ flow }`: the QR code or pairing code (WhatsApp) or the step Telegram is at; the caller's own link only (404 for anyone else's) |
| `POST /v1/linked-accounts/flows/:id/input` | `{ field: "phone" \| "code" \| "password", value }` the answer to the step Telegram is at: `{ flow }`; 422 for a value of the wrong shape |
| `DELETE /v1/linked-accounts/flows/:id` | cancels the link: `{ flow }` |
| `GET /v1/google-accounts` | the Google accounts the installation hosts, the next free port and whether there are browsers to sign in on (LOR-800, see "A Google account from the catalog"); `{ enabled: false, reason }` off the compose profile |
| `PUT /v1/google-accounts/client` | `{ server, file }` the Google OAuth client file of an account about to be added, sealed by the vault: `{ saved, clientFile }`, never the text (needs `connectors.add_supported` and `credentials.write`; 422 `not_json`, `not_desktop`, `no_client`) |
| `DELETE /v1/google-accounts/client/:server` | takes that file back while no account uses it: `{ removed }` |
| `POST /v1/google-accounts/sign-ins` | `{ server, profile? }` starts the Google sign-in of a hosted account: `{ flow }` with Google's link; 409 `not_ready`, `flow_busy`, `no_email` |
| `GET /v1/google-accounts/sign-ins/:id` | `{ flow }`; reading it hands Google's redirect to the account when the sign-in browser's tab holds it; the caller's own only |
| `POST /v1/google-accounts/sign-ins/:id/address` | `{ address }` the address the person's own browser ended on: `{ flow }` |
| `DELETE /v1/google-accounts/sign-ins/:id` | cancels the sign-in: `{ flow }` |
| `GET /v1/accounts` | `{ proxy: { state: "up" \| "down" \| "off" }, services[], accounts[] }`: the Claude and ChatGPT accounts of the caller, everyone's for an administrator, each with its windows (see "Accounts") |
| `POST /v1/accounts/sign-in` | `{ service: "claude" \| "codex" }` starts the caller's sign-in: `{ state, url, expiresIn }`; 409 `sign_in_busy` while another person's is open |
| `POST /v1/accounts/sign-in/complete` | `{ state, redirectUrl }` hands the address the person pasted back to the proxy: `{ status: "wait" \| "error", error? }` |
| `GET /v1/accounts/sign-in?state=` | `{ status: "wait" \| "ok" \| "error" \| "cancelled" \| "confirm", error?, accountId?, account?, canShare? }`; `ok` only once the account is the caller's; `confirm` when it is held by someone else |
| `POST /v1/accounts/sign-in/confirm` | `{ state, choice: "move" \| "share" \| "keep" }` answers a `confirm` (see "An account already held") |
| `DELETE /v1/accounts/sign-in?state=` | closes the caller's open sign-in |
| `DELETE /v1/accounts/:id` | removes an account (the id, URL-encoded, is the proxy's credential name): the caller's own, or anyone's for an administrator |
| `PUT /v1/accounts/:id/access` | `{ name?, grants: [{ who, models }] }` an administrator names the account and says exactly who uses it and with which models (LOR-835): `{ id, name, grants }` |
| `GET /v1/accounts/choices[?person=]` | `{ person, role, proxy, groups }`: the model picker of the caller, one group per account or key they may use (LOR-836); an administrator may name a `person` (email) to read theirs exactly as they get it (LOR-837), anyone else is 403 |
| `GET /v1/accounts/next?service=` | `{ service, accountId, accountLabel, reason, windows }`: the account the caller's next turn on the service tries first |
| `GET /v1/accounts/route?service=&model=&account=` | the head's read before each request of a turn: `{ service, autoSwitch, accounts: [{ id, prefix }] }` in the order to try, only the accounts that grant `model` (no `model`: any grant), the one named by `account` first and alone when the person turned the switch off. With no usable account it also carries `unavailable: [{ id, label, state, resetsAt }]`, the accounts the person holds for that model that the proxy does not report as working (`expired`, `disabled`, `error`) and the reset of a used-up window when one is cached (else `null`), so a refusal names the account instead of saying none is given (LOR-823); `[]` when none is held |
| `GET /v1/approvals` | for a person who holds `dispatch.use` (LOR-1120): `{ settings, set, defaults, cap, limited, effective, modes }`: the caller's own approval settings for their assignments (`mode`, `ask`, `allow`, `restrictedFolders`, omp's own, `packages/core/approval.mjs`) over the installation's default, which of the four they set themself, what their role leaves of it (`cap: { maxMode, allowPatterns }`), whether the cap cuts their choice (`limited`) and what a run of theirs is started with (`effective`). The dispatch service asks the same route as the person a run is for |
| `PUT /v1/approvals` | `{ mode?, ask?, allow?, restrictedFolders? }`, each a value or `null` (back to the default): changes the caller's own and answers the same shape; 422 `capped` with the reason for a mode looser than the role allows or a list of commands that never ask where the role takes it away; nobody sets another person's, an administrator included |
| `GET /v1/accounts/preferences` | `{ preferences: { claude, codex } }`, each `{ autoSwitch, account }`: the caller's own switch between their accounts (LOR-812); nobody reads another person's |
| `PUT /v1/accounts/preferences` | `{ service, autoSwitch?: boolean, account?: string \| null }` sets the caller's own: `{ service, autoSwitch, account }`. An account the caller does not hold of that service is 404 (nobody learns it exists) |
| `GET /v1/backups`, `POST /v1/backups/run`, `PUT /v1/backups/settings`, `GET /v1/backups/key` | the owner's backup (see "Backup"): state, start (202, with the key once on the first), directory and schedule, the key again; the installation's owner only, 403 for anyone else |
| `GET /v1/updates`, `POST /v1/updates/check`, `POST /v1/updates/run`, `POST /v1/updates/rollback` | the Updates area (see "Updates"): what runs, the newest release and whether it is newer, the last update's progress (`update.phase`, `outcome`, `agentsRunning`), a fresh look at the registry, an update to the newest or `{ to }` (202), a rollback (202); `settings.write`, 403 for anyone else; 409 `busy`/`unsupported`, 400 for a release that cannot be reached from here |
| `GET /v1/logos/connector/:name` | the picture of a connector (bytes, `image/*`, served with `nosniff` and a policy that loads nothing): the icon its server declares in `serverInfo.icons`, else its host's favicon; 404 when there is none (see "Logos") |
| `GET /v1/logos/site/:profile/:host` | the favicon of one of the sites a browser profile is signed in to (a `host` of `accounts[]` in `GET /v1/browsers`), for whoever manages the profile; 404 for any other host |
| `GET /v1/repos` | `{ enabled, reason?, revision, canAdd, canShare, host, extraHost?, githubApp, roles: [{ name }], statusKnown, repos: [{ name, url, installed, use: { allowed, code, message }, setup, roles, owners?, mine, state, error?, fetchedAt }] }` (`settings.read`, or `repositories.add`: then only the rows offered to the caller): the repositories the coding agents work on, how each stands, whether the GitHub App is installed on it and what THE CALLER could do on it (see "Repositories"). Another person's personal repository is `{ name, owners, personal: true, mine: false }` to a `settings.read` holder and absent for anyone else |
| `POST /v1/repos` | `{ url, roles?, shared?, expectedRevision? }` or `{ urls: string[] }` (at most 20, one change): with `shared: true` (`settings.write`; `roles` optional, none is every role) a repository shared with roles or everyone; `roles` without it is a 422; otherwise (`repositories.add`) the caller's own, see "Repositories"; 201 `{ repo, job, revision }` (`{ repos, ... }` for `urls`); 422 for an address that breaks the rule, 409 `conflict` for a folder name already in the list (shared add), `already` for one already offered to the caller, `shared` for one an administrator shares with roles the caller does not hold |
| `PUT /v1/repos/:name` | `{ roles: string[] \| null }` changes who is offered it (`null`: every role; naming every role is the same): `{ repo: { name, roles }, job, revision }`; 422 for a name that is not a role, or for a personal repository (it has owners, not roles) |
| `DELETE /v1/repos/:name` | removes a shared repository (`settings.write`), or takes the caller out of a personal one's owners, the entry going with the last: `{ removed, job, revision }`; 403 for another person's personal repository, whoever asks |
| `GET /v1/github` | `{ enabled, revision, host, hosts, canManageApp, canConnect, app: null \| { state, error?, name, slug, htmlUrl, installUrl, ownerLogin, createdAt, installations }, me: { state, login, connectedAt } }` (`dispatch.use` or `settings.read`): the installation's GitHub App and whether it works right now, where it is installed, and the caller's own GitHub; never a secret or a token (see "The GitHub App") |
| `GET /v1/github/repositories[?fresh=1]` | `{ checkedAt, repositories: [{ name, fullName, url, private, mark }] }` (`repositories.add`): the repositories the app is installed on that the caller's own GitHub can push to (`GET /user/installations`, then `GET /user/installations/{id}/repositories`, both paginated at 100, the person's user token, `permissions.push` only), sorted by full name. `mark` is `added` (the caller's own already), `shared` (an administrator shares it and the caller is offered it) or `available` (everything else, which adding refuses in words when it is shared with roles the caller does not hold); the marks are read from the list on every call. What GitHub said is reused a minute per person (`ACCESS_TTL_MS`); `fresh=1` and `POST /v1/github/recheck` ask again. 409 `no_app` when the installation has no app, `not_connected` or `expired` when the caller's GitHub is not usable; 502 `unreachable` when GitHub cannot be reached (not remembered). The head forwards it with `fresh` only (LOR-941) |
| `POST /v1/github/recheck` | `{ rechecked: true }` (`dispatch.use` or `settings.read`): forgets what was cached of the app's own state, where it is installed (a "not installed" answer too) and what each person may do, so the next read asks GitHub again |
| `POST /v1/github/app/start`, `DELETE /v1/github/app` | an administrator (`settings.write` and `credentials.write`) starts making the app (`{ org?, name?, host? }` -> the manifest, the form's address, a single-use `state` and `binding`) or forgets it and every person's tokens |
| `POST /v1/github/callbacks/app`, `POST /v1/github/callbacks/user` | the head's callbacks after GitHub made the app or a person authorised it (`{ code, state, binding }`): the key alone, **no signed identity**, the person is the one the state names |
| `POST /v1/github/user/start`, `DELETE /v1/github/user` | the caller's own connection: GitHub's authorize address (`{ returnTo? }`, `connections` or `settings`, -> `{ url, state, binding }`), or disconnect (the token is revoked at GitHub) |
| `POST /v1/github/skills-token` | for the skills service alone, with ITS OWN bearer (`SKILLS_API_KEY`, read from the tenant's credentials and compared in constant time) and no identity: `contents` write on the tenant's own `skills.repo` (404 `no_skills_repo` without one), so the service pushes the learned skills through the GitHub App. That bearer opens this route and no other (every other route answers it 401), and the Settings key does not open this one |
| `POST /v1/github/access`, `run-token`, `clone-token`, `pull-request` | for the dispatch service, as the person a run is for (`dispatch.use`): may the person have a run on the repository, an installation token narrowed to that one repository (read-only, or write for the push bridge), the clone's read-only one, a pull request opened with the person's own token (see "The GitHub App") |
| `POST /v1/connectors/test` | `{ url, key? }` (`connectors.add_custom`), `{ catalog, key? }` (`connectors.add_supported`) or `{ server }` (`settings.write` or the capability of its kind; its outcome is its last check) does the address (a catalog entry's, or a saved connector with its saved key) answer like an MCP server: `{ ok, status?, tools?, code?, reason? }` |
| `GET /v1/connectors/catalog` | `{ entries[{ id, name, summary, access, url, host, auth, readTools, voices, check: { tool, arguments, noun }, added[] }] }` (`connectors.add_supported`): the products the catalog supports (see "The connector wizards") |
| `POST /api/tenant/connectors/postgres/test` (the head's, not this service's: `docs/fork.md`) | `{ connection, readOnly? }` proves a PostgreSQL connection through the real database server before the connector is saved (LOR-834); it asks this service for the catalog (`connectors.add_supported`) as the person before it runs anything |
| `GET /v1/connectors/catalog/:id/logo` | the product's own logo of an entry (bytes, served inert like the other logos); 404 for an unknown id |
| `POST /v1/connectors/discover` | `{ url, key?, header?, scheme? }` what is at the address and how it signs in: `{ ok, host, checks[], auth, server, tools, proposal, logo }` (`connectors.add_custom`); a probe that fails is an answer, never an error |
| `POST /v1/connectors/proposal` | `{ tools: [{ name, readOnly: true \| false \| null }] }` (at most 300) what each tool would do by default: `{ proposal: { [name]: "free" \| "asks" } }` (`connectors.add_custom`; pure) |
| `POST /v1/connectors/:name/classify` | `{ readTools, expectedRevision }` sets which tools of a custom OAuth connector just added run freely, once: a change's answer; 403 or 409 when nothing waits for it (`connectors.add_custom`) |
| `POST /v1/connectors/:name/check` | `{ ok, tools?, asks?, code?, reason?, call?: { ok, count? } }` records a connector's last check: `{ ok: true, check }` (`settings.write` or the capability of its kind; the head's own check route posts it, never a browser) |
| `POST /v1/models/test` | `{ provider, model? }` (a saved provider: its stored key) or `{ kind, baseURL?, model, key }` (a draft: the typed key, not kept) one tiny completion to the provider and the models it lists: `{ ok, status?, latencyMs?, code?, reason?, models?[{id, label?}], modelsListed }` |
| `POST /v1/models/refresh` | `{ provider? }` reads the model list of every provider that has one (or one) now: `{ providers: [{ id, ok, code?, listed?, added[], gone[] }], catalog }` (see "The model catalog") |
| `POST /v1/models/plan` | `{ service: "claude" \| "codex" }` the models that plan offers, read from the subscription proxy before any provider for it exists: `{ service, ok: true, models: [{ id, label? }] }` or `{ service, ok: false, code, models: [] }` (`settings.write`, read only: no audit entry, nothing recorded) |
| `POST /v1/models/catalog` | `{ action: "hide" \| "show" \| "seen", provider, models[] }`: what an administrator does with the models nobody enabled; `{ changed, catalog }` |

Errors are `{ ok: false, code, message, problems[] }` with the status that fits (400 shape, 401 key or identity, 403
capability or policy, 404, 409 conflict or stale, 413 size, 422 invalid or would not render). An unexpected error is `500` and
a fixed message; the detail goes to the service log.

## Approval of assignments (LOR-1120)

How a person's coding-agent assignments ask them for approval is theirs to set, inside what their role allows. It is omp's own choices: the approval mode (`always-ask-cached`, `always-ask`, `write`, `yolo`), the shell commands that always ask or never ask (`bash.patterns`) and the folders that always ask (`tools.restrictedFolders`). The service keeps only what a person set, per person (the signed identity's user id, never a field of a request), in `<state>/settings/approval-preferences.json` (0600, written by temp file and rename); a field they did not set reads the installation's default (`dispatch.approval` in the tenant file). Each entry is tidied the way omp reads it (trimmed, spaces collapsed, no duplicates; at most 40 commands and 20 folders of 300 characters). The role bounds it with `roles[].approval` and `access.member.approval` (`maxMode`, `allowPatterns`; refused on the admin role, `docs/multi-user.md`): a change above the cap is refused at saving (422 `capped`), and a choice saved before the cap was lowered is cut when an assignment starts (`effective`), so a lowered cap applies to the next assignment with nobody saving anything. Whoever manages users cannot free a role more than their own role is free (a 403, as for a capability). The head's `/api/tenant/approvals` proxies the two routes for the signed-in person (Settings, "Approval of assignments"). What no choice changes is `docs/servers/dispatch.md`, "How an assignment asks for approval".

## Accounts (the subscription proxy)

The installation's Claude and ChatGPT (Codex) subscription accounts are a pool (LOR-722): an administrator connects any number and gives each
to one or more people, a person may still sign in to their own, and a turn on a `subscription` provider is routed only across the accounts
given to the person whose turn it is (`docs/servers/subscription-proxy.md`). The accounts live in the
subscription proxy (CLIProxyAPI, a container of the compose project); `packages/settings/accounts.mjs` is the one place that decides
whose an account is, who may sign one in, give or remove one, which accounts a turn may try and what a person is shown. It holds no token: the proxy keeps them, and an
account's windows are asked of the provider by the proxy itself with the account's own token. Every `/v1/accounts` call needs the
bearer and the signed identity like the rest of `/v1` (audience `settings`, always signed: no identity is a 401), and none of them needs `settings.write` or `users.manage` for a person's own account.

**Who may do what.**

| | A person | An administrator (`users.manage`) |
| --- | --- | --- |
| List | the accounts given to them and the ones they connected, each with `name`, `given`, `mine` and no grants | everyone's, the unassigned ones included, each with its owner (`owner.name` is the email of who connected it, `null` when unassigned) and `grants[]`, plus `people[]`, `roles[]` and `serviceHolders[]` |
| Sign in | to a service whose models their role reaches (`modelsOf` names a model of a `subscription` provider of that service, `["*"]` counts, or a voice they may talk to has one as its own model) or of which an account is given to them; else 403 | to any service |
| Give to people | nothing (403) | any account to any people |
| Remove | the account they connected, whatever their role holds now | any account, the unassigned included |

Another person's account is "not found" (404) for a person, never "forbidden": nobody learns it exists. `GET /v1/accounts` always
answers (`accounts: []` for a person with none); `services` are the services the caller has an account of that works (`state: "ok"`), which
is what the head uses to say a turn can be spent. An account's `id` is the proxy's credential file name, `state` is `ok`, `expired` (the
provider signed it out: sign in again), `disabled` or `error`, and `windows` are `[{ id: "5h" \| "7d", label, utilization 0..1, resetsAt }]`.

**How ownership is stored.** In the proxy's credential file, not in a file of ours: the field `prefix` is the account's own routing prefix
(`accountPrefix(identity key, credential name)`: `a` and 24 hex characters of an HMAC, what the head puts before the model of a turn it
sends to that account, so the proxy serves a prefixed account only for requests that name it) and `note` is
`{"o":"<head user id of who connected it>","e":"<their email>","v":3,"n":"<name>","g":[<who>, {"w":<who>,"m":["<model id>", ...]}, ...]}`. `g` is the whole list of who
may spend it (LOR-835): a `<who>` is the email of the verified session, `role:<name>` or `service:<id>`, a bare one with every model, `{"w","m"}` with a subset of model ids; `n` is the name the administrator gave the account; an empty `g` is an account nobody spends. A `v: 2` note (emails only) reads as every model. An account connected before the pool has a
note with no `v`/`g` and its connector's person prefix (`subscriptionPrefix`): it is the connector's alone, the service hands the head
that prefix for the connector, and nothing about it changes until an administrator gives it (which restamps it as above). An account
with no note is **unassigned**: administrators see and may remove it, no one else sees it, and no turn is ever routed to it. The prefix is
never in an answer a browser can read, a log or the audit trail (`route` is the head's call alone and is not forwarded to a browser).

**A service is a holder too.** An account's `g` may also hold `service:translation`, `service:skills`, `service:research` or `service:memory` (`ACCOUNT_SERVICE_IDS`; never
`service:titles`, and no other name; `memory` is the memory role Hindsight extracts with on the compose install, `docs/servers/hindsight.md`), next to people's emails and `role:<name>`: `PUT /v1/accounts/:id/access` takes them in `grants[]` (every model only: a service spends an account on the model it is set to), and the administrator's `GET` answers
`serviceHolders[]`, the holders that are services, so the panel can offer them next to the people. Nobody's email matches a service holder, so it routes
no person; the service itself reads the proxy's credential list with the management key and spends the accounts that name it with each account's own prefix
(`packages/core/service-subscription.mjs`, `docs/servers/subscription-proxy.md`, "A service holds an account").

**Signing in.** The provider's authorize page redirects the person's browser to a loopback address that does not load on their phone, so
the person pastes the whole address back.

1. `POST sign-in` asks the proxy for a sign-in (its sessions last five minutes and live in its process) and answers the provider's
   address. At most **one sign-in per service** is open on the installation, because the proxy cannot say whose a new account is: a second
   person's start is a 409 (`sign_in_busy`: "Someone is signing in to Claude right now. Try again in a few minutes."). The same person
   starting again closes their own first one and begins a new one.
2. The service itself, not the browser, then asks the proxy about the sign-in every 2 seconds until it ends or the five minutes pass, and
   takes the credentials of that service as they were when it began as a snapshot.
3. `POST sign-in/complete` hands the pasted address to the proxy after checking the state is the caller's (another person's state is 404).
   An address that is not an address, or one the proxy refuses, is `{ status: "error", error }` and the sign-in stays open for another try;
   a code the provider refuses ends the sign-in in `error` ("Failed to exchange authorization code for tokens").
4. When the proxy says it worked, the service stamps every credential of the service that is new, or was written again with no owner left
   (diff against the snapshot), through the proxy's `PATCH /credentials/fields`, and only then does `GET sign-in` answer `ok` with
   `accountId`: a new account with the account's own `prefix` and a `note` that names the signer as who connected it and its only holder
   (an administrator gives it to others afterwards); an account the signer connected before, as it was, with its holders; an account
   someone else holds is put back and asked about (below). A credential that only moved because the proxy refreshed its token and still
   names an owner is never touched. If the stamp fails the answer is `error` ("could not be made yours"): the account is then unassigned
   and an administrator can remove it.

**An account already held is asked about, never taken.** A sign-in to a provider account that is already in the proxy overwrites its
credential file, which loses its `prefix` and `note`. The service finds that out (a file written again whose note is gone, against the
snapshot) and puts the `prefix` and `note` back exactly as they were, at once, so its holders lose nothing while the person decides. If
the signer is the person who connected it, that is all: it keeps working as before, and whoever it is given to keeps it (answer `ok`).
If someone else connected it, `GET sign-in` answers `{ status: "confirm", accountId, account: { label, holders[] }, canShare }`: who has
it now (their emails) and whether the signer may share it (an administrator). `POST sign-in/confirm { state, choice }` then decides:
`move` makes it the signer's alone (their note, the account's own prefix), `share` (an administrator only, else 403) adds the signer to
its holders and keeps who connected it, `keep` leaves it as it was (`{ status: "cancelled" }`). The account is read again from the proxy
first: one that changed since is `error` ("Sign in again"). Another person's state is 404 as everywhere here.

**The pool (LOR-722).** An administrator (`users.manage`, the capability that already decides who holds which role: giving an account is
giving a person access) connects any number of accounts with the same sign-in and gives each one to people:
`PUT /v1/accounts/:id/access { name?, grants }` sets exactly who uses the account and with which models (LOR-835): each grant is `{ who, models }` with `who` a
lowercase email, `role:<name>` (a declared role, or `role:member` for everyone in no declared role) or `service:<id>`, and `models` `["*"]` (every model) or model ids the plan's providers
list (a bare string in `grants` is that who with every model; at most 200 grants; the previous holders who are not named lose it on the next turn). The account is restamped with its own prefix
and a v3 note `{o,e,v:3,n:name,g:[who | {w,m}]}`; `name` is what the administrator calls the account (at most 80 characters, left out keeps it, `null` clears it). A v2 note (`g` = emails)
reads as "these people, every model", a note from before the pool as its connector's alone, every model, so nothing changes until an administrator edits an account. A person may hold several
accounts per service and an account may have several holders, each with their own models. The list for an administrator carries `grants[]` and `name` on each account, `people[]` (the owner and
every role's members) and `roles[]` to pick from; a person's list has `name` and `given` (it is given to them) and never `grants`.

**Models per account (LOR-835, LOR-836, LOR-837).** `route` is asked for the model of the turn (`model`, the unprefixed id the head or a coding agent's run is about to send): it returns only accounts whose
grants for the caller (their email, or the role they hold) include that model, so two people on one account use different models and a model nobody grants the caller is refused with the
usual no-account answer; an administrator spends a plan account only if it is given to them. `account` is the plan account the person picked with the model (the stored reference `<provider>/<model>#<account>`):
it goes first, and alone when the switch is off; one that does not grant the model is ignored. `choices` is the same rule drawn as the picker: `modelChoicesFor` (`packages/core/model-access.mjs`) lists, in provider order, one group per
working plan account the person holds a grant on (its models are the ones granted, each `ref` ending in `#<account id>`, `alsoOn` naming their other accounts that hold the same model while their switch is on) and one per API
key (`models.providers[].grants`, plus what `roles[].models` and `access.member.models` always said, as grants to those roles; an administrator has every model of every key). The head's `modelChoices`
and its refusal of a model the person was not granted both read it.
`GET /v1/accounts/next?service=claude|codex` answers `{ service, accountId, accountLabel, reason, windows }`, the account the caller's next
turn on that service tries first (`accountId` and `accountLabel` are the readings' of `usage-windows.json`; `reason` is `only`,
`least-used`, `pinned` (the person turned the switch off and this is the account they stay on) or `none`, with `accountId: null` and `windows: []`; it also carries `autoSwitch`): the head's chip of a conversation reads it (`/api/tenant/accounts/next`).
`GET /v1/accounts/route?service=` is the head's own read before every request of a turn: `{ service, accounts: [{ id, prefix }] }`, the
caller's usable accounts of that service in the order to try. The caller is the signed identity, and nothing else in the request names
whose accounts (a `uid`, `prefix` or `account` in the query is ignored). Order: an account with a window that is used up and has not reset
goes last, else the fullest window ascending (the cached windows, never waited for), then the oldest first; `next` waits for the windows
and its first is the route's first once they are cached. Only accounts in state `ok` count; when none is left, `unavailable` names the held ones that are not `ok` (LOR-823). The proxy being off or down is 409 `proxy_off`
or 503 `proxy_down`, never an empty list that looks like "no account".

**The switch (LOR-812).** Per person and per plan (`claude`, `codex`) there is a preference `{ autoSwitch, account }`, kept by this
service in `<state>/settings/account-preferences.json` (mode 0600, keyed by the signed identity's user id, never by a field of a request).
With nothing stored the switch is on and everything above holds. With it off, `route` answers exactly one account: `account` when the
person chose one, else the earliest-added usable account they hold; it is answered even when its windows are used up, so the turn fails
with the account's own limit message (the callers move to the next account only on 401, 403 and 429, and there is no next). When the chosen
account is closed (not `ok`), taken away or removed, `route` answers `[]` and the turn is refused with the account text until the person
chooses another; the stored choice is not silently replaced. `account` is checked when it is set (a held account of that plan, else 404)
and again on every `route`. Every set is an audit entry (`account.preferences.set`, `denied` for an account that is not the caller's).
The Account settings and the Models and accounts area show the switch for a plan the person holds two or more accounts of, and, while it is
off, the account to stay on.

**Windows.** The proxy's usage call is rate limited hard (Anthropic's `oauth/usage` answers about five calls per access token), so the
service keeps each account's windows in memory for at least five minutes and serves the last good answer when a refresh fails; an account
whose windows were never read lists `windows: []`. A failed read is tried again after a minute. The budget guard reads the same
windows on its own timer for the alerts (`docs/usage.md`, "Limit windows").

**`proxy.state`.** `off` when `features.subscriptionProxy` is off or the management key file is not there (nothing is listed, no sign-in
starts: 409 `proxy_off`), `down` when the proxy does not answer (503 `proxy_down`), else `up`.

**Audit.** Every mutation, refused or done, is an entry: `account.signin.start` (target the service; `denied` when the role reaches no
model of it, `refused` when another sign-in is open or the proxy is off or down), `account.signin.complete`, `account.signin.done` (made
by the service for the person: target the account, outcome `ok`, `failed`, or `refused` with reason "held by someone else" when it asks),
`account.signin.confirm` (target the account, detail the choice), `account.signin.cancel`, `account.give` (target the account, detail its
service and the emails it is given to) and `account.remove` (target the account, detail its service and owner's id). The address a person
pastes carries a one-time code and is never recorded. `route` and `next` are reads, not entries.

## Linked accounts (LOR-782)

Each person's own WhatsApp and Telegram (LOR-937, replacing the one account per installation of LOR-782) are added, linked and removed from the Connections page, Connectors tab: Add, WhatsApp or Telegram (catalog entries of `auth.kind: messaging`), then the pairing steps; a linked one is a row of the person's connectors with its state and Link again and Remove. Settings, Connectors keeps a read-only overview of everyone's accounts with an Owner column (and the Telegram application form for an administrator). An account is a server with `hosted: { kind: openwa | telegram, account }` and an `owner` on a compose install (`docs/install.md`, "What the install runs"; `docs/servers/openwa.md`, `docs/servers/telegram.md`); a server that is not hosted keeps the old by-hand steps. `packages/settings/linked-accounts.mjs` is the whole of it; adding and removing are the service's own `change` (`internal`, with a `plan` that stamps the owner and mounts the server as `planOps` does for any connector of a person), so schema, commit as the person, apply job and audit are the usual ones.

**The state is read, not remembered.** Every read of the list asks the server: OpenWA's own session of the account (found by its name, never another person's; `ready` is linked, with the phone it is linked to; `disconnected`, `failed` or `action_required` on a session that had a phone is expired; no answer is "service not running"), and for Telegram `get_me` through the gate with the person's own bearer (linked as the username); when it does not answer, a session file in the person's directory of the volume means expired, none means not linked, and a container that is not running is "service not running". A page that was reloaded finds its own open flow on the row and takes it up.

**Capabilities.** A person links, links again and removes their own account and nobody else's, whatever role anyone holds (another's is "not found"); adding needs `connectors.add_supported`; seeing everyone's is `settings.read`; saving the API id and hash is `settings.write` and `credentials.write`. A refusal is a 403 and an audit entry (`denied`) with no value in it. Each account has its own open flow, so one person's link never blocks another's, and nobody can read, answer or cancel another's (404). A flow ends after 10 minutes.

**WhatsApp** calls OpenWA's REST API on `127.0.0.1:2785` with the installation's key (`hosted.adminKeyFile`, made by the service when the first account is added; without it the row says the account cannot be linked, `blocked: "no-admin-key"`). It finds the person's session by the account's name (or makes it, after checking that no session of that name belongs to somebody the tenant file does not know), starts it and, on every read of the flow, looks at the session: `qr_ready` gives the QR PNG OpenWA draws (it rotates about every 20 seconds, so the page reads the flow every two seconds and the service fetches the current one each time; only a `data:image/png;base64,` value is passed on), or, for linking with a phone number, a pairing code asked of OpenWA once the session can pair (`POST /sessions/:id/pairing-code`, retried while it answers 409); `ready` is linked. On a first link (or when the session is a new one) an operator key named `mcp-<account>` and limited to that session is minted, written to the credential the server's `auth.ref` names (sealed by the vault) and the install rendered (a job without the closing doctor). A linked account is linked again only with `replace: true`, which unlinks it first.

**Telegram** signs in with `packages/telegram/pair.py`, run with `docker exec -i assistant-telegram-login python -u -c <script>` (the install's idle container on `telegram-mcp`'s image, user, volume and API id and hash; the settings guard already allows an exec into a container of the project and nothing else). The script's stdin and stdout are the whole interface (one JSON object per line), and what is typed, the number, the code and the two-step password, goes to that stdin and is dropped: it is in no view, log, audit entry, job, argument list or query. The steps are number, code, password (only when the account has two-step verification) and check (a real count of the account's conversations, capped at 500). The login is made under a session name of its own and moved over the real one only after Telegram accepted it (and the account is the one `hosted.expectedUsername` names, when it names one), so a login that is refused, abandoned or for the wrong account never touches the session a process runs on, on the person's own session (`docker exec -e TELEGRAM_SESSION_NAME=/app/data/<account>/telegram`); the account's own process then starts on it by itself and the flow ends only when `get_me` answers. A refused number, code or password keeps the step open (`errorCode` on the flow); a wait Telegram imposes ends the flow with `errorCode: "wait"` and its seconds.

**The API id and hash.** With none held (the two files `hosted.apiIdFile` and `hosted.apiHashFile` name, under the credential root), the wizard begins with a step of four lines on my.telegram.org and two fields, the person's own values (the product ships none; decided 2026-10-30). They are written there by `PUT /v1/linked-accounts/telegram/key` (0600, never returned, logged or audited) and the install is rendered and started with them, without the closing doctor, which would fail on the one thing that is not there yet.

## Coding agents' sign-in (removed, LOR-1111)

omp is the only coding agent and it has no sign-in in Settings: on a compose install it spends the accounts of the pool the person is given (Models and accounts). Gemini's sign-in (`/v1/agent-logins`, the logins' volume, the sign-in containers) and the coding agents' list (`GET /v1/agents`) no longer exist.

## Internal services: "Servizi interni" (2026-10-27)

The Models and accounts area has a section of its own for the four services that run with no person at the keyboard (`translation`, `skills`,
`research`, `titles`: `docs/tenants.md`, "`models.services`"). One row per service: its name and what it does, the **model** (picked from the same
catalog as a voice's; `research` offers only the providers whose own search tool a service can call, `anthropic`, `openai`, `google` and `subscription`,
with a line saying why the others are not), and **who pays**. The model is one change, `set models.services.<id>.model` (clearing the row is an `unset`
of `models.services.<id>`, which turns the service off), judged by the same rules as every `models` edit: a service model is one a provider lists, and a
provider or model a service still uses is not removed ("the translation model still uses claude/haiku, but ...").

"Who pays" is read, not edited, on the row: for an API-key provider it says "the provider's key" and names the provider; for a `subscription` provider it
lists the accounts whose holders include `service:<id>`, with the same "Manage" button as the accounts table (the panel lists the services next to the people
and saves through `PUT /v1/accounts/:id/access`); a service whose model is on a plan with **no** account given to it carries a warning on its row and an item
in "Una cosa richiede la tua attenzione", because its calls fail closed (translation posts the original text, the learner skips, research answers a tool
error). `titles` shows "the person whose chat it is": a title is made inside that person's own turn, so no account is given to it.

## Backup (LOR-778)

The owner's Backup area (`access.owner`, never an administrator: a copy holds every credential and the vault key) runs the same code as `assistant backup` (`packages/install/backup`,
`docs/install.md`, "Backup and restore"), in this service, which already holds the daemon's socket and the administrator's home. `packages/settings/backups.mjs` adds what a button needs:

- **Where copies go**: `dir` (default `<administrator's home>/backups`), any absolute directory of the machine except the system's and the one that holds the installation's keys. A directory under the
  administrator's home is written directly; any other is written through a throwaway container that mounts it (a bind mount, so a directory that does not exist is refused and never made as root) as
  uid 1000, which is why it has to be writable by that user. A copy is written as `<name>.part` and renamed when it is whole.
- **The key**: made on the first run (`<config home>/backup/<id>.key`, 0600, 32 random bytes as 64 hex characters), shown once in the answer to that run (`newKey`), readable again by the owner from
  `GET /v1/backups/key` (audited), and in no copy. A schedule cannot be turned on before it exists.
- **A schedule**: `every` `off`, `day` or `week` at `at` (HH:MM, the service's local time, UTC in the container), `weekday` (0 is Sunday), and `keep` (1 to 60): after each copy the newest `keep` are kept and
  only files named like a copy (`assistant-<id>-<UTC stamp>.asbk`) are ever removed. One timer, re-armed after every change and run; a run that cannot start is the next one's to retry and is on the audit trail.
- **One at a time**: `POST /v1/backups/run` answers `202` with a job id (`409 busy` while one runs); the page follows `running.phase` (an id: `starting`, `database`, `files`, `closing` or `pruning`, which the page words in its own language) and `last` in `GET /v1/backups`. A failed copy leaves nothing that looks like one.
- A box that is not a compose installation (no `compose.env`) answers `supported: false` with the reason.

## Updates (LOR-779)

`packages/settings/updates.mjs` is what the Updates area talks to. It shows what the installation runs and, from a look at the registry every six hours (and "Check again"), whether a newer release exists; it starts an update or a
rollback and shows how it goes. It starts nothing itself: an update replaces this service, so the service asks its Docker guard for one updater container (`packages/install/update/helper.mjs`; `docs/install.md`, "From Settings") and
reads the file that container writes, `<state>/update/status.json` (`phase`: `starting`, `pulling`, `preparing`, `services`, `head`, `checking`, `switching`, `draining`, `agents`, `done`; `outcome`: `running`, `done`, `rolled-back`,
`failed`, `waiting`). A status with no heartbeat for three minutes is reported as failed. The refusals a person can fix are answered to the request (an update to a release that is not newer, one that does not exist, a version that is not
a version), not as a failed status a moment later. Whoever holds `settings.write` may; the Settings service is on a box that is not a compose installation answers `supported: false` with the reason. The registry login is the
credential the installer kept (`registry-login`), never one typed in the page.

## Browser profiles and cookie import

The guided browser flow in the Settings area lists the profiles the tenant owns, makes a new empty one, and puts a cookie export
(from a browser the person is already signed in to) into one. The service does the checking and the bookkeeping; the harness does
the browser part through `browserProfilesFor(tenant)` (`list`, `create`, `importCookies`, `remove`: `packages/harness-container/profiles.mjs`).

**Which profiles are the tenant's.** The ones a connector of the tenant mounts (a server named `browser` or `browser-<x>` whose
`--browserUrl` names the profile's debugging port; its owner is that server's `owner`, else `access.owner`, else nobody) and the
ones this service made (`browser-profiles.json`, above). A profile of the machine that is neither is never listed, described or
reachable: asking for it is a 404, the same answer as for one that does not exist. A caller without `settings.write` sees only the
profiles they may manage.

**`GET /v1/browsers`** (needs `settings.read`) answers `{ enabled, reason?, canCreate, profiles: [{ name, kind, owner, mine, purpose, voices, state, mounted,
createdHere, accounts, sites, accountsCheckedAt, imported, canManage }] }`. `state` is `up`, `down` or `signing-in` (a person is in the profile: a login or
a handoff holds it). `accounts` is what the profile is signed in to, in words, LOR-747 and LOR-775: first what was detected from the
browser (`source: "detected"`; a site the product cannot name has `unknown: true` and its host as `label`; "What a profile is signed in to", below), then what the
profile's own list names that detection did not find (`["Google (name@example.com)", "AWS"]`), made by
`packages/settings/browser-accounts.mjs` from the profile listing's structured `services` field (`<service>` or `<service>:<account>`, a
list the box's registry keeps: a note somebody keeps, not a check this service makes). A service shows by its name, and its account only when it is an email
address: a handle, workspace id, host name or URL after the colon is dropped, and an entry that is not shaped like a service name is skipped.
`kind` is `operator` (the tenant file's) or `made` (made here); `voices` are the ids of the voices that use it; `sites` are the host names of `accounts` that have one; `purpose` is the line the person who has the profile wrote (`PATCH`), or null. The registry's own `purpose`, the operator's free-text notes (credential paths, account numbers, endpoints, cookie names), is in no answer of this
service and no part of the head: an administrator reads it on the box (`chrome-profiles list`). What a voice is told of a profile is a different, safe line (`docs/servers/browser.md`, "Telling a voice which profile is for what"). A profile with no `services` entry reads as signed in to nothing. `imported` is the last import (`{ at, domains[] }`) or null. `canCreate` says whether the caller may make a profile (`browsers.add`, which `settings.write` and `browser.use` hold). A harness that has no browsers (`harness: none`, the
container harness without a `containerBrowser` block, a machine with no profile registry) answers `enabled: false` and a plain
reason, never an error.

**`POST /v1/browsers`** makes an empty profile and never starts it. `settings.write` may name an `owner` (an email; default
themselves); a person who holds `browsers.add` without `settings.write` makes one for themselves whatever `owner` says (it is theirs, and managing it is `browser.use`). A name that exists anywhere in the
profile registry is a 409 `taken`, one that is not lowercase letters, digits and dashes (2 to 32, starting with a letter) a 422
`bad_name`. On the container harness a profile is a volume of its own, made here and listed beside the tenant file's voices (`docs/servers/browser-container.md`, "Profiles made from Settings"); a name with a double dash is a `bad_name` there, and a voice's name is `taken`. A harness that has no browser at all answers 409 `not_enabled`.

**`DELETE /v1/browsers/:name`** removes a profile that was made here and everything of it. It needs the same right as managing the profile (`settings.write`, or `browser.use` on one's own); a profile that is not the caller's, or does not exist, is the same 404 as for an import. It is refused with a 409, and nothing touched, when:
`mounted` (a connector's `--browserUrl` names the profile: its voice would be left pointing at nothing, so the connector is removed or changed first; the answer names the connector in `problems`), `operators` (a profile only the tenant file's mounts name was never made here: it is the operator's), or `profile_busy` (a person is signed in to it right now). Each profile in `GET /v1/browsers` carries `removable` (made here and mounted by nothing), which is what the Remove button reads. The record in `browser-profiles.json` goes with the profile, and the audit trail has `browser.remove` with the profile's name and the number of sites it held, never what it held. The profile is the browser and its egress sidecar, its network and both its volumes (`docs/servers/browser-container.md`, "Profiles made from Settings"). The browser area's confirmation names the sites the profile is signed in to (`accounts` of the list) so a person sees what they are about to lose; the profile wizard calls the same route when it is cancelled after creating one.

**Cookie import.** `text` is the file as a person got it, in either format a browser extension writes (`packages/settings/cookies.mjs`):
Netscape/curl `cookies.txt` (with `#HttpOnly_` rows) or JSON (an array as EditThisCookie, Cookie-Editor and "Get cookies.txt LOCALLY"
write it, or `{ cookies }` as a Playwright storage state). Cookies that have already expired are dropped and counted; a row that is
not a cookie is skipped and counted, with at most five plain-language problems that never carry a name or a value. The file is
refused whole (422 `bad_cookie_file`, one sentence, nothing echoed) when it is empty, over 2 MB, binary, neither format, over 5000
cookies, has nothing usable in it, or any cookie has an empty name, a control character or line break in its name, value or domain, a
domain that is not a host name or an IP address, or a path that does not start with `/`. `preview` does all of that and touches nothing.

`importCookies` is refused (409 `profile_busy`) while a person is in the profile. A profile that is down is started for the import
and then stopped and started again so Chrome's own ~30 second write timer cannot lose it (what `chrome-profiles import-cookies` does); one
that was already up is not restarted. On the container harness the profile is started for the import and stopped after it, which writes the store the same way
(the container's stop closes Chrome through CDP) and leaves nothing running that the broker would never stop; the cookies reach the browser over its bearer-gated
`POST /cdp` door, not a published debugging port. The cookies go in over the DevTools Protocol (`Storage.setCookies`, the rules in
`packages/harness/cookie-inject.mjs`: an unspecified or non-secure `SameSite=None` is sent with no `sameSite`, a `__Host-` cookie goes with a
`url`, a refused batch is retried cookie by cookie) and the browser's store is read back, so `landed` is what the browser holds, not
what was sent; `rejectedDomains` names the domains of the ones it dropped.

What the import claims, and what it does not:

- **Claimed:** the cookies are in the browser's store, `landed` of `total` of them, per domain.
- **Not claimed:** that any site considers the profile signed in. The service cannot prove that. A site may have expired the session,
  bound it to the device or the address it was made on, or ask again; Google and other device-bound sessions often challenge a
  transplanted session, so an import is a shortcut that often works and a person's own sign-in (`signing-in`, a handoff) is what
  always does. The profile's `accounts` list is what the browser's store held right after the import (below), not a check that a site accepts it.

**What a profile is signed in to (LOR-775).** The service works it out from what the profile's browser shows of itself and keeps it in the profile's record
(`accounts`), so the Browsers area shows it with each site's logo and it is no longer whatever somebody typed. The harness's `readSession` (both harnesses;
`packages/harness/session-read.mjs`) asks the running browser for `Storage.getCookies` and `Target.getTargets` (on the container harness through the front's
`POST /cdp`) and hands back each cookie as `{ domain, name, path, secure, httpOnly, expires }` (an
explicit copy of those fields: the value is never read out of the browser's answer) and each open web tab as its address and title. Nothing runs in a page, no
request is made to a site, and nothing is read of a page but the tab list.

`packages/settings/known-services.mjs` is the table of services the product knows by name: Google, GitHub, GitLab, Slack, Linear, Notion, Microsoft, Atlassian,
Stripe, Meta, LinkedIn, Cloudflare, X and ChatGPT, each with the hosts it lives on, the cookie **names** that mean signed in (a service whose session cookie name was not
confirmed counts any live HttpOnly cookie on its hosts whose name looks like a session) and, where an open tab shows the account, how to read it: an email in a Google tab's title,
the workspace slug in a Linear or Notion address, the workspace in a Slack title, the site in an Atlassian host. An account is a short string cut from a tab's
address or title, 80 characters at most; the tab itself is never kept. `packages/settings/browser-signins.mjs` turns the cookies and tabs into the sign-ins:

- a known service is signed in when one **live** cookie of its session names is on one of its hosts; a cookie whose expiry has passed counts for nothing, a session
  cookie (no expiry) does; a service's tracking and preference cookies are no sign-in;
- a site that is not in the table, with a live HttpOnly cookie whose name looks like a session (`session`, `sessionid`, `sid`, `auth`, `login`, `jwt`; never a CSRF, consent or analytics one),
  is listed by its site name (the last two labels of the cookie's host, three under `co.uk`) as "signed in, account unknown". That is a heuristic and the one place the
  product guesses; a site that only set an anonymous session cookie is listed too;
- an account seen before is kept while the service stays signed in with no tab open, and goes with it; `since` is when the sign-in was first seen and `expiresAt` when its
  longest-lived session cookie ends (null when every one is a session cookie).

It is refreshed three ways: every `SETTINGS_BROWSER_ACCOUNTS_SECONDS` (default 60, at least 5) for every profile that is running; when a person presses "Check now" in the
Browsers area (`POST /v1/browsers/:name/accounts`); and from an import, whose result carries the whole store as the browser held it afterwards (names, domains and expiry, never a value), so a
profile the import stopped shows what it holds at once. A profile that is not running is never started to look: it keeps what it was last seen with, and
`accountsCheckedAt` says when that was. A sign-in a person makes in the screen, or a session that ends, shows within a minute while the profile runs; a sign-out in
the last minute before the idle sweep stops a profile shows when it runs again. A change (a sign-in appearing or going) is one `browser.accounts` audit entry with the counts, no
service names. The record keeps the service, the account, the site and two times: no cookie name, no cookie value, no tab address or title.

**The wizard (LOR-774).** Adding a browser in the head is an in-area page (`?area=browsers&add=profile&step=<sites|sign-in|check|done>`, the state in the address: the name,
the purpose, the sites, the profile once made, `fresh=1` when the wizard made it, and the sites finished), not a dialog. It uses only the routes above. Step one asks for a name and the
sites and creates nothing; leaving it makes the profile (`POST /v1/browsers`). Step two signs each site in on the browser's own screen, the one the browser panel draws (`ScreenView`):
the head's `POST /api/tenant/browser/handoff` takes an optional `page`, an `http(s)` address, which `head_request_handoff` passes to the handoff so the window opens on the site's
sign-in page (on the container harness the screen door's `open` carries it as `url`); or with a cookie file, the import dialog. Step three reads the browser (`POST /v1/browsers/:name/accounts`)
and reports each site from `accounts[]`: **verified** (a detected sign-in whose account was read), **looks signed in** (a detected session whose account was not read), **confirmed** (a note the person
made) or **not signed in**. It never says "signed in" from cookies alone: a site that is only "looks signed in" is confirmed by the person with `POST /v1/browsers/:name/accounts/confirm`, which keeps
`{ host, account? }` in the record (`confirmed`, at most 40; the account is a line of at most 80 characters) and shows in `accounts[]` as `source: "confirmed"`, listed after the detected ones and
not repeated for a site whose account was detected. The person is never blocked from finishing. Cancelling after the profile was made by the wizard offers `DELETE /v1/browsers/:name`; a browser
the wizard was only opened on (from a row's Sign in) is never offered for removal. The audit trail has `browser.confirm`, with whether an account was named and never the account.

**Who has a browser profile and which voices use it (LOR-932).** `PATCH /v1/browsers/:name` takes `{ owner?, voices?, purpose?, label? }` and, for a caller who may manage the profile (`settings.write`, or `browser.use` on one's own), does what each field says:

- `purpose` is one line (control characters become spaces, at most 300 characters; `""` takes it back), kept in the profile's record and shown as `purpose` in the lists. It is the person's own line: the registry's notes never take its place.
- `owner` is a person of the installation (its owner, a member of one of its roles, or the owner of one of its servers; else 422 `unknown_person`). Only `settings.write` gives a profile away: anyone else is a 403 `forbidden` with `browser.update` audited as denied; naming the current owner is no change. A profile of the tenant file changes its mount's `owner`; a profile made here changes its record's, and its generated mount's too when it has one.
- `voices` is the whole list of voices that use the profile. `settings.write` chooses among all the installation's voices; a person who owns the profile chooses among the voices they may use (another is a 403) and a voice they may not use keeps what it has. The change is made to the tenant file through the Settings service's own path (`change`: the schema, the render in a scratch copy, the commit with the caller as author, the apply job, the history with an undo), as one commit: the mount's `owner` (when it moved) and the `servers` list of each voice that gained or lost the mount, with that voice's `eager`, `deny` and `keep` entries for it taken out when it loses it. A change that would leave the file unchanged makes no commit.
- A profile **made here** has a mount while a voice uses it. The first voice given makes the mount `browser-<profile>`: the shape of the tenant's first browser mount (its command, `--browserUrl` replaced by the profile's address, its `--handoff-tools` and timeout kept; the container harness's documented shape when there is none; else 422/409 `no_template` and the operator adds the first mount), `owner` and `identity` the profile's. Where the mount needs a bearer (its `BROWSER_TOKEN`), the harness derives it (`token`, as `assistant browser token` does) and it is written as the credential `CONN_BROWSER_<PROFILE>_TOKEN` (file `conn-browser-<profile>.token`) in the same change; a harness that cannot derive it is a 409 `token_unavailable` and nothing changes. The last voice letting go removes the mount and its credential. A profile of the tenant file keeps its mount whatever happens (a browser mount no voice uses does not load): its last voice cannot be taken away from here (422 `no_voice`).
- Two audit entries: `browser.update` (`fields`, the owner `from`/`to` and the voices `added`/`removed`, the commit and the job, the lengths of a purpose and a name, never the text) and, when the tenant file changed, the commit's own `browser.mount` entry with the changed fields. A refusal of the tenant change is audited as `browser.update` refused, with its code, and the record is left as it was.
- Refusals: the usual 404 for a profile that is not theirs, 403 without `settings.write` or `browser.use`, 422 `invalid` for a body that is not shaped right (nothing to change, a `voices` that is not a list of ids, a voice that is not the installation's, an owner that is not an email), 409 `conflict` when the file changed while the change was worked out.

**A display name (LOR-844).** A person who may manage a profile gives it a name with `PATCH /v1/browsers/:name` `{ label }` (the Rename action; at most 60 characters, control characters removed, an empty string takes it back). It is kept in the profile's record (`label`), changes nothing but what people read (the id used by containers, volumes, ports, voices and connectors stays, and nothing restarts) and does not make a mounted profile look made here. Each profile in the lists carries `label` (the stored name or `null`) and `mountLabel` (`{ it, en }`, the browser panel's name for it: its connector's title without "Chrome" and the words that only joined it, so "Chrome di Alice" and "Alice's Chrome" both read "Alice", else the connector's name; `docs/servers/browser.md`, "The browser panel"); what a person sees is the stored name, else `mountLabel` in their language, else the id, with the id shown under a name that differs from it. The browser panel reads the same record (`allProfiles` in `packages/browser-guard/profile-access.mjs`, on every refresh), so a rename shows there without a restart. The audit trail has `browser.rename` with the length of the name, never the name.

The cookie text passes through the service once, on its way to the browser container: it is not written to the record, the audit trail, the
request log or any answer. The audit trail has `browser.create` and `browser.import` entries (target the profile name; an import's detail is the
counts and the number of domains) with `ok`, `refused` (taken, bad name, busy, bad file, not enabled) or `denied` (no capability, or not
the caller's profile). A caller who may manage nothing at all gets a 403 and an audit entry; one who may manage some but not this one gets a 404.

## Testing a connector's address

`POST /v1/connectors/test` (needs the capability of the door it is asked through: see "The connector wizards") answers whether an address answers like an MCP server before it is saved.
It applies the address policy a change applies (`checkConnectorUrl`, the page reader's `url-guard.mjs`: plain HTTPS to a public address)
and pins the connection to the address it resolved, the way the page reader does, so a name that changes its answer between the
check and the connect reaches nothing. It makes one MCP streamable-HTTP `initialize` (`Accept: application/json, text/event-stream`, an
`Authorization: Bearer` when a `key` is given), and when that works the `initialized` notice every server expects and one `tools/list` to
count the tools (the initialize reply is read for at most 64 KB, the `tools/list` one for at most 2 MiB, because a connector with a couple of dozen
tools describes them in more than 64 KB; the count is left out only when the list is longer than that). Eight seconds in all, no redirect followed, the response body
never repeated. The answer is `{ ok, status?, tools?, reason? }` where `reason` is a plain sentence of ours ("The address answers, but it
asked for a sign-in key", "Nothing answered at that address", or the policy's own refusal for a blocked address). The key is used for these
requests only: it is not stored, logged, audited or returned; the audit entry (`connector.test`) names the host.

A connector that is **already saved** is tested by its name: `{ server: "<name>" }` (any `url` or `key` in the same body is ignored). It needs `settings.write` or the capability of the kind of that connector. The
service tests the saved address with the saved key, which it reads itself (from the vault or from the file the credential names, a
`{ path }` into another folder of the clients directory included) and sends as the connector says it takes it (`auth.header`,
`auth.scheme`: `Authorization: Bearer` unless the connector names others; a header the test sets itself is refused as `bad_header`). The
caller cannot aim it anywhere: the address is the configuration's, so the key goes only where the head already sends it. A connector with
no key saved answers `{ ok: false, code: "no_key" }` without a request. Refused: an unknown name (404), a connector the installation runs
(403), one each person signs in to with their own account (`auth.kind` `oauth` or `oauth-user`: 422, there is nothing to test on their
behalf; the head's check route tests those, as the person). The audit entry is the same, and the outcome is kept as the connector's last check.

A catalog entry is tested by its id: `{ catalog: "<id>", key? }`. The address, the header and the scheme are the entry's (a `url` in the body is ignored), and the key is
sent only when the entry takes one.

## The connector wizards (LOR-772, LOR-773, LOR-785)

Two pages of the area add a connector: one from the **catalog** of the products this one supports, one **by address** for any other. The service
side of both is the routes below; the pages are in `apps/librechat/client/src/components/TenantSettings` and keep their state in the address bar.

**What a door lets a person do.** Each route asks for the capability of the kind of connector it concerns, from the signed identity and `can`
(`settings.write` holds all three):

| Route | Needs |
| --- | --- |
| `GET /v1/connectors/catalog`, `GET /v1/connectors/catalog/:id/logo`, `POST /v1/connectors/test` with `{ catalog }` | `connectors.add_supported` |
| `POST /v1/connectors/discover`, `POST /v1/connectors/proposal`, `POST /v1/connectors/test` with `{ url }`, `POST /v1/connectors/<name>/classify` | `connectors.add_custom` |
| `POST /v1/connectors/test` with `{ server }`, `POST /v1/connectors/<name>/check` | `settings.write`, or the capability of the kind of that connector (`connectors.add_supported` when `catalog.match` recognises the server, else `connectors.add_custom`) |

A person who holds none gets a 403 naming the capability, and an audit entry. A request that names a catalog entry never carries an address the
service uses: the entry's own address, header and scheme are used, and a `url`, `header` or `scheme` in the body is ignored.
`POST /v1/connectors/test` with `{ server }` still refuses a connector each person signs in to (422); the check of such a connector is the head's
(`POST /api/tenant/connectors/:server/check`, over its own MCP connection as the person), which records its result here.

**The catalog** (`packages/settings/connector-catalog/`). `entries.mjs` lists the products (id, name, a one-line summary and what signing in lets the
assistant do, in English and Italian; the address; how it signs in: `oauth` (the person only signs in), `key` (a key the vendor documents), `app`
(an app the person registers with the vendor first), `hosted` (no vendor server, no address: a container of the installation, Google Workspace, see "A Google account from the catalog" below) or `database` (no address either: a process of the head's image, the PostgreSQL entry of LOR-834, whose form, launcher and credential are in `docs/servers/database.md`; `catalog.match` recognises it by `connector-catalog/database.mjs`, and a change that adds one needs `credentials.write` as well, like a key); which tools only read; which voices mount it by default; the one read call of the check step;
the vendor pages each fact was read from); `marks.mjs` lists the official marks (`logos/<id>.svg`, one per service, with the sources of its artwork) and recognises which service a connector is (see "Logos"). `catalog.match(server)` answers the entry's id only when
the server is exactly what the entry produces (`serverFor(entry, { name, refs })`): same address, same sign-in shape (the names of the credentials are free
but are `CONN_*`), `gateUnclassified: true`, the same `readTools`, no `writeTools`, no approval lists and no field the wizard does not write. It
reads the raw file and the parsed tenant alike. `GET /v1/connectors/catalog` answers `{ entries }` (the entry without its `sources`, plus `host` and
`added`: the names of the tenant's connectors that are exactly that entry, which is what "Added" means); `check` is `{ tool, arguments, noun }`.

**Discovery** (`connector-discover.mjs`, `POST /v1/connectors/discover { url, key?, header?, scheme? }`). One `initialize` at the address, then:
a 401 or 403 looks for the sign-in the way the MCP authorization specification says: the `resource_metadata` address of the Bearer challenge in
`WWW-Authenticate` (parsed properly: several challenges, quoted strings, a case-insensitive scheme), else `/.well-known/oauth-protected-resource`
at the server's origin (with its path, then without), then the first `authorization_servers` entry's metadata (`/.well-known/oauth-authorization-server`
with the issuer's path inserted as RFC 8414 says, then OpenID's `openid-configuration`). A `registration_endpoint` is `oauth_dcr` (the head
registers itself; the person only signs in); an authorization and token endpoint without one is `oauth_app` (the answer carries both addresses and
`scopes`); no OAuth information at all is `key`; an answer to `initialize` is `none` (or `key` when the key typed was accepted), and the tools are listed
over the session as the connector test does, at most 300, a page after another. Every address it touches, the server's own and each one the server
names, is judged by the public-address guard first and fetched pinned, never redirected, with a 64 KB body cap (the tool list 2 MiB) and one budget of
eight seconds; a metadata address that is private or not https is never fetched and shows as a `blocked` line, so a hostile server cannot make the
service fetch an address inside the network. The key goes to the server's address and to no address the server names. The answer is
`{ ok, host, checks, auth, server, tools, proposal, logo }`: `checks` the ordered checklist (`public`, `mcp`, `auth`, `tools`; `ok` true, false or
null for not applicable; `code` one of the test's codes; `detail` a sentence of ours), `auth` `{ kind: "none" | "key" | "oauth_dcr" | "oauth_app" |
"unknown", authorizationUrl?, tokenUrl?, scopes? }`, `server` `{ name?, title?, version? }`, `tools` `null` when they cannot be listed before a
sign-in, else `[{ name, title?, description? (240), readOnly }]`, `proposal` what `classifyTools` makes of them. Everything a server said is cleaned
(control characters out, strings cut), a probe that fails is a failed line and never an error, and the key is not returned, logged or audited. Discovery is not audited; the saved-connector test, the check and the classification are (`connector.test`, `connector.check`, `connector.classify`: the host or the name, never a key).

**Classification** (`classifyTools`, also `POST /v1/connectors/proposal { tools: [{ name, readOnly }] }`, pure, no network). A tool the server says only
reads (`readOnlyHint: true`) runs freely; one it says does not (`false`) asks; for one that says nothing the name decides: a read verb (get, list, search, read,
find, fetch, describe, show, query, lookup, count, view, browse, check) and **no write verb anywhere in it** runs freely, so `get_or_create_user` asks; a name with
neither asks. The write verbs are the contract's (create, update, delete, remove, send, post, write, set, add, edit, run, execute, publish, move, merge, close, cancel,
approve, reject, invite, upload, import, transfer, charge, pay, refund) and a few more that are plainly writes (`WRITE_VERBS`); names are split on case changes and any
character that is not a letter or a digit. The proposal is only a proposal: the person confirms, and the change writes `gateUnclassified: true` and `readTools` with exactly
the names left on "Runs freely" (globs are accepted); every other tool, one that does not exist yet included, asks.

**Classifying after a sign-in** (`POST /v1/connectors/<name>/classify { readTools, expectedRevision }`). A custom connector that signs in with the person's own account and registers
itself (dynamic registration) cannot be listed before the sign-in, so the wizard adds it with `gateUnclassified: true` and no `readTools`, and the person classifies its tools
once the head is signed in. When a change adds exactly such a server the service keeps a record (`connector-pending.json` in the scratch folder: the name and the email of who added it),
forgotten as soon as the server is no longer in the configuration. `classify` needs `connectors.add_custom`, a server that is custom, uses `oauth` with no credential, has `gateUnclassified: true` and no
`readTools`, that record, and the caller to be the person it names or to hold `settings.write`; else 403 or 409. `readTools` is 0 to 300 names of at most 120 characters with no control
character. The change it makes is `servers[i].readTools` and nothing else (the paths of the verdict are asserted), authored by the caller, under the revision they saw (a stale one is a
409), rendered in a scratch copy first and applied by a job like any change: the answer is a change's (`{ revision, job, ... }`). It skips only the capability a `servers` edit would need; nothing
else is skipped. An empty list keeps every tool asking and closes the record.

**The last check** (`connector-checks.json`, the same scratch folder). `GET /v1/state` has `connectorChecks: { [server]: { at, ok, tools?, asks?, code?, reason?, call?: { ok, count? } } }` for the
connectors that exist (a removed one is dropped on read; at most 200 are kept, atomically written). Every outcome of `POST /v1/connectors/test { server }` is recorded, `no_key` included. The head's own check
route records the rest with `POST /v1/connectors/<name>/check`: the body is validated strictly (booleans, whole numbers, short strings; a wrong kind is a 422, an unknown key is dropped).
That route is not in the head's browser proxy list (`routes/tenantSettings.js`): only the head's own code, with the signed identity of the person, posts it.

## A Google account from the catalog (LOR-800)

Google Workspace is the one catalog entry that is not a vendor's server (`connector-catalog/entries.mjs`, `auth: { kind: "hosted" }`, no `url`): adding it adds a server of the tenant file that says `hosted: { kind: google-workspace }`, one
account of the installation's own `gws-accounts` container (`docs/servers/gws.md`, "Several accounts"). It is listed on a compose install only (`GET /v1/connectors/catalog` leaves it out on any other profile) and each run of the wizard adds
one account; the card reads "Added" once there is one and can be picked again. `catalog.match` recognises the account only when it is exactly `serverFor(entry, { name, port, email, label })`: the loopback address `http://127.0.0.1:<port>/mcp`
with a port from 8771 to 8779 (`GWS_ACCOUNT_PORTS`, so a person who may add supported connectors cannot take another service's port), `auth: none`, `fileLinks: [/attachments/]`, `hosted: { kind, clientFile, email }` where the file is
`google-client-<server name>.secret` (never another credential file of the installation), `gateUnclassified: true` and exactly the entry's `readTools`, the tools of the Google server that only read; every tool that sends, creates,
shares or changes asks first. A change that adds it needs `connectors.add_supported` and, because the account carries a client file, `credentials.write` (`changes.mjs`, `connectorProblems`); the public-address policy of other connectors
does not apply to its loopback address, and one that is not exactly the entry's falls back to that policy and is refused. Such a server is a connector a person manages (`isInstallServer` is false for it), so its check is recorded like any other.

`packages/settings/google-accounts.mjs` is what a change cannot do:

| Route | What it does |
| --- | --- |
| `GET /v1/google-accounts` | the accounts and whether each answers (`/health` of its port), the next free port of the range, every server name taken, and whether there are browsers to sign in on; `{ enabled: false, reason }` off the compose profile |
| `PUT /v1/google-accounts/client` | `{ server, file }`: the Google OAuth client file of an account about to be added. It must be a Desktop app's (`installed` with an id and a secret; a `web` client is 422 `not_desktop`, other files `not_json` or `no_client`); only the two values the container reads are kept, sealed by the vault under `<tenant>/google-client-<server>.secret`, and the answer is `{ saved, clientFile }`. The text is in no answer, audit entry, log line or job. 409 `exists` for a name the configuration has or a file that was not made from here |
| `DELETE /v1/google-accounts/client/:server` | takes back a file made for an account that was never added (409 `in_use`, `not_ours`) |
| `POST /v1/google-accounts/sign-ins` | `{ server, profile? }` asks the account's own container for Google's authorization link (`start_google_auth` over its MCP endpoint, as the pinned address) and opens a flow: `{ flow }` |
| `GET /v1/google-accounts/sign-ins/:id` | `{ flow }`; the caller's own only (404 for anyone else's). With a `profile`, reading it looks at that browser's tabs |
| `POST /v1/google-accounts/sign-ins/:id/address` | `{ address }`: the address the person's own browser ended on |
| `DELETE /v1/google-accounts/sign-ins/:id` | cancels it |

Every route needs `connectors.add_supported` and `credentials.write`. `flow` is `{ id, server, email, status: waiting | linking | signed-in | failed | cancelled | expired, link, profile, code, as, expiresAt }`, with `code` one of `not_ready`,
`wrong_account`, `denied`, `bad_address` (soft: the flow goes on waiting), `failed`, `timeout`. A flow lasts ten minutes; one is open per account and another person's is refused (409 `flow_busy`).

**Why the screen.** Google sends the browser back to `http://localhost:<port>/oauth2callback`, an address of the browser's own machine. Signed in from a phone, or from the head's browser container, that address reaches nothing of the installation.
So the sign-in is done on a browser's screen inside the installation (`ScreenView` on one of the person's own browsers), where nothing listens on that port and the tab keeps the address it was sent to (measured in Chrome: a tab
that failed to load keeps its address, and `readSession`'s tab list has it). Reading the flow looks at the profile's tabs; a tab on `localhost` or `127.0.0.1` at the account's own port, `/oauth2callback`, carrying this flow's `state` is the redirect,
and the service hands it to the account's own port from inside the installation (`GET http://127.0.0.1:<port>/oauth2callback?...`, no other host or port is ever called). The page the account answers with names who signed in
(`Authentication Successful ... <address>`): another address than the one the account is pinned to is `wrong_account`, and Google's own refusal is `denied`. Where there is no browser harness, or the person cannot make a profile
(`browsers.add`), the wizard shows the link to open in their own browser and a box for the address it ended on, the same pattern as the Claude and ChatGPT sign-in (`/v1/accounts/sign-in/complete`); the address is judged the same way
(host, port, path, `state`) and one that is not this flow's is `bad_address` and is never handed over. The authorization code is in the address: it is single-use, read by this service, handed to the account and not kept, logged or audited.

**The tabs are closed when the flow ends (LOR-1134).** Google's link opens in a new tab of the sign-in browser, and the tab that reached the end keeps the `localhost` address with the one-time code. When a flow with a `profile` ends (signed in, failed, expired or cancelled; `end()` in
`packages/settings/google-accounts.mjs` is the one place), the service asks the harness's `browserProfiles.closePages({ name, state })` to close, in that browser, the tabs of that flow only: the redirect tab and the Google sign-in pages whose address carries the flow's `state`
(raw, percent-encoded, or nested and encoded again in a `continue=` parameter, `packages/harness/page-close.mjs`). Every other tab stays, other Google tabs included; if they would be all the browser has, a blank tab is opened first so the browser keeps a window. It is best effort: a browser that is not
running is not started, and a failure is logged without the address (it carries a code) and never changes the flow's outcome. A harness with no browsers answers `NotEnabled` and nothing is closed.

**What the account does with it.** `up` recreates the `gws-accounts` container when an account is added or a client file is replaced (the digest of both is a label of the container, `compose.yml`), the supervisor starts one process per account
with that account's client in its environment alone, and the sign-in stays in the account's own store (`data/gws-accounts/<server>/credentials`). Removing the account from the Connectors area removes the server and then, best effort, takes back its client file
(`DELETE /v1/google-accounts/client/<server>`, which the page calls once the change is accepted); its stored sign-in stays where it is until the operator removes it. A sign-in as another Google account than the pinned one is refused (`wrong_account`) and is not stored: the account's guard (`packages/gws/guard.py`) refuses the credential store's write for any address but the pinned one (LOR-801).

## Logos (LOR-785)

A connector and a site are drawn with their logo wherever they are listed (the Connectors and Browsers areas, a voice's connectors, the
browser panel); the page draws a letter mark when there is none. `packages/core/logos.mjs` is the one place the install goes out to fetch one,
for this service and for the live browser service (`docs/servers/browser.md`, "Logos in the panel").

- **Source order.** A connector: the official mark of the service it is (LOR-825, `connector-catalog/marks.mjs`), the first of: the catalog entry it exactly is
  (`catalog.match(server)`; a custom connector that merely carries an entry's name does not get it); the known service at the host of its https address (a
  whole domain or a subdomain of it, `mcp.slack.com`, `acme.mcp.eu.chargebee.com`; never a host that only contains a name); a browser mount (`isBrowserMount`) wears Chrome's mark (LOR-935); a local process bridging to an https address is judged by that address, one started from a service's package (`wix-mcp-remote`, `@sveltejs/mcp`) by the package; its hosted kind (`google-workspace`,
  `openwa`, `telegram`: an installation's own container wears its kind's mark though its address is a loopback). Vera's own tools (memory, dispatch, pages, skills, artifacts, watch, escalation, websearch) have no mark: the page draws an icon of its own icon set for them (`components/Logo/ownTools.ts`), chosen by the server's `memory` field or its required name. A connector called Jira at Atlassian's address
  wears Jira's mark, another at that address Atlassian's. None of this makes a request. Only when no service is recognised: the icon its server declares in `serverInfo.icons` (one `initialize` with the saved key, to that connector's own
  address, `icons: true` of `createConnectorTest`: the answer stays inside the service, no route returns it), else its host's favicon, else the favicon of its registrable domain and then that domain's `www.` (`mcp.linear.app` has none of its own, `linear.app` does). A connector
  each person signs in to, or one with no key saved, is not asked for a handshake from here: its host's favicon is all there is. A site: the icon
  the profile's open page names (Chrome's tab list, live service only), else the `<link rel="icon">` its front page declares (a drawing first,
  then the largest raster), else `/favicon.ico`. No third-party favicon service is ever called.
- **What a fetch may do.** https only, to a public address judged after the name is resolved (`pinnedLookup`, the page reader's policy: the socket
  connects to the address that was judged, one private answer among public ones refuses the name); every redirect is judged again by hand; the
  request goes to the host the logo belongs to or to a host of the same site (itself, its `www.`, a subdomain, its registrable domain by the public suffix list that `tldts` ships: `linear.app` for `mcp.linear.app`, `foo.co.uk` for `a.foo.co.uk`, never `co.uk`), never another one, whether it came
  from a redirect, a page's `<link>` or a server's declared icon; a `data:` icon costs no request; no cookie, credential or referrer goes with it;
  `Accept-Encoding: identity`; at most 96 KB of body (over it is refused, never truncated), 5 s per request and 12 s per lookup; the declared
  type must be an image type and the first bytes must be an image (the type served is what the bytes are), a raster is at most 1024 pixels a side,
  and an SVG must pass `svgProblem` (no script, no foreign reference).
- **Who gets what.** `GET /v1/logos/connector/:name`: a holder of `settings.read`, or someone whose roles let them use the connector; the
  installation's own services (a loopback address, a stdio server, a browser mount) have no logo. `GET /v1/logos/site/:profile/:host`: only for
  someone who may manage the profile and only for a `host` its list shows (`accounts[].host`, from a fixed table of services that are one site: a
  bank, a workspace and anything unlisted are `null`, drawn as a letter mark), so it is never a way to have the installation fetch an address of
  the caller's choosing. Everything else is the same 404.
- **Shipped site logos (LOR-774).** The product ships simplified SVG marks for Google, GitHub, Linear, LinkedIn, X and Microsoft (`packages/core/shipped-logos/`, `shippedSiteLogo`). `GET /v1/logos/site/:profile/:host` answers them first, for any profile name and for whoever holds `settings.read`, before the profile is looked up and with no request leaving the installation, so the browser wizard's chips show them before the browser exists. Any other host follows the rules above.
- **Served inert.** The answer is bytes with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src
  'unsafe-inline'; sandbox` and an inline file name, `Cache-Control: private, max-age=300`. The head passes it on (`routes/tenantSettings.js`,
  `services/tenantLogo.js`: six image types, 128 KB, else 404) from its own origin; the page fetches it with the session, keeps it as a data URL
  and shows it through an `<img>`, an SVG included.
- **For the wizards** (LOR-772 to LOR-774): the page draws `<Logo logo={ref} name={title} />` (`client/src/components/Logo`), where `ref` is a `LogoRef`
  (`connector`, `profile-site`, `tab-site`, and `catalog`: an entry's own picture, `GET /v1/connectors/catalog/:id/logo`, the same inert headers as the
  other logos). A connector that is not saved yet (the wizard of a connector by address) has its logo in the answer of `POST /v1/connectors/discover`
  (`logo: { type, base64 } | null`): the service calls `logos.connector({ url, probe })` on the draft's address once the address answered the
  handshake, with the `serverInfo.icons` that very handshake declared, through the same resolver and the same limits as the saved ones, and gives
  up on it after six seconds (the page keeps its letter mark).
- **The cache** is in memory, by host (a site, a day; a miss, an hour) or by connector and address (an hour; a miss, five minutes), 300 entries,
  one lookup for any number of askers; a restart empties it.

## Testing a model provider (LOR-699)

`POST /v1/models/test` (needs `settings.write`) answers whether a provider answers with its key, before or after it is saved. Two ways to
ask: for a saved provider, `{ provider: "<id>", model? }` (the model is one the provider lists, else its first), where the service reads
the stored key itself and the caller cannot aim it anywhere (the address is the configuration's: a hosted kind's own host, or the saved
`baseURL`, judged again by the connector policy and pinned the way a connector test is); or a draft, `{ kind, baseURL?, model, key }`, with
the typed key, which is used for this call and not kept. Per kind, one tiny completion (Anthropic `POST /v1/messages` with `x-api-key`, OpenAI
`POST /v1/responses` as a bearer, Google `generateContent` with `x-goog-api-key`, an OpenAI-compatible `POST <baseURL>/chat/completions`) and,
when it worked or the model was not found, one request for the provider's list (`GET /v1/models`, Google `GET /v1beta/models`). Fifteen
seconds in all (a timeout is `code: "timeout"`), no redirect followed, an answer read for at most 256 KB and a list for at most 2 MiB (200
models kept). The answer is `{ ok, status?, latencyMs?, code?, reason?, models?, modelsListed }`, `code` one of `no_key`, `bad_key`, `no_model`,
`bad_url`, `blocked`, `certificate`, `unreachable`, `timeout`, `auth`, `not_found`, `rate_limited`, `refused`, `server`, `not_testable`
(Bedrock, Vertex and the ChatGPT plan have no key to try), `reason` a sentence of ours: nothing the provider said is repeated, and
the key is not stored, logged, audited or returned (the audit entry `model.test` names the provider id and the status). The outcome of a
saved provider is kept (`model-tests.json` in the service's state folder: when, whether it passed, the code, the latency, how many models it
listed) and comes back in `GET /v1/state` as `modelTests`, only for providers that still exist.

## The model catalog (LOR-723, LOR-726)

One list of every model each provider serves, kept next to the configuration and never inside it. **Enabling is configuration, reading is
observation.** A model is *enabled* when it is in its provider's `models` of the tenant file: that list is the whole set of models the
installation offers, a voice, the routing, a title model and a role's `models` can name only a model of it, and the head refuses any other
at execution (`docs/fork.md`). Enabling, giving a model to a role (`roles[].models`, `access.member.models`) and making it a voice's default
(`voices[].model`) are therefore ordinary changes through `POST /v1/changes`: audited, undoable, applied by the render plan. What the
service *reads* from the providers is the catalog, and it lives in `model-catalog.json` in the service's state folder (0600), not in the
tenant file: a daily timer would otherwise put a commit with no author in the history and a new revision under every administrator's open edit.

**What is read.** `anthropic`, `openai`, `google` and `openai-compatible`: the provider's own list endpoint (`GET /v1/models` with `x-api-key`,
a bearer, `GET /v1beta/models` with `x-goog-api-key`, `GET <baseURL>/models`), every page (at most ten, 500 models kept), with the key from the
vault and the address judged by the connector policy, no completion and nothing spent (`createModelLister`, `model-test.mjs`). `subscription`
providers: the subscription proxy's `GET /v1/models` with the proxy's **client key** (read only; the management key is not used). The proxy lists
every model under each person's prefix; the prefix is stripped, the union over people is kept, the service is told by the listed owner
(`anthropic` = a Claude plan, `openai` = a ChatGPT plan) and image models are left out (`listProxyModels`, `subscription-proxy.mjs`). A person's
prefix is never stored, returned or shown. `bedrock` and `vertex` have no list the service can reach (their access is the head's): their models stay hand-typed and the catalog says so. LibreChat's own `models.fetch` is never switched on for any endpoint
(`fetch: false` on every custom one, an explicit `ANTHROPIC_MODELS` list for the anthropic one): a fetch from the head would list through the
proxy's client key outside the person's prefix and outside the assignment.

**When.** At service start and then hourly when a provider was not read within a day (`scheduleModelRefresh`; a provider added in the middle of
the day is read within the hour), and on demand with `POST /v1/models/refresh { provider? }` (`settings.write`). A run that found something
new or gone, or failed, is one `models.refresh` audit entry (no actor for the schedule; counts, never a model's text).

**A plan before its provider.** `POST /v1/models/plan { service }` (`settings.write`) answers the models the proxy lists for a Claude or ChatGPT plan with no `subscription` provider yet, so a client can show how many were found before creating one (a provider needs at least one model). It reads the same list, with the same filter, as a plan provider's refresh, but records nothing in the catalog and writes no audit entry; a failed read is `ok: false` with its `code` and no models.

**What is recorded** (per provider: `checkedAt`, `ok`, `code`, `baselineAt`, and per model `label`, `firstSeenAt`, `lastSeenAt`, `goneAt`, `new`,
`hidden`). The first read that works is the baseline: everything it lists is *available*, and only what shows up in a later read is *new*.
A read that fails, or answers with no model at all (a proxy with every account signed out), changes nothing but its own outcome, so a provider
having a bad hour retires nothing. A model that was listed and no longer is gets `goneAt`; if it is enabled it is **retired**: not removed, because a
voice, the routing or a role may use it, and the tenant file is the administrator's. The flag names what uses it, comes back in
`GET /v1/state` as `modelCatalog.retired`, and clears by itself when the provider lists the model again (a signed-out account shrinks a plan's
list). A model nobody enabled that goes leaves no record. A hand-typed enabled model the provider never listed is `unlisted` (information only).

**What is offered.** Nothing outside the provider lists of the tenant file, so a *new* model is offered to nobody until an administrator
enables it (a staged edit of the provider's `models` from the Models table of the Models and accounts area) and gives it to a role. `POST /v1/models/catalog { action, provider,
models[] }` (`settings.write`) is what an administrator does with the others: `hide` (out of the way and out of *new*), `show`, `seen` (clears
*new* only). `GET /v1/state` carries `modelCatalog`: per provider `{ id, label, kind, listable, checkedAt, ok, code?, counts, models[] }` and
per model `{ id, label, enabled, upstream, new, hidden, retired, goneAt?, uses[], givenTo[] }`.

## A voice's picture (LOR-688)

A voice's picture is `voices[].avatar` (`glyph`, `logo` or `initial`, and a palette `hue`); a logo is a file under `brand/`. The Settings
area draws it from the configuration (the palette plus the logo through an `<img>`), so a staged change shows before it is saved, and
reads a stored logo through `GET /v1/image?path=brand/...`: `{ path, exists, type, base64 }` of a `brand/` image (png, jpg, webp,
svg), `settings.read`, any other path a 403. The head shows it as a data URL in an `<img>`; the markup of a logo is never put into the page.

An uploaded SVG is embedded into the voices' pictures and rasterised on the box, so it must be a plain drawing
(`packages/core/brand/svg-safety.mjs`, the one judge for the upload and for `render-avatars.mjs`). It is refused, with the reason in words,
when it has a `<script>`, an `on*=` attribute, `<foreignObject>`, `<iframe>`, `<object>` or `<embed>`, an `href`, `xlink:href` or `src`
that is not a same-document `#fragment` (no `http:`, `data:`, `file:` or relative path), a CSS `url()` that is not `url(#fragment)`, a
DOCTYPE or entity declaration, an `xml-stylesheet`, an animation of `href`, or a `<style>` with `@import`. Character references are decoded
before a value is read, and a commented-out tag is not counted. The rasteriser (librsvg through sharp) fetches nothing on its own
for an external reference, measured with a local server in `brand-svg-safety.test.mjs`; the renderer refuses such a file anyway, so one
put in `brand/` by hand does not get as far as being embedded.

Setting one is a change like any other: the chosen image goes in `files` (base64, under `brand/avatars/<voice>.<ext>`) and the voice's
`avatar` is set to `{ kind: logo, logo: <that path>, hue }`, in one commit, so one undo takes both. Its restart class is **`sync`**
(`voices` carries it): `assistant apply --class sync` draws every voice's picture into `<tenant>/build/avatars`, uploads it to the voice's
agent and restarts the head, which takes about half a minute. A change to the palette is `rebuild`, so it is applied as a render
(`assistant up`), which draws and uploads the pictures as well. The sync keeps the picture an agent already has (each upload stores a new
timestamped file), so the apply compares the drawn PNGs with those the previous apply left and passes `--avatars` only when one
changed (`packages/cli/lib/avatars.mjs`); before LOR-688 a picture changed from the head never reached an agent that already had one.

## The operator's side: `assistant config`

`tenant.yaml` is import and export as well as the store: `assistant config export|import|history|undo --tenant <id>`
(`docs/cli.md`) run the same code with no service needed. An import is validated by the schema, applied like any change and
credited to `--as`; a shell is the operator, so an import is bound by the schema but not by what the head may write.

## Enabling it on a tenant

1. `features.settings: true` and `credentials: { SETTINGS_API_KEY: settings-api-key.secret }` (the file is created by `render`).
2. Someone must hold the capabilities: on an installation with one user, `access: { owner: <their email> }` (the owner holds
   all); with several, the `admin` role or a role with `grants`.
3. `assistant render all --tenant <id>`, copy `<state>/systemd/assistant-settings.service` to `~/.config/systemd/user/`,
   `systemctl --user daemon-reload && systemctl --user enable --now assistant-settings.service`, then `assistant up` so the head
   gets `TENANT_SETTINGS_URL` and its key.
4. `git` must be on the service's `PATH`, and the tenant directory writable by it.

`assistant doctor` reports the unit like any other the features enable.

## The coding agent (LOR-1125)

What the coding agent does in an assignment is `dispatch.agent` of the tenant file, and Settings, **Coding agent** (an administrator's area, offered where `features.dispatch` is on) shows and saves it: the model of each of omp's roles
(`default`, `smol`, `slow`, `plan`, `commit`, `task`, `vision`), picked from the installation's own providers and never typed, how hard it thinks, its memory, the installation's standing instructions and the skills it may not use. It is an ordinary change
(`POST /v1/changes`, `settings.write`, the review, the history, the undo, the audit trail), `live` (`restart: live`: nothing to restart; the dispatch service reads the file as each run starts, so the next assignment is configured from what was just saved and one already running keeps what it started with).
The area offers only the models of the providers a worker can reach (an Anthropic, OpenAI or Google key, a Claude or a ChatGPT plan: `ompProviderOf`); the service refuses the rest, whoever asks: a model the providers do not list, a provider omp has no way into (Bedrock, Vertex,
an OpenAI-compatible endpoint), a role omp has no setting for, a thinking level omp does not know. A change that takes a model away from a provider's list while a role of the agent uses it is refused with the role named, as for a voice (`modelProblems`). How the file becomes a run's `config.yml`, what is left out for a person without the plan, and the proof against the real omp are in
`docs/servers/dispatch.md`, "What omp does is set in Vera". The approval settings of a person (`tools.approvalMode`, the permission rules) are not part of it.

## Repositories (LOR-794)

Repositories are each person's own, like connectors (LOR-940), and an administrator can still share one with everyone or with roles. A person adds the repositories they work on from Connections, and an administrator adds shared ones from the Repositories area; either adds by the repository's address, and removes one in one action.
Nothing in this service clones: adding or removing is a change to `dispatch.repos` in the tenant file, made by `POST /v1/repos` through the same
path as every other change (the schema and the policy rules, the capabilities, the history with an undo, the audit trail and the apply plan), and the
dispatch service, which owns the installation's repository folder, reads the list and does the difference (`docs/servers/dispatch.md`, "Repositories
added from Settings"). So it is the same on a box with systemd and on a compose install, on either harness, and a person's own CLI login is never used.

- **The address.** `https://<host>/<owner>/<repository>`, `.git` optional, and nothing else: `<host>` is `github.com` or the one host the operator set
  in `dispatch.repoHost` (a GitHub Enterprise server). Another scheme, a user name or password in the address, a port, a query, a fragment, a page inside
  the repository or another host is a 422 with the reason. The one parser, `packages/core/repo-url.mjs`, is also the tenant schema's rule, so a hand
  edit of the file is held to it.
- **No key of its own (LOR-813).** A repository has no credential of its own any more: the installation's GitHub App is what reads it and what a run pushes with. A tenant file that
  still names `dispatch.repos[].credential` does not load, and says so (docs/tenants.md). Adding or removing a repository restarts nothing (`live`).
- **What the area says of each.** `installed` (the app is installed on it, or `null` when GitHub could not be asked) and `use`, what the person asking could do on it right now:
  `{ allowed, code, message }` with `code` `ok`, `no_app`, `not_connected`, `expired`, `not_installed`, `no_push` or `unreachable`, and `message` the words that say what to do, in English, for the agents and the logs: the area does not draw it, it words each refusal from the `code`, the
  repository and the app's install address in the person's language (`com_tenant_settings_repos_use_*`). One read of GitHub per repository, four at a time; where the app is installed is reused five minutes and
  what a person may do a minute, until `POST /v1/github/recheck` forgets both (the area calls it on coming back from GitHub's install page and on "Check again"); when GitHub cannot be asked it says so and never refuses.
- **Personal repositories (LOR-940).** `dispatch.repos[].owners` (emails; never together with `roles`, the schema refuses the file) makes an entry personal: only its owners are offered it (`canUseRepo`: `list_repos`, `dispatch_repo_task`, the reservation), an administrator included, and a folder the dispatch service is removing (its `repo-sync.json` record says `removing`) is offered to nobody. `POST /v1/repos` without `roles` (`repositories.add`) adds the caller's own in ONE change: a new name is appended with `owners: [caller]`; an entry someone else made personal gets the caller appended to its `owners` (never told who else owns it); a shared entry is refused (409 `shared`, "An administrator shares this repository with some roles; ask them for access", or `already` when the caller is offered it). The change is a person's own (`personalVerdict`, `repoVerdict` in `packages/settings/personal.mjs`): it may add an entry owned by the caller, add the caller to the owners of an entry that has none of `roles`, or take the caller out of them (the entry goes with its last owner), and nothing else; `foreignProblems` refuses every other touch of a personal entry from Settings, an administrator's included, and the administrator reads one by its name and owners only (`withoutPersonal`, `GET /v1/repos`).
- **Who is offered it.** `roles` on `POST /v1/repos` (and `PUT /v1/repos/:name` later) names the roles whose members `list_repos` shows it to; none, or every role, is everyone; an
  administrator always sees all. The roles to choose from come with the list: the built-in `member` and each declared role that is not the administrators'. Roles keep working on top of
  the GitHub check: a person must be offered a repository AND be able to push to it.
- **Its setup command.** `setup: { command, source }`, read from the clone by the dispatch service from the source a run uses (`dispatch.setupCommands`, else the lockfile), `null`
  until it is cloned.
- **How each stands.** `GET /v1/repos` asks the dispatch service (`GET /repos` on its loopback port, the bearer and the person's signed identity,
  `settings.read`, or `repositories.add` with only the repositories offered to the person): `pending`, `cloning`, `ready`, `failed` with an `error.code` (`auth`, `not_found`, `network`, `app`, `conflict`), or `removing` while an
  assignment is still working in it. When the dispatch service cannot be asked, `statusKnown` is false and each repository is `unknown`: the area says it
  does not know, never that something failed.

## The GitHub App (LOR-813)

One GitHub App per installation, public so that an organisation can install it, made from the Repositories area, and each person's own GitHub account connected to it. What a run is given, who
opens the pull request and why, and how a run longer than the token's hour keeps working are in `docs/servers/dispatch.md`, "The GitHub App"; this is the service's half
(`packages/settings/github.mjs`, the pure parts in `packages/core/github-app.mjs`).

- **Making the app.** `POST /v1/github/app/start` (`settings.write` and `credentials.write`) answers the manifest (name, `public: true`, `default_permissions` contents write, pull
  requests write, metadata read, no webhook, and three addresses on the installation's own domain: `redirect_url` `https://<domain>/api/tenant/github/app/callback`, `callback_urls` the user
  callback, `setup_url` `/api/tenant/github/installed`), the address to post it to (`https://<host>/settings/apps/new`, or `/organizations/<org>/settings/apps/new` when the administrator
  names an organisation; the host is `github.com` or the operator's `dispatch.repoHost`), a random `state` and a random `binding`. The head keeps the binding in an HttpOnly cookie of the
  administrator's browser; GitHub sends the browser back with a one-time `code`; the head hands `{ code, state, binding }` to `POST /v1/github/callbacks/app`, which converts the code
  (`POST /app-manifests/{code}/conversions`) into the app and seals what came back. One app per installation (a second start is a 409 `app_exists`); `DELETE /v1/github/app` forgets it
  and every person's tokens (the app itself stays on GitHub, where its owner deletes it).
- **The two callbacks take no signed identity.** When GitHub sends a browser back to the head there is no signed-in person to sign one for. The bearer says the caller is the head; the
  person is the one the **state** names, recorded when they started, and judged again against the tenant file when the code arrives (a person who lost the right in the meantime
  completes nothing). A state is random (24 bytes), single use (spent by the first callback that names it, whatever it does next), lives ten minutes, and carries a second random value, the
  binding, which only the browser that started the flow holds (the cookie): a link opened in another browser, another person's state with one's own binding, a replay and an expired start are
  all the same 400 `bad_state`. At most five starts are open per person.
- **What is sealed, and where.** `<state>/settings/github/app.json` holds the app's public facts (host, id, slug, name, client id, owner) and one blob sealed by the vault (client secret and
  private key); `users/<hash of the person's id>.json` holds a person's login and one sealed blob (access token, refresh token and their expiry). They are the service's own files, not
  `credentials:` entries and not in the tenant file or its history, so connecting a person or renewing a token is no change of the configuration and restarts nothing; the backup
  carries them with the rest of `<state>/settings`. No secret, token, state or binding is in an answer, the audit trail or a log; the audit trail records that an app was made or removed, a person
  connected or disconnected, a token was made for a repository and a pull request was opened, with the repository and the outcome.
- **A person's own GitHub.** `POST /v1/github/user/start` answers GitHub's authorize address (the app's client id, `redirect_uri` the user callback, the state); the callback exchanges the
  code for an access token (it runs out in eight hours) and a refresh token, reads `GET /user` for the login and seals both. A token that runs out within a minute is renewed before it is used,
  one renewal at a time per person (a refresh token is single use at GitHub, so the new pair is written before it is used); a refresh token GitHub no longer accepts ends the connection
  (`me.state` `expired`: the person connects again). `DELETE /v1/github/user` revokes the token at GitHub and forgets it. A person connects with `dispatch.use` or `settings.read`.
- **Public and not covered: read only (`code: "read_only"`).** Where the answer would be `no_app` or `not_installed` (or `not_connected`/`expired` on a repository the app is not installed on), the service asks the host once, unauthenticated, whether
  the repository is public (`GET /repos/{o}/{r}` answering 200 with `private: false`, reused five minutes). If so `access` answers `allowed: false, code: "read_only"` with words that say agents can read it and work on it but cannot push or open
  a pull request until the app is installed on it (and the person has connected), and `run-token` and `pull-request` refuse it with that code, so no token is ever made. The area shows it as "Read only for agents until the app is installed". A private
  repository keeps `no_app`/`not_installed`.
- **Whether a person may have a run on a repository** (`POST /v1/github/access`, and the first step of every other call below): the app is installed on it (`GET /repos/{o}/{r}/installation` with
  the app's signed token) AND the person's own token reads `GET /repos/{o}/{r}` with `permissions.push` (a user token reaches only repositories the app is installed on). The refusal is a code and a
  sentence that says what to do: connect GitHub in Settings, Account; ask an owner of the organisation to install the app (the install address in it); ask for write access. Reused a minute.
- **The tokens a run gets.** `POST /v1/github/run-token` makes an installation access token narrowed to exactly one repository (`repositories: [name]`) with `access` `read` (the default: `contents` and `pull_requests` read, the one an agent can reach) or `write` (`contents` and `pull_requests` write, asked for only by the dispatch service's push bridge, LOR-1162; the audit entry names the access); a
  token GitHub made for more than the one repository is refused, never handed on. `clone-token` is the same with `contents` read, for the installation's own clone and fetch, with no person asked. `skills-token` is the same with `contents` write, on the tenant's `skills.repo` (no body: the repository is the tenant's, never the caller's), for the skills service's
  push and pull, asked with that service's own bearer and no identity, so the service holds no key that signs a person; refused with the `no_app` or `not_installed` words (an administrator installs the app on that repository), audited like `run-token` (a refusal repeated within five minutes once).
  Never the person's user token.
- **The pull request.** `POST /v1/github/pull-request` opens it with the PERSON's user token, so GitHub shows the person as its author. The branch, the title and the description are text judged
  here (a plain branch name, a title of at most 256 characters); a refusal from GitHub becomes one sentence.
- **Capabilities.** `dispatch.use` or `settings.read` to see the connection and connect one's own GitHub; `settings.write` and `credentials.write` to make or remove the app; `dispatch.use` for the four
  routes the dispatch service calls (it holds the Settings key and signs the person's identity for each call); the skills service holds only its own bearer, good for `skills-token` alone.

## Connectors and browsers of one's own: the Connections page (LOR-838)

A connector a person adds is theirs. The head's Connections section of Impostazioni (`/settings?area=my-connections`, behind the `connections` section; `/connections` redirects there) lists the
person's own connectors, the installation's connectors they sign in to with their own account (OAuth, per person), and their own browser profiles, and adds, edits, tests
and removes the ones that are theirs, through the same wizards Settings uses. No `settings.read` or `settings.write` is needed: the routes above answer for whoever is signed in, and
what each does is decided here (`connections.mjs`, `personal.mjs`).

**What "theirs" means.** A server of the tenant file whose `owner` is the person's email (and that the installation does not run: a browser mount has an owner too and is the operator's).
`packages/core/scope.mjs` (`canReachServer`) already says who reaches it: that person only, whatever role anyone else holds; the head's `canReachConnector` is the same rule over the
`serverOwners` it is given, and a spec cross-checks the two. The service never takes who the person is from a body: the owner is the signed identity's email, written by the service.

**The change.** `POST /v1/connections/changes` takes what the wizards already build (`append` to `servers`, `set` and `unset` of `credentials`, an edit of one of the caller's servers
by index, an `unset` of one) and, to choose who uses one of theirs, `{ op: "set", path: ["mounts", <name>], value: [<voice id>, ...] }` (LOR-839); never a voice operation. `planOps` reads
it against the configuration once the lock is held: an appended server gets `owner` set to the caller (whatever it carried). A connector with a `mounts` pick is on exactly those voices, each
one a voice the caller may use (`canUseVoice`, else a 403), at least one (else a 422 `no_voice`), a client's voice included when the owner ticks it; a voice the caller may not use keeps what it
has. A new one with no pick goes on every voice the caller may use except a client's (one that mounts a memory server tagged `client:<x>`), so a person's own tools sit beside a client's only
by their choice; with no such voice it is a 422 `no_voice`. A removed one is taken off every voice that has it. A voice that loses a connector loses what it said about it in the same change:
its eager tools (`<tool>_mcp_<name>`) and its `deny.<name>` and `keep.<name>`. A name that exists is a 409 `name_taken`. An edit may not touch `name` or `owner`. Anything else (a voice,
a role, a feature, a shared server, another person's server) is a 403 with a sentence. `expectedRevision` is required. `GET /v1/connections` answers `voices` (the voices the caller may
use: id, label, whether it works for a client) and `mounts` (for each connector of theirs, which of those voices use it), which the page draws as the row's "Used by" and the editor's tick list.

The result then goes through the same pipeline as any other change (`change` in `settings.mjs`: revision, `prepareChange`, the address and credential rules of connectors, the schema, the
preflight render, a commit authored by the person with the trailer `Personal: 1`, the apply job, the audit entry `connection.change`), with one difference: it is judged by what it did to the
file, not by the capability of each path (`personalVerdict`). Take the servers the person owns (before) and the servers the change added out of both versions, take what mounts them on voices
(`servers`, the eager tools `<tool>_mcp_<name>`, `deny.<name>`, `keep.<name>`) and the credentials they name out of both, and what is left must be identical; every added or changed server must
have the caller as owner.
What it needs: the add capability of the connector's kind (`connectors.add_supported` when the catalog recognises it, `connectors.add_custom` otherwise) to add or change one, `credentials.write` when
it names a key, and nothing at all to remove one of their own (a person whose role lost the capability can still take their connector away). A key is set or removed for the caller's own
connectors only. Undo (`POST /v1/connections/undo`) is the same judgement over the restored file, for a change the caller made as their own.

**What an administrator can and cannot do with someone else's.** They are shown it by name and owner, no more: `GET /v1/state` replaces each personal connector in `config.servers` by
`{ name, owner, personal: true }` at its own index (so the indexes an edit addresses do not move), adds `personal: [{ name, owner }]`, leaves its keys out of `credentials`, its name in `ownServices`
(a role's picker leaves it out) and its tools out of `GET /v1/tools`, and the catalog does not count it as an added connector. An administrator cannot use, test, edit, remove or sign in to
it, through any route: `prepareChange` refuses (`foreignProblems`) every change from Settings that touches another person's personal connector or gives a server an owner who is not the
caller; `PUT/DELETE /v1/credentials/:ref` and a change's `credentials` refuse the key of one; `POST /v1/connectors/test` answers 403 (404 to someone who cannot read the settings) and so do the
check, classify and undo of the change that made it; `GET /v1/logos/connector/:name` answers nothing; a hosted Google account of another person is not listed and its sign-in is a 404. The patch
of the commit that made one (`GET /v1/history/:id`) is withheld from everyone but its author (`patch: ""`, `redacted: true`). There is no path that removes a deleted person's connectors:
that is the operator's, in the tenant file. The administrator's own personal connectors are theirs like anyone's: made and managed on the Connections page, a stub in Settings' configuration like anyone's, and marked `mine: true` in `personal`, so the Connectors area says how many
are theirs and links to the Connections page instead of listing them as somebody else's (LOR-839).

**The agent sync.** The sync lists each server's tools through its own account, and the head answers each person only for the servers they reach, so the sync account cannot list another person's
connector. `packages/core/sync-agents.mjs` does not ask: a server with an owner that is not a browser mount and is not the sync account's own (`isOthersConnector`) is mounted by the pin
(`sys__all__sys_mcp_<name>`) on every voice that mounts it, which the head expands at run time into the tools of the connection of whoever is asking (its owner, since nobody else reaches it).
That is safe on the terms of the connectors each person signs in to: the server asks first for every tool nobody classified (`gateUnclassified`, which the wizards always write) and no voice
narrows it by name; a personal connector that is not so written stops the sync with a sentence instead of mounting it with its tools unknown. The sync account's own connectors (on an
installation whose owner signs the sync in, the owner's own accounts: LOR-839 moved them to the Connections page) are listed, priced and narrowed by their voices like a shared one, so their
voices keep their eager tools and deny lists.

**A person who only signs in.** `signIns` are the shared connectors with `auth.kind` `oauth` that the person's role reaches; `config.servers` carries them whole (the wizard's Check step reopens on
one) and every other shared server as `{ name }`, another person's personal connector as `{ name: "" }`. The head's check route posts the outcome to `POST /v1/connections/checks/:name`; for a
connector the caller cannot manage it is accepted and not recorded, since it describes their sign-in, not the connector.

**Browsers.** A profile a person makes (`POST /v1/browsers`, `browsers.add`) is stamped with their email as owner, as before; `GET /v1/connections/browsers` lists the caller's own, an
administrator's too (`GET /v1/browsers` is the one that lists everything a `settings.write` holder manages). Making a profile does not mount it: its mount comes when a voice is given it (`PATCH /v1/browsers/:name` `voices`, "Who has a browser profile and which voices use it"), and a browser mount of the tenant file is
the operator's. Using a profile is `browser.use`, as before (`browsers.add` alone makes one and cannot use it).

## Not covered

- A webhook for the GitHub App: the installations are read from GitHub when the area is opened, and a run asks for its own token when it starts, so nothing needs to be told.
- The cookie import does not prove a site is signed in, and does not keep a transplanted session alive (see "Browser profiles and
  cookie import"). It does not make a profile on the container harness, remove or rename a profile, or sign anyone out.
- Accounts: the one-sign-in-per-service rule lives in this service's memory and ends with a restart, and a sign-in made in the proxy
  itself (its own login, not this service) is not covered by it: its account is stamped by whoever's sign-in ends next, or stays
  unassigned.
- A connector test says an address answers like an MCP server at that moment; it does not prove the connector's tools work, and a
  name is resolved when the test runs, not on every later call. The probe of a custom connector (`POST /v1/connectors/discover`) reads what a
  server advertises: a server that lies about its sign-in, or marks a tool `readOnlyHint: true` that writes, is believed at the proposal and
  corrected only by the person's confirmation; the tools a person leaves on "Runs freely" are the ones the head will not ask about.

- A change by someone who can already write the tenant directory or read the key files bypasses all of this (the audit trail
  then has no entry; the git history still does, as `Changes made outside Settings`).
- The vault does not protect a credential from a process of the same user, or while it sits in `secrets.env` and the head's
  environment.
- A connector's address is resolved when it is saved, not on every call.
- A hand edit that makes `tenant.yaml` fail to load locks every administrator out until the operator fixes it or runs
  `assistant config undo` (nobody can be checked against a configuration that does not load).

## People and roles: agents and sections (LOR-695, LOR-696)

People and roles has a "Where agents are made" choice (`access.agents`) and, with several people, a "What they see in Vera" checklist
on each role and on everyone else (`roles[].sections`, `access.member.sections`). Both are ordinary `users.manage` changes; the roles
sync runs after them.

Each role card and "everyone else" also carry a "Show the voice picker" tick (`roles[].voicePicker`, `access.member.voicePicker`, LOR-761, off
by default; the administrator role's card has it too, which is how the owner keeps the picker for themself). It is an ordinary `users.manage`
change like the rest of `roles` and `access`: validated by the tenant schema (a boolean), capability-checked and audited by this service, and a
commit in the tenant's history with its undo. Its restart class is `render` (the head reads it from `TENANT_ACCESS` in `librechat.env`, so the
head's container is recreated); the roles sync that follows any change under `roles` or `access` converges nothing new for it. The picker comes
back, or goes, on the person's next load. The service holds none of the rule: who sees the picker, the start voice and the refusal of a new
chat on another voice are the head's, read from the file by the verified email (`docs/multi-user.md`).

## Adding a person with a link (LOR-780)

The service has no part in the link itself and holds no secret of it: putting a person in a role is the ordinary `users.manage` change to `roles[].members`, and the invite
or reset link is the head's own (`/api/tenant/invites`, `docs/multi-user.md`, "Adding a person with a link"). Two things follow from that change. **A change to who is in a role is a
`render` job** (`roles[].members` is in `TENANT_ACCESS`, which the head reads from the environment it starts with, so the head is recreated; before LOR-780 it was a `sync`, and the head
went on answering for the old roster until something else recreated it), and the job ends with `sync-roles --write` as every change under `roles`, which gives an existing account its
head role. A person with no account yet has none to converge: the invite creates the account with the head role the file gives its address, and `sync-roles` finds it already in place.
