# A tenant's settings: what is read at start, and what is read live

One deployment serving many tenants cannot name one of them at start ([decisions](decisions.md), "Settings are read live"). This page says where the settings of a tenant are kept, who reads them, and, for everything still read at start, what it needs to be read live. A change that moves a reader updates its row.

## The store

The tenant file (`tenant.yaml`, with `prompts/`, `legal/` and `brand/`) is changed by one path, the Settings service's: validated, rendered once in a scratch copy, committed with its author, audited, undone from the history ([the Settings service](servers/settings.md)). `VERA_SETTINGS_SOURCE` in `install.env` says where the history is kept:

| | `file` (the default) | `database` |
| --- | --- | --- |
| Revisions, history, undo | git, in the tenant folder (`store.mjs`) | the collections `verasettings`, `verasettingsrevisions` and `verasettingsfiles` (`database-store.mjs`), every record naming its tenant |
| The tenant folder | the source | a working copy that follows the database within seconds; a hand edit becomes a revision of its own, as with git, and one that clashes with a newer revision is refused with the files named. A folder never checked out (a new machine) takes the database's, its own files set aside beside `checkout.json`. A folder ahead of a database restored from an older copy is left as it is, and every change is refused until the operator deletes `checkout.json`: the database's then stands and `veractl config import` brings the set-aside file back |
| Two writers at once | the second is told the settings changed | the same, the database refusing a second revision of one number |
| The store away | not applicable | the folder stands as last checked out; a change fails and the folder is put back |
| Import and export | `veractl config export` and `import` | the same commands |

The database is the head's MongoDB, which every installation has; the store is written against the few calls of `tenantDb`, so it moves with the other stores when they move to Postgres. Changing the source migrates nothing: the first read in `database` takes the folder as the first revision, the git history stays where it is, and going back to `file` records what the folder holds as one change. Undo does not cross the switch.

## The readers

`src/tenant/settings-reader.mjs` is what a host process asks: the current settings, their revision, a listener for a change, and the last good copy while the source is away or half written. `fileSettings(dir)` reads the folder (the source at home, in both modes); `databaseSettings({ db })` reads the database, for any number of tenants, for a process that has no folder. The head's copy is `services/tenantSettings.js`: the installation's tenant always from the file the render and the apply write, since that is never older than what the head started with, and, with the database source, every other tenant from the database.

## Read live today

| What | Read by | From |
| --- | --- | --- |
| The members of each role | the head (`tenantAccess.js`) | `live/access.json`, written with the head's environment (so a `veractl render` alone already reaches a running head's members); a tenant other than the installation's, the database's view of it |
| Who may do what: roles, grants, voices, connectors | the services (`serviceAccess`, skills, escalation, projects, workspace, artifacts, pages, Settings) | the tenant file, on each request |
| Faces | the head | the Settings service (`GET /v1/face`) |
| Models, accounts and keys of a turn, the rounds Vera makes on her own | the head | the Settings service, per turn or per check |

