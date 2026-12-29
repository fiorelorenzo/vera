# Tenants and `tenant.yaml`

A tenant is one deployment of Vera: its persona and brand, its domain, the models it uses, the tool servers it mounts, its agents, which optional services run, who may do what, and the names of the credentials it needs. One installation has one tenant, and `tenant.yaml` is the file that describes it.

This page is the reference for that file. The schema is `src/tenant/tenant.mjs` (zod, every object `.strict()`: a misspelled or extra key fails the load instead of being ignored). [examples/tenants/example/](../../examples/tenants/example/) is a complete invented tenant directory to copy, and `src/tenant/tenant.example.yaml` is the same shape with every field commented. `veractl install` writes a working tenant for you; after that you change it from the Settings area, or by editing the file and running `veractl up`.

## Where a tenant lives

A tenant is a directory: `tenant.yaml`, `prompts/` (one markdown file per agent and the shared blocks), `legal/` (the privacy policy and the terms), and `brand/` (logos and marks). On an installation it is `<root>/admin/.config/vera/tenants/<id>/`, a git repository of its own: the Settings area commits every change to it, which is the history it shows and undoes. This repository never carries a tenant; the loader and the schema are the product, the tenant is yours.

**`prompts/surfaces.md` is one file, and each agent gets the part it can use.** It says what every surface needs from an agent, in `## ` sections. A section goes only to the agents that mount one of the servers its heading names in backticks (``## The tracker (`linear-studio`)``), or, whatever the heading says, to the agents listed in a `<!-- voices: chat, studio -->` line right under it, which the model never sees. A section that says neither, and what comes before the first one, goes to every agent. A marker naming an agent the tenant does not have stops the render. Write a rule for everybody in a section with no server in its heading.

### Where a box keeps things

Where a machine keeps files is not part of any tenant. Each setting has a default and one environment variable that overrides it (`src/tenant/install.mjs`):

| Variable | Meaning | Default |
| --- | --- | --- |
| `VERA_CONFIG_HOME` | where the machine's Vera configuration lives | `$XDG_CONFIG_HOME/vera`, else `~/.config/vera` |
| `VERA_TENANTS_ROOT` | the directory holding one `<tenant id>/tenant.yaml` per tenant | `<config home>/tenants` |
| `VERA_CLIENTS_DIR` | the directory a tenant's credential files live under, one subdirectory per tenant | `<config home>/credentials` |
| `VERA_TENANT_DIR` | one tenant's own directory, for a process that serves exactly that one; it wins over the tenants root | unset |

A machine that keeps these elsewhere sets them once in `<config home>/install.env` (`KEY=value` lines, `#` comments, one pair of surrounding quotes stripped) or in the environment. The CLI reads the file before anything else and never overwrites a variable already in the environment. The Compose render hands the same file to every service that reads the tenant or the credentials. Write absolute paths: a container does not expand `~` or `$HOME`. Never set `VERA_TENANT_DIR` in it. Other settings that go in it:

| Variable | What it is |
| --- | --- |
| `VERA_DATA`, `VERA_PUSH_STATE` | the head's data and Web Push directories (default `<state dir>/data` and `<state dir>/push`); the head and a service that pushes must agree on the latter |
| `VERA_REGISTRY` | the registry prefix releases are read from and an overlay image is pushed under |
| `VERA_SUBSCRIPTION_PROXY_PORT` | the subscription proxy's loopback port (default 8331) |
| `VERA_NEUTRALITY_TERMS` | extra comma-separated names the product skills must not carry (`node src/services/skills/lint-trees.mjs` also reads every tenant under the tenants root) |

There is no default tenant id anywhere: a process with neither `VERA_TENANT_DIR` nor `--tenant <id>` fails and says so.

### Getting a tenant onto a machine

To start from nothing, run `veractl install` ([install.md](install.md)) or copy `examples/tenants/example/`. To move one, clone the repository that holds it where the tenants root points (`git clone <your tenants repository> ~/.config/vera/tenants`), or clone it anywhere and set `VERA_TENANTS_ROOT`. A change to a tenant is a normal commit in that repository. Apply the repository baseline to a private tenants repository as you would to any private repository: vulnerability alerts, a read-only workflow token, and secret scanning where the plan carries it. The loader's credential-shape check (below) is a last line, not the only one.

When a tenant cannot be found the CLI says which of three things happened and what fixes it (no tenants root or an empty one; a populated root with no directory for the id, listing the ids that exist; a file that fails the schema, with the loader's field-and-message text). None of them is a crash. `VERA_TENANT_DIR` skips the first two checks on purpose.

## Credentials are names, never values

`tenant.yaml` never contains a secret. It contains a credential's name, and the runtime resolves the name to a file under `<clients dir>/<tenant id>/<file>` (`VERA_CLIENTS_DIR`) on the machine that runs it. That is what lets a tenants repository be cloned, diffed and read without exposing anything. The loader also refuses a file that contains something shaped like a credential (Linear and Slack tokens, `sk-ant-` keys, Google API keys and similar; the set is `CREDENTIAL_VALUE_PATTERN` in `tenant.mjs`), rather than trusting nobody pastes one by accident.

```yaml
credentials:
  ANTHROPIC_API_KEY: anthropic.key                  # a file under <clients dir>/<tenant id>/
  EXAMPLE_TRACKER_API_KEY: example-tracker.pat
  SOME_OTHER_REF:
    path: personal/some-file.token                  # a path under the clients root itself
```

A ref containing a `..` segment does not load. A value typed in the Settings area is stored in the same place but sealed: one line, `vera-vault:v2:<key id>:<...>`, AES-256-GCM bound to the tenant and the credential's name, under the tenant's own key, which is kept wrapped beside the vault key (`vault-keys/` next to `VERA_VAULT_KEY_FILE`, default `<config home>/vault.key`, never in the head's database or in a git history). Reading a credential accepts both a sealed value and a plain hand-made file. A backup carries the keys: without them those credentials are typed again ([servers/settings.md](../develop/servers/settings.md)).

## The file, block by block

Every top-level key is listed here. `req` means the loader refuses the file without it. The Settings area edits all of them except where noted; each field also describes itself ([The settings schema](#the-settings-schema)).

| Key | Req | What it is |
| --- | --- | --- |
| `id` | yes | the tenant id (lowercase letters, digits, hyphens; it names directories, containers and the image) |
| `owner` | | the person Vera addresses in its texts |
| `persona` | yes | who Vera says it is |
| `brand` | yes | palette, mark, installed-app identity, theme |
| `domain`, `domainAliases` | yes, no | the hostname the head is served on, and other names for it |
| `locale` | yes | the head's languages |
| `legal`, `welcome`, `footer`, `helpUrl` | first three | the legal pages and the head's texts |
| `auth` | yes | how people sign in |
| `access`, `roles` | `access` yes | who owns the installation, what each role may do |
| `models` | yes | providers, models, routing, internal services |
| `servers` | yes | the tool servers |
| `voices` | yes | the list of agents, the ones in the picker |
| `features` | yes | one switch per optional part of the product |
| `credentials`, `secrets` | `credentials` yes | credential names and files; keys a paired machine may read |
| `deploy`, `inbox`, `retention`, `sharing`, `storage`, `spend`, `memory`, `gates` | no | ingress, inbound messages, conversation lifetime, shared-chat link lifetime, where files are kept, allowances, memory tuning, question lifetimes |
| `outside` | no | how far each function may be opened to apps and programs outside Vera |
| `containerBrowser` | no | browser containers |
| `settings`, `skills`, `artifacts`, `browserPanel`, `quickPrompts`, `skillTrees` | no | the blocks of the features of the same name |

### `id`, `owner`, `persona`

```yaml
id: example
owner: { name: Giulia }          # optional: "Tell Giulia you are waiting"; unset, texts say "the owner"
persona:
  name: Vera                     # used in prompts, legal pages and the default app icon
  pronoun: they/them
  description: A daily-driver assistant that asks instead of assuming, and remembers.
  personality:                   # optional; every field has a neutral default
    tone: calm and precise
    traits: [attentive, plain-spoken, unhurried]     # up to five words
    status: short and in the present tense, one plain sentence
    statusWords: { done: Done., sorry: That did not work. }
```

Changing `id` is a new deployment. `persona.description` is what the model reads about who it is, one string in one language (the agent answers in the language the person writes). `persona.personality` shapes Vera, the first agent (the one a new chat opens on): `tone`, `traits` and `status` are written into its prompt, and `statusWords` sets the line the head's animated face says for each expression (idle, listening, thinking, working, browsing, waiting, done, sorry, asleep); an expression left out says the head's own plain word.

### `brand`

```yaml
brand:
  palette:                       # named hues; fields elsewhere refer to them by name, never a raw colour
    graphite:
      { fg: "#1f2328", bg: "#eaeef2", ring: "#1f2328", dark: { fg: "#e6edf3", bg: "#2d333b", ring: "#e6edf3" } }
  mark: { kind: glyph, glyph: initial, hue: graphite }   # or { kind: logo, logo: brand/logo.svg, hue: graphite }
  pwa:
    name: Vera
    shortName: Vera
    themeColor: "#111111"
    backgroundColor: "#ffffff"
    # description, themeColorDark, backgroundColorDark: optional
  theme: { accent: "#0969da", accentHover: "#0550ae", dark: { accent: "#58a6ff", accentHover: "#79c0ff" } }   # optional
```

Every palette entry needs a light triple and a dark triple, and `fg` on `bg` must measure at least 4.5:1. `mark` is one drawn glyph (`check`, or `initial` for the persona's initial) or one logo file, never both; its `hue` must be a palette entry. The PWA manifest needs real values, so its four colours and names are literal. `brand.theme` applies one accent to buttons, links and focus rings; unset, the head keeps its own. The brand and the legal pages are baked into the head's image: a change to them needs the image rebuilt ([overlay.md](../develop/overlay.md)).

### `domain`, `locale`, texts, `legal`

```yaml
domain: vera.example.com          # a hostname, no scheme; it must be the address people's browsers reach
domainAliases: []                 # only used to refuse a public gate address that is the head's under another name
locale:
  default: en-US                  # what a person with no choice of their own is shown
  supported: [en-US, it]          # the languages the interface and the tenant's texts are fit for
  timezone: Europe/Rome           # optional IANA name: the zone a new schedule starts in, and the one every agent is told the time in
legal: { privacy: legal/privacy.md, terms: legal/terms.md }
welcome: "Hi. Ask me anything, or tell me what you'd like me to remember."
footer: "Vera · a daily-driver agent platform"
helpUrl: /                        # optional: a help page of your own, a row of the account menu beside the guide; unset or "/" adds none
```

`locale` may be written as a bare tag (`locale: it-IT` means `{ default: it-IT, supported: [it-IT] }`). Every tag is resolved the way the head resolves one (`it-IT` is `it`, `pt` is `pt-PT`); a tag the head ships no language for fails the load with the list it ships, and `default` must be one of `supported`. `locale.default` drives the head's language for a person who has not chosen one, the persona prompt's "answer in", the announcements, the PWA manifest language and the title language where `models.titles.language` is `locale`. It does not decide the language of a conversation.

**Text in more than one language.** Each of these fields is a string (the text in `locale.default`, the only text there is) or a map keyed by language tag that adds the others: `welcome`, `footer`, `voices[].label`, `voices[].description`, `brand.pwa.name`, `shortName` and `description`, `servers[].title`, and `legal.privacy` and `legal.terms` (a map of tag to path, the path being exactly `legal/<language>/privacy.md` or `terms.md`).

```yaml
locale: { default: it, supported: [it, en] }
welcome: { it: "Ciao, due righe e ricordo quello che mi dici.", en: "Hi, two lines and I remember what you tell me." }
legal:
  privacy: { it: legal/it/privacy.md, en: legal/en/privacy.md }
  terms:   { it: legal/it/terms.md,   en: legal/en/terms.md }
```

A key must be one of the supported languages (spelled as the head spells it: `en-US` is `en`), two keys may not be one language, and the map must hold the default language's entry, which is what a reader whose language the map lacks sees. A tenant with a second language and no translations is valid. `persona.description` is not translated; the page's description is `brand.pwa.description`, which is optional and translatable and defaults to the persona's.

What each surface does: the legal pages are one page per language plus the default page with a small script that opens the reader's language (the language cookie, then the stored choice, then the default; never the browser's); the manifest gets a `manifest.<language>.webmanifest` per translated language; welcome, footer, agent labels and descriptions reach the head as one JSON variable (`TENANT_TEXTS`) that the head's client lays over the default text for the reader's language. An agent's instructions are never translated. Not covered: push notification text, a scheduled chat's title and anything an agent writes itself.

Legal text may use `{{retentionDays}}`, filled from `retention.conversationsDays`; a page that uses it with no `retention` block fails the render rather than printing an unresolved slot.

### `auth`

```yaml
auth: { kind: email-only }                                    # accounts are made by an administrator's link
auth: { kind: email-only, passkeys: true }                    # and each person may add a passkey
auth: { kind: oidc, provider: google, allowedDomains: [example.com] }   # company sign-in
```

`email-only` is a head whose people each get a password from an administrator's link. `oidc` is company sign-in through one OpenID Connect provider ([sign-in.md](../administer/sign-in.md) has the setup of each): the head hides the email form, a person signs in through the provider's button and is created at their first sign-in, and only an address on `allowedDomains` that a role lists may under the default `joinPolicy: roster` (every address of the domain under `domain`; an address an administrator invited is let in while it is listed in a role, [multi-user.md](../administer/multi-user.md)). The fields:

| Field | Meaning |
| --- | --- |
| `provider` | `google`, `entra` (Microsoft Entra ID) or `generic` (any OpenID Connect provider: Okta, Keycloak, Authentik) |
| `issuer` | `generic` only: the provider's https address, the one its discovery document is under |
| `tenantId` | `entra` only: the directory (tenant) id, a GUID (not a domain: Entra's discovery document names the GUID as its issuer) |
| `requiredGroup` | `entra` only: the object id of a group a person must belong to ([sign-in.md](../administer/sign-in.md)) |
| `allowedDomains` | at least one email domain; the owner's domain must be one |
| `joinPolicy` | `roster` (the default) or `domain`: under `roster` only an address a role lists (or the owner, or an invited one) may sign in; under `domain` every address of `allowedDomains` may, as `access.member` ([sign-in.md](../administer/sign-in.md), "Who may join") |
| `label` | the button's text, in the head's default language; unset, "Sign in with Google" (the provider's name) in that language |
| `emailClaim` | the claim the account's email is read from, and the only one: a login whose token lacks it is refused. Unset, the head's own order (`email`, `preferred_username`, `upn`) |

It requires the credentials `OIDC_CLIENT_ID` and `OIDC_CLIENT_SECRET` (the OAuth client made at the provider, with exactly one redirect URI, `https://<domain>/oauth/openid/callback`) and `OPENID_SESSION_SECRET` (the key the head signs its sign-in session with; the installer makes it and `veractl render` makes it when its file is missing); a tenant missing one fails to load naming it. The old `auth.kind: google-sso` and its `allowedDomain`, `GOOGLE_OIDC_CLIENT_ID` and `GOOGLE_OIDC_CLIENT_SECRET` are gone and a file naming one fails to load saying what to write instead. `veractl doctor` checks the three credentials are set, fetches the provider's discovery document, requires its issuer to be the configured one and reports the redirect address the client must list (the fetch is skipped offline). Its `openid-accounts` row fails, naming them, while a password account other than the sync account is left in the head (`veractl up` stops on it too): the password route is open to every account that has a password. Company sign-in also renders `ALLOW_EMAIL_LOGIN_OVERRIDE`, so the installation's own sync account, which has a password, can sign in while the form is hidden.

#### Passkeys, SAML and LDAP

**Passkeys** (`auth: { kind: email-only, passkeys: true }`). The customer brings nothing but people with a device that holds passkeys. Vera renders `ALLOW_PASSKEY_LOGIN=true`; a person adds one in their account settings, confirming with their password, and then signs in with it. They are for accounts with a password of their own, never for a company provider's, which keeps sign-in and offboarding at the provider. A passkey is bound to `domain` for life, so `veractl render` (and with it `up` and every apply from Settings) refuses a new domain while any passkey is stored, and also when the head cannot be asked; turning passkeys off does not remove the stored ones or lift the refusal.

**SAML.** Not offered. A customer would bring the identity provider's entry point, issuer and signing certificate; Vera would have to render them (`SAML_ENTRY_POINT`, `SAML_ISSUER`, `SAML_CERT`, `SAML_SESSION_SECRET`), with the join policy, the accounts and the proof that company sign-in has. The head hides SAML whenever OpenID Connect is configured, and every provider asked for so far speaks OpenID Connect.

**LDAP.** Not offered. A customer would bring a directory the installation can reach, a bind account and a search base (`LDAP_URL`, `LDAP_USER_SEARCH_BASE` and the rest). With those set the head checks every password sign-in against the directory, local accounts included, so the sync account the installation works as could no longer sign in: Vera would first have to give it another way in, or a directory entry of its own. No customer has asked.

### `documents`

Unset by default. `documents.sharepoint.url` (`https://<company>.sharepoint.com`, no path) adds SharePoint and OneDrive files to the attach menu of people who sign in with Microsoft. It needs `auth.provider: entra` and permissions on the app registration: [sign-in.md](../administer/sign-in.md), "SharePoint files".

### `access` and `roles`

```yaml
access:
  owner: owner@example.com        # required: an administrator, and the person older records belong to
  ownerUserId: 64f0c0ffee0000000000abcd   # the owner's id in the head; the installer writes it once the first admin exists
  sessionDays: 90                 # days a person stays signed in (the refresh token's lifetime), 1 to 365; unset is 90
  agents: central                 # central | personal; ignored with the head's VERA_OWN_AGENTS on: remove it
  ownAccounts: by-permission      # machines, plans and GitHub need their permission too (`veractl install` writes it)
  member: { grants: [], voices: ["*"], connectors: ["*"] }   # what everyone in no declared role may do
roles:
  - name: sales
    members: [sam@example.com]
    grants: [browser.use, accounts.google]
    voices: [support]
    connectors: [crm]
```

**`access.agents` and one builder.** With the head's `VERA_OWN_AGENTS` on, everybody makes agents on the Agents page and `access.agents` decides nothing: the file still loads with `central` or `personal`, and `veractl doctor` and Settings say to remove the line. Before removing it from a `personal` file, take `AGENTS.CREATE` and `MARKETPLACE.USE` out of the roles that name them: without the line the file is `central`, which refuses both. The agents people made with the old builder keep working where they are used, and the Agents page offers to bring them over (`docs/develop/head/new-chat.md`, "Agents made with the old builder").

This is the model of who may do what; [multi-user.md](../administer/multi-user.md) explains it in full: grants (`settings.read`, `settings.write`, `credentials.write`, `users.manage`, `browser.use`, `outside.connect`, `skills.create`, `connectors.add_supported`, `connectors.add_custom`, `browsers.add`, `secrets.write`, `sharing`, `sharing.guests`, and the `accounts.*` of [connecting one's own accounts](../administer/multi-user.md#connecting-ones-own-accounts)), `sections`, `voicePicker`, `models`, and what the loader refuses. `roles[].capabilities` and `roles[].system` carry the head's own per-feature and admin permissions (validated against the head's lists); a role holds exactly what it names. A role name must not be `user`, `admin`, `members` or `permissions`, and one person holds exactly one role. At most one role is `admin: true`, and it carries no grants of its own.

Roles are applied by the sync (`veractl apply --class sync --roles`), not at start, because the head has no yaml for custom roles. The head reads who holds a role from its environment, so a change of members is a render.

### `models`

```yaml
models:
  providers:
    - id: claude
      kind: anthropic
      label: Claude
      models:
        - { id: claude-opus-5, label: Claude Opus 5, price: { input: 15, output: 75 } }   # price optional, per million tokens
  routing: { chat: claude/claude-opus-5, memoryAgent: claude/claude-opus-5 }
  defaults: { maxContextTokens: 200000, maxOutputTokens: 32000 }
  titles: { language: conversation }          # conversation | locale
  services:
    titles: { model: claude/claude-sonnet-5 }
```

Every model named here and on an agent is optional ("The model of every job", below).

A model is always written `<provider id>/<model id>`, split at the first `/`. The loader refuses a reference to an undeclared provider, to a model the provider does not list, two providers with one id, and one model id served twice on one head endpoint. `models.defaults` is written explicitly because the head otherwise computes a context reserve nobody chose; it flows into every agent and the picker. A provider's `models[]` is also the set a person may pick from and the "enabled" set of the model catalog.

**Providers.**

| `kind` | Needs | Default credential | Rendered as |
| --- | --- | --- | --- |
| `anthropic` | optional `baseURL`: an Anthropic-compatible endpoint in front of the key | `ANTHROPIC_API_KEY` | the head's built-in Anthropic endpoint; a `baseURL` becomes `ANTHROPIC_REVERSE_PROXY` |
| `openai` | nothing else | `OPENAI_API_KEY` | the built-in OpenAI endpoint |
| `google` | nothing else | `GOOGLE_KEY` | the built-in Google endpoint |
| `vertex` | `region` | `GOOGLE_SERVICE_KEY_FILE` (a service-account JSON) | Claude on Vertex through the built-in Anthropic endpoint (`ANTHROPIC_VERTEX_REGION`) |
| `bedrock` | `region`; optional `guardrail`, `inferenceProfileArn` and `credential` | none by default: the instance role is the credential; a `credential` (an `aws` secret, below) is for a host with no instance role | the built-in Bedrock endpoint |
| `openai-compatible` | `baseURL` and a `credential` (any name) | none | one custom endpoint named by the provider's `id` |
| `subscription` | `service`: `claude` or `codex`; no credential, `baseURL` or `region` | none | one custom endpoint named by the provider's `id`, served by the subscription proxy |

A field a kind does not take is refused (a `region` on `anthropic`, a `baseURL` on `openai`, a `credential` on `subscription`). `anthropic` and `vertex` share the head's one built-in Anthropic endpoint, so declare at most one of them; a Claude plan is a custom endpoint and sits beside either. A custom-endpoint provider cannot take an id the head keeps for its own endpoints (`google`, `anthropic`, `bedrock`, `agents`, ...). `guardrail` (`{ id, version, trace }`, applied on every call) and `inferenceProfileArn` (so a tenant's Bedrock spend has its own line in Cost Explorer) are Bedrock-only. A credential not named like the usual one still works: the value reaches the variable the head reads as well. Credential values reach `secrets.env` only.

A `bedrock` provider on a host with no EC2 instance role (a server of its own, another cloud) names a `credential`: an entry of `credentials` whose value is an `aws` secret (`accessKeyId`, `secretAccessKey`, and optionally `roleArn`, `region` of the STS endpoint, `durationSeconds` 900 to 3600 and `sessionPolicy`; [servers/secrets-broker.md](../develop/servers/secrets-broker.md), "Cloud and database keys"). It is never rendered as a key: the secrets broker (so `features.settings` is required) exchanges it with STS and keeps short-lived credentials in a file the head reads through the profile `BEDROCK_AWS_PROFILE=vera-bedrock` (`AWS_CONFIG_FILE` names a config that holds that profile only), so `secrets.env` and the head's environment carry no AWS key and what the head holds ends within `durationSeconds`. The credential is named `BEDROCK_` or `CONN_` followed by capitals, digits or `_` (so never a name the head's AWS clients, the installation or a service reads for something else, such as `ANTHROPIC_API_KEY` or `AWS_ACCESS_KEY_ID`), and may not be shared with another provider, a server, a sender or a worker. Whatever it is called, no service is given a copy of its file. Give the key only `bedrock:InvokeModel*` on the EU models the provider lists (and, with a `roleArn`, the role the same); `veractl doctor` checks the value's shape and that the head's credentials are there and not ended. It is set in the tenant file and the credentials folder by the operator: the Models area of Settings does not offer it. The host's own model calls (the skills learner, translation, research) use the same provider: a Converse call signed with the short-lived credentials the broker keeps for the head (read from its directory under the services' home, never the long key, which no service is given), or with the instance role when the provider names none, so on a Bedrock-only installation they run on Bedrock and their text stays with AWS; `region` must be an AWS region such as `eu-west-1` for them. A model id may be an inference profile (`eu.anthropic...`); an `inferenceProfileArn` is sent in its place, as the head does, and a `guardrail` rides along. Memory runs on Bedrock too: with `models.routing.memoryAgent` on an Anthropic model of a `bedrock` provider, Hindsight keeps speaking Anthropic Messages to the memory gate's model relay, which signs each call for Bedrock with the same short-lived credentials (or the instance role), so Hindsight's environment holds no AWS variable; the cleanup's merge step calls the model the same way as the services do ([servers/hindsight.md](../develop/servers/hindsight.md), "Bedrock as the extraction model"). A Bedrock `memoryAgent` of another model family is refused by the render: Bedrock takes a Messages body only for its Anthropic models.

`veractl doctor` calls each model of a `bedrock` provider once, one token each, and prints a `bedrock-model <id>` row with the region, the latency and the identity AWS says is calling, or
why the model does not answer (a wrong region, an unknown id, access denied, expired or refused credentials, no answer in fifteen seconds). Bedrock being busy, slow, unreachable or in error,
and a model that no agent, route or service uses, are warnings; the rest fail. The identity is printed without its account id. `--offline` skips it. The model test of the Settings area does the same for a saved provider ([servers/settings.md](../develop/servers/settings.md)).

A `subscription` provider needs `features.subscriptionProxy` and spends the Claude or ChatGPT plan of the person whose turn it is: each person signs in to their own account in Settings, and the head adds that person's private prefix to the model of every turn ([servers/subscription-proxy.md](../operate/subscription-proxy.md)). A person with no account for the service is not offered those models. A job done for a person (the learner, project notes, web search and research) spends that person's accounts too; memory alone pays with the accounts given to it.

`providers[].grants` says who uses an API key and with which models: `[{ who, models }]` with `who` a lowercase email or `role:<role name>` (`role:member` is everyone in no declared role) and `models` the ids the provider lists, or `["*"]` (the default). An administrator may use every model of every key. An agent's picture (`voices[].pictures`) spends a key with `grants` only for the people a grant of every model, or of the picture model, names; anyone else's goes to the next route. A `subscription` provider takes no grants (a plan's people are given on each account). `roles[].models` and `access.member.models` list the models besides an agent's own that a role may pick.

**The model of every job.** Every job that calls a model is one of an agent, memory, or a service of `models.services`. What the file names wins; a job it names no model for runs on a default the loader works out from the providers (`src/providers/model-jobs.mjs`), always a model some provider lists.

| Job | Named at | Default |
| --- | --- | --- |
| an agent a person talks to | `voices[].model` | `routing.chat`, else the strongest model of the chat's provider |
| an agent another agent delegates to (`subagents.childVoices`) | `voices[].model` | delegated work runs on the faster model of the chat's provider; talked to directly, as above |
| conversation titles | `services.titles` | the cheapest model of the chat's provider (without the Settings service, a chat on another provider is titled with its own model) |
| quick prompts | `services.quickPrompts` | the title model the file names, else the cheapest |
| web research (`web_search`, `web_research`) | `services.research` | a capable model of the chat's provider, else of the next one with a search tool; only with a `websearch` server |
| the skills learner | `services.skills` | a capable model; only with `features.skills` |
| memory extraction and cleanup (the group's archive; a person's own runs on theirs, servers/hindsight.md) | `routing.memoryAgent` | a capable model of the chat's provider |
| summaries of a long conversation | `services.summaries` | the model the conversation runs on |
| text that leaves in a person's name | `services.writing` | the strongest model of the chat's provider |
| second read of payments and deletions | `services.secondRead` | a capable model of the chat's provider, never the one that made the call |
| an agent of a person's own, prepared from one sentence (`VERA_OWN_AGENTS`) | `services.agentDraft` | the strongest model of the chat's provider |
| Vera's own rounds (`features.initiative`; a round reads and records matters) | `services.initiative` | the middle model each person has; no person chooses it |

For a job asked from inside a conversation (the title, the text in a person's name, the second read, delegated work) the chat's provider is that of the model the chat runs on; for the rest, quick prompts among them, and for the defaults the loader writes, that of the agent a new conversation opens on (`softDefault`), else the first provider. Only the title keeps to it: the model the file names for titles counts where it is on the chat's provider, else the default there. Every other job takes the model the file names whatever the chat's provider. What a person chose for a job goes first whatever its provider. "Strongest", "faster", "capable" and "cheapest" are read from the family word in a model id (`opus`, `sonnet`, `haiku`, `mini`, `nano`, `flash`, ...), then its version, then its `price` where the file gives one; an id with none of those words counts as a full model. A provider that cannot do a job is passed over (research needs `anthropic`, `openai`, `google` or a plan, and no `baseURL`; the learner no `vertex`; memory with `features.memory`, which is Hindsight, no `vertex` and on `bedrock` an Anthropic model); when none can, the job has no model, and a render with Hindsight on and no memory model says why. An agent stays one agent: the faster model of a delegated agent is applied by the head to the delegated run only (`TENANT_DELEGATED_MODELS`), and naming `voices[].model` sets both. Each person may choose another for the delegated work of their own chats (Settings, Account, "Models for your chats"): one row per delegated agent their role lets them talk to, the installation's first and then only the models they were granted, kept on their user record and checked against the grant and the plan route on every run. A job on an API-key provider pays with that provider's key; on a `subscription` provider research, the learner and memory pay with the accounts given to them in Settings, Models and accounts, and the rest with the plan of the person whose chat it is. A default needs no listing in a role. On a plan, a delegated run or a title whose model the person's turn could not be routed to (no account of theirs holds it, or the account they picked does not) stays on the agent's or the conversation's model; an approval card keeps its fixed wording and quick prompts are skipped.

`services.translation` is retired (coding left Vera): a file that still has it loads, and it is ignored.

**The model of a job, for one person.** Every job of a person's is asked of the Settings service (`GET /v1/accounts/model`, and in one `POST /v1/accounts/models` for what a turn needs at once), and the first of these wins: what the person chose for the job; what the file names for it, if the person may use it (for the title, only on the chat's provider); else the best model for the job among the ones they may use. That last pick takes the chat's provider first and another of theirs only when that one cannot do the job, except for delegated runs, helpers, approval cards and quick prompts, which stay on the installation's default where it is on an API key they may use. A person may use the models their accounts and keys grant them, and, on an API key, the own model of the agent of the conversation (for a delegated job, of the delegated agent), which needs no grant; no other agent's. With none the job does not run for that person, and a turn says why. Learning, research, memory, summaries and the memory agent still take the default above.

A chat with an agent adds one step: a model Vera picked for it stays while the person may use it (the answer and the conversation record it). A chat's model, the administrator's or the best of theirs, is picked whether or not its account works, so a signed-out account is said by the turn instead of the chat moving. A person's own choice for a job is made in Settings, Your models, is kept by the Settings service and checked at every use; what they may no longer use is left aside and the list says why. The head asks for every job, on a key as on a plan, and a job it runs on the installation's key model (titles, cards, quick prompts, summaries, scheduled chats, the helpers, delegated runs) needs no grant for that model, as an agent's own needs none. Where the file names no model for a delegated agent or a helper, the default on a key is still what runs, whatever else the person's grants hold.

What happens to the text in a person's name and the second read:

- **The Settings service answers** (`features.settings`): the model above, or nothing where the job stopped.
- **It is configured and does not answer**: the job does not run for that turn. The agent's text stands, and a payment or a deletion is marked as not re-read.
- **There is none** (`features.settings` off, the default): there are no grants to read, so both run on the agent's own model when it is on an API key and is not the model that made the call, and otherwise not at all. That is the agent's strong model for the text of a delegated or helper run, and for re-reading its payment.

An agent whose model is on `anthropic`, `openai` or a plan searches the web with its model's own tool and needs no server. A role that lists `connectors` must list `websearch` for its people to have either.

**Claude on Bedrock.** A Claude model on a `bedrock` provider takes these parameters, on an agent's own model and on a model a person picks for a project or a conversation; every other Bedrock model has them removed.

| Parameter | On the wire (Converse) | Note |
| --- | --- | --- |
| `thinking`, `thinkingBudget` | `additionalModelRequestFields.thinking` | adaptive from the 4.6 models on, with no budget |
| `effort` | `additionalModelRequestFields.output_config.effort` | the 4.6 models on; an agent's `effort` |
| `promptCache`, `promptCacheTtl` | `cachePoint` blocks in `tools`, `system` and `messages` | on unless set to false, with a 1 hour lifetime unless set to `5m` |
| `topK` | `additionalModelRequestFields.top_k` | only while thinking is off, since Claude refuses it beside thinking; removed for the models that take no sampling parameters (Sonnet 5 and Opus 4.7 on) |
| `web_search` | not sent | no search tool on Bedrock here; the `websearch` server's `web_search` covers it |

AWS only caches a prefix above the model's minimum (512 to 4,096 tokens), and reports what it read in the response, which the usage ledger counts as cache reads.

**EU residency.** `models.residency: eu` declares that prompts must stay in the EU, and the loader refuses the file, with a sentence naming the provider, when any provider could send them out:

| Provider | Refused when |
| --- | --- |
| `bedrock` | a model id is not an `eu.` inference profile (a `global.`, `us.` or bare id), the `region` is not an EU AWS region (`eu-west-1`, `eu-central-1`, ...; `eu` alone is not one), or an `inferenceProfileArn` is outside an EU region |
| `vertex` | the `region` is not `eu` or a `europe-*` location |
| `anthropic`, `openai`, `google` | always: the vendor API offers no EU pinning here |
| `subscription` | always: a plan runs wherever the vendor runs it |
| `openai-compatible` | it has no `residencyAttestation` |

Every service model (`research`, `skills`, `titles`, `quickPrompts`, `summaries`, `writing`, `secondRead`, `agentDraft`, `initiative`) and the memory model (`routing.memoryAgent`) is a model of some provider, so a service on a refused provider refuses the file. Web research stays unavailable on such a tenant: only `anthropic`, `openai`, `google` and a plan can search, and all are refused, so leave `services.research` out (no default is picked for it either). `providers[].residencyAttestation` (only on `openai-compatible`) is the operator's written statement of where the endpoint runs and on what terms, for example the contract and the EU region; Vera cannot see that from the file, so it takes the statement, and `veractl doctor` prints a `residency` row listing every provider that rests on one. A Bedrock account should also deny `global.` profiles with an SCP: the file check cannot see the account's policy. Settings shows the field as "Data residency" ("Residenza dei dati").

### `servers`

A server is a tool endpoint the head can mount. An agent reaches a server only by naming it in its own `servers` list.

```yaml
servers:
  - name: example-tracker
    transport: { kind: streamable-http, url: https://mcp.example-tracker.com/mcp }
    auth: { kind: header, header: Authorization, ref: EXAMPLE_TRACKER_API_KEY, scheme: Bearer }
    chatMenu: false
    timeout: 60000
    identity: example-workspace
    writeTools: [create_*, update_*]
    healthcheck: { tool: ListTeams, args: {} }
```

Required on every server: `name`, `transport`, `auth`, `chatMenu`, `timeout` (milliseconds) and `identity` (the account, profile or memory bank it acts as, so a call can be checked against it).

| Field | Meaning |
| --- | --- |
| `transport` | `{ kind: streamable-http, url }`, or `{ kind: stdio, command, args, env? }` for a process the head starts (`env` maps variable names to credential names) |
| `auth` | `{ kind: header, header, ref, scheme }` (a credential in a header); `{ kind: oauth, scope?, authorizationUrl?, tokenUrl?, clientIdRef?, clientSecretRef?, redirectUri?, tokenExchangeMethod? }` (a vendor's server; with none of the URLs it uses dynamic client registration); `{ kind: oauth, connect, scope? }` (a vendor's server signed in with Vera's own app, `connect` naming the provider; hosted only, needs the tenant's `connect.url`, [the connect service](../develop/servers/connect.md)); `{ kind: oauth-user, clientIdRef, clientSecretRef, scope? }` (a server this deployment runs, authorizing per user); `{ kind: none }` |
| `chatMenu` | show it in the composer's own picker; usually off, because reaching a server is a deliberate act through the agent that carries it |
| `healthcheck` | `{ tool, args? }`: a real tool call `veractl doctor` makes. Without it a header-auth server is `skipped`, never a false pass |
| `owner` | an email: the server is that person's alone, an administrator included. Required on every browser mount; refused on an installation service |
| `scope`, `memory` | `memory: personal` or `group` marks a memory server; `scope: user` gives each person their own (see Memory below) |
| `serverInstructions` | `true` sends the server's own advertised instructions on first tool selection; a string overrides them; unset sends none |
| `limit` | one plain sentence about what the server cannot do, shown to the person using it |
| `title` | the name the head shows for it (letters, digits, spaces, hyphens, apostrophes; a text or one per language) |
| `logo` | an `.svg` file in the tenant directory, relative, shown wherever the server is listed |
| `fileLinks` | path prefixes (`/attachments/`) under this server's own address whose links in a result are files of the conversation; `streamable-http` only; each prefix starts and ends with `/` |
| `fileLinkOrigin` | the public origin (`https://vera.example.com`, no path) that this server's file links carry when it is not its transport's, as the per-user `gws` writes them: a link there under a `fileLinks` prefix counts as the server's own and is fetched from the transport's origin, never from this one; needs `fileLinks` and `fileLinkTools` |
| `fileLinkTools` | the server's tools (names as it advertises them, `get_drive_file_download_url`) whose results carry its file links: a link counts only in the result of one of them, and the same address in a document, a mail or a search hit is shown, never fetched; needs `fileLinks`, and `fileLinkOrigin` needs it; unset on a server with no `fileLinkOrigin`, every tool's result counts |
| `imageHosts` | hosts (`images.example.com`) or suffixes (`*.example.com`) whose pictures a card shows by itself when it binds one to a result of this server; a picture from any other host, or from a server with none, is fetched only when the person presses "Show the picture from <host>" or has kept that host as always shown. Without a press every redirect must stay on a listed host. List only hosts you control, or that serve only your own content: anyone can put a file on a shared host, so never `*.amazonaws.com` or the like. Not for `workspace` or `websearch`, whose results are whatever a run or a page wrote |
| `fileRefs` | tool and argument pairs (`{ tool, argument, shape: base64, sha256?, mimeType? }`) that take a file of the calling agent's workspace folder: the model writes `{ "workspace_path": "<path>" }` there and the head puts in the bytes, up to 25 MiB; needs `features.workspace`; whether the tool asks first (`writeTools`, `approval.ask` or `gateUnclassified`) is the tenant's choice ([servers/workspace.md](../develop/servers/workspace.md), "Handing a file to another tool") |
| `hosted` | marks a server the installation runs itself (Google, WhatsApp, Telegram; below) |

**Write approval.** Three mechanisms put a click in front of a tool, all rendered into the head's tool-approval configuration ([write-approval-gate.md](../develop/write-approval-gate.md)). Patterns are bare tool names or globs, without the head's `_mcp_<server>` suffix.

- `writeTools`: this server's mutating tools. A call to one pauses for an approve or reject click that no model judgement can wave through. A browser mount's writes are gated by the escalation service already and must not be listed here.
- `approval: { ask, deny }`: `ask` pauses like `writeTools`; `deny` refuses the call outright, even when approvals are bypassed.
- `gateUnclassified: true` with `readTools`: every tool the server lists that `readTools` does not name raises the same card, so a tool the server ships tomorrow is a write until someone lists it (in a chat, a connector the product knows also runs calls that read or can be undone: `docs/develop/write-approval-gate.md`, "What the product knows of a connector"). `readTools` without `gateUnclassified` is a load error, and a pattern in `readTools` that also appears in `writeTools` or `approval` is refused. Opting a server in moves the head's whole endpoint from `mode: bypass` to `mode: default`. `veractl doctor` lists the tools nobody classified.
- `readCalls` (with `gateUnclassified: true`): for one generic tool that reads or writes by what the call says, the calls that are reads. Each rule is `{ tool, when: [{ argument, oneOf | pattern }] }`: the tool's exact name (no glob), and conditions that must all hold on the call's arguments, `oneOf` being texts compared ignoring capitals and the spaces around the argument and `pattern` an anchored regular expression (`^...$`, compiled, no quantified group and no backreference; the head matches it with RE2). Every other call of that tool asks, and so does one whose arguments cannot be read; a paired machine's relay refuses it. At most 32 rules a server; the tool is named in no `readTools`, `writeTools` or `approval` entry; a memory server cannot list any. Example: on a Wix connector, `method` one of `GET` and `HEAD`, or `method` `POST` with a `url` that matches `^https://www\.wixapis\.com/wix-data/v2/items/query(\?[^#]*)?$`, are reads, and an insert, an update, a delete and a publish ask ([write-approval-gate.md](../develop/write-approval-gate.md#reads-told-apart-by-their-arguments)).
- `askCalls` (needs no `gateUnclassified`): the inverse of `readCalls`, for one generic tool that runs free except for some calls, such as a delete told apart by an HTTP method and a URL, or by the code the model writes. Same rule shape and the same matcher as `readCalls`; a call that matches a rule asks, every other call of the tool runs without a card, and so does the one thing the head cannot read: a call whose arguments cannot be read, or a pattern the head cannot honour, asks. A paired machine's relay refuses a matching call. A tool is listed in `readCalls` or in `askCalls`, never both, and in no `readTools`, `writeTools` or `approval` entry; a server may set `gateUnclassified` as well, and a memory server cannot list any. At most 32 rules a server. A condition on a URL may set `decode: true`, which matches the address as a URL parser reads it (percent-escapes decoded once, edges trimmed; an address that does not decode asks). A rule over code is a guard against a mistake, not against a model that hides a delete. `docs/develop/write-approval-gate.md`, "Asking only for the calls that cannot be taken back", has the Wix example.

**A stdio server that runs a package.** A `stdio` server that runs a package from a registry (`npx -y mcp-discord@1.5.4`) must name an exact version; a file that names the package unpinned does not load. The package is fetched once into the head's image at build time, so no head start downloads anything ([install.md](../develop/pins.md#pins)).

**Browser mounts.** A `stdio` server named `browser` or `browser-<profile>` that runs the browser guard (`/app/browser-guard/mcp-shim.mjs`, in the head's image) takes switches in its own `args`, before the `--`. They are not tenant keys, and the renderer copies `args` unchanged (it only adds `--workspace-tools`, below):

- `--page-frames` keeps a picture of the page each page-changing call leaves, for the head to draw as a card under the call (kept in the head's container for 15 minutes; [servers/browser.md](../develop/servers/browser.md)). Leave it off a client's browser mount unless its owner decides otherwise.
- `--workspace-tools` is not written in the tenant file (a file that writes it does not load): `veractl render` adds it to a mount that an agent mounts together with the `workspace` server, with the environment it needs, and the mount then offers `save_url_to_workspace` and `save_page_pdf_to_workspace`, which save a file from its profile into that agent's workspace folder ([servers/browser.md](../develop/servers/browser.md#saving-a-file-from-a-profile-into-the-persons-workspace)).
- `--handoff-tools` makes the mount offer `request_handoff` and `end_handoff`, the tools an agent uses to hand its own Chrome's screen to the person (a login wall, a one-time code). The mount asks the escalation service (`features.escalation`, no server entry needed), and its `identity` must be a profile name (lowercase letters, digits, hyphens, up to 32). An agent that already mounts the `escalation` server has the same two tools from it and must not add the flag ([servers/handoff.md](../develop/servers/handoff.md)).

**Memory servers.** A tenant with `features.memory` has exactly one personal memory server (`memory: personal`) and at most one group server (`memory: group`).

```yaml
- name: memory
  memory: personal
  scope: user                    # one archive per person: the owner keeps the bank named by `identity`
  transport: { kind: streamable-http, url: http://127.0.0.1:8333/mcp/example/ }   # one bank, through the memory gate
  auth: { kind: header, header: Authorization, ref: HINDSIGHT_API_KEY, scheme: Bearer }
  identity: example              # must be the bank the URL mounts
```

A personal server must be `scope: user` and mount one bank, not a multi-bank endpoint a tool could name another bank on. A group server is `scope: install`, mounts one fixed bank, must set `gateUnclassified: true` and may list only Hindsight's read tools in `readTools`, and its `identity` must not be the owner's bank or a `<bank>-<user>` name. An agent that works for a client says so with `voices[].client`, and the memory gate tags every memory it writes `client:<slug>`; there is no second server per client.

**Hosted servers.** `hosted` marks a server whose container is part of the installation and turns that container's Compose profile on at render.

| `hosted.kind` | Fields | Notes |
| --- | --- | --- |
| `google-workspace` | `clientFile` (the account's OAuth client, a file name under the credential root), `email?` | one process per Google account in `gws-accounts` |
| `openwa` | `account` (the person's session name), `adminKeyFile?` | WhatsApp; the server's `owner` is the person |
| `telegram` | `account`, `apiIdFile`, `apiHashFile`, `userTokenFile?`, `expectedUsername?` | Telegram; the API id and hash are those of the installation's own Telegram application |

Every file a hosted server names is a name under the credential root, never a path. A tenant with no `hosted` server starts none of these containers ([install.md](../operate/running.md#servers-the-install-hosts)).

**Rules that tie servers to the rest.** A server named `escalation`, `browser`, `skills`, `watch`, `pages`, `projects`, `workspace` or `artifacts`, or a memory server, is the face of a feature: an agent that mounts it while the feature is off fails to load, naming the agent, the server and the feature. `watch`, `pages`, `projects`, `workspace` and `artifacts` must be `streamable-http` on `http://127.0.0.1:<port>/mcp` (the only address the service binds), with header auth on `WATCH_API_KEY`, `PAGES_API_KEY`, `PROJECTS_API_KEY`, `WORKSPACE_API_KEY` or `ARTIFACTS_API_KEY` and the healthcheck tool `watch_list`, `page_list`, `list_projects`, `workspace_list` or `list_artifacts`, and `workspace` and `artifacts` must list their write tools (`delete` for `workspace`; `close_artifact` for `artifacts`) in `writeTools`. `watch` and `pages` may list theirs (`create`, `delete`; `page_create`, `page_edit`, `page_delete`, `page_restore`) or leave them out: asking first is the tenant's choice.

### `voices`

```yaml
voices:
  - id: chat
    label: Vera
    description: "The everyday register: asks instead of assuming, remembers, gets things done."
    softDefault: true                  # a new conversation opens here; at most one agent
    prompt: prompts/voice/chat.md
    avatar: { kind: character, character: nora, color: plum }      # glyph | logo | initial | character
    model: claude/claude-opus-5         # optional: see `models`, "The model of every job"
    servers: [example-tracker, memory]
    deny: { example-tracker: [delete_workspace] }                 # tools this agent never gets
    keep: { memory: [recall_mcp_memory, retain_mcp_memory] }      # only these tools of that server
    eager: [get_issue_mcp_example-tracker]
    ceiling: 20000
    describeIntent: true
    subagents: { childVoices: [support], allowSelf: false }
```

An agent has the tools of the servers it names and no others. `prompt` says how to talk, never what is allowed: permissions are the file's, not the prompt's. `deny` and `keep` filter one server's tools for this agent (`keep` is the inverse of `deny`: only the named tools are mounted). `eager` lists tool keys (`<tool>_mcp_<server>`) whose schema arrives loaded instead of behind tool search; keep it to doors the agent uses constantly, because each costs context on every turn. `ceiling` is the token budget the eager set may not cross; the sync fails, naming what is expensive, rather than writing an agent over it. `asks` (default `true`) lets the agent stop to ask a question and put surfaces (choices, drafts, previews) in the chat; an agent whose `ceiling` has no room for those two tools is left without them, with a note from the sync. `describeIntent` makes the tool card show a one-sentence status the model writes in the tenant's language, at the cost of one parameter per tool it is set on: `true` puts it on every tool, `deferred` only on the tools found through tool search (so the eager set and its ceiling are priced as with `false`; an eager tool's card then falls back to a plain label built from the tool), `false` on none. `subagents` (only the main agent) lets it hand work to other agents as isolated subagents. `client` is the client slug described under memory servers.

`pictures: true` (default off) lets the agent make new pictures with `generate_picture`, the head's own tool, priced against `ceiling`. The route is picked at each picture, in this order: the person's ChatGPT plan (the accounts given to them, as for text), an `openai` key, an `openai-compatible` provider that names a `pictureModel` (an Azure deployment at `https://<resource>.openai.azure.com/openai/v1`), `vertex` (on the EU endpoint under `models.residency: eu`, else the global one), a `google` key. Under EU residency Vertex comes first. A route that gives this person no picture (no account, a limit, a refused key, a model it does not serve) passes to the next; a description the provider refuses ends there. The load refuses `pictures: true` where no provider can make one. `providers[].pictureModel` replaces a kind's default (`gpt-image-2`; `gemini-3.1-flash-image` on Vertex and Gemini).

`owner: <email>` makes an agent one person's alone. It mounts only servers owned by the same person and the installation's own services; the load refuses any other, and a shared agent cannot list an owned agent among its subagents ([multi-user.md](../administer/multi-user.md)). An agent's avatar `hue` and `brand.mark.hue` must be palette entries; `kind: glyph` takes only a glyph the generator can draw (`check`); `initial` is a letter.

`kind: character` gives the agent a face, drawn live by the head: `{ kind: character, character: <id>, color?, accessory?, glasses? }`, with no `hue`. One style draws them all, `brand.faceStyle`: `flat` (default), `ink`, `mini`, `line` or `duo`. The agent a new chat opens on takes only a woman, and wears `bob` when its avatar is not a character; a man or a creature there is refused. Every other agent takes any of the 63:

- women: `bob`, `rossella`, `scarlett`, `carmen`, `ginevra`, `bianca`, `nora`, `livia`, `agata`, `zoe`, `amira`, `viola`, `mei`, `ines`, `greta`, `dalia`, `priya`, `aisha`, `zuri`, `naomi`, `marta`, `luna`, `kira`, `tessa`, `rosa`, `sole`, `neve`;
- men: `teo`, `nico`, `leo`, `malik`, `ugo`, `kenji`, `elio`, `axel`, `dario`, `tobia`, `omar`, `bruno`;
- creatures: `fox`, `owl`, `cat`, `robot`, `cloud`, `bubble`, `panda`, `rabbit`, `bear`, `lion`, `tiger`, `dog`, `frog`, `penguin`, `octopus`, `dragon`, `alien`, `ghost`, `star`, `flame`, `mushroom`, `cactus`, `sun`, `planet`.

`color` is `petrol`, `blue`, `plum`, `coral`, `mustard`, `sage`, `sky` or `graphite`; `accessory` is `clip`, `flower`, `bow`, `band`, `beret`, `cap`, `headphones`, `crown`, `santa` or `none` (takes off the character's own); `glasses` is `true` or `false`. Each left out is the character's own. Where only a still picture will do (the agent's own picture, the picker's icon address), a character agent gets its initial in the mark's hue. An administrator chooses all of this on the agent's page in Settings, where the main agent is offered only the women ([servers/settings.md](../develop/servers/settings.md), "A voice's face").

Every `servers`, `deny`, `keep` and `childVoices` name must exist. An agent's prompt is assembled from the tenant's shared blocks and its own file; each agent is created in the head and kept in step by `veractl sync`.

The `voices:` key is the list of agents. The first agent is the one marked `softDefault`; with none marked, the one whose id is `chat` (the older way of marking it); else the first that no other agent delegates to. One agent reaches every project and repository of its person: the one called `chat` where there is one, else the first agent, and never an agent with `client:`. For the release notes: an agent called `chat` keeps the reach it had unless it has `client:`, which it loses; marking another agent as the default does not move the reach to it; in an installation with no agent called `chat`, its first agent now has it.

### `features`

One switch per optional part. A flag turns on a Compose service, a server mount, an environment block and a doctor check; with it off, the container does not exist at all.

| Flag | Runs | Also needs |
| --- | --- | --- |
| `escalation` | `escalation`: questions, gates, handoffs, the push | |
| `browser` | `browser-broker` and one Chrome container per agent | a `containerBrowser` block (required with the flag, refused without it) |
| `memory` | `memory-gate` and `hindsight` | exactly one personal memory server |
| `inboxPush` | none: the route outside services post into a person's chat | `inbox.senders` |
| `budgetGuard` | `budget-guard`: measures and logs every limit window, never stops anything | a window to read: a `subscription` provider or `spend.perUser` |
| `meilisearch` | search over conversation history | |
| `skills` | `skills`: the learning loop and skills tools | a `skills` block and the credential `SKILLS_API_KEY` |
| `routineNotify` | `routine-notify`: tells each person what their scheduled chats did | `inbox.senders` (one distinct user without several people) |
| `watch` | `watch`: URL and price watches that push one alert per change | the credential `WATCH_API_KEY`, the `watch` server, an inbox sender per person |
| `pages` | `pages`: saved drafts and documents with version-checked writes | the credential `PAGES_API_KEY`, the `pages` server |
| `projects` | `projects`: a folder of pages for each project ([servers/projects.md](../develop/servers/projects.md)) | the credential `PROJECTS_API_KEY`, the `projects` server |
| `workspace` | `workspace`: a file area per person, a folder per agent | the credential `WORKSPACE_API_KEY`, the `workspace` server |
| `desktop` | EXPERIMENTAL, none more: the `workspace` service may open a throwaway LibreOffice desktop for one person and agent, with no network ([servers/desktop-container.md](../develop/servers/desktop-container.md)); nothing in Vera opens one yet | `workspace`, and `VERA_DESKTOP_IMAGE_REF` in `install.env` naming an image you built (no release publishes it). Limits in the `desktop` block |
| `artifacts` | `artifacts`: the Artifacts page and its service | the credential `ARTIFACTS_API_KEY`, the `artifacts` server |
| `browserPanel` | `browser-live`: the head's panel of every browser profile, its tabs and live picture | `browser`, `escalation` |
| `settings` | `settings`: the Settings area's host side | the credential `SETTINGS_API_KEY`; someone holding `settings.*` |
| `subscriptionProxy` | `subscription-proxy`: each person's Claude or ChatGPT plan | required by any `subscription` provider |
| `code` | `code`: Vera Code, which takes the tracker cards delegated to Vera ([servers/code.md](../develop/servers/code.md)) | a `code.installations` entry per tracker, each naming in `credentials` its app's secrets (Linear, GitHub) or its service account's API token (Jira, with the `site`); with none the service is idle. Which of a person's machines takes a project's cards follows `code.projects[].chrome`, `.nestedContainers`, `.memoryMb` and `.runners`, and `code.imageArchitectures` ([servers/code.md](../develop/servers/code.md), "Which machine takes a card") |
| `outside` | none yet: apps and programs outside Vera may be let in ([outside-doors.md](../develop/outside-doors.md)) | the Settings area shows Open outside only while it is on; paired machines are not touched by it |
| `selfMonitor` | `self-monitor`: tells the owner when a part stops working | `access.ownerUserId`, to tell anyone |
| `quickPrompts` | none: a background job in the head that writes suggested first messages | `models.services.quickPrompts`, or the title model |
| `initiative` | none: Vera's own rounds: the check for what is new runs, and a round reads and records matters (`initiative.every`, `models.services.initiative`) | a Settings service to read them live |
| `face` | none: the agents' animated faces (`voices[].avatar`, `brand.faceStyle`) | on by default; off, the head draws the mark |

The proxy has no flag: the public door is not something a tenant turns off.

### `outside`, `servers[].outside`, `voices[].outside`

The most each function may be opened to outside Vera, read with `features.outside` and set in the Settings area, Open outside. A level is `closed`, `read`, `write` (what is the person's) or `send` (what reaches another person), each holding the ones before it.

- `outside.memory`, `outside.skills`, `outside.projects`: `closed`, `read` or `write`.
- `outside.personalConnectors`: the most for every connector a person added for themselves.
- `servers[].outside`: the most for one connector of the installation. An installation service or a person's connector takes none.
- `voices[].outside`: `open` or `closed`; unset is closed.
- `outside.maxDays`: the longest an app or a program key may be let in for, 1 to 90 days, 90 unless set.

A level left out is **as today**: each paired machine keeps what it had (its own switches and `servers[].machines`), and nothing else receives it. The Settings service refuses to unset a level once set, and an undo leaves every level as it is and puts back the rest. An app can sign in where `features.outside` is on ([outside-doors.md](../develop/outside-doors.md), "How the sign-in works"); nothing is served to it yet, and no level changes what a machine reaches yet.

Who may let an app in or make a key for a program is the role capability `outside.connect` (administrators always, guests never).

### `mail`

The SMTP server the head sends mail for accounts through ([mail.md](../administer/mail.md)). Without the block no mail is sent. Its password is the credential `MAIL_PASSWORD`, needed when `user` is set.

```yaml
mail:
  host: smtp.example.com
  port: 587                 # 587 with starttls, 465 with tls
  security: starttls        # starttls (the default) | tls | none
  from: vera@example.com
  user: vera@example.com    # left out when the server asks for none
  dkimSelector: s1          # for the DNS check; optional
credentials:
  MAIL_PASSWORD: mail-password
```

### `deploy`, `inbox`, `retention`, `sharing`, `storage`, `spend`, `memory`, `gates`

```yaml
deploy:
  ingress: { kind: acme, email: ops@example.com }     # acme | internal | private | none (install.md, Public access)
inbox:
  senders:
    - { name: inbox, tokenRef: INBOX_TOKEN, userId: "64f0c0ffee0000000000abcd", email: owner@example.com }
retention: { conversationsDays: 90, mode: all }       # 1 to 365 days; temporary | all
sharing: { expiryDays: 30, publicLinks: false, guestDays: 30, guestMaxDays: 90, guestsPerPerson: 10 }   # link lifetime in days (1 to 365); how long a guest lasts, the longest one may, and guests per person
storage:
  files:                                              # where uploads, pictures and what a tool hands back are kept (file-storage.md)
    kind: s3                                          # local (the default) | s3 | azure-blob
    bucket: acme-vera-files
    region: eu-central-1
    credentials: { accessKeyId: FILES_S3_ACCESS_KEY_ID, secretAccessKey: FILES_S3_SECRET_ACCESS_KEY }   # unset: the instance or pod role
spend:
  alerts: [0.8, 0.95]                                 # ascending shares of a window at which administrators are told
  perUser: { start: 50000, refill: 20000, interval: { value: 1, unit: weeks } }
memory:
  loopbackPorts: { api: 8888, ui: 9999 }              # publish Hindsight on the host's loopback only
  cleanup: { schedule: weekly, at: "04:30", staleExperienceDays: 180 }
gates: { pendingTtlHours: 48, resolvedTtlDays: 7 }
```

- `deploy.ingress.appsHost`: the second name MCP Apps views are served from, `apps.<domain>` unless set; with `private` or `none`, setting it is what turns Apps on; never one of the head's own names ([install.md](install.md#the-name-mcp-apps-are-served-from)).
- `deploy.ingress.address`: with `private`, which needs it, one private address; with `acme`, optional, one address of the machine or a list of one IPv4 and one IPv6, which the proxy then listens on alone ([install.md](install.md#listening-on-named-addresses)).
- `deploy.ingress.acmeCa`: with `acme`, another ACME directory than Let's Encrypt's, such as its staging one; an `https` URL ([install.md](install.md#trying-a-certificate-authority-first)).
- `deploy.ingress`: `email` only with `acme`; `port` and `trustedProxies` only with `private` ([install.md](install.md#public-access)).
- `inbox.senders`: one row per sender the inbound route accepts, each with its own token (`tokenRef` names a credential) and the user whose conversation it lands in. `email` lets a service that knows someone only by email find their sender; name it on every sender with several people. Without `inbox`, the route answers 503.
- `retention`: decides how long a conversation survives before the data exists. `temporary` expires only temporary chats; `all` gives every conversation and message an expiry. Unset, the head's own default applies, which is a decision nobody made.
- `sharing.guestDays`, `sharing.guestMaxDays`, `sharing.guestsPerPerson`: how long a guest from outside the installation lasts unless its inviter picks another length (30 days), the longest an inviter may pick (90) and how many guests one person may have at a time (10); who may invite one is the `sharing.guests` capability, administrators until a role is given it ([multi-user.md](../administer/multi-user.md), "Guests").
- `sharing.publicLinks`: whether a link may be opened to anyone, without signing in (off unless true). Who may do it is `sharing.public` ([multi-user.md](../administer/multi-user.md)).
- `sharing.expiryDays`: how many days a link to a shared chat stays open (30 unless set). Who may share a chat is the `sharing` capability of a role (`roles[].grants`, [multi-user.md](../administer/multi-user.md)); it is written into the head's SHARED_LINKS permission bits by the role sync, and no setting makes a link anyone can open.
- `storage.files`: `kind: local` (or no block) keeps uploads, pictures and what a tool hands back on the host; `kind: azure-blob` puts them in a private Azure container, served through the head (`account` for Managed Identity, or `connectionString`, a name in `credentials`; `container`, `files` unless set; file-storage.md, "Azure Blob"); `kind: s3` puts them in the installation's own bucket (`bucket` and `region` required; `endpoint` for another S3-compatible store, an origin that is `https` unless the store is on this machine; `forcePathStyle` for MinIO and most of them; one bucket per installation, no key prefix). `credentials` names two entries of `credentials`, the bucket user's access key id and secret, rendered into `secrets.env` as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`; leave it out to use the instance or pod role (a tenant with a bedrock provider must leave it out). `urlExpirySeconds` (300 to 604800, 600 unless set) is how long a signed link to a file lives: the head signs a new one each time a person's chat is read, and a link is a bearer URL that outlives a revoked share or a removed person for as long as it lives, so keep it short. `types` keeps `image`, `document` or `skills` files on the host (or sends them to the bucket) whatever `kind` says. An agent's avatar always stays on the host. The block is the operator's: Settings shows it (Backup says where the files are) and does not change it. The IAM policy, bucket settings, what stays on the host and why a backup does not carry the bucket are in [servers/file-storage.md](../develop/servers/file-storage.md).
- `spend.perUser` renders the head's credit balance (credits are the head's unit: a million to the dollar): `start` is granted once, `refill` is added every `interval`, so the sustained ceiling is `refill` per interval. `alerts` default to 80% and 95%. Nothing is ever stopped by them ([usage.md](../develop/usage.md)).
- `memory.loopbackPorts` needs `features.memory`. `memory.cleanup` merges duplicate memories on a schedule (`daily`, `weekly` or `off`; `at` is `HH:MM` in `locale.timezone`, else UTC; `staleExperienceDays` archives old experiences, 0 keeps all; facts about the world are never archived).
- `gates`: how long an unanswered question stays open and how long an answered one is kept.

### `desktop`

```yaml
desktop:                 # optional; read only with features.desktop (experimental)
  memoryMb: 1536         # one desktop, with no swap (768 to 8192)
  idleMinutes: 10        # closed after this long without a call of its owner (1 to 120); 8 hours at the most either way
  atOnce: 1              # desktops open at once in the installation (1 to 8); raise it only on a machine with the memory for them
```

### `containerBrowser`

```yaml
containerBrowser:                    # required with features.browser, refused without it
  secretFile: browser-master.secret  # a file name under the credential root; deliberately not a credential entry, so no agent can read it
  voices:
    chat: { port: 8931, egress: [example.com, "*.example.org:443"] }    # or egress: public
  created: { egress: [], portFrom: 8940, portTo: 8960 }                 # what a profile made in Settings is given
  # image, prefix, runtime (for example runsc), memory (2g), pidsLimit (512), cpus: optional
  # idleMinutes: minutes without a browser call before the broker stops a profile (default 15); the next call starts it again
  # headed: [chat]   profiles whose Chrome stays headed instead of the headless shell, for a site that challenges it too often (docs/develop/servers/browser-container.md, "Headed profiles"); Settings, Browsers sets it
```

`containerBrowser.voices` has one entry per browser, named after an agent id or the profile a browser mount drives (its `identity`); the mount names the same port. `egress` lists the only hosts the browser may reach (`host`, `*.suffix`, optionally `:port`) or `public` for any host on the public internet, never a private or loopback address.

### `secrets`

Keys a paired machine may read through the head, by name. A secret is one of the `credentials` above (`credential:`) or a sealed file of its own (`file:`, under `secrets/<name>.secret`), never both.

```yaml
secrets:
  example-deploy-key:
    type: ssh-key                    # token | env | ssh-key | dsn | cloud | file; token when not said
    class: shared                    # personal (the owner's alone) | shared (held by `roles`)
    roles: [admin]
    note: Deploys the example site
    grants:
      - { surface: "machine:laptop", mode: ask }       # auto lends at once; ask lends only when the person says yes
    inject: { hosts: [api.example.com], header: Authorization, prefix: "Bearer " }
```

A grant names a person, a role, a surface (`machine:<id>`) or one run, and a read must match every field a grant names. `inject` makes a one-line token a key a run uses without holding it: the run's egress proxy adds it as a header on requests to the named hosts. `path` (an absolute path or one starting with `~/`) is where a machine writes an `env` value. `owner` makes a personal secret one person's. Two secrets cannot share a file. [servers/secrets-broker.md](../develop/servers/secrets-broker.md) and [servers/settings.md](../develop/servers/settings.md) say how a machine reads one.

### `settings`, `skills`, `artifacts`, `browserPanel`, `quickPrompts`, `skillTrees`

| Block | Fields | Used with |
| --- | --- | --- |
| `settings` | `port` (8328), `url` (an http(s) address with no credentials; unset, loopback and the port), `rebuild` (`queue`: a change baked into the head's image is saved and the area says the image must be rebuilt; `run`: it rebuilds) | `features.settings` |
| `skills` | `branch` (`main`), `dir`, `port` (8323), `gitEmail`, `machine`, `limits` (`perVoice`, `bodyChars`, `bodyLines`, `descriptionMax`, `referenceChars`, `references`), `learner` (`idleMinutes`, `minToolCalls`, `minUserTurns`, `maxPerDay`, `maxMutationsPerDay`, `pruneUnusedDays`, `reviewEveryHours`, `lookbackHours`, `transcriptChars`, `tickSeconds`, `maxTurns`) | `features.skills`; the block must be present exactly when the feature is on |
| `artifacts` | `dir`, `retentionDays` (14), `noticeDays` (10, less than `retentionDays`), `maxBytes` (33554432, 64 KiB to 256 MiB) | `features.artifacts` |
| `browserPanel` | `neverPicture` (host patterns the panel never photographs, added to a built-in list of password managers, banks and account pages), `neverPictureWords`, `pictures` (per browser mount, `on` or `off`), `machineProfiles` | `features.browserPanel` |
| `quickPrompts` | `max` (4, 1 to 8), `fallback` (fixed prompts for a person with no conversation yet) | `features.quickPrompts` |
| `initiative` | `every` (`1h`; `30m`, `3h` or `1d`) | `features.initiative` |
| `skillTrees` | `head` (mount the shared and head trees into the head), `voices` (the agents that see the head's product skills; unset every agent, empty none) | always; it only narrows |

### `code.projects[].delivery`

What Vera Code does with a card whose handoff passed ([servers/code.md](../develop/servers/code.md), "Delivery" and "Verification").

| Field | Value |
| --- | --- |
| `merge` | `auto` (default), `ask`, `never` |
| `method` | `merge` (default), `squash`, `rebase` |
| `preview`, `production` | `trigger` (`none` by default), `mode` (`auto`, `ask`, `never`; preview `auto`, production `ask`) and optionally `verify` |
| `preview.verify`, `production.verify` | `check` (a public http(s) address with no credentials), `status` (200), `version` (false), `withinMin` (10, 1 to 120), `onFail` (`revert-pr` by default, or `notify`); not with `trigger: pr` |

`verify` is set in `tenant.yaml`: the Code page of Settings has no control for it.

### Retired fields

A field the product stops reading is listed in `src/tenant/retired-fields.mjs`, only so the refusal can name it. A file that still carries one does not load: the loader fails with one message per such field, all listed (`tenant.yaml: <file> "<path>" was removed and is no longer read; delete it from the file`), and `veractl doctor` reports the tenant as not loading. A change made from Settings that adds one is refused.

Retired when coding left Vera (LOR-1280, LOR-1294): `features.dispatch` and the `dispatch` block (repositories, `repoHost`, approval defaults, the agent's models and memory, the issue-tracker keys, the port), `containerHarness`, `skillTrees.workers`, `skills.machine`, `skills.repo` and `skills.tokenRef` (the skills history stays local, LOR-1417), a role's and `access.member`'s `approval`, and the grants `dispatch.use` and `repositories.add` (dropped from a role's `grants`). The handoff tools are the escalation server's only (`<tool>_mcp_escalation`); a file that still names an assignment tool (`dispatch_issue`, `dispatch_repo_task`, `dispatch_research`, `list_repos`, `list_runs`, `run_output`, `dispatch_answer_run`, `dispatch_send_to_run`, or their `_mcp_dispatch` keys) in an agent's `eager`, `keep.dispatch` or `deny.dispatch`, or in the `dispatch` server's `approval`, `readTools` or `writeTools`, fails to load like any retired key; both aliases go in a later release. An inbox sender keeps whatever name and `tokenRef` it has; a new install names its sender `inbox`. <!-- historic -->

`models.services.translation` is the one retired field that does not stop a file from loading (`IGNORED_FIELDS`): the installer itself wrote it, so the loader takes it out and goes on. <!-- historic -->

## The settings schema

`tenantJsonSchema()` (`src/tenant/tenant-json-schema.mjs`) returns the tenant schema as JSON Schema (draft 2020-12). The Settings area generates its forms from it, and `GET /v1/schema` on the Settings service serves it. Every property at any depth carries `x-vera`:

| Key | Meaning |
| --- | --- |
| `label`, `help` | `{ en, it }`: the name on a form and a sentence or two on what it does |
| `group` | the area of a settings screen: `identity`, `brand`, `locale`, `auth`, `access`, `models`, `voices`, `servers`, `credentials`, `features`, `browser`, `gates`, `skills`, `memory`, `artifacts`, `deploy` |
| `restart` | what a change takes to take effect, one of the classes below |
| `services` | the Compose services to restart once the class has run |

| `restart` | What to do | Examples |
| --- | --- | --- |
| `live` | nothing: read each time it is used (an agent that takes or gives up a face has its still picture drawn and uploaded, `veractl apply --class pictures`, with no restart) | `servers[].healthcheck`, `domainAliases`, an agent's face (`voices[].avatar` of kind `character`), `brand.faceStyle` |
| `sync` | `veractl sync --write` (and the role sync), then restart the head's `api` container behind the door, which keeps answering | an agent, its mounts, its prompt, its avatar |
| `service` | restart the named services | the `gates.*` lifetimes, `browserPanel.*`, `skills.limits` and `learner`, `owner` |
| `render` | `veractl up`: re-render, recreate, sync, then restart the named services | what a renderer writes into `librechat.yaml`, `librechat.env`, `secrets.env` or the Compose environment; `features.*`; roles' members |
| `rebuild` | build the head's image, then `veractl up` | the brand, the legal pages, the locale, the persona's name, `id` |

When a field needs several steps it takes the broadest class. The metadata is a table keyed by field path in `src/tenant/tenant-fields.mjs` (`a.b` for a property, `a[].b` for a property of every array element, `a.*.b` for every record value), and `tenant-json-schema.test.mjs` fails for a field without an entry, so a new field cannot ship without its label, help and restart class.
