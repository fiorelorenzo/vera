# Settings service

The Settings service is the one writer of the installation's configuration after the install. An administrator (and, for their own things, any person) changes features, voices, connectors, credentials, roles, models and the look from the head's Settings area; the head never writes a host file but sends each change to this service, on loopback, with a key and the signed identity of the person. The service checks who they are and what they may change, validates the result with the same schema `veractl render` starts from, renders it once in a scratch copy, commits it to the tenant's own history with the person as author, and applies what needs applying, the same steps as `veractl up`. Everything it does is in an audit trail. The head's side, the Settings area, is in `docs/develop/fork.md`.

## Where it runs

| | |
| --- | --- |
| Feature | `features.settings` (default off; on in the standard install) |
| Compose service | `settings` (container `vera-settings`, profile `settings`), which reaches Docker only through `docker-guard-settings`; `secrets-broker` (`docs/develop/servers/secrets-broker.md`) is the one other service that may open the vault |
| Code | `src/services/settings/` (`service.mjs`, `http.mjs`, one module per area) |
| Port | `settings.port` (default 8328), on loopback; the head reaches it with `TENANT_SETTINGS_URL` and its key |
| Auth | the key in the file `SETTINGS_API_KEY` names, plus the signed identity of the person (audience `settings`) |
| State | `<state>/settings/` (audit trail, jobs, records), the tenant directory (a git repository), the credentials directory (sealed files) |

## What it is given, and what it never sees

It is given the tenant directory (read-write, with `git`), the credentials directory and the vault key (it seals values; opening one to hand it on is the broker's job), the identity keyring ([identity.md](../identity.md)), and the guard's socket for the Docker work an apply needs. It never returns a credential value, a token or a pairing secret in an answer, the audit trail or a log.

An administrator changes features, voices (name, prompt, avatar, tools), connectors, credentials, roles and the look from the
head. The head never writes a host file: it sends each change to this service, on loopback, with a key and the signed identity
of the person. The service checks who they are and what they may change, validates the result with the same schema
`veractl render` starts from, renders it once in a scratch copy, commits it to the tenant's own history with the person as
author, and applies what needs applying, the same steps as `veractl up`. Everything it does is in an audit trail.

## What is stored where

| What | Where | Versioned |
| --- | --- | --- |
| The configuration: `tenant.yaml`, `prompts/`, `legal/`, `brand/` | the tenant directory, in git | yes, one commit per change |
| A credential typed in the head | `<credentials dir>/<tenant>/<file the tenant names>`, encrypted | no, never |
| The key those are encrypted with | `VERA_VAULT_KEY_FILE`, default `<config home>/vault.key` | no |
| The audit trail | `<state>/settings/audit.jsonl`, append only, hash chained | no |
| The jobs (applying a change) | `<state>/settings/jobs/<id>.json`, the last 60 | no |
| The last test call of each model provider | `<state>/settings/model-tests.json`, 0600: per provider id `{ at, ok, code?, latencyMs?, models? }`, never anything a provider said | no |
| What was made and imported in the browser flow | `<state>/settings/browser-profiles.json`, 0600, written by temp file and rename: per profile `{ owner, createdBy, createdAt, imports: [{ at, by, domains[] }], accounts: { checkedAt, items: [{ key, name, site, account, known, expiresAt, since }] } }` (the last ten imports; `accounts` is what the profile is signed in to, below). Names of cookies and their values are never in it | no |

`tenant.yaml` stays what it was: the file the loader reads and a person can edit. The service is one more writer of it, and
git is what makes the two safe together.

### A switch that downloads

Turning **Desktops** on makes the apply's render step pull the desktop image ([desktop-container.md](desktop-container.md), "Turn it on"). The job carries `desktopOn`, so the page says the image is being downloaded. A failed pull does not fail the job: the state answer carries `desktop` (why none opens, how many are open and how many drafts are kept), shown under the switch, which also warns before desktops are turned off. The guard forwards the pull's registry login and has no login route, so the login is written for the pull alone and never checked first.

### The history is git

A tenant directory that is already in a repository of its own, or directly under a repository's top (the tenants-root layout in
`docs/self-host/tenants.md`), keeps it: a change is one more commit there, touching only that tenant's `tenant.yaml`, `prompts/`,
`legal/` and `brand/`. A tenant directory in no repository gets one made in it on first use. A repository further up is never
used. The operator pushes the commits as they push anything else; the service never pushes.

- The **author** of a commit is the person who made the change (name and email from the signed identity), the **committer** is
  `Vera Settings <settings@vera.invalid>`. Hooks and signing are switched off for the service's own commits.
- The message carries the reason the person gave and trailers the service reads back: `Settings-Kind` (`change`, `undo`,
  `import`, `snapshot`), `Settings-Fields` (the changed paths), `Settings-Restart` (the class), `Settings-Undoes` (the commit an
  undo undid).
- **A hand edit is never lost and never credited to an administrator.** Before anything else, files changed outside the
  service are committed as `Changes made outside Settings` by `Edited by hand <operator@vera.invalid>`; the next change
  starts from a clean tree. `git log -- tenant.yaml` shows who did what whichever way it was done.
- An **undo** is a three-way merge of the reverse of one commit with everything made since, per file (`git merge-file`), then a
  new commit. If later changes overlap the same lines the undo is refused and says which file. Undoing a change is itself
  undoable.
- The comments and layout of everything a change does not touch survive: the file is edited as a YAML document, and every line
  that the library's serialiser would only re-lay-out (flow-map padding such as `{ id: x }`, a list's indent under its key, the
  indent of a comment after a blank line) is put back as it was written (`keepLayout` in `src/services/settings/ops.mjs`), so a
  commit's diff holds the changed lines and nothing else. What a change adds is written in the library's style, with padded flow
  collections. A result whose meaning would differ from the serialised document falls back to the serialiser's text whole.

## Capabilities and the identity

A request needs two things, and neither comes from its body:

1. the **bearer**, `SETTINGS_API_KEY`'s value (a credential file `veractl render` creates, 0600, and gives the head as
   `TENANT_SETTINGS_API_KEY`): the caller is the head;
2. the **signed identity** (`x-vera-identity`, `src/secrets/identity.mjs`, audience `settings`): on whose behalf. A
   request with none is refused even on an installation with one user, because every change has an author.

What the person may do is what their role grants (`src/tenant/capabilities.mjs`, `docs/administer/multi-user.md`): the installation's
owner (`access.owner`) and the members of the `admin` role hold everything, a role holds what its `grants` lists, everyone else
nothing.

| Capability | Lets the person |
| --- | --- |
| `settings.read` | see the Settings area: the configuration, history, audit trail, jobs |
| `settings.write` | change features, voices, connectors, the look, texts; undo |
| `credentials.write` | set, replace and remove a credential |
| `users.manage` | change roles and the `access` block |
| `skills.create` | write personal skills on the head's skills page; the Settings service itself asks nothing of it, the head and `docs/administer/multi-user.md` do |
| `browser.use` | see and manage one's own browser profiles (the ones whose owner they are); holds `browsers.add` |
| `connectors.add_supported` | add a connector the catalog lists: the catalog, its logos and the test of an entry; not an edit of anything that exists, not a connector by address |
| `connectors.add_custom` | add a connector by its address: the probe, the default proposal and the test of an address, and classify the tools of one just added; likewise |
| `browsers.add` | make a new, empty browser profile: `POST /v1/browsers`, and `canCreate` in the list |
| `sharing.public` | open a shared chat to anyone with the link: the Settings service asks nothing of it, the head does |
| `sharing` | share one's own chats with colleagues: the Settings service asks nothing of it, the head does (`docs/administer/multi-user.md`, "Chats shared with colleagues") |

`settings.write` holds the three additions and `browser.use` holds `browsers.add` (`IMPLIED`, `src/tenant/capabilities.mjs`), so what a role could do
before it can still do. The capabilities a person holds among `settings.*`, `credentials.write` and the three additions are in `GET /v1/state`'s
`capabilities`, which is what the head draws its doors from.

`settings.write` also lets a person see and manage every browser profile of the tenant and test a connector's address (every door of the connector wizards, "The connector wizards" below). The whole
rule for a profile is one helper (`mayManage` in `src/services/settings/browsers.mjs`): `settings.write`, or
`browser.use` and being the profile's owner.

A change is checked against the capability of **every path it changes** (a change that touches a voice and a role needs both).
A refusal is a 403 and an audit entry; a person who holds none of the writing capabilities learns nothing else about what would
have been refused. The capabilities of a change are asked before anything else is said about it (no address resolved, no problem found, no schema message), so a person who may not make a change gets a 403 even when the change is also invalid.

## What the head may change

A short allowlist (`src/services/settings/fields.mjs`). Anything else is the operator's, shown read-only and refused whatever the
capability:

