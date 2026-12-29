# Every secret the render writes in clear

The vault seals a credential typed in Settings with its owner's key, a person's or the installation's ([servers/settings.md](servers/settings.md), "The vault, the index and rekey"), and the render
opens it again: what the containers read is in clear on the machine's disk, 0600 files in 0700 directories. This is the list of those files and who reads each, the
map for moving services from a rendered file to asking for a value when they use it. `<state>` is `admin/.local/state/vera/<id>/`.

## Written by the render

`veractl render` writes these, and a change applied from Settings runs the same render.

| File | What is in clear | Who reads it |
| --- | --- | --- |
| `<state>/secrets.env` | every `credentials:` value the head needs, under its own name and the names the head's clients read (`TENANT_MEMORY_API_KEY`, the S3 or Azure keys of file storage, `TENANT_MAIL_PASSWORD_B64`, `TENANT_INBOX_TOKENS`, a provider's native variable), and the bearers the head presents to the services (browser gate, memory gate, code, subscription proxy, the old shared identity secret) | `api` and `api-next` (the head) through `env_file`, and nothing else |
| `<state>/meilisearch.env` | the search engine's master key | `meilisearch`, a third party's container (`env_file`) |
| `<state>/gws.env` | the tenant's Google OAuth client | `gws`, a third party's container (`env_file`) |
| `<state>/compose.env` | the database password, in `VERA_DB_PASSWORD` and `VERA_DB_URI` | `docker compose` (the administrator and Settings), `mongodb` and the head through interpolation, `backup` and `restore`, `veractl vault rekey` |
| `<state>/hindsight.env` | Hindsight's API key and the key of the memory model's provider | `hindsight` (`env_file`) |
| `<state>/openwa.env` | OpenWA's first admin key | `openwa` (`env_file`) |
| `<state>/telegram.env` | the Telegram application's id and hash, the registration bearer and each person's gate bearer | `telegram-mcp`, `telegram-gate`, `telegram-login` (`env_file`) |
| `<state>/subscription-proxy.yaml` | the proxy's client and management keys | `subscription-proxy` (mounted file) |
| `<state>/svc/<service>/credentials/` | that service's copy of each credential it uses, opened from its envelope | the one service it is for, mounted read-only (the table below) |
| `<state>/broker.key`, `sandbox-egress.key`, `sandbox-jobs.key`, `browser-gate.key` | keys the render makes for one service to call another | the services whose compose entry mounts each |
| `<credentials>/<id>/` | bearers the render makes when absent: Settings, planning, memory gate, code, code check, model relay, the company sign-in session secret, the subscription proxy's two | copied into `svc/`, `secrets.env` and `subscription-proxy.yaml` as above |
| `<config home>/identity/<id>.*` | the key pairs identities are signed and checked with, and the secret before them | each service that signs or checks mounts its own |

The copies under `svc/` (`SERVICE_CREDENTIALS`, `src/install/service-spec.mjs`):

| Service | Holds |
| --- | --- |
| `escalation` | its dispatch bearer, inbox tokens, provider keys, the browser master secret |
| `browser-broker`, `browser-live` | the browser master secret |
| `websearch` | its bearer and the model relay key; its provider keys it asks the broker for (below) |
| `memory-gate` | Hindsight's key, the gate's key, provider keys, proxy keys |
| `skills`, `projects`, `planning`, `routine-notify`, `budget-guard` | the database password, their own bearer or inbox tokens, provider keys where they call a model (`skills` and `projects` ask the broker for those, below) |
| `watch`, `pages`, `artifacts`, `workspace`, `code-reader` | their own bearer and the few keys they call each other with |
| `code` | the tracker apps' credentials, the projects' tracker tokens, the GitHub App's private key |
| `self-monitor` | the header keys of the servers it probes |
| `gws-accounts` | each Google account's OAuth client |

`librechat.yaml` and `librechat.env` name variables and hold no value.

## Written in clear by something else

- The installer: the generated credentials (bare files), the push key pair, the audit key, the registry login and the first administrator's login.
- `veractl browser token`: a profile's bearer, as a credential file.
- The secrets broker: short-lived Bedrock credentials for the head (`<state>/broker/bedrock`).
- A credential file a person made by hand stays bare. The vault's keys seal only what the product writes through it.

## Secrets the vault's keys do not seal yet

- **Connector sign-ins in the head's database**: encrypted with the head's `CREDS_KEY`, which is in `secrets.env`.
- **Vera Code's tracker tokens**: sealed under a key derived from the app's client secret, in the code service, which has no access to the vault.
- **Browser profiles**: cookies and logins in each profile's volume, as Chrome writes them.
- **Hosted accounts**: Google sign-in stores, WhatsApp and Telegram sessions, the subscription proxy's accounts.

## Asked when used

With the Settings area, a service in `ASKING_SERVICES` (`src/secrets/asked-names.mjs`) is given no copy of its provider keys: it asks the secrets broker for one
when it calls the provider, holds it in memory for a short time and writes it nowhere ([servers/secrets-broker.md](servers/secrets-broker.md), "What a service asks
for"). Today: `websearch`, `skills` and `projects`. Without the Settings area there is no broker, and the copy is written as for every other service.

## What comes next

`memory-gate`, which reads provider keys in more places than a job for one person does, then the rest of `svc/`.