**Adding a person.** A change that only puts people into roles who were in none has the restart class `live`: `veractl apply --class access` writes `live/access.json` and converges the head's role records, and nothing restarts. The head takes from that file the members of each role and nothing else, and only from an access that says everything else as the head started with. The file keeps the last access of each earlier definition beside the current one, so while a change of a definition is being applied (or has failed) the head keeps the members it last could. When the roles cannot be set in the head, the apply puts the file back and Settings says the people cannot use their role yet. the rest of `TENANT_ACCESS` stays the start's, since it has to agree with `librechat.yaml`, which is read at start (a connector's owner taken out before the head drops the connector would open it to everybody meanwhile). When the running head started with anything else different from the file (a change that never reached it), or its image does not read members live, the apply brings it up as before. Taking somebody out of a role, moving them, or changing what a role holds still recreates the head.

**Voices and connectors.** When a change from Settings is applied, the host asks the running head to take `librechat.yaml` as it is (`refreshHead`, `POST /api/tenant/config/reload`, with the key the head shares with the Settings service; an operator's `veractl up` restarts it as before). The head compares it with what it started with or last took and takes it only when it can be proven safe for the turns that run: connectors added, voices reworded, approval rules (`toolApproval`, its questions) that only grow. The configuration and its rules are published as one object and a new connector is made reachable after that; a request keeps the one it read. A connector changed or removed, a rule taken away, or anything the head reads once is answered with the reason and the head is restarted, as before. A file that does not load is refused as invalid: the head keeps the one it has and the job fails. A new key, a new feature, a voice with its own entry in the head's environment (`TENANT_VOICE_AGENTS`) or a container of its own still recreates the head.

Adding or removing a voice still recreates the head: its agent's id is named in the head's environment (`recreateForNewAgents`), which is read at start. After a change it takes, the head asks its local connectors again for what they offer, since applying may have restarted their services. A turn that started before a connector was added has no rule for it, so a call of one of its tools asks (`agents/hitl/lateServers.ts`).

A change of a voice's prompt, tools or model alone is written to the head's database by the sync and needs no reload at all.

## Read at start

### The head

| What | Read from | To be read live |
| --- | --- | --- |
| `TENANT_ACCESS` apart from the members: the owner, each role's grants, voices, connectors, models and sections, owners of voices and servers, the memory server | env (`tenantBank.js` reads the owner from it directly) | the database view already carries all of it; the head can take it whole once `librechat.yaml` is per tenant too |
| Texts and locale (`TENANT_TEXTS`, `TENANT_DEFAULT_LOCALE`, `TENANT_TIMEZONE`, `APP_TITLE`, `CUSTOM_FOOTER`, `HELP_AND_FAQ_URL`, `TENANT_QUICK_PROMPTS`) | env | a view beside `access`, read per request through `tenantSettings.js`; the upstream variables (`APP_TITLE`, footer, help) need their read in `/api/config` to ask by tenant |
| Jobs and models (`TENANT_MODEL_PROVIDERS`, `TENANT_MODEL_CHOICES`, `TENANT_DELEGATED_MODELS`, `TENANT_HELPER_JOBS`, `TENANT_EFFORT_MODELS`, `TENANT_WRITER`, `TENANT_SECOND_READ`, `TENANT_SCHEDULE_JOB`, `TENANT_PICTURE_ROUTES`, `TENANT_VOICE_AGENTS`) | env, some parsed once | the same view; `TENANT_VOICE_AGENTS` comes from the agent sync, which has to publish its map per tenant |
| Features and limits (`TENANT_OUTSIDE`, `TENANT_MAIL`, `TENANT_ERASURE`, share and guest limits, artifacts days, `ALLOW_SHARED_LINKS_PUBLIC`) | env | the same view; mail's password is a credential and goes with the secrets, not the view |
| Addresses of the services (`TENANT_*_URL`, `TENANT_MEMORY_URL`) | env | nothing per tenant once one service serves all of them: they become the deployment's, and the tenant travels in the signed identity and in the memory bank |
| Sign-in (`OPENID_*`, `ALLOW_*`, `REFRESH_TOKEN_EXPIRY`, `DOMAIN_*`) | env, passport strategies registered at boot | a tenant chosen from the address or the sign-in, strategies made per tenant, and one address per tenant |
| `librechat.yaml` apart from what is taken live: interface, endpoints and model providers, balance, registration, memory, file storage, apps sandbox, and a connector changed or removed | loaded once (`getAppConfig`) | a config per tenant, built from the view and cached by revision; MCP connections keyed by tenant and dropped when their server changes |
| `secrets.env` | env | per-tenant secrets sealed with their owners' keys, read when used |
| Skill directories (`DEPLOYMENT_SKILLS_*`), artifacts and push directories | mounts, scanned at start and hot-reloaded | storage per tenant, asked for by tenant |

### The services

All take `VERA_TENANT_DIR` (or `--tenant`) at start, listen on ports of the tenant file and read their credentials and state directory from it. To serve several, each resolves the settings by the identity's `tid` through `databaseSettings`, keys its state by tenant and takes its port from the deployment.

| Service | Also read once | To be read live |
| --- | --- | --- |
| settings | port, the tenant id of its store, audit and jobs | one instance per tenant id in one process |
| escalation | handoff settings and browser profiles (`handoff.mjs`, `served.mjs`) | read per call from the reader |
| browser-broker, browser-live | the profiles and their harness | a subscription to the reader, to start and stop profiles |
| skills | directory, key, learner model, database tenant | made per tenant on first use |
| projects | database tenant | the same |
| planning, code-reader, code | language, key, trackers, installations and projects | the same; code's webhooks have to name their tenant |
| workspace, sandbox-egress | quota, jobs, checks, image | read per run |
| memory-gate, memory-map | memory plan and provider, cleanup folder, themes | a bank and a plan per tenant |
| artifacts, pages, watch | directory, locale, port | resolved by `tid` |
| routine-notify, budget-guard, self-monitor | locale, the owner, database tenant | one timer that walks the tenants |
| websearch | port and key | it already reads the rest per call |
| activator, docker guards | the targets and the allowed definitions | the deployment's, not a tenant's |

### Compose, images and files

| What | Read at | To be read live |
| --- | --- | --- |
| Which containers run (profiles from `features`), ports, credential copies, mounts, `VERA_TENANT_ID`, the identity keys | render (`compose.env`) | one set of services for every tenant; a feature is a check at the request, not a container; containers that hold one person's session are started by the runtime interface |
| Voices' prompts, models and tools as agents | `veractl sync` into the head's database; `modelSpecs` taken live | the sync per tenant from the store |
| Voices' pictures | drawn at render, uploaded by the sync | drawn when the change is applied and kept in the tenant's storage |
| Name, palette, logos, favicon, web manifest, legal pages | baked into the head's image (`deploy/overlay`) | served by the head per tenant |
| Servers the install hosts (Google, WhatsApp, Telegram), the subscription proxy, Hindsight's model | rendered files and container labels | one shared service each, taking the tenant with the request |