| The head may change | Needs |
| --- | --- |
| `features.*` (not `features.settings`), `persona.{name,pronoun,description}`, `owner`, `welcome`, `footer`, `helpUrl`, `locale`, `brand`, `legal`, `voices`, `servers`, `models` (the providers, their model lists and prices, the routing, the defaults, the title model), `spend.alerts` (the shares of a limit window at which the administrators are told) | `settings.write` |
| `code`: projects, the agent's settings (checked as a run would read them), delivery | `settings.write` |
| `code`: delegators (who may start work, and as whom), a project's nested containers and its switch for taking ready cards | `users.manage` |
| `code`: the names of credentials (a project's GitHub token, the trackers' apps, the runs' GitHub App) | `credentials.write` |
| `code`: publishing to production by itself (`delivery.production.mode: auto` with a trigger), turned on, or with it on any change to what is published or what it passes first (delivery, checks, CI, proofs, repositories) | `users.manage` as well |
| `credentials` (the names and file names, and the values through the vault) | `credentials.write` |
| `roles`, `access` | `users.manage` |
| `auth.allowedDomains`, `auth.joinPolicy`, and the OAuth client of company sign-in (`OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, the latter only after a passed test) | `settings.write` (`credentials.write` for the client), and the owner alone (`docs/administer/sign-in.md`, "From Settings") |

The operator's: `id`, `domain`, `domainAliases`, the rest of `auth`, `deploy`, `containerBrowser`, `gates`,
`code.port`, `code.image`, `code.imageChrome`,
`skills`, `skillTrees`, `artifacts`, `inbox`, `retention`, `spend` (but `spend.alerts`), `settings`, `features.settings`. They decide where
and as whom the deployment runs, who may sign in, what is spent, or name paths and commands of the host. Rules beyond the
allowlist, each a refusal with the reason:

- **Connectors.** A connector added or changed from the head is plain HTTPS to a public address, judged by the page reader's own
  policy (`src/services/websearch/url-guard.mjs`, one policy for both): not `http`, not a name of this machine or its network
  (`localhost`, `.local`, `.internal`), not an IP literal outside global unicast (an allowlist: every IPv4-mapped, NAT64, 6to4,
  link-local, unique-local and loopback IPv6 form is out, and the IPv4 special ranges), and a name must resolve, at the time of the
  change, to public addresses only. No user name or password in the URL. **Re-pointing** an existing connector to another host would
  send its stored key there, so it is refused unless the key is typed again in the same change (or the host is the same). A server that starts a process on
  the machine (`stdio`), a server the installation runs (`escalation`, a memory server, `skills`, `watch`, `pages`,
  `artifacts`, `websearch`, a browser mount) and a local address are the operator's. The address is resolved when the change
  is made, not on every call. The same goes for a sign-in address (`authorizationUrl`, `tokenUrl`, `redirectUri`): the token
  endpoint is where a client secret is sent.
- **Who may add one (`src/services/settings/connector-adds.mjs`).** An addition is read from the change, never from what the request says it
  is: a server entry whose name the configuration did not have, appended after the ones it had, and that name's mount on a voice that already
  existed (`voices[].servers`, `eager`, `deny.<name>`, `keep.<name>`). Those paths need the capability of the kind of the connector, not
  `settings.write`: `connectors.add_supported` when the catalog recognises the server, `connectors.add_custom` otherwise. A change that adds
  one of each needs both, and a change that adds a connector and edits anything else (another voice field, a connector that exists, a role)
  needs what that edit needs as well, so an addition cannot carry an edit with it. A refusal is a 403 naming the capability and an audit entry
  (`outcome: denied`, `detail.capability`). The kind is the service's reading of the server: `createSettings({ connectorCatalog })` takes the
  catalog (`connector-catalog/index.mjs`; the product's own unless a test stands in one) as `{ match(server) }`, which answers the entry's id only when the server is exactly what a catalog entry produces (its address, its
  sign-in, its classification), so a custom address cannot pass for a supported one by carrying a catalog name. A catalog that recognises
  nothing makes every addition custom. `mayAddConnector({ tenant, can, email, kind })` is the same question for a client that draws the
  doors: the catalog's cards need `supported`, "Another service, by address" needs `custom`; a person who holds neither sees Add disabled. A new connector needs
  `credentials.write` only when it names a key; one that signs in with the person's own account names none.
- **A connector's key is its own.** A key given to a connector is a `CONN_` credential created for it: never one the installation
  uses, one another connector uses, or an orphan, so no stored credential can be sent to an address the writer chose. Any
  change to an existing connector's address or sign-in also takes `credentials.write`, and so does adding one that names a key.
- **A connector is used by a voice.** A change that leaves a connector mounted by no voice is a 422 naming it: the sync every
  apply runs refuses such a server, and it runs after the head was recreated, so the change has to add it to a voice in the
  same change (or remove it).
- **Roles.** Whoever holds `users.manage` can give only what they hold: no new grant they lack, no membership of a role that holds
  more, no promotion to the `admin` role, no new owner. The administrators can give anything.
- **Values.** A changed text with a line break or a NUL is a 422 naming the field (`welcome`, `persona.description` and a voice's
  description may have lines); `veractl render` refuses it as well, for a hand edit.
- **Models (`src/services/settings/models.mjs`).** `models` and `roles[].models`/`access.member.models` are changed from the head under these rules, each a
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
    model is checked against it at execution (`docs/administer/multi-user.md`).
  - *Applying it.* `models` is the `render` class (`veractl up`: render, `docker compose up -d`, sync, restart the api, then the doctor): the
    plan is `apply:render`, `services`, `doctor`. `roles[].models` and `access.member.models` are `render` too (the head reads them from `TENANT_ACCESS`).
- **Credentials.**
  - A credential's name becomes an environment variable of the head (`secrets.env`), so a new one is named `CONN_` followed by
    capitals, digits or `_`: `JWT_SECRET`, `NODE_OPTIONS` or `TENANT_ACCESS` cannot be created from here. A value is one line (a line
    break or a NUL is refused, here and by the renderer).
  - Its file is a plain name (no path, never a `{ path }` into another tenant's folder), no other credential's file, and a file that
    does not exist yet (a new credential never takes over a token somebody keeps). It is typed in the same change that creates it.
    An existing credential is never re-pointed at another file.
  - The head writes only a credential that is the key of a connector of its own or of a model provider. It never writes one a host service reads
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
  and must carry a `viewBox`, which the avatar drawing fits the logo by (without one it stops after the change is saved).
  SVG is accepted because a client's logo is usually one and it stays sharp at every size: it is only ever shown through an `<img>`
  (which cannot run script) and drawn by the avatar pipeline, never put into the page.
- **The palette.** Ink on its surface measures at least 4.5:1, light and dark (`src/render/brand/contrast.mjs`); a change that breaks it is refused with the entry named.
- **The result is a valid tenant**: the schema and every cross-check `veractl render` runs, with the field named.
- **It renders.** A scratch copy of the tenant is rendered (`veractl render all --preflight`, which writes no credential)
  before anything is saved; a change that would not render is refused and the tenant is untouched.

## Credentials

A value typed in the head is encrypted with AES-256-GCM, a fresh 96-bit IV each time and the additional authenticated data
`<tenant id>/<ref>`, so the ciphertext of one credential cannot be copied under another name or tenant and still open. It is
written (mode 0600, by temp file and rename) to the file the renderer already reads credentials from, as one line, an envelope,
`vera-vault:v2:<key id>:<base64url>` (it names the key it was sealed with, "The vault, the index and rekey" below). The key is the tenant's own, in neither the head's database
nor any git history.

- `readCredential(path, { aad })` (`src/secrets/vault.mjs`) reads both a hand-made file (the bare value, as every deployment
  has) and a vault file, so the renderer needs no flag day and nothing existing breaks. `renderSecrets` reads through it.
- The head learns, per credential, **set or not set**, when it changed, whether it is the vault's or a file's, what uses it and
  whether it is the head's to change. No request or response path carries a value back, except the one read of a `secrets:` key
  below; the request log never holds a body and the audit trail never holds a value.
- **Replace** overwrites the file; **remove** deletes it and the credential's entry in the configuration in one change (refused,
  with the schema's message, while a connector still uses it). Both are audited by name.
- A credential written from the head reaches the head container through a render (`secrets.env`), so it is a `render` change.

What this does not do, said once: `secrets.env` and the head container's environment hold a value in the clear, exactly as
before (the head needs it); the vault protects the stored copy against a backup, a copied directory or a read of the database,
not against a process that already runs as the box's user with the key files in reach ([../secrets-in-clear.md](../secrets-in-clear.md)). **Lose the keys and the
vault's credentials are typed again** (nothing else breaks); a backup carries them.

### The vault, the index and rekey

**One index of every secret.** Five stores held secrets and nothing listed them: the credential files, the machine keys' sealed files, the GitHub App's records (earlier releases made them), the hosted accounts' files and
sign-ins, and the containers' own volumes. `<state>/settings/secret-index.sealed` is the one list (`src/secrets/secret-index.mjs`, found by `src/services/settings/secret-census.mjs`): a record per
secret with its **type** and **class** (the words of the typed schema above, `github-app`, `github-token` and `hosted-account` being the types the installation holds for itself), its owner or
roles, what found it, and **where its value is and how to open it** (a `sealed-file`, a `sealed-field` of a JSON record, an `alias`, or a `container`'s own file). The records are: every credential of the
tenant (`credential/<ref>`, a person's own connector key being that person's), every machine key (`machine-key/<name>`; one that is a credential is an alias and has no value of its own), a sealed
file under `secrets/` that no key names (`orphan/<name>`, so a rekey still moves it), the GitHub App and each person's tokens an earlier release left (`github/app`, `github/user/<hash>`), and for each hosted account its Google
client file, the key files its container is started with, and its sign-in or session (`hosted/<server>/...`; these last are the containers' own, listed and never touched).

The index holds **no value and no envelope**, so nothing is stored twice: a value is in the store its record names, once. It holds nothing a write changes either (the version of an envelope, the key it
names): those are read from the store when asked (`veractl vault status`), so it is never stale because someone set a credential. It is itself one sealed file (a v2 envelope bound to
`<tenant>/secret-index`), in the Settings state that a backup already carries. The service writes it at every start and after a key is made from Settings (and
`veractl vault rekey` when it moves values), and an index that already says what the installation holds is left alone.

**A key for each holder.** Every secret is sealed with the key of whoever owns it (`src/secrets/holder-keys.mjs`): a person, or the installation for what is
nobody's own. A team, when there are teams, is one more kind of holder with the same record and format. A holder's key is 32 random bytes made at the first value
it seals, kept only **wrapped** by a key wrapper (`src/secrets/key-wrapper.mjs`), in `vault-keys/holders/<tenant>.json` beside the vault key file
(`VERA_VAULT_KEY_FILE`, default `<config home>/vault.key`, 0600, a group- or world-readable key is refused). An envelope names its holder by the id of the key.

**Whose a value is** comes from the record itself, never from whoever asks (`src/secrets/owners.mjs`): a person's own API keys and their GitHub sign-in name their
account; a credential is a person's when only that person's connectors and keys name it (one that anything else in the file also uses, a model provider or a shared
connector, is the installation's); a `secrets:` key is its owner's when it is `personal`; everything else is the installation's. A person's key never opens what
another person owns, so a file put under somebody else's record does not open. What stops being theirs, a connector made everybody's or a credential a second entry
now names, still opens with their key and is moved to the installation's at the next start, with nothing typed again; the other way round, what becomes theirs moves
to their key the same way. A person is known by their account id and their addresses, which the record keeps beside the key; changing their address in Settings
keeps their secrets theirs. After a hand edit of the tenant file that changes it, `veractl vault rename` does the same, with `--join` where a secret was typed again
under the new address before it.

At home the wrapper is a file: a wrapping key of the installation, `vault-keys/wrapping/<id>.key`. A hosted Vera wraps with the cloud's key service, one key per
holder, behind the same interface (`key-wrapper.test.mjs` is what a maker has to pass; `key-service.fixture.mjs` is the double). A wrapper that answers later is
asked before a read (`unlockKeys`); when it does not answer, or the wrapping key file is gone, nothing is read and the error says which and what did not answer.
Text that starts with `vera-vault:` but is not a v2 envelope is refused (shown as damaged by `vault status`), never read as a bare value.

**Not sealed by the vault**, so not under a person's key: a person's Claude or ChatGPT plan (the subscription proxy's own files), the passwords their browsers keep
(the profile volumes), connector sign-ins in the head's database (under `CREDS_KEY`), Vera Code's tracker tokens (under a key derived from the app's client
secret), and the Google, WhatsApp and Telegram sessions their containers keep. Erasing a person removes each of those where it is.

**Before a cloud maker is added** (nothing uses a wrapper that answers later yet), these have to be decided in `src/secrets/holder-keys.mjs`:

- Unwrapped keys are held with no expiry, so access taken away at the service does nothing until the process restarts.
- A key another process rotated reads as "not unlocked" until this one unlocks again, so a reader needs to unlock on that answer.
- The lock held across `wrap` is taken as stale after 30 s, shorter than a service that is slow to answer.
- A backup and a restore take the whole of `vault-keys/`: on a config home shared by installations, one's restore would replace the others' records.

**Sealed before there were holders.** An envelope names its key by a hash of it (`keyId`), so more than one key can be held and each value opens with its own:
`openSealed` takes the holder's key of that id, else the installation's (`vault.key`, or a retired one of `vault-keys/<key id>.key`). The service moves every such
value, the index and the GitHub sign-ins to their owners' keys at its start. **A release from before these keys still reads them**: at home each holder's key is
also written as a key of the ring, `vault-keys/<key id>.key`, which is where such a release looks for the key an envelope names, so a rollback reads everything
sealed since. This release never reads those copies for a key a record names. A later release, which no rollback goes back before, stops writing them.

**Rekey.** `veractl vault rekey --tenant <id>` gives every holder a new key and moves every sealed value, the index and the sign-ins to its owner's;
`veractl vault status --tenant <id>` lists every secret, how it is sealed, and whose each key is; `veractl vault drop-old-keys --tenant <id>` removes the earlier
keys once no value and not the index names one (it refuses, naming what does), and `rekey --drop-old` does the same at the end of a rekey that moved everything. The
order is what makes it safe to stop (`src/secrets/secret-rekey.mjs`): the new keys are added to the record, made the ones that seal and marked as under way in one
atomic write (so what is left to move only shrinks), and each value is opened with its own key, sealed again, opened again and replaced atomically (a file a service
wrote meanwhile is left for the next run). Stopped at any point, every value still opens, and running it again **finishes the same rekey** instead of starting
another. A value moves to the key of whoever owns it now, never from one person's to another's: one that would is named and left. A bare value, an alias and
what a container keeps are not the vault's and are not touched. The earlier keys are kept by default: a backup made before the rekey needs them. A rekey, of either
kind, and `drop-old-keys` are refused while a backup runs, and a backup while they do: a backup copies the keys right after the credential files, and a key dropped or
replaced in between would leave that copy unreadable. `veractl vault rekey --wrapping` makes a new wrapping key and wraps
every holder's key again, changing no value; a run stopped half way is finished by the next, and the earlier wrapping key stays until `drop-old-keys`. Neither needs a
service stopped.

**Erasing a person destroys their key**, as the last step, once nothing of theirs is left to open with it: what they had shared and is still sealed with it is moved
to the installation's first (one that cannot be moved keeps the key, and the erasure says so), then the record says the key is destroyed before anything else, keeps
none of their names, and the ring's copies go. A run cut off there is finished by the next. What it reaches in a backup depends on the wrapper. With the file at home a backup holds the wrapped key, the wrapping key and
the ring's copy, so **a backup made before still opens what the key sealed**: delete the old backups too. With a key service the backup holds only the wrapped key,
and destroying the key in the service leaves every copy unreadable.

## Machine keys: `secrets:`

A key a paired machine may read is declared by name in the tenant file's `secrets:` section, never by value (`SecretSchema` in `src/secrets/secret-schema.mjs`):

```yaml
secrets:
  linear-vortex:
    credential: CONN_LINEAR_VORTEX_KEY   # an entry of `credentials:`: one value, two uses, rotated together
    note: Linear API key, Vortex Labs workspace
    owner: owner@example.com
    grants:
      - { surface: machine:desktop-2 }
  pitchbox-env:
    file: secrets/pitchbox-env.secret   # a value of its own, sealed, bound to `<tenant>/secrets/<name>`
    type: env                           # a whole .env: KEY=value lines (`token`, the default, is one line)
    path: ~/projects/pitchbox/.env      # where `vera env with` writes it on the machine; only for type env
    owner: owner@example.com
    grants:
      - { surface: machine:desktop-2 }
```

A name is lowercase letters, digits and hyphens. Exactly one of `credential` and `file` is given; a `file` stays under the tenant's credentials folder and no
two secrets share one. `owner` is the person the key belongs to (lowercase email) and each grant of a machine names its id (`surface: machine:<id>`); an entry with no grant is read by nobody.
Both are decided at read time from the file, so a change takes effect on the next call.

**Every secret is a typed entry (`src/secrets/secret-schema.mjs`).** One schema describes all of them: a **type** (what the value is), an owner **class** and
**grants**. The type is `token` and the class `personal` when they are not said; a grant names where, and for whom, a read is allowed:

```yaml
secrets:
  deploy-key:
    file: secrets/deploy-key.secret
    type: ssh-key               # token (default), env, ssh-key, dsn, cloud or file
    owner: owner@example.com    # a personal key (the default class): its owner's alone
    grants:                     # every field a grant names must match the read
      - { surface: machine:desktop-2 }
      - { surface: run, mode: ask }   # lent to a run only when the person says yes
  team-token:
    file: secrets/team-token.secret
    class: shared               # held by the roles it names, not by one person
    roles: [ops]                # a role of this tenant, or admin or member
    grants:
      - { surface: machine:ci-1 }
```

- **`inject`** (a `token` only): `inject: { hosts: [api.linear.app, alt.example.com:8443], header: Authorization, prefix: "Bearer " }` makes the key one that a run uses **without ever holding it**.
  The run's egress proxy adds `<prefix><value>` as `header` to the run's HTTPS requests for exactly those hosts (a host is a lower-case name with a dot, `:443` unless it says another port; no
  address, no wildcard, at most eight) and to no others; the run itself is refused a lease on the key (`egress_only`) and is told where the proxy adds it. `docs/develop/servers/secrets-broker.md`,
  "Injected into a run's requests". A paired machine reads the key as it always did. `Host`, `Content-Length` and the other headers that frame a request cannot carry a key.
- **Type** is what the value is: `token` and `dsn` are one line, `env` (a whole .env, which a machine writes to the file `path` names for the time of a command), `ssh-key`, `cloud` (cloud credentials), `aws` (an AWS access key as JSON or `aws_access_key_id=` lines, with an optional role, region, duration and session policy, checked when it is set: a read answers short-lived STS credentials, never the key) and `file` may have several; a read answers the `type`.
  A `dsn` may say `readOnly: true`: a sandbox run is then lent it at once, and otherwise only against the person's approval (`docs/develop/servers/secrets-broker.md`, "Cloud and database keys").
  `github-app`, `github-token` and `hosted-account` are types the installation holds for itself (the index of every secret, "The vault, the index and rekey" above), never declared here.
- **Class `personal`** (the default): the key is its owner's alone. An administrator is not shown it: not in `GET /v1/secrets`, not in the configuration Settings returns, not in the
  patch of the history entry that made it (the same `Personal` trailer a personal connector's has), and a read, a value, a grant or a change from anyone else answers as if the name did
  not exist (404, or 403 for a change, which does not name it). **Class `shared`**: the people of its `roles` see it and read it where a grant allows; an administrator sees it
  and reads it only when a role of theirs is one of them.
- **A grant** names any of `person` (an email), `role`, `surface` (`machine:<id>`; later the sandbox or a container) and `run`; a read must match every field the grant names, and a
  personal key is first of all its owner's. A grant's `mode` is not a condition: `auto` (the default) lends the key at once, `ask` only against the person's
  approval, once or standing for one key and one host or repository for 30 days (`docs/develop/servers/secrets-broker.md`).

A stored value leaves the installation only as a **lease** from the secrets broker (`docs/develop/servers/secrets-broker.md`), which reverses, for `secrets:` alone, the rule that no route carries a value back
(`docs/develop/decisions.md`). This service never opens a sealed value to give it on: it checks the request, asks the broker (`src/secrets/broker-client.mjs`) for a lease on the key as the machine and the person, and
returns what the broker hands back with the lease's id and end. The rules, in `src/services/settings/secrets.mjs` and the broker:

- **A lease** (`POST /v1/machine/secrets/:name/lease`, `{ machineId, owner, ttlSec? }`; `POST /v1/secrets/:name/read` is the same call under the route an older client uses, with a 60 s lease) answers only when the key lists
  `machineId` and `owner`, and `owner` is the person the request's signed identity names; the broker decides the grant and writes its own entry. Any other pair is a 404 that looks like a name that does not exist. Every attempt is an
  audit entry of this service too, `secret.read` (the name, `machine`, `person`, the lease, how it ended: `ok`, `denied` or `failed`), and the value is not answered if the entry cannot be written. The machine gives the lease back
  (`POST /v1/machine/leases/:id/release`, audited as `secret.release`) when its command ended. The newest read of each key is kept in `<state>/settings/secret-reads.json` for the list's "last read". A broker that does not answer is
  a 503 `unavailable` (the head's 502): there is no other way to a value.
- **The Settings area sees the leases** (`GET /v1/leases`, `settings.read`, never a value) **and ends one** (`POST /v1/leases/:id/revoke`, `secrets.write`); a lease on another person's personal key is not shown to an administrator and
  is a 404 to revoke.
- **The Access views and the standing approvals**: `GET /v1/access` says who held which key and when, from the broker's audit chain (rows and counts per key and per person, never a value);
  `GET /v1/lease-approvals` lists the approvals people gave for keys that ask first; `POST /v1/lease-approvals/:id/withdraw` takes one back, which ends the leases lent under it. Whoever signs in sees their own rows and approvals, with no
  capability; whoever reads settings also sees those of every key they may see, so a personal key of someone else is nowhere in them for an administrator. Asking for another person's rows without `settings.read` is a 403;
  withdrawing an approval of another person takes `secrets.write` and a key the caller may see, and is otherwise a 404 that looks like an approval that does not exist. A withdrawal is audited as `approval.withdraw`.
- **A `credential:` key is limited to what the head may itself write**: the key of a connector or of a model provider, or a new `CONN_` key, and a plain file of the tenant's own
  credentials folder. The installation's own credentials (`managedRefs`), the head's variables and sign-in secrets, an orphan, a `{ path }` file in another folder and the key
  of a person's own connector are never given to a machine, whoever names them: a read answers 403, a machine's own list leaves the key out, and a change that names one is refused
  (`secret-rules.mjs`). A stored value that does not open with the vault's key is a `failed` read in the audit (500 `unreadable`), not a missing value.
- **A grant names a machine id**, and an id is the slug of the name the person gave the machine, so one removed in Connections (its row deleted) can be given again to a later
  machine of the same name. When a machine is removed for good, take its grants out of `grants`.
- **Setting a value** (`PUT /v1/secrets/:name`) takes `secrets.write`. A name that exists keeps its note, type, roles and path and, from a machine, must be granted to it
  (a personal key of someone else is not there for the caller: 404);
  a value for a `credential:` key goes through the credential's own rules (it needs `credentials.write` too, and is applied like any key change). A new name is made as one change
  (`secret.create`): a `file` of `secrets/<name>.secret`, owner the caller, personal (or, with `roles`, shared by those roles), of the `type` asked (`token` by default), granted to the
  machine that asked; the value is then sealed into that file.
- **Granting** is an ordinary change on `secrets.*` through `POST /v1/changes`, held by `secrets.write`: notes, `grants`, `owner`, and new names, for the keys the caller may
  see (a personal key is changed by its owner alone, an administrator included: `foreignProblems`, `personal.mjs`). What an existing name points at (`file`, `credential`) is not re-pointed from the head.
- **Removing a name** from `secrets:` does not delete its sealed file; the operator removes it under `<credentials folder>/secrets/`.

A leaked machine key now yields every key granted to that machine; see the threat model in the DECISIONS row.

## Applying a change

The class of each changed field (`restart` in `src/tenant/tenant-fields.mjs`) decides the plan; the broadest class of the
change wins. A credential change is at least `render`.

| Class | Steps |
| --- | --- |
| `live` | none: read the next time it is used |
| `sync` | `veractl apply --class sync`: `sync --write`, restart the head's api container behind the door (the next head answers while it restarts, so chats keep working), wait for it |
| `service` | restart the named services |
| `render` | `veractl apply --class render --skip-doctor --skip-sync` (= `veractl up` up to the head running what was rendered: render, recreate: a head whose environment changed is replaced behind the door, after the other services, never made again with nobody answering), start the services a feature switch added and stop and remove the ones it took away, restart the named services, `veractl apply --class sync` (after the restarts: a sync inside `up` asked the head for a new browser's tools while the broker still ran the old tenant), and **last** `veractl apply --class doctor` (a doctor run inside `up` would report a new service not running before it is started) |
| `rebuild` | baked into the head's image (the brand, the legal pages). `settings.rebuild: queue` (default): does the `render` steps and says the image must be rebuilt, which an operator does (`deploy/overlay/build.mjs`, several minutes). `run`: builds first |

`roles` and `access` changes add `sync-roles --write`. A job is one at a time, in order; each step's result and the last of its
output (credential-shaped text removed) is on the job, which the head polls. **A failed step stops the job, the change stays
saved, and the job says what failed**; the Settings area offers a retry or an undo. A service that stopped mid-job shows it as
failed on restart rather than running forever.

The history is written in the tenant's language (`locale.default`, Italian or English): the subject of a change names the field with its `tenant-fields.mjs` label, lower-cased as part of the sentence unless its first word is an acronym (`Modifica pannello del browser`, `Modifica URL`; a change of several fields reads `Modifica 2 impostazioni`; `Annulla: ...` for an undo), and a hand edit is credited to `Modificato a mano` (`src/services/settings/text.mjs`).

The executor is a small interface (`src/services/settings/executors.mjs`): a step is `preflight`, `apply`, `services`, `restartService`
or `rebuild`, chosen from a fixed list, never a command: a request can only pick a step, never what runs. `restartService` and
`services` touch only the services the product runs (not this service's own). The compose executor is the only one (`src/install/settings-executor.mjs`).

## The audit trail

The chain is keyed: each entry's MAC is `HMAC-SHA256(key, entry)` with a key in a file of its own (`VERA_AUDIT_KEY_FILE`, default `<config home>/audit/<tenant>.key`, 0600), so someone who can write the audit file but not read the key cannot forge or re-chain it. The service and `veractl config` both append, under a lock on the file that re-reads the last line, so two writers make one chain. An entry records the user id of the actor.

One JSON line per event (`<state>/settings/audit.jsonl`, 0600, appended and fsynced): sequence, time, who (email, user id), what
(`change`, `undo`, `credential.set`, `credential.remove`, `secret.read`, `secret.set`, `secret.create`, `apply`, `read`/`change` denied), the target (a commit, a credential
name), how it ended (`ok`, `denied`, `refused`, `failed`) and names and counts as detail. Each line carries the hash of the one
before it, so a deleted or edited line is a break the Settings area shows (`GET /v1/audit` returns `chain`). A value is never
recorded: not a credential's, not a setting's (the commit holds those).

## API

Loopback (`127.0.0.1:<settings.port>`, default 8328; any other `SETTINGS_HOST` also needs `SETTINGS_ALLOW_NON_LOOPBACK=1`),
JSON, bodies at most 4 MB and never logged, responses never cached. `Authorization: Bearer <key>` and `x-vera-identity` on
every `/v1` call, `POST /v1/sign-in/callback` excepted, which takes the bearer alone.

| | |
| --- | --- |
| `GET /health` | liveness, no auth |
| `GET /v1/state` | `{ revision, config, credentials[], jobs[], capabilities[] }` |
| `GET /v1/file?path=` | `{ path, exists, content }` of a `prompts/` or `legal/` markdown file, for the editor |
| `GET /v1/image?path=` | `{ path, exists, type?, base64? }` of a `brand/` image, for a voice's picture; answered with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` and `Content-Disposition: inline; filename="<basename>"` (the head's proxy passes those three on for this route only) |
| `GET /v1/face` | `{ style, looks }`: how the faces are drawn and what each voice wears, by voice id, for any signed-in person; `{}` where the file has none (`features.face` off) |
| `GET /v1/tools` | per server, its tools and each one's cost in the eager budget (from the tenant's `tool-costs.json`), plus LibreChat's own two; read only |
| `GET /v1/initiative` | `{ on, everyMinutes }`: whether Vera's own rounds are on and how often she looks, for any signed-in person |
| `POST /v1/agents/tools` | `{ tools: { <server>: [{ name, readOnly }] } }` -> `{ servers: { <server>: { reads, prepares, judged, denied, writeOnly?, about? } } }`: of the connector tools listed, what a person's own agent may use (`about` is the catalog's one line on the connector) ([levels](../head/new-chat.md#agents-of-a-persons-own)); a server the caller does not reach is not answered |
| `POST /v1/agents/call` | `{ server, tool, args, readOnly, level }` -> `{ allowed }`: whether an agent at that level may make this call |
| `GET /v1/schema` | the tenant JSON Schema (`tenantJsonSchema()`) with `x-vera.{label,help,group,restart,services,editable,capability}` on every property |
| `POST /v1/changes` | `{ ops, files, credentials, expectedRevision, note }`: ops are `{op: set\|unset\|append, path, value}`; a stale `expectedRevision` is a 409 |
| `POST /v1/people/end-access` | `{ email }`, `users.manage`: the file's half of ending a person's access, asked by the head's `POST /api/tenant/people/end-access` once it has locked the person out (not in the head's proxy list). One change of kind `access`, made as the caller, subject "Access ended: <address>": the address leaves every `roles[].members` and the inbox senders that deliver to it (the last sender stays without the address). Refused for the owner, the caller and anyone who holds more than the caller; `{ unchanged: true }` when nothing lists the person any more. Audit action `access.end`. History shows it without an Undo (`docs/administer/multi-user.md`, "Ending a person's access") <!-- external --> |
| `POST /v1/people/change-address` | `{ email, newEmail, dryRun?, vouched? }`, `users.manage`: the file's half of changing a person's address, asked twice by the head's `POST /api/tenant/people/change-address` (with `dryRun: true` first, which judges and writes nothing, then for real). One change of kind `access` made as the caller, subject "Address changed: <from> to <to>": every slot of `src/tenant/address-slots.mjs` that holds the old address moves (`access.owner`, `roles[].members`, `voices[].owner`, `servers[].owner`, `inbox.senders[].email`, `models.providers[].grants[].who`, `secrets.*.owner` and `secrets.*.grants[].person`), and the owner records of the browser profiles this service made (`browser-profiles.json`, which the broker reads too) move with it and are given back when the commit does not happen. Judged under the lock: 409 `not_listed` (the file names no one with that address), 409 `taken` (it already names the new one), 409 `sync_account` (the address of the account the syncs sign in with, kept in `librechat-login`), 422 `same_address`; 403 for the owner's address unless the caller is an administrator and for anyone who holds more than the caller. When the person owns voices, servers or keys it also needs `settings.write` and `secrets.write` (or an administrator) unless the head sends `vouched: true` (the account at the old address exists and is renamed, or the file ties the account at the new one to the person, or an earlier attempt renamed it): it fails closed. Answers the change and `userIds`, the head accounts the file ties to the person (`inbox.senders[].userId`, `access.ownerUserId`); `{ unchanged: true }` once the file has moved. Audit action `access.change_address`. History shows it without an Undo, and, because it moves what is a person's own (a voice, a key), as the author's alone to read (`docs/administer/multi-user.md`, "A person's address changes") <!-- external --> |
| `GET /v1/sign-in` | `{ owner }`, and for the owner of an installation with company sign-in `redirectUri`, `clientId`, `secretSet`; needs `settings.read` |
| `POST /v1/sign-in/test` | `{ clientId?, clientSecret?, allowedDomains? }`, the owner: starts a test of the sign-in (each value not given is the saved one): `{ id, url, binding }`, or `{ id }` when the provider did not answer. The head keeps `binding` in a cookie and never gives it to the page |
| `GET /v1/sign-in/test/:id` | `{ status: "waiting" \| "done", result? }` of a test the caller started |
| `POST /v1/sign-in/callback` | `{ state, code?, error?, iss?, binding }`: the provider's answer to a test, as the head received it |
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
| `GET /v1/machine/connectors` | for any signed-in person (no capability): `{ connectors: [{ name, voices: [{ id, label, client, deny, keep }] }] }`, the servers of the tenant file that are not an installation service or a browser mount, that the caller reaches, and that a voice they may use mounts (`machine-connectors.mjs`); `client` is the client a voice works for or null, `deny` and `keep` are that voice's tool lists for the connector. The head's machine relay asks it on every call, as the person a machine's key names (`docs/develop/head/machines.md`, "Machines: the connectors") |
| `GET /v1/machine/secrets?machineId=` | for any signed-in person (no capability): `{ secrets: [{ name, type, note, path }] }`, the keys that grant the caller on that machine (a personal key to its owner, a shared one to the people of its roles); never a value (`secrets.mjs`). The head's machine relay asks it, as the person a machine's key names |
| `GET /v1/secrets` | needs `settings.read`: `{ secrets: [{ name, note, type, class, path, owner, roles[], source, credential, machines[], grants[], set, updatedAt, lastRead }] }` (`machines` is the ids the grants name) for the keys the caller may see (never another person's personal key); never a value |
| `PUT /v1/secrets/:name` | needs `secrets.write`: `{ value, machineId?, note?, type?, roles?, path? }`, 201 for a new name and 200 for a replaced value: `{ name, created, set, job? }`; 409 when `note`, `type`, `roles` or `path` come with a name that exists |
| `POST /v1/machine/secrets/:name/lease` | `{ machineId, owner, ttlSec? }`: `{ name, type, path, value, lease: { id, expiresAt } }`, `Cache-Control: no-store`; 404 for a pair the key does not list, 403 when `owner` is not the signed person or the key is the installation's, 409 `not_set` without a value, 429 at 32 live leases. Audited as `secret.read` |
| `POST /v1/secrets/:name/read` | `{ machineId, owner }`: the same answer, under a 60 s lease the machine does not give back, for a client that does not know the lease route |
| `POST /v1/machine/leases/:id/release` | `{ machineId, owner }`: `{ released, lease }`, the machine gives its lease back. Audited as `secret.release` |
| `GET /v1/leases` | needs `settings.read`: `{ leases: [{ id, name, type, kind, holder, issuedAt, expiresAt, state, uses }] }`, never a value and never a lease on another person's personal key; `?state=active` |
| `POST /v1/leases/:id/revoke` | needs `secrets.write`: `{ revoked }`, ends the lease, wherever it is held |
| `GET /v1/access` | `?secret=&person=&since=&limit=`: `{ rows, keys, summary: { secrets, people }, truncated }`, who held which key and when (`keys`: what each key is, for the ones the caller may see); needs no capability for one's own rows, `settings.read` for others' |
| `GET /v1/lease-approvals` | `?state=active`: `{ approvals: [{ id, kind, secret, scope, person, state, createdAt, expiresAt, uses, lastUsedAt }] }`, one's own and, with `settings.read`, those of keys the caller may see |
| `POST /v1/lease-approvals/:id/withdraw` | `{ approval }`: ends it and the leases lent under it; its giver, or `secrets.write` for a key the caller may see |
| `GET /v1/browsers` | `{ enabled, reason?, profiles[] }`: the browser profiles of the tenant the caller may manage (see "Browser profiles and cookie import") |
| `POST /v1/browsers` | `{ name, purpose?, owner? }` makes an empty profile for `owner` (a person of the installation; default the caller); 201 with the profile |
| `PATCH /v1/browsers/:name` | `{ owner?, voices?, purpose?, label? }`: who has the profile, which voices use it,  what it is for and its display name ("Who has a browser profile and which voices use it"); `{ profile, change }`, where `change` is `{ commit, job }` when the tenant file changed and null otherwise. A body of `label` alone is the display name and answers `{ profile }` |
| `POST /v1/browsers/:name/accounts/confirm` | `{ host, account? }` a site the person says they are signed in to and the browser could not show: kept in the profile's record as a note, `{ profile }` back; 422 `bad_site` for a host that is not a site |
| `POST /v1/browsers/:name/accounts` | reads the profile's browser now for what it is signed in to (never starts it): `{ checked, profile }`; `checked` is false for a profile that is not running |
| `DELETE /v1/browsers/:name` | removes a profile made here, with its data: `{ name, removed: true }`; 409 `mounted` (a connector names it), `operators` (the tenant file's), `profile_busy` (a person is in it) |
| `POST /v1/browsers/:name/cookies/preview` | `{ text }` what an import would do: format and counts, never a name or a value |
| `POST /v1/browsers/:name/cookies` | `{ text }` puts the cookies in the profile: `{ total, landed, rejectedDomains[], domains[] }` |
| `GET /v1/health` | `{ enabled, checkedAt?, stale?, ok?, checks?[] }` (`settings.read`): the last result of the installation's own check (`features.selfMonitor`, `docs/operate/running.md`, "The installation tells you when a part stops working"), read from `<state>/self-monitor/state.json`: each part it looked at with `status` (`ok`, `broken`), the check's own sentence in `reason`, `since` and whether the owner was `told`, broken parts first; `stale` when the last pass is over five minutes old (the check is not running); `{ enabled: false }` where the feature is off |
| `GET /v1/linked-accounts` | the caller's own WhatsApp and Telegram accounts (see "Linked accounts"), each with its state read from the server (`linked`, `not-linked`, `expired`, `not-running`), who it is linked as, what the caller may do (`canLink`, `canRemove`) and the caller's own open flow; with `settings.read` every other person's too, read only (`mine: false`, the `owner`, no `as`, no flow); `may.add` (what the caller may add) and `telegram` (`needsKey`, `keyPending`, `canSaveKey`: the installation's one Telegram application) |
| `POST /v1/linked-accounts/accounts` | `{ kind: "whatsapp" \| "telegram" }` adds the caller's own account: their server (`whatsapp-<key>`), mounted on their voices, applied by a job: `{ account, job }`; needs `connectors.add_supported`; 409 `already_added`, `needs_key` |
| `DELETE /v1/linked-accounts/accounts/:server` | signs the caller's own account out, deletes its session, takes its server and door out of the configuration: `{ removed, job }`; another person's is 404 `not_found`, an administrator's included |
| `PUT /v1/linked-accounts/telegram/key` | `{ apiId, apiHash }` the installation's Telegram application, written where the render reads it; the install is rendered with it when a Telegram account exists: `{ saved, job }` (needs `settings.write` and `credentials.write`; 422 `bad_key`) |
| `POST /v1/linked-accounts/flows` | `{ kind: "whatsapp", method: "qr" \| "code", phone?, replace? }` or `{ kind: "telegram", replace? }` starts a link: `{ flow }`; 409 `already_linked`, `flow_busy`, `no_admin_key`, `needs_key`, `not_running` |
| `GET /v1/linked-accounts/flows/:id` | `{ flow }`: the QR code or pairing code (WhatsApp) or the step Telegram is at; the caller's own link only (404 for anyone else's) |
| `POST /v1/linked-accounts/flows/:id/input` | `{ field: "phone" \| "code" \| "password", value }` the answer to the step Telegram is at: `{ flow }`; 422 for a value of the wrong shape |
| `DELETE /v1/linked-accounts/flows/:id` | cancels the link: `{ flow }` |
| `GET /v1/google-accounts` | the Google accounts the installation hosts, the next free port and whether there are browsers to sign in on (see "A Google account from the catalog"); `{ enabled: false, reason }` off the compose profile |
| `PUT /v1/google-accounts/client` | `{ server, file }` the Google OAuth client file of an account about to be added, sealed by the vault: `{ saved, clientFile }`, never the text (needs `connectors.add_supported` and `credentials.write`; 422 `not_json`, `not_desktop`, `no_client`) |
| `DELETE /v1/google-accounts/client/:server` | takes that file back while no account uses it: `{ removed }` |
| `POST /v1/google-accounts/sign-ins` | `{ server, profile? }` starts the Google sign-in of a hosted account: `{ flow }` with Google's link; 409 `not_ready`, `flow_busy`, `no_email` |
| `GET /v1/google-accounts/sign-ins/:id` | `{ flow }`; reading it hands Google's redirect to the account when the sign-in browser's tab holds it; the caller's own only |
| `POST /v1/google-accounts/sign-ins/:id/address` | `{ address }` the address the person's own browser ended on: `{ flow }` |
| `DELETE /v1/google-accounts/sign-ins/:id` | cancels the sign-in: `{ flow }` |
| `GET /v1/accounts` | `{ proxy: { state: "up" \| "down" \| "off" }, services[], accounts[], keys }`: the Claude and ChatGPT accounts of the caller, everyone's for an administrator, each with its windows (see "Accounts"), and `keys`, the caller's own API keys (see "A person's own API keys") |
| `POST /v1/accounts/keys` | `{ provider, key }` adds the caller's own API key of a provider: `{ provider }`; 403 without `accounts.key`, 422 `own_key_<why>` when the provider refuses the one small call it is tried with |
| `DELETE /v1/accounts/keys/:provider` | removes the caller's own key: `{ removed, provider }`; 404 where they have none |
| `GET /v1/accounts/own-key?provider=` | what a call of the caller's on that provider spends: `{ provider, own: false }`, `{ …, own: true, key }` or `{ …, own: true, off: true, reason }`. It returns the raw key, so the askers are a closed list: the head's model client, with an identity signed for `own-key` alone, and the host services that do a job for one person, each with its own bearer and signed identity |
| `GET /v1/accounts/own-key-holders` | `{ holders: [{ userId, providers }] }`: who keeps a key of their own, ids only. The head's bearer alone; the head asks at its start to note the people its record lacks |
| `POST /v1/accounts/sign-in` | `{ service: "claude" \| "codex" }` starts the caller's sign-in: `{ state, url, expiresIn }`; 409 `sign_in_busy` while another person's is open |
| `POST /v1/accounts/sign-in/complete` | `{ state, redirectUrl }` hands the address the person pasted back to the proxy: `{ status: "wait" \| "error", error? }` |
| `GET /v1/accounts/sign-in?state=` | `{ status: "wait" \| "ok" \| "error" \| "cancelled" \| "confirm", error?, accountId?, account?, canShare? }`; `ok` only once the account is the caller's; `confirm` when it is held by someone else |
| `POST /v1/accounts/sign-in/confirm` | `{ state, choice: "move" \| "share" \| "keep" }` answers a `confirm` (see "An account already held") |
| `DELETE /v1/accounts/sign-in?state=` | closes the caller's open sign-in |
| `DELETE /v1/accounts/:id` | removes an account (the id, URL-encoded, is the proxy's credential name): the caller's own, or anyone's for an administrator |
| `PUT /v1/accounts/:id/access` | `{ name?, grants: [{ who, models }] }` an administrator names the account and says exactly who uses it and with which models: `{ id, name, grants }` |
| `GET /v1/accounts/choices[?person=]` | `{ person, role, proxy, groups, voices, chosen }`: the model picker of the caller, one group per account or key they may use, `voices`, `{ <voice id>: reference }`, the model each voice on a plan, or with a model they chose, answers them with, and `chosen`, the voices of those whose model is their choice (both empty in a preview); an administrator may name a `person` (email) to read theirs exactly as they get it, anyone else is 403 |
| `POST /v1/accounts/models` | `{ jobs: [{ job, chat?, own?, kept?, account?, talking?, route? }] }`, up to eight: `{ answers }`, what `model` answers for each, in one question for a turn (its voice, summaries, title). A job that names no `chat` after one with `talking` takes the model that voice was answered |
| `GET /v1/accounts/jobs` | `{ proxy, models, chatProvider, jobs }`: the caller's own list of every kind of work, what Settings, Your models draws. Each job carries what `model` answers for it (`ref`, `source`), `stopped` (`{ reason, service? }`) or `paused` (`{ resetsAt }`), their choice (`chosen`) and why it is not the one running (`refused`: `gone`, `not_held`, `account_unavailable`, `proxy_unreachable`, `cannot`), what it runs on without it (`automatic`) and what they may choose (`options`). Nobody reads another person's |
| `PUT /v1/accounts/jobs` | `{ job, ref }` sets the caller's own model for one job, `ref: null` goes back to automatic; a model they may not use for it is 403, a job nobody chooses (the initiative engine) 404; answers the list |
| `GET /v1/accounts/model?job=&chat=&own=&kept=&account=&not=&talking=1&route=1&background=` | the model a job of the caller's runs on: `{ job, ref, source }` (`person`, `administrator` or `automatic`), or `{ job, ref: null, reason }` (`no_model`, `no_capable_model`, `account_unavailable`, `proxy_unreachable`). `job` is an id of `modelJobs`; the caller's stored choice for it goes first; summaries and scheduled chats nobody chose a model for answer `{ job, ref: null, source: "follows" }`; `chat` the model their conversation runs on (its provider comes first), `own` the model of its voice (on an API key it needs no grant; read only where a voice the caller may talk to has it, and not for a `voice:<id>` job, whose own voice counts), `account` the one picked with it (the only account of its plan that counts, like a plan with the switch off), `not`, repeatable, a model that may not be picked, whichever provider serves it; `talking=1`, a chat with the voice the job names (a delegated voice answers on its strong model, and the administrator's model or the best of theirs is picked even when its account is signed out, answered with `reason: account_unavailable` beside `ref`, so the turn says so and nothing moves it to another plan; while the proxy does not answer the reason is `proxy_unreachable`); `kept`, the model Vera picked for this chat, answered with `source: chat` while the caller may use it. With `route=1` an answer on a plan carries `route`, what `route` answers for it, so asking for the model and for its accounts is one request. A missing or unknown job is 400. With `background=1`, for work nobody is waiting for, a job whose plan accounts are all above 80% of a window answers `reason: "window"` with `resetsAt` (null when no window names one). The host services that do a job for one person (websearch, skills, projects) open this route and the next with their own bearer and an identity signed for their audience; `job` is then theirs, whatever the query says. |
| `GET /v1/accounts/next?service=` | `{ service, accountId, accountLabel, reason, windows }`: the account the caller's next turn on the service tries first |
| `GET /v1/accounts/route?service=&model=&account=` | the head's read before each request of a turn: `{ service, autoSwitch, accounts: [{ id, prefix }] }` in the order to try, only the accounts that grant `model` (no `model`: any grant), the one named by `account` first and alone when the person turned the switch off. With no usable account it also carries `unavailable: [{ id, label, state, resetsAt }]`, the accounts the person holds for that model that the proxy does not report as working (`expired`, `disabled`, `error`) and the reset of a used-up window when one is cached (else `null`), so a refusal names the account instead of saying none is given; `[]` when none is held. With `background=1` no account above 80% of a window is named, and `waiting: { resetsAt }` says when that leaves none. The host services of the row above open it with their own bearer too (`account` is ignored then). |
| `GET /v1/accounts/preferences` | `{ preferences: { claude, codex } }`, each `{ autoSwitch, account }`: the caller's own switch between their accounts; nobody reads another person's |
| `PUT /v1/accounts/preferences` | `{ service, autoSwitch?: boolean, account?: string \| null }` sets the caller's own: `{ service, autoSwitch, account }`. An account the caller does not hold of that service is 404 (nobody learns it exists) |
| `GET /v1/storage`, `POST /v1/storage/test` | where the files are kept (file-storage.md, "From Settings"): whether the caller is the owner, what of the key is saved (the id masked), the count of files per store; and the test of a bucket or container, saved or not, for the owner alone. The head adds `x-vera-files`, that count, to this and to a change or undo that can move the store |
| `GET /v1/backups`, `POST /v1/backups/run`, `PUT /v1/backups/settings`, `GET /v1/backups/key` | the owner's backup (see "Backup"): state, start (202, with the key once on the first), directory and schedule, the key again; the installation's owner only, 403 for anyone else |
| `GET /v1/updates`, `POST /v1/updates/check`, `POST /v1/updates/run`, `POST /v1/updates/rollback` | the Updates area (see "Updates"): what runs, the newest release and whether it is newer, the last update's progress (`update.phase`, `outcome`, `agentsRunning`), a fresh look at the registry, an update to the newest or `{ to }` (202), a rollback (202); `settings.write`, 403 for anyone else; 409 `busy`/`unsupported`, 400 for a release that cannot be reached from here |
| `GET /v1/logos/connector/:name` | the picture of a connector (bytes, `image/*`, served with `nosniff` and a policy that loads nothing): the icon its server declares in `serverInfo.icons`, else its host's favicon; 404 when there is none (see "Logos") |
| `GET /v1/logos/site/:profile/:host` | the favicon of one of the sites a browser profile is signed in to (a `host` of `accounts[]` in `GET /v1/browsers`), for whoever manages the profile; 404 for any other host |
| `POST /v1/connectors/test` | `{ url, key? }` (`connectors.add_custom`), `{ catalog, key? }` (`connectors.add_supported`) or `{ server }` (`settings.write` or the capability of its kind; its outcome is its last check) does the address (a catalog entry's, or a saved connector with its saved key) answer like an MCP server: `{ ok, status?, tools?, code?, reason? }` |
| `GET /v1/connectors/catalog` | `{ entries[{ id, name, summary, access, url, host, auth, readTools, voices, check: { tool, arguments, noun }, added[] }] }` (`connectors.add_supported`): the products the catalog supports (see "The connector wizards") |
| `POST /api/tenant/connectors/postgres/test` (the head's, not this service's: `docs/develop/fork.md`) | `{ connection, readOnly? }` proves a PostgreSQL connection through the real database server before the connector is saved; it asks this service for the catalog (`connectors.add_supported`) as the person before it runs anything |
| `GET /v1/connectors/catalog/:id/logo` | the product's own logo of an entry (bytes, served inert like the other logos); 404 for an unknown id |
| `POST /v1/connectors/discover` | `{ url, key?, header?, scheme? }` what is at the address and how it signs in: `{ ok, host, checks[], auth, server, tools, proposal, logo }` (`connectors.add_custom`); a probe that fails is an answer, never an error |
| `POST /v1/connectors/proposal` | `{ tools: [{ name, readOnly: true \| false \| null }] }` (at most 300) what each tool would do by default: `{ proposal: { [name]: "free" \| "asks" } }` (`connectors.add_custom`; pure) |
| `POST /v1/connectors/:name/classify` | `{ readTools, expectedRevision }` sets which tools of a custom OAuth connector just added run freely, once: a change's answer; 403 or 409 when nothing waits for it (`connectors.add_custom`) |
| `POST /v1/connectors/:name/seen` | somebody looked at what a connector changed (`toolWatch` of the state: the rules that match nothing and the tools nobody sorted, `docs/develop/write-approval-gate.md`): `{ ok: true }`, 404 when there is nothing to look at; `settings.write`, since it takes cards away from everyone, and a person's own connector is its owner's alone |
| `POST /v1/connectors/:name/check` | `{ ok, tools?, asks?, code?, reason?, call?: { ok, count? } }` records a connector's last check: `{ ok: true, check }` (`settings.write` or the capability of its kind; the head's own check route posts it, never a browser) |
| `POST /v1/models/test` | `{ provider, model? }` (a saved provider: its stored key) or `{ kind, baseURL?, model, key }` (a draft: the typed key, not kept) one tiny completion to the provider and the models it lists: `{ ok, status?, latencyMs?, code?, reason?, models?[{id, label?}], modelsListed }` |
| `POST /v1/models/refresh` | `{ provider? }` reads the model list of every provider that has one (or one) now: `{ providers: [{ id, ok, code?, listed?, added[], gone[] }], catalog }` (see "The model catalog") |
| `POST /v1/models/plan` | `{ service: "claude" \| "codex" }` the models that plan offers, read from the subscription proxy before any provider for it exists: `{ service, ok: true, models: [{ id, label? }] }` or `{ service, ok: false, code, models: [] }` (`settings.write`, read only: no audit entry, nothing recorded) |
| `POST /v1/models/catalog` | `{ action: "hide" \| "show" \| "seen", provider, models[] }`: what an administrator does with the models nobody enabled; `{ changed, catalog }` |

Errors are `{ ok: false, code, message, problems[] }` with the status that fits (400 shape, 401 key or identity, 403
capability or policy, 404, 409 conflict or stale, 413 size, 422 invalid or would not render). An unexpected error is `500` and
a fixed message; the detail goes to the service log.

## Accounts (the subscription proxy)

The installation's Claude and ChatGPT (Codex) subscription accounts are a pool: an administrator connects any number and gives each
to one or more people, a person may still sign in to their own, and a turn on a `subscription` provider is routed only across the accounts
given to the person whose turn it is (`docs/operate/subscription-proxy.md`). The accounts live in the
subscription proxy (CLIProxyAPI, a container of the compose project); `src/services/settings/accounts.mjs` is the one place that decides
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
may spend it: a `<who>` is the email of the verified session, `role:<name>` or `service:<id>`, a bare one with every model, `{"w","m"}` with a subset of model ids; `n` is the name the administrator gave the account; an empty `g` is an account nobody spends. A `v: 2` note (emails only) reads as every model. A note that is not a pool note is an unassigned account. An account
with no note is **unassigned**: administrators see and may remove it, no one else sees it, and no turn is ever routed to it. The prefix is
never in an answer a browser can read, a log or the audit trail (`route` is the head's call alone and is not forwarded to a browser).

**The memory role is a holder too.** An account's `g` may also hold `service:memory` (`ACCOUNT_SERVICE_IDS`; the role that pays for the group's archive on the compose install, `docs/develop/servers/hindsight.md`), next to people's emails and `role:<name>`: `PUT /v1/accounts/:id/access` takes it in `grants[]` (every model only), and the administrator's `GET` answers
`serviceHolders[]`, so the panel can offer it next to the people. Nobody's email matches it, so it routes no person; the memory gate reads the proxy's credential list with the management key and spends the accounts that name it with each account's own prefix
(`src/providers/service-subscription.mjs`, `docs/operate/subscription-proxy.md`, "The memory role holds an account"). A person's own archive, like every other job done for a person, spends that person's accounts; `GET /v1/accounts` tells an administrator in `memoryWaiting[]` whose memory waits for want of one, and the gate's cleanup and relay ask `/v1/accounts/model` and `/route` under `MEMORY_GATE_KEY` for the `memory` job. The holders `service:skills` and `service:research` of earlier releases are read as not there, and the next save of an account drops them.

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

**The pool.** An administrator (`users.manage`, the capability that already decides who holds which role: giving an account is
giving a person access) connects any number of accounts with the same sign-in and gives each one to people:
`PUT /v1/accounts/:id/access { name?, grants }` sets exactly who uses the account and with which models: each grant is `{ who, models }` with `who` a
lowercase email, `role:<name>` (a declared role, or `role:member` for everyone in no declared role) or `service:<id>`, and `models` `["*"]` (every model) or model ids the plan's providers
list (a bare string in `grants` is that who with every model; at most 200 grants; the previous holders who are not named lose it on the next turn). The account is restamped with its own prefix
and a v3 note `{o,e,v:3,n:name,g:[who | {w,m}]}`; `name` is what the administrator calls the account (at most 80 characters, left out keeps it, `null` clears it). A v2 note (`g` = emails)
reads as "these people, every model". A person may hold several
accounts per service and an account may have several holders, each with their own models. The list for an administrator carries `grants[]` and `name` on each account, `people[]` (the owner and
every role's members) and `roles[]` to pick from; a person's list has `name` and `given` (it is given to them) and never `grants`.

**Models per account.** `route` is asked for the model of the turn (`model`, the unprefixed id the head is about to send): it returns only accounts whose
grants for the caller (their email, or the role they hold) include that model, so two people on one account use different models and a model nobody grants the caller is refused with the
usual no-account answer; an administrator spends a plan account only if it is given to them. `account` is the plan account the person picked with the model (the stored reference `<provider>/<model>#<account>`):
it goes first, and alone when the switch is off; one that does not grant the model is ignored. `choices` is the same rule drawn as the picker: `modelChoicesFor` (`src/providers/model-access.mjs`) lists, in provider order, one group per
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
and its first is the route's first once they are cached. Only accounts in state `ok` count; when none is left, `unavailable` names the held ones that are not `ok`. The proxy being off or down is 409 `proxy_off`
or 503 `proxy_down`, never an empty list that looks like "no account".

**The switch.** Per person and per plan (`claude`, `codex`) there is a preference `{ autoSwitch, account }`, kept by this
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
windows on its own timer for the alerts (`docs/develop/usage.md`, "Limit windows").

**`proxy.state`.** `off` when `features.subscriptionProxy` is off or the management key file is not there (nothing is listed, no sign-in
starts: 409 `proxy_off`), `down` when the proxy does not answer (503 `proxy_down`), else `up`.

**Audit.** Every mutation, refused or done, is an entry: `account.signin.start` (target the service; `denied` when the role reaches no
model of it, `refused` when another sign-in is open or the proxy is off or down), `account.signin.complete`, `account.signin.done` (made
by the service for the person: target the account, outcome `ok`, `failed`, or `refused` with reason "held by someone else" when it asks),
`account.signin.confirm` (target the account, detail the choice), `account.signin.cancel`, `account.give` (target the account, detail its
service and the emails it is given to) and `account.remove` (target the account, detail its service and owner's id). The address a person
pastes carries a one-time code and is never recorded. `route` and `next` are reads, not entries.

## A person's own API keys

`own-keys.mjs`. A person whose role holds `accounts.key` adds their own key of a provider of the kinds `anthropic`, `openai`, `google` or `openai-compatible` whose models their role reaches. It is tried with one call to that provider's own address (a redirect is not followed) and refused with the reason, never the provider's words. It is kept in `<credential root>/own-keys/`: `<user id>.<provider id>.secret`, sealed by the vault and bound to the person and the provider, and `own-keys.json`, which holds no key: user id, address, provider, when it was added, and the kind and address of the provider then. A key whose provider's kind or address has changed since is off.

While a key is on, `choices`, `model` and `jobs` offer the person every model of the provider (the group carries `own: true`), and `own-key` hands the key to the head's model client and to a service doing their job, at each call. Off (the permission gone, the provider moved) refuses those calls until it is removed. `GET /v1/accounts` answers `keys: { offered, mine, holders? }`; `holders`, in an administrator's answer only, is the addresses of the others who have a key, and nothing else about it. Erasing a person removes their keys first; the secret census lists each one, so `vault rekey` moves it. Audit entries (`account.key.add`, `account.key.remove`) name the outcome, never the provider or a key: the trail is the administrators' to read.

**A person account** (in a team, not in the installation; an identity with `outside`) is offered the product's own vendors (`src/providers/own-vendors.mjs`: Anthropic, OpenAI, Google, at their own addresses) instead of the tenant file's providers, needs no `accounts.key` permission, and is filed under the address it is named by. With an identity signed for `own-keys` it reaches `GET /v1/accounts` (its keys and the vendors, no account), `POST /v1/accounts/keys` and `DELETE /v1/accounts/keys/:provider`, and nothing else of this service; `own-key` answers it with its vendor key.

## Linked accounts

Each person's own WhatsApp and Telegram are added, linked and removed from the Connections page, Connectors tab: Add, WhatsApp or Telegram (catalog entries of `auth.kind: messaging`), then the pairing steps; a linked one is a row of the person's connectors with its state and Link again and Remove. Settings, Connectors keeps a read-only overview of everyone's accounts with an Owner column (and the Telegram application form for an administrator). An account is a server with `hosted: { kind: openwa | telegram, account }` and an `owner` on a compose install (`docs/operate/running.md`, "The services"; `docs/develop/servers/openwa.md`, `docs/develop/servers/telegram.md`); a server that is not hosted keeps the old by-hand steps. `src/services/settings/linked-accounts.mjs` is the whole of it; adding and removing are the service's own `change` (`internal`, with a `plan` that stamps the owner and mounts the server as `planOps` does for any connector of a person), so schema, commit as the person, apply job and audit are the usual ones.

**The state is read, not remembered.** Every read of the list asks the server: OpenWA's own session of the account (found by its name, never another person's; `ready` is linked, with the phone it is linked to; `disconnected`, `failed` or `action_required` on a session that had a phone is expired; no answer is "service not running"), and for Telegram `get_me` through the gate with the person's own bearer (linked as the username); when it does not answer, a session file in the person's directory of the volume means expired, none means not linked, and a container that is not running is "service not running". A page that was reloaded finds its own open flow on the row and takes it up.

**Capabilities.** A person links, links again and removes their own account and nobody else's, whatever role anyone holds (another's is "not found"); adding one takes the kind's permission ("Connecting one's own accounts" below); seeing everyone's is `settings.read`; saving the API id and hash is `settings.write` and `credentials.write`. A refusal is a 403 and an audit entry (`denied`) with no value in it. Each account has its own open flow, so one person's link never blocks another's, and nobody can read, answer or cancel another's (404). A flow ends after 10 minutes.

**WhatsApp** calls OpenWA's REST API on `127.0.0.1:2785` with the installation's key (`hosted.adminKeyFile`, made by the service when the first account is added; without it the row says the account cannot be linked, `blocked: "no-admin-key"`). It finds the person's session by the account's name (or makes it, after checking that no session of that name belongs to somebody the tenant file does not know), starts it and, on every read of the flow, looks at the session: `qr_ready` gives the QR PNG OpenWA draws (it rotates about every 20 seconds, so the page reads the flow every two seconds and the service fetches the current one each time; only a `data:image/png;base64,` value is passed on), or, for linking with a phone number, a pairing code asked of OpenWA once the session can pair (`POST /sessions/:id/pairing-code`, retried while it answers 409); `ready` is linked. On a first link (or when the session is a new one) an operator key named `mcp-<account>` and limited to that session is minted, written to the credential the server's `servers[].auth.ref` names (sealed by the vault) and the install rendered (a job without the closing doctor). A linked account is linked again only with `replace: true`, which unlinks it first.

**Telegram** signs in with `sidecars/telegram/pair.py`, run with `docker exec -i vera-telegram-login python -u -c <script>` (the install's idle container on `telegram-mcp`'s image, user, volume and API id and hash; the settings guard already allows an exec into a container of the project and nothing else). The script's stdin and stdout are the whole interface (one JSON object per line), and what is typed, the number, the code and the two-step password, goes to that stdin and is dropped: it is in no view, log, audit entry, job, argument list or query. The steps are number, code, password (only when the account has two-step verification) and check (a real count of the account's conversations, capped at 500). The login is made under a session name of its own and moved over the real one only after Telegram accepted it (and the account is the one `hosted.expectedUsername` names, when it names one), so a login that is refused, abandoned or for the wrong account never touches the session a process runs on, on the person's own session (`docker exec -e TELEGRAM_SESSION_NAME=/app/data/<account>/telegram`); the account's own process then starts on it by itself and the flow ends only when `get_me` answers. A refused number, code or password keeps the step open (`errorCode` on the flow); a wait Telegram imposes ends the flow with `errorCode: "wait"` and its seconds.

**The API id and hash.** With none held (the two files `hosted.apiIdFile` and `hosted.apiHashFile` name, under the credential root), the wizard begins with a step of four lines on my.telegram.org and two fields, the person's own values (the product ships none). They are written there by `PUT /v1/linked-accounts/telegram/key` (0600, never returned, logged or audited) and the install is rendered and started with them, without the closing doctor, which would fail on the one thing that is not there yet.

## Setting up Vera Code

What an administrator sets up of Vera Code that is more than editing a value of `code` (`src/services/settings/code-setup.mjs`). Each takes
`settings.write`, `credentials.write` and `users.manage` together, is asked only with `features.code` on (turned on by an ordinary change),
and is one change of the tenant file that the service writes itself: the caller sends values, never a path, a credential's name or a file.
The same schema and scratch render as every change run before anything is saved, so a change that would leave the file unable to load is
refused. A value is sealed in the vault, goes to the code service's own copy of its credentials, and is never answered or audited.

| `POST` | Body | Checked first | Writes |
| --- | --- | --- | --- |
| `/v1/code/linear` | `{ clientId, clientSecret, webhookSecret }` | each one line with no spaces | the Linear installation and its `VERA_CODE_LINEAR_*` credentials; again, only the values |
| `/v1/code/github-app` | `{ appId, privateKey }` | an RSA PEM that GitHub takes for that App (`GET /app`) | `code.githubApp` and `VERA_CODE_GITHUB_APP_KEY` |
| `/v1/code/projects/:id/token` | `{ value }` | the token reads each repository of the project and may write it | `VERA_CODE_TOKEN_<ID>_<hash>` and the project's `credential` |
| `/v1/code/voices` | `{ voices }` | the voices exist | the `code` server with `CODE_API_KEY` (made once, random), mounted on those voices; with none, the server is taken out |

Whether a token may write is told by asking GitHub for a branch at a commit that does not exist, which creates nothing: 422 where the token
may write, 403 or 404 where it may not. Reading the repository would not tell, since GitHub answers a fine-grained token with its owner's
permissions. The private key is the one credential that may have lines.

Their credentials are named `VERA_CODE_...`, a family no connector or provider can create, so none of their keys is ever replaced from here.
A change from the head that would make a connector or a model provider share a credential with `code` is refused, a key of `code` is lent to no
machine and no run, and a `VERA_CODE_` entry nothing names is kept out of the head's environment. Removing or replacing the App takes its
key's entry with it.

## The model of every job

The Models and accounts area has one table of every job that calls a model (`docs/self-host/tenants.md`, "The model of every job"), under three captions:
who answers (each voice), behind a chat (titles, approval cards, quick prompts, summaries) and by itself (web research, learned skills, memory).
One row per job: its name and what it does, the **model** it is on with whether that is Vera's default or chosen, **who pays**, and the actions.
Change opens the row on the picker (`research` offers only the providers whose own search tool a service can call, `anthropic`, `openai`, `google`
and `subscription`, with a line saying so); Use default, on a chosen row, is an `unset` of the job's path. A voice's own page offers the same
for `voices[].model`. A change is judged by the same rules as every `models` edit: a job's model is one a provider lists, and a provider or
model a job still names is not removed ("the learner model still uses claude/haiku, but ...").

The state answers `modelJobs` to whoever may read the settings: one entry per job (each voice, each service, memory), with the `path` that names its
model in the file, `chosen` (what the file names, absent when it names none), `fallback` (the default, `null` when no listed model can do the job),
and, for a delegated voice, `direct` (what it answers with when talked to). Each entry also says how its row is drawn (`group`, the `name`, `help`, `note` and `stops` locale keys, who pays, the service holding accounts, the provider kinds allowed, the job it follows), so a new kind of work is a new entry and no change to the page. It is computed by `src/providers/model-jobs.mjs`, the same code the
loader uses. For one person the same module picks among what they may use (`resolveModel`, "The model of a job, for one person" in `docs/self-host/tenants.md`), and
`GET /v1/accounts/model` is how the head asks.

"Who pays" is read, not edited, on the row: for an API-key provider it says "the provider's key" and names the provider; for a `subscription` provider it
lists the accounts whose holders include `service:<id>`, with the same "Manage" button as the accounts table (the panel lists the services next to the people
and saves through `PUT /v1/accounts/:id/access`); a service whose model is on a plan with **no** account given to it carries a warning on its row and an item
in "Una cosa richiede la tua attenzione", because its calls fail closed (the learner skips, research answers a tool error). `titles` shows "the person
whose chat it is": a title is made inside that person's own turn, so no account is given to it.

## Backup

The owner's Backup area (`access.owner`, never an administrator: a copy holds every credential and the vault key) runs the same code as `veractl backup` (`src/install/backup`,
`docs/operate/running.md`, "Backup and restore"), in this service, which already holds the daemon's socket and the administrator's home. `src/services/settings/backups.mjs` adds what a button needs:

- **Where copies go**: `dir` (default `<administrator's home>/backups`), any absolute directory of the machine except the system's and the one that holds the installation's keys. A directory under the
  administrator's home is written directly; any other is written through a throwaway container that mounts it (a bind mount, so a directory that does not exist is refused and never made as root) as
  uid 1000, which is why it has to be writable by that user. A copy is written as `<name>.part` and renamed when it is whole.
- **The key**: made on the first run (`<config home>/backup/<id>.key`, 0600, 32 random bytes as 64 hex characters), shown once in the answer to that run (`newKey`), readable again by the owner from
  `GET /v1/backups/key` (audited), and in no copy. A schedule cannot be turned on before it exists.
- **A schedule**: `every` `off`, `day` or `week` at `at` (HH:MM, the service's local time, UTC in the container), `weekday` (0 is Sunday), and `keep` (1 to 60): after each copy the newest `keep` are kept and
  only files named like a copy (`vera-<id>-<UTC stamp>.asbk`) are ever removed. One timer, re-armed after every change and run; a run that cannot start is the next one's to retry and is on the audit trail.
- **One at a time**: `POST /v1/backups/run` answers `202` with a job id (`409 busy` while one runs); the page follows `running.phase` (an id: `starting`, `database`, `files`, `closing` or `pruning`, which the page words in its own language) and `last` in `GET /v1/backups`. A failed copy leaves nothing that looks like one.
- A box that is not a compose installation (no `compose.env`) answers `supported: false` with the reason.

## Updates

`src/services/settings/updates.mjs` is what the Updates area talks to. It shows what the installation runs and, from a look at the registry every six hours (and "Check again"), whether a newer release exists; it starts an update or a
rollback and shows how it goes. It starts nothing itself: an update replaces this service, so the service asks its Docker guard for one updater container (`src/install/update/helper.mjs`; `docs/operate/running.md`, "From Settings") and
reads the file that container writes, `<state>/update/status.json` (`phase`: `starting`, `pulling`, `preparing`, `services`, `head`, `checking`, `switching`, `draining`, `agents`, `done`; `outcome`: `running`, `done`, `rolled-back`,
`failed`, `waiting`). A status with no heartbeat for three minutes is reported as failed. The refusals a person can fix are answered to the request (an update to a release that is not newer, one that does not exist, a version that is not
a version), not as a failed status a moment later. Whoever holds `settings.write` may; the Settings service is on a box that is not a compose installation answers `supported: false` with the reason. The registry login is the
credential the installer kept (`registry-login`), never one typed in the page.

## Browser profiles and cookie import

The guided browser flow in the Settings area lists the profiles the tenant owns, makes a new empty one, and puts a cookie export
(from a browser the person is already signed in to) into one. The service does the checking and the bookkeeping; the harness does
the browser part through `browserProfilesFor(tenant)` (`list`, `create`, `importCookies`, `remove`: `src/browsers/profiles.mjs`).

**Which profiles are the tenant's.** The ones a connector of the tenant mounts (a server named `browser` or `browser-<x>` whose
`--browserUrl` names the profile's debugging port; its owner is that server's `owner`, else `access.owner`, else nobody) and the
ones this service made (`browser-profiles.json`, above). A profile of the machine that is neither is never listed, described or
reachable: asking for it is a 404, the same answer as for one that does not exist. A caller without `settings.write` sees only the
profiles they may manage.

**`GET /v1/browsers`** (needs `settings.read`) answers `{ enabled, reason?, canCreate, profiles: [{ name, kind, owner, mine, purpose, voices, state, mounted,
createdHere, headed, challenges7d, accounts, sites, accountsCheckedAt, imported, canManage }] }`. `headed` is whether the profile is in `containerBrowser.headed` (its Chrome stays headed), `challenges7d` how many bot challenges it met in the last 7 days ("A profile that keeps meeting challenges", below). `state` is `up`, `down` or `signing-in` (a person is in the profile: a login or
a handoff holds it). `accounts` is what the profile is signed in to, in words: first what was detected from the
browser (`source: "detected"`; a site the product cannot name has `unknown: true` and its host as `label`; "What a profile is signed in to", below), then what the
profile's own list names that detection did not find (`["Google (name@example.com)", "AWS"]`), made by
`src/services/settings/browser-accounts.mjs` from the profile listing's structured `services` field (`<service>` or `<service>:<account>`, a
list the box's registry keeps: a note somebody keeps, not a check this service makes). A service shows by its name, and its account only when it is an email
address: a handle, workspace id, host name or URL after the colon is dropped, and an entry that is not shaped like a service name is skipped.
`kind` is `operator` (the tenant file's) or `made` (made here); `voices` are the ids of the voices that use it; `sites` are the host names of `accounts` that have one; `purpose` is the line the person who has the profile wrote (`PATCH`), or null. The registry's own `purpose`, the operator's free-text notes (credential paths, account numbers, endpoints, cookie names), is in no answer of this
service and no part of the head: an administrator reads it on the box (`chrome-profiles list`). What a voice is told of a profile is a different, safe line (`docs/develop/servers/browser.md`, "Telling a voice which profile is for what"). A profile with no `services` entry reads as signed in to nothing. `imported` is the last import (`{ at, domains[] }`) or null. `canCreate` says whether the caller may make a profile (`browsers.add`, which `settings.write` and `browser.use` hold). A harness that has no browsers (`harness: none`, the
container harness without a `containerBrowser` block, a machine with no profile registry) answers `enabled: false` and a plain
reason, never an error.

**`POST /v1/browsers`** makes an empty profile and never starts it. `settings.write` may name an `owner` (an email; default
themselves); a person who holds `browsers.add` without `settings.write` makes one for themselves whatever `owner` says (it is theirs, and managing it is `browser.use`). A name that exists anywhere in the
profile registry is a 409 `taken`, one that is not lowercase letters, digits and dashes (2 to 32, starting with a letter) a 422
`bad_name`. On the container harness a profile is a volume of its own, made here and listed beside the tenant file's voices (`docs/develop/servers/browser-container.md`, "Profiles made from Settings"); a name with a double dash is a `bad_name` there, and a voice's name is `taken`. A harness that has no browser at all answers 409 `not_enabled`.

**`DELETE /v1/browsers/:name`** removes a profile that was made here and everything of it. It needs the same right as managing the profile (`settings.write`, or `browser.use` on one's own); a profile that is not the caller's, or does not exist, is the same 404 as for an import. It is refused with a 409, and nothing touched, when:
`mounted` (a connector's `--browserUrl` names the profile: its voice would be left pointing at nothing, so the connector is removed or changed first; the answer names the connector in `problems`), `operators` (a profile only the tenant file's mounts name was never made here: it is the operator's), or `profile_busy` (a person is signed in to it right now). Each profile in `GET /v1/browsers` carries `removable` (made here and mounted by nothing), which is what the Remove button reads. The record in `browser-profiles.json` goes with the profile, and the audit trail has `browser.remove` with the profile's name and the number of sites it held, never what it held. The profile is the browser and its egress sidecar, its network and both its volumes (`docs/develop/servers/browser-container.md`, "Profiles made from Settings"). The browser area's confirmation names the sites the profile is signed in to (`accounts` of the list) so a person sees what they are about to lose; the profile wizard calls the same route when it is cancelled after creating one.

**Cookie import.** `text` is the file as a person got it, in either format a browser extension writes (`src/services/settings/cookies.mjs`):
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
`src/browsers/cookie-inject.mjs`: an unspecified or non-secure `SameSite=None` is sent with no `sameSite`, a `__Host-` cookie goes with a
`url`, a refused batch is retried cookie by cookie) and the browser's store is read back, so `landed` is what the browser holds, not
what was sent; `rejectedDomains` names the domains of the ones it dropped.

What the import claims, and what it does not:

- **Claimed:** the cookies are in the browser's store, `landed` of `total` of them, per domain.
- **Not claimed:** that any site considers the profile signed in. The service cannot prove that. A site may have expired the session,
  bound it to the device or the address it was made on, or ask again; Google and other device-bound sessions often challenge a
  transplanted session, so an import is a shortcut that often works and a person's own sign-in (`signing-in`, a handoff) is what
  always does. The profile's `accounts` list is what the browser's store held right after the import (below), not a check that a site accepts it.

**What a profile is signed in to.** The service works it out from what the profile's browser shows of itself and keeps it in the profile's record
(`accounts`), so the Browsers area shows it with each site's logo and it is no longer whatever somebody typed. The harness's `readSession` (both harnesses;
`src/browsers/session-read.mjs`) asks the running browser for `Storage.getCookies` and `Target.getTargets` (on the container harness through the front's
`POST /cdp`) and hands back each cookie as `{ domain, name, path, secure, httpOnly, expires }` (an
explicit copy of those fields: the value is never read out of the browser's answer) and each open web tab as its address and title. Nothing runs in a page, no
request is made to a site, and nothing is read of a page but the tab list.

`src/services/settings/known-services.mjs` is the table of services the product knows by name: Google, GitHub, GitLab, Slack, Linear, Notion, Microsoft, Atlassian,
Stripe, Meta, LinkedIn, Cloudflare, X and ChatGPT, each with the hosts it lives on, the cookie **names** that mean signed in (a service whose session cookie name was not
confirmed counts any live HttpOnly cookie on its hosts whose name looks like a session) and, where an open tab shows the account, how to read it: an email in a Google tab's title,
the workspace slug in a Linear or Notion address, the workspace in a Slack title, the site in an Atlassian host. An account is a short string cut from a tab's
address or title, 80 characters at most; the tab itself is never kept. `src/services/settings/browser-signins.mjs` turns the cookies and tabs into the sign-ins:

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

**The wizard.** Adding a browser in the head is an in-area page (`?area=browsers&add=profile&step=<sites|sign-in|check|done>`, the state in the address: the name,
the purpose, the sites, the profile once made, `fresh=1` when the wizard made it, and the sites finished), not a dialog. It uses only the routes above. Step one asks for a name and the
sites and creates nothing; leaving it makes the profile (`POST /v1/browsers`). Step two signs each site in on the browser's own screen, the one the browser panel draws (`ScreenView`):
the head's `POST /api/tenant/browser/handoff` takes an optional `page`, an `http(s)` address, which `head_request_handoff` passes to the handoff so the window opens on the site's
sign-in page (on the container harness the screen door's `open` carries it as `url`); or with a cookie file, the import dialog. Step three reads the browser (`POST /v1/browsers/:name/accounts`)
and reports each site from `accounts[]`: **verified** (a detected sign-in whose account was read), **looks signed in** (a detected session whose account was not read), **confirmed** (a note the person
made) or **not signed in**. It never says "signed in" from cookies alone: a site that is only "looks signed in" is confirmed by the person with `POST /v1/browsers/:name/accounts/confirm`, which keeps
`{ host, account? }` in the record (`confirmed`, at most 40; the account is a line of at most 80 characters) and shows in `accounts[]` as `source: "confirmed"`, listed after the detected ones and
not repeated for a site whose account was detected. The person is never blocked from finishing. Cancelling after the profile was made by the wizard offers `DELETE /v1/browsers/:name`; a browser
the wizard was only opened on (from a row's Sign in) is never offered for removal. The audit trail has `browser.confirm`, with whether an account was named and never the account.

**A profile that keeps meeting challenges.** Every profile runs `chrome-headless-shell`, which sites behind Cloudflare, Turnstile or a Google login may challenge more often than a headed Chrome (`docs/develop/servers/browser-container.md`, "Headed profiles"). The browser guard already recognises a bot challenge in a read result and asks the escalation service for a handoff; the service counts each new wall per profile (`src/services/escalation/challenge-count.mjs`: a detection while that profile's handoff is open or cooling down is the same wall and is not counted again; a file of one JSON line per detection, `BROWSER_CHALLENGE_LOG` or `~/.local/state/agent-escalation/browser-challenges.jsonl`, cut to the last 7 days when it grows past 64 KiB). `challenges7d` is the count of the last 7 days, and Settings, Browsers shows it beside each profile. The switch that keeps the profile headed is a staged edit of `containerBrowser.headed` in the one bar (`settings.write`; the field's restart class is `service`, restarting only `browser-broker`, and the bar says so), not a call of this service: it is the same change any field of the tenant file makes. The Connections page, which has no bar, does not offer it. A person without `settings.write` sees the count and not the switch.

**Who has a browser profile and which voices use it.** `PATCH /v1/browsers/:name` takes `{ owner?, voices?, purpose?, label? }` and, for a caller who may manage the profile (`settings.write`, or `browser.use` on one's own), does what each field says:

- `purpose` is one line (control characters become spaces, at most 300 characters; `""` takes it back), kept in the profile's record and shown as `purpose` in the lists. It is the person's own line: the registry's notes never take its place.
- `owner` is a person of the installation (its owner, a member of one of its roles, or the owner of one of its servers; else 422 `unknown_person`). Only `settings.write` gives a profile away: anyone else is a 403 `forbidden` with `browser.update` audited as denied; naming the current owner is no change. A profile of the tenant file changes its mount's `owner`; a profile made here changes its record's, and its generated mount's too when it has one.
- `voices` is the whole list of voices that use the profile. `settings.write` chooses among all the installation's voices; a person who owns the profile chooses among the voices they may use (another is a 403) and a voice they may not use keeps what it has. The change is made to the tenant file through the Settings service's own path (`change`: the schema, the render in a scratch copy, the commit with the caller as author, the apply job, the history with an undo), as one commit: the mount's `owner` (when it moved) and the `servers` list of each voice that gained or lost the mount, with that voice's `eager`, `deny` and `keep` entries for it taken out when it loses it. A change that would leave the file unchanged makes no commit.
- A profile **made here** has a mount while a voice uses it. The first voice given makes the mount `browser-<profile>`: the shape of the tenant's first browser mount (its command, `--browserUrl` replaced by the profile's address, its `--handoff-tools` and timeout kept; the container harness's documented shape when there is none; else 422/409 `no_template` and the operator adds the first mount), `owner` and `identity` the profile's. Where the mount needs a bearer (its `BROWSER_TOKEN`), the harness derives it (`token`, as `veractl browser token` does) and it is written as the credential `CONN_BROWSER_<PROFILE>_TOKEN` (file `conn-browser-<profile>.token`) in the same change; a harness that cannot derive it is a 409 `token_unavailable` and nothing changes. The last voice letting go removes the mount and its credential. A profile of the tenant file keeps its mount whatever happens (a browser mount no voice uses does not load): its last voice cannot be taken away from here (422 `no_voice`).
- Two audit entries: `browser.update` (`fields`, the owner `from`/`to` and the voices `added`/`removed`, the commit and the job, the lengths of a purpose and a name, never the text) and, when the tenant file changed, the commit's own `browser.mount` entry with the changed fields. A refusal of the tenant change is audited as `browser.update` refused, with its code, and the record is left as it was.
- Refusals: the usual 404 for a profile that is not theirs, 403 without `settings.write` or `browser.use`, 422 `invalid` for a body that is not shaped right (nothing to change, a `voices` that is not a list of ids, a voice that is not the installation's, an owner that is not an email), 409 `conflict` when the file changed while the change was worked out.

**A display name.** A person who may manage a profile gives it a name with `PATCH /v1/browsers/:name` `{ label }` (the Rename action; at most 60 characters, control characters removed, an empty string takes it back). It is kept in the profile's record (`label`), changes nothing but what people read (the id used by containers, volumes, ports, voices and connectors stays, and nothing restarts) and does not make a mounted profile look made here. Each profile in the lists carries `label` (the stored name or `null`) and `mountLabel` (`{ it, en }`, the browser panel's name for it: its connector's title without "Chrome" and the words that only joined it, so "Chrome di Alice" and "Alice's Chrome" both read "Alice", else the connector's name; `docs/develop/servers/browser.md`, "The browser panel"); what a person sees is the stored name, else `mountLabel` in their language, else the id, with the id shown under a name that differs from it. The browser panel reads the same record (`allProfiles` in `src/services/browser-broker/profile-access.mjs`, on every refresh), so a rename shows there without a restart. The audit trail has `browser.rename` with the length of the name, never the name.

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
`{ path }` into another folder of the clients directory included) and sends as the connector says it takes it (`servers[].auth.header`,
`servers[].auth.scheme`: `Authorization: Bearer` unless the connector names others; a header the test sets itself is refused as `bad_header`). The
caller cannot aim it anywhere: the address is the configuration's, so the key goes only where the head already sends it. A connector with
no key saved answers `{ ok: false, code: "no_key" }` without a request. Refused: an unknown name (404), a connector the installation runs
(403), one each person signs in to with their own account (`auth.kind` `oauth` or `oauth-user`: 422, there is nothing to test on their
behalf; the head's check route tests those, as the person). The audit entry is the same, and the outcome is kept as the connector's last check.

A catalog entry is tested by its id: `{ catalog: "<id>", key? }`. The address, the header and the scheme are the entry's (a `url` in the body is ignored), and the key is
sent only when the entry takes one.

## The connector wizards

Two pages of the area add a connector: one from the **catalog** of the products this one supports, one **by address** for any other. The service
side of both is the routes below; the pages are in `apps/librechat/client/src/components/TenantSettings` and keep their state in the address bar.

**Connecting one's own accounts.** A connector a person adds for themselves (from the Connections page, a linked WhatsApp or Telegram, a Google account) takes the
kind's permission (`accountAccess`, `src/tenant/capabilities.mjs`; `own-accounts.mjs` says which kind a catalog entry is) or, as before there was one,
`connectors.add_supported` (with `credentials.write` where a key is typed). With the permission the keys such a change sets take no `credentials.write`; a key already in
the file that was not theirs is refused, a new key's file is named after it, and so are refused a messaging account added other than by linking it and a Google account
name that was somebody else's in an earlier version of the file (the container keeps a sign-in in a store of that name). A database and a connector the catalog does not
list keep their capability: the installation connects to an address the person typed. A member's own changes that restart the head are counted (`member-limits.mjs`: six an
hour, 429 `too_many_changes` with `resetAt`; the waiting jobs run as one, `jobs.mjs`), and the slots are bounded: `google_yours` and `google_full`, `whatsapp_full`,
`browsers_yours` (422; `reason` names the owner to a member).
See [multi-user.md](../../administer/multi-user.md), "Connecting one's own accounts".

**What a door lets a person do.** Each route asks for the capability of the kind of connector it concerns, from the signed identity and `can`
(`settings.write` holds all three), and a person's own connector also under its kind's permission (above):

| Route | Needs |
| --- | --- |
| `GET /v1/connectors/catalog`, `GET /v1/connectors/catalog/:id/logo`, `POST /v1/connectors/test` with `{ catalog }` | `connectors.add_supported` |
| `POST /v1/connectors/discover`, `POST /v1/connectors/proposal`, `POST /v1/connectors/test` with `{ url }`, `POST /v1/connectors/<name>/classify` | `connectors.add_custom` |
| `POST /v1/connectors/test` with `{ server }`, `POST /v1/connectors/<name>/check` | `settings.write`, or the capability of the kind of that connector (`connectors.add_supported` when `catalog.match` recognises the server, else `connectors.add_custom`) |

A person who holds none gets a 403 naming the capability, and an audit entry. A request that names a catalog entry never carries an address the
service uses: the entry's own address, header and scheme are used, and a `url`, `header` or `scheme` in the body is ignored.
`POST /v1/connectors/test` with `{ server }` still refuses a connector each person signs in to (422); the check of such a connector is the head's
(`POST /api/tenant/connectors/:server/check`, over its own MCP connection as the person), which records its result here.

**The catalog** (`src/services/settings/connector-catalog/`). `entries.mjs` lists the products (id, name, a one-line summary and what signing in lets the
Vera do, in English and Italian; the address; how it signs in: `oauth` (the person only signs in), `key` (a key the vendor documents), `app`
(an app the person registers with the vendor first), `hosted` (no vendor server, no address: a container of the installation, Google Workspace, see "A Google account from the catalog" below) or `database` (no address either: a process of the head's image, the PostgreSQL entry, whose form, launcher and credential are in `docs/administer/database.md`; `catalog.match` recognises it by `connector-catalog/database.mjs`, and a change that adds one needs `credentials.write` as well, like a key); which tools only read; which voices mount it by default; the one read call of the check step;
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

**What Vera's own checks use.** `GET /v1/state` has `toolUse: { [server]: { used, writes, unheld, undeclared, unaccepted } | { public: true } | { listed: false } }` for every shared connector, from its last listing in the tool watch (`docs/develop/write-approval-gate.md`): the tools a round of the initiative engine uses, and why it skips each other one. `listed: false` is a connector nothing has listed yet. `toolUse` is empty while `features.initiative` is off. `POST /v1/initiative/reads` keeps what a round listed, the only listing with `readOnlyHint` there is of a connector a person signs in to: it adds tools and declarations, accepts one only for a tool somebody has looked at, and never raises or clears a hold.

**The last check** (`connector-checks.json`, the same scratch folder). `GET /v1/state` has `connectorChecks: { [server]: { at, ok, tools?, asks?, code?, reason?, call?: { ok, count? } } }` for the
connectors that exist (a removed one is dropped on read; at most 200 are kept, atomically written). Every outcome of `POST /v1/connectors/test { server }` is recorded, `no_key` included. The head's own check
route records the rest with `POST /v1/connectors/<name>/check`: the body is validated strictly (booleans, whole numbers, short strings; a wrong kind is a 422, an unknown key is dropped).
That route is not in the head's browser proxy list (`routes/tenantSettings.js`): only the head's own code, with the signed identity of the person, posts it.

## A Google account from the catalog

Google Workspace is the one catalog entry that is not a vendor's server (`connector-catalog/entries.mjs`, `auth: { kind: "hosted" }`, no `url`): adding it adds a server of the tenant file that says `hosted: { kind: google-workspace }`, one
account of the installation's own `gws-accounts` container (`docs/develop/servers/gws.md`, "Several accounts"). It is listed on a compose install only (`GET /v1/connectors/catalog` leaves it out on any other profile) and each run of the wizard adds
one account; the card reads "Added" once there is one and can be picked again. `catalog.match` recognises the account only when it is exactly `serverFor(entry, { name, port, email, label })`: the loopback address `http://127.0.0.1:<port>/mcp`
with a port from 8771 to 8779 (`GWS_ACCOUNT_PORTS`, so a person who may add supported connectors cannot take another service's port), `auth: none`, `fileLinks: [/attachments/]`, `hosted: { kind, clientFile, email }` where the file is
`google-client-<server name>.secret` (never another credential file of the installation), `gateUnclassified: true` and exactly the entry's `readTools`, the tools of the Google server that only read; every tool that sends, creates,
shares or changes asks first. A change that adds it needs `connectors.add_supported` and, because the account carries a client file, `credentials.write` (`changes.mjs`, `connectorProblems`), or, for a person's own, `accounts.google` (above); the public-address policy of other connectors
does not apply to its loopback address, and one that is not exactly the entry's falls back to that policy and is refused. Such a server is a connector a person manages (`isInstallServer` is false for it), so its check is recorded like any other.

`src/services/settings/google-accounts.mjs` is what a change cannot do:

| Route | What it does |
| --- | --- |
| `GET /v1/google-accounts` | the accounts and whether each answers (`/health` of its port), the next free port of the range, every server name taken, and whether there are browsers to sign in on; `{ enabled: false, reason }` off the compose profile |
| `PUT /v1/google-accounts/client` | `{ server, file }`: the Google OAuth client file of an account about to be added. It must be a Desktop app's (`installed` with an id and a secret; a `web` client is 422 `not_desktop`, other files `not_json` or `no_client`); only the two values the container reads are kept, sealed by the vault under `<tenant>/google-client-<server>.secret`, and the answer is `{ saved, clientFile }`. The text is in no answer, audit entry, log line or job. 409 `exists` for a name the configuration has or a file that was not made from here |
| `DELETE /v1/google-accounts/client/:server` | takes back a file made for an account that was never added (409 `in_use`, `not_ours`) |
| `POST /v1/google-accounts/sign-ins` | `{ server, profile? }` asks the account's own container for Google's authorization link (`start_google_auth` over its MCP endpoint, as the pinned address) and opens a flow: `{ flow }` |
| `GET /v1/google-accounts/sign-ins/:id` | `{ flow }`; the caller's own only (404 for anyone else's). With a `profile`, reading it looks at that browser's tabs |
| `POST /v1/google-accounts/sign-ins/:id/address` | `{ address }`: the address the person's own browser ended on |
| `DELETE /v1/google-accounts/sign-ins/:id` | cancels it |

Every route takes `accounts.google` for one's own account, or `connectors.add_supported` and `credentials.write`; signing in again to an account one already has is never refused. `flow` is `{ id, server, email, status: waiting | linking | signed-in | failed | cancelled | expired, link, profile, code, as, expiresAt }`, with `code` one of `not_ready`,
`wrong_account`, `denied`, `bad_address` (soft: the flow goes on waiting), `failed`, `timeout`. A flow lasts ten minutes; one is open per account and another person's is refused (409 `flow_busy`).

**Why the screen.** Google sends the browser back to `http://localhost:<port>/oauth2callback`, an address of the browser's own machine. Signed in from a phone, or from the head's browser container, that address reaches nothing of the installation.
So the sign-in is done on a browser's screen inside the installation (`ScreenView` on one of the person's own browsers), where nothing listens on that port and the tab keeps the address it was sent to (in Chrome a tab
that failed to load keeps its address, and `readSession`'s tab list has it). Reading the flow looks at the profile's tabs; a tab on `localhost` or `127.0.0.1` at the account's own port, `/oauth2callback`, carrying this flow's `state` is the redirect,
and the service hands it to the account's own port from inside the installation (`GET http://127.0.0.1:<port>/oauth2callback?...`, no other host or port is ever called). The page the account answers with names who signed in
(`Authentication Successful ... <address>`): another address than the one the account is pinned to is `wrong_account`, and Google's own refusal is `denied`. Where there is no browser harness, or the person cannot make a profile
(`browsers.add`), the wizard shows the link to open in their own browser and a box for the address it ended on, the same pattern as the Claude and ChatGPT sign-in (`/v1/accounts/sign-in/complete`); the address is judged the same way
(host, port, path, `state`) and one that is not this flow's is `bad_address` and is never handed over. The authorization code is in the address: it is single-use, read by this service, handed to the account and not kept, logged or audited.

**The tabs are closed when the flow ends.** Google's link opens in a new tab of the sign-in browser, and the tab that reached the end keeps the `localhost` address with the one-time code. When a flow with a `profile` ends (signed in, failed, expired or cancelled; `end()` in
`src/services/settings/google-accounts.mjs` is the one place), the service asks the harness's `browserProfiles.closePages({ name, state })` to close, in that browser, the tabs of that flow only: the redirect tab and the Google sign-in pages whose address carries the flow's `state`
(raw, percent-encoded, or nested and encoded again in a `continue=` parameter, `src/browsers/page-close.mjs`). Every other tab stays, other Google tabs included; if they would be all the browser has, a blank tab is opened first so the browser keeps a window. It is best effort: a browser that is not
running is not started, and a failure is logged without the address (it carries a code) and never changes the flow's outcome. A harness with no browsers answers `NotEnabled` and nothing is closed.

**What the account does with it.** `up` recreates the `gws-accounts` container when an account is added or a client file is replaced (the digest of both is a label of the container, `compose.yml`), the supervisor starts one process per account
with that account's client in its environment alone, and the sign-in stays in the account's own store (`data/gws-accounts/<server>/credentials`). Removing the account from the Connectors area removes the server and then, best effort, takes back its client file
(`DELETE /v1/google-accounts/client/<server>`, which the page calls once the change is accepted); its stored sign-in stays where it is until the operator removes it. How a sign-in ended is also kept as the account's last check (`connectorChecks`): `{ ok: true }` when it signed in, `{ ok: false, code: "wrong_account" }` when it came back as another address, so the Connections row says "Wrong account" after the flow is gone, until the next sign-in or check replaces it. A sign-in as another Google account than the pinned one is refused (`wrong_account`) and is not stored: the account's guard (`sidecars/gws/guard.py`) refuses the credential store's write for any address but the pinned one.

## Logos

A connector and a site are drawn with their logo wherever they are listed (the Connectors and Browsers areas, a voice's connectors, the
browser panel); the page draws a letter mark when there is none. `src/render/logos.mjs` is the one place the install goes out to fetch one,
for this service and for the live browser service (`docs/develop/servers/browser.md`, "Logos in the panel").

- **Source order.** A connector: the official mark of the service it is (`connector-catalog/marks.mjs`), the first of: the catalog entry it exactly is
  (`catalog.match(server)`; a custom connector that merely carries an entry's name does not get it); the known service at the host of its https address (a
  whole domain or a subdomain of it, `mcp.slack.com`, `acme.mcp.eu.chargebee.com`; never a host that only contains a name); a browser mount (`isBrowserMount`) wears Chrome's mark; a local process bridging to an https address is judged by that address, one started from a service's package (`wix-mcp-remote`, `@sveltejs/mcp`) by the package; its hosted kind (`google-workspace`,
  `openwa`, `telegram`: an installation's own container wears its kind's mark though its address is a loopback). Vera's own tools (memory, pages, skills, artifacts, watch, escalation, websearch) have no mark: the page draws an icon of its own icon set for them (`components/Logo/ownTools.ts`), chosen by the server's `memory` field or its required name. A connector called Jira at Atlassian's address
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
- **Shipped site logos.** The product ships simplified SVG marks for Google, GitHub, Linear, LinkedIn, X and Microsoft (`src/render/shipped-logos/`, `shippedSiteLogo`). `GET /v1/logos/site/:profile/:host` answers them first, for any profile name and for whoever holds `settings.read`, before the profile is looked up and with no request leaving the installation, so the browser wizard's chips show them before the browser exists. Any other host follows the rules above.
- **Served inert.** The answer is bytes with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; style-src
  'unsafe-inline'; sandbox` and an inline file name, `Cache-Control: private, max-age=300`. The head passes it on (`routes/tenantSettings.js`,
  `services/tenantLogo.js`: six image types, 128 KB, else 404) from its own origin; the page fetches it with the session, keeps it as a data URL
  and shows it through an `<img>`, an SVG included.
- **For the wizards:** the page draws `<Logo logo={ref} name={title} />` (`client/src/components/Logo`), where `ref` is a `LogoRef`
  (`connector`, `profile-site`, `tab-site`, and `catalog`: an entry's own picture, `GET /v1/connectors/catalog/:id/logo`, the same inert headers as the
  other logos). A connector that is not saved yet (the wizard of a connector by address) has its logo in the answer of `POST /v1/connectors/discover`
  (`logo: { type, base64 } | null`): the service calls `logos.connector({ url, probe })` on the draft's address once the address answered the
  handshake, with the `serverInfo.icons` that very handshake declared, through the same resolver and the same limits as the saved ones, and gives
  up on it after six seconds (the page keeps its letter mark).
- **The cache** is in memory, by host (a site, a day; a miss, an hour) or by connector and address (an hour; a miss, five minutes), 300 entries,
  one lookup for any number of askers; a restart empties it.

## Testing a model provider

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
(Vertex, the ChatGPT plan and a Bedrock draft have no key to try), `reason` a sentence of ours: nothing the provider said is repeated, and
the key is not stored, logged, audited or returned (the audit entry `model.test` names the provider id and the status). The outcome of a
saved provider is kept (`model-tests.json` in the service's state folder: when, whether it passed, the code, the latency, how many models it
listed) and comes back in `GET /v1/state` as `modelTests`, only for providers that still exist.

**Bedrock.** A saved `bedrock` provider has no key to read: the service makes one Converse call of one token to the model named, or to every model the provider lists (side by side, the
same fifteen seconds each), with the credentials the other services sign with (the broker's short-lived ones when the provider names a `credential`, else the instance role). The answer adds
`region`, `identity` (the ARN STS `GetCallerIdentity` returns, asked on the region's own endpoint; absent when it cannot be asked) and `checks`, one `{ model, ok, latencyMs?, code?, reason? }`
per model; `ok` is true only when all answered, and `code` is the first failure's: `wrong_region`, `unknown_model`, `access_denied`, `expired`, `bad_credential`, `no_credential`,
`needs_profile`, `timeout`, `unreachable`, `rate_limited`, `server` or `refused`. AWS does not tell a misspelled id from a model the region does not offer (both are "the model identifier
is invalid"): that is `unknown_model`, and it is `wrong_region` when the id's geography (`eu.`, `us.`, `apac.`) does not contain the region. With an `inferenceProfileArn` every model is sent
as that profile, so it is called once.

## The model catalog

One list of every model each provider serves, kept next to the configuration and never inside it. **Enabling is configuration, reading is
observation.** A model is *enabled* when it is in its provider's `models` of the tenant file: that list is the whole set of models the
installation offers, a voice, the routing, a title model and a role's `models` can name only a model of it, and the head refuses any other
at execution (`docs/develop/fork.md`). Enabling, giving a model to a role (`roles[].models`, `access.member.models`) and making it a voice's default
(`voices[].model`) are therefore ordinary changes through `POST /v1/changes`: audited, undoable, applied by the render plan. What the
service *reads* from the providers is the catalog, and it lives in `model-catalog.json` in the service's state folder (0600), not in the
tenant file: a daily timer would otherwise put a commit with no author in the history and a new revision under every administrator's open edit.

**What is read.** `anthropic`, `openai`, `google` and `openai-compatible`: the provider's own list endpoint (`GET /v1/models` with `x-api-key`,
a bearer, `GET /v1beta/models` with `x-goog-api-key`, `GET <baseURL>/models`), every page (at most ten, 500 models kept), with the key from the
vault and the address judged by the connector policy, no completion and nothing spent (`createModelLister`, `model-test.mjs`). `subscription`
providers: the subscription proxy's `GET /v1/models` with the proxy's **client key** (read only; the management key is not used). The proxy lists
every model under each person's prefix; the prefix is stripped, the union over people is kept, the service is told by the listed owner
(`anthropic` = a Claude plan, `openai` = a ChatGPT plan) and image models are left out (`listProxyModels`, `subscription-proxy.mjs`). A person's
prefix is never stored, returned or shown. `bedrock` and `vertex` have no list the service can reach (their access is the head's): their models stay hand-typed and the catalog says so. LibreChat's own `models.fetch` is never switched on for any endpoint <!-- external -->
(`fetch: false` on every custom one, an explicit `ANTHROPIC_MODELS` list for the anthropic one): a fetch from the head would list through the
proxy's client key outside the person's prefix.

**When.** At service start and then hourly when a provider was not read within a day (`scheduleModelRefresh`; a provider added in the middle of
the day is read within the hour), and on demand with `POST /v1/models/refresh { provider? }` (`settings.write`). A run that found something
new or gone, or failed, is one `models.refresh` audit entry (no actor for the schedule; counts, never a model's text). <!-- external -->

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

## A voice's face

With `features.face` on, a voice's page in Settings is where its face is chosen: the characters by group (the main voice is offered only
the women's, the others also keep a logo, glyph or initial), the colour, the accessory, the glasses and `brand.faceStyle`, one style for
all the voices, with a preview that moves and can be tried in each state. It is the same change as any other: `voices[].avatar` set to
`{ kind: character, character, color?, accessory?, glasses? }` (a field left at the character's own is left out) and `brand.faceStyle`,
validated by the tenant schema, which refuses a man or a creature on the voice a new chat opens on whoever asks, committed, audited and
undone from the history. Without `settings.write` the page shows the choices and changes nothing; with `features.face` off it offers
only the picture below.

**Nothing restarts.** These fields are of class `live`, and so is the whole avatar of a voice that wears a face or wore one. The head
asks this service for the faces (`GET /v1/face`) as it serves its startup config, keeps the answer 5 seconds and drops it when a
change goes through it, so the page that saved reads the new faces at once and every other at its next config read. When the service
does not answer, the head serves what it last answered. `TENANT_FACE`, which a render writes, is what the head serves when there is
no Settings service or it has not answered since it started: it holds the faces of the last render. So without `features.settings`,
where a file changes by `veractl config import` or `undo`, a face or the style is of class `render`. Either way a person is sent the
looks of the voices they may use and no other, and a guest the main voice's. A voice still has a still picture (the agent's own, the picker's icon address), which for every character is its initial, so
only a voice that takes or gives up a face has a picture to draw: `veractl apply --class pictures` draws the avatars and syncs the
agents with `--avatars` when a PNG differs, with no restart. The head serves the picture each agent has now, in the picker and on
the messages sent from then on. A sync that fails leaves the upload recorded, so trying again uploads it.

## A voice's picture

A voice's picture is `voices[].avatar` (`glyph`, `logo` or `initial`, and a palette `hue`); a logo is a file under `brand/`. The Settings
area draws it from the configuration (the palette plus the logo through an `<img>`), so a staged change shows before it is saved, and
reads a stored logo through `GET /v1/image?path=brand/...`: `{ path, exists, type, base64 }` of a `brand/` image (png, jpg, webp,
svg), `settings.read`, any other path a 403. The head shows it as a data URL in an `<img>`; the markup of a logo is never put into the page.

An uploaded SVG is embedded into the voices' pictures and rasterised on the box, so it must be a plain drawing
(`src/render/brand/svg-safety.mjs`, the one judge for the upload and for `render-avatars.mjs`). It is refused, with the reason in words,
when it has a `<script>`, an `on*=` attribute, `<foreignObject>`, `<iframe>`, `<object>` or `<embed>`, an `href`, `xlink:href` or `src`
that is not a same-document `#fragment` (no `http:`, `data:`, `file:` or relative path), a CSS `url()` that is not `url(#fragment)`, a
DOCTYPE or entity declaration, an `xml-stylesheet`, an animation of `href`, or a `<style>` with `@import`. Character references are decoded
before a value is read, and a commented-out tag is not counted. The rasteriser (librsvg through sharp) fetches nothing on its own
for an external reference, measured with a local server in `brand-svg-safety.test.mjs`; the renderer refuses such a file anyway, so one
put in `brand/` by hand does not get as far as being embedded.

Setting one is a change like any other: the chosen image goes in `files` (base64, under `brand/avatars/<voice>.<ext>`) and the voice's
`avatar` is set to `{ kind: logo, logo: <that path>, hue }`, in one commit, so one undo takes both. Its restart class is **`sync`**
(`voices` carries it): `veractl apply --class sync` draws every voice's picture into `<tenant>/build/avatars`, uploads it to the voice's
agent and restarts the head, which takes about half a minute. A change to the palette is `rebuild`, so it is applied as a render
(`veractl up`), which draws and uploads the pictures as well. The sync keeps the picture an agent already has (each upload stores a new
timestamped file), so the apply compares the drawn PNGs with those the previous apply left and passes `--avatars` only when one
changed (`src/cli/lib/avatars.mjs`).

## The operator's side: `veractl config`

`tenant.yaml` is import and export as well as the store (or, with `VERA_SETTINGS_SOURCE=database`, a copy that follows the database's: [tenant settings](../tenant-settings.md)): `veractl config export|import|history|undo --tenant <id>`
(`docs/operate/cli.md`) run the same code with no service needed. An import is validated by the schema, applied like any change and
credited to `--as`; a shell is the operator, so an import is bound by the schema but not by what the head may write.

## Configuration in `tenant.yaml`

1. `features.settings: true` and `credentials: { SETTINGS_API_KEY: settings-api-key.secret }` (the file is created by `render`).
2. Someone must hold the capabilities: on an installation with one user, `access: { owner: <their email> }` (the owner holds
   all); with several, the `admin` role or a role with `grants`.
3. `veractl up --tenant <id>`: it starts the `settings` service and gives the head
   `TENANT_SETTINGS_URL` and its key.
4. `git` must be on the service's `PATH`, and the tenant directory writable by it.

`veractl doctor` shows `service vera-settings` (running, healthy).

## Connectors and browsers of one's own: the Connections page

A connector a person adds is theirs. The head's Connections section of Impostazioni (`/settings?area=my-connections`, behind the `connections` section; `/connections` redirects there) lists the
person's own connectors, the installation's connectors they sign in to with their own account (OAuth, per person), and their own browser profiles, and adds, edits, tests
and removes the ones that are theirs, through the same wizards Settings uses. No `settings.read` or `settings.write` is needed: the routes above answer for whoever is signed in, and
what each does is decided here (`connections.mjs`, `personal.mjs`).

**What "theirs" means.** A server of the tenant file whose `owner` is the person's email (and that the installation does not run: a browser mount has an owner too and is the operator's).
`src/tenant/scope.mjs` (`canReachServer`) already says who reaches it: that person only, whatever role anyone else holds; the head's `canReachConnector` is the same rule over the
`serverOwners` it is given, and a spec cross-checks the two. The service never takes who the person is from a body: the owner is the signed identity's email, written by the service.

**The change.** `POST /v1/connections/changes` takes what the wizards already build (`append` to `servers`, `set` and `unset` of `credentials`, an edit of one of the caller's servers
by index, an `unset` of one) and, to choose who uses one of theirs, `{ op: "set", path: ["mounts", <name>], value: [<voice id>, ...] }`; never a voice operation. `planOps` reads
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
are theirs and links to the Connections page instead of listing them as somebody else's.

**The agent sync.** The sync lists each server's tools through its own account, and the head answers each person only for the servers they reach, so the sync account cannot list another person's
connector. `src/render/sync-agents.mjs` does not ask: a server with an owner that is not a browser mount and is not the sync account's own (`isOthersConnector`) is mounted by the pin
(`sys__all__sys_mcp_<name>`) on every voice that mounts it, which the head expands at run time into the tools of the connection of whoever is asking (its owner, since nobody else reaches it).
That is safe on the terms of the connectors each person signs in to: the server asks first for every tool nobody classified (`gateUnclassified`, which the wizards always write) and no voice
narrows it by name; a personal connector that is not so written stops the sync with a sentence instead of mounting it with its tools unknown. The sync account's own connectors (on an
installation whose owner signs the sync in, the owner's own accounts, which are on the Connections page) are listed, priced and narrowed by their voices like a shared one, so their
voices keep their eager tools and deny lists.

**A person who only signs in.** `signIns` are the shared connectors with `auth.kind` `oauth` that the person's role reaches; `config.servers` carries them whole (the wizard's Check step reopens on
one) and every other shared server as `{ name }`, another person's personal connector as `{ name: "" }`. The head's check route posts the outcome to `POST /v1/connections/checks/:name`; for a
connector the caller cannot manage it is accepted and not recorded, since it describes their sign-in, not the connector.

**Browsers.** A profile a person makes (`POST /v1/browsers`, `browsers.add`) is stamped with their email as owner, as before; `GET /v1/connections/browsers` lists the caller's own, an
administrator's too (`GET /v1/browsers` is the one that lists everything a `settings.write` holder manages). Making a profile does not mount it: its mount comes when a voice is given it (`PATCH /v1/browsers/:name` `voices`, "Who has a browser profile and which voices use it"), and a browser mount of the tenant file is
the operator's. Using a profile is `browser.use`, as before (`browsers.add` alone makes one and cannot use it).

## Not covered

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
  `veractl config undo` (nobody can be checked against a configuration that does not load).

## People and roles: agents and sections

People and roles has a "Where agents are made" choice (`access.agents`) and, with several people, a "What they see in Vera" checklist
on each role and on everyone else (`roles[].sections`, `access.member.sections`). Both are ordinary `users.manage` changes; the roles
sync runs after them.

Each role card and "everyone else" also carry a "Show the voice picker" tick (`roles[].voicePicker`, `access.member.voicePicker`, off
by default; the administrator role's card has it too, which is how the owner keeps the picker for themself). It is an ordinary `users.manage`
change like the rest of `roles` and `access`: validated by the tenant schema (a boolean), capability-checked and audited by this service, and a
commit in the tenant's history with its undo. Its restart class is `render` (the head reads it from `TENANT_ACCESS` in `librechat.env`, so the
head's container is recreated); the roles sync that follows any change under `roles` or `access` converges nothing new for it. The picker comes
back, or goes, on the person's next load. The service holds none of the rule: who sees the picker, the start voice and the refusal of a new
chat on another voice are the head's, read from the file by the verified email (`docs/administer/multi-user.md`).

## Adding a person with a link

The service has no part in the link itself and holds no secret of it: putting a person in a role is the ordinary `users.manage` change to `roles[].members`, and the invite
or reset link is the head's own (`/api/tenant/invites`, `docs/administer/multi-user.md`, "Adding a person with a link"). Two things follow from that change. **Adding somebody who was in no role restarts nothing** (the job is `apply:access`: the head reads who holds a role as it is now, [tenant settings](../tenant-settings.md)); taking somebody out of a role, or moving them, is a `render` job (the head is recreated). Both end with `sync-roles --write`, which gives an existing account its
head role. A person with no account yet has none to converge: the invite creates the account with the head role the file gives its address, and `sync-roles` finds it already in place.
