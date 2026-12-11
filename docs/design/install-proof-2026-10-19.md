# Install proof: a clean Docker-in-Docker server, 2026-10-19 (LOR-641)

> **Superseded (LOR-769).** What this file measured once by hand is now a check that runs in CI on the trunk and on demand: `deploy/install/isolation-proof.sh`, the `isolation` job of `.github/workflows/ci.yml`, described in `docs/install.md`, "Proof". The measurements below stay as the record of what the first install on a clean server found.

The "fresh server" is a throwaway `docker:dind` container (Docker 29.9.1; no node, no git, no compose). The product images and the head
base image were loaded into it with `docker load`; `install.sh` was copied in and run with the `standard` preset, an internal
certificate and no model key. Per-container lines (`Container x Created`) and file-write lines are filtered out; nothing else is edited.

Command:

```
sh /root/install.sh --version dev --head-image assistant-librechat:v0.8.8-rc3-product.202610191809.76e8607 \
   --domain assistant.example.test --ingress internal --features standard --admin-email admin@example.test --yes
```

## First run, from nothing (it ended at doctor: the handoff check failed on the container harness, fixed afterwards)

```
using assistant-services:dev and assistant-worker:dev, already on this machine
directories ready under /srv/assistant; product files copied to /srv/assistant/product
credentials: 12 made, 0 kept; to provide in Settings: ANTHROPIC_API_KEY
Fontconfig error: Cannot load default config file: File not found
rendered brand + legal for "assistant" into /srv/assistant/home/.local/state/assistant/assistant/overlay/build
docker build -f /srv/assistant/home/.local/state/assistant/assistant/overlay/Dockerfile --build-arg BASE=assistant-librechat:v0.8.8-rc3-product.202610191809.76e8607 -t assistant-librechat:v0.8.8-rc3-product.202610191809.76e8607-assistant.6 /srv/assistant/home/.local/state/assistant/assistant/overlay

Successfully built 01c733e0dbbd
Successfully tagged assistant-librechat:v0.8.8-rc3-product.202610191809.76e8607-assistant.6
Fontconfig error: Cannot load default config file: File not found
created the first admin admin@example.test
running: docker compose -f /srv/assistant/product/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env up -d
waiting for http://127.0.0.1:3080/health ...
running: node /opt/assistant/packages/core/sync-agents.mjs --write (ASSISTANT_TENANT_DIR=/srv/assistant/home/.config/assistant/tenants/assistant, LIBRECHAT_CONFIG=/srv/assistant/home/.local/state/assistant/assistant/librechat.yaml)
warning: websearch has no measurement on record; run with --record once 3 tools looks right
websearch: 3 of 3 mounted, 0 denied, 1,061 tokens -> chat
warning: dispatch has no measurement on record; run with --record once 11 tools looks right
dispatch: 11 of 11 mounted, 0 denied, 6,436 tokens -> chat
warning: watch has no measurement on record; run with --record once 6 tools looks right
watch: 6 of 6 mounted, 0 denied, 1,570 tokens -> chat
warning: pages has no measurement on record; run with --record once 7 tools looks right
pages: 7 of 7 mounted, 0 denied, 2,812 tokens -> chat
artifacts: 4 of 4 mounted, 0 denied, 2,204 tokens -> chat
warning: artifacts has no measurement on record; run with --record once 4 tools looks right
chat: 0 eager tools, 671 of 20,000 budget tokens (3%)
created Assistant     agent_rt1SQLuBdxJvlxVnNlwvp  31 tools, prompt 715 tokens
parsed ok, 1 specs
restart the api for it to be read: docker compose -f /opt/assistant/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env restart api
running: docker compose -f /srv/assistant/product/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env restart api
waiting for http://127.0.0.1:3080/health ...
feature browser: skipped (feature disabled)
feature memory: skipped (feature disabled)
feature budgetGuard: skipped (feature disabled)
feature adminPanel: skipped (feature disabled)
feature meilisearch: skipped (feature disabled)
feature usageReport: skipped (feature disabled)
feature eval: skipped (feature disabled)
feature skills: skipped (feature disabled)
feature browserPanel: skipped (feature disabled)
server websearch: pass (tools/call ok)
server dispatch: skipped (no healthcheck)
server watch: pass (tools/call ok)
server pages: pass (tools/call ok)
server artifacts: pass (tools/call ok)
tunnel https://assistant.example.test: pass (answered through the proxy's own certificate (Caddy Local Authority - ECC Intermediate))
unit assistant-dispatch: pass
unit assistant-escalation: pass
unit assistant-websearch: pass
unit assistant-routine-notify: pass
unit assistant-watch: pass
unit assistant-pages: pass
unit assistant-artifacts: pass
unit assistant-proxy: pass
gates escalation-gates: pass
handoffs open-handoffs: fail (the handoff gate is not listening, so request_handoff refuses: spawn tailscale ENOENT)
openid: skipped (auth.kind is not google-sso)
credential-root: skipped (profile is not ec2-nginx)
aws-static-key: skipped (models.endpoint is not bedrock)
public-ports: skipped (profile is not ec2-nginx)
install: the stack came up but `doctor` reports failures (exit 1); see above
exit=1
```

## The same command again, after the fix (idempotent: tenant, credentials and admin kept; exit 0)

```
using assistant-services:dev and assistant-worker:dev, already on this machine
directories ready under /srv/assistant; product files copied to /srv/assistant/product
tenant assistant exists at /srv/assistant/home/.config/assistant/tenants/assistant: kept as it is
credentials: 0 made, 12 kept
head image already built: assistant-librechat:v0.8.8-rc3-product.202610191809.76e8607-assistant.6
Fontconfig error: Cannot load default config file: File not found
the admin admin@example.test already exists and signs in
running: docker compose -f /srv/assistant/product/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env up -d
waiting for http://127.0.0.1:3080/health ...
running: node /opt/assistant/packages/core/sync-agents.mjs --write (ASSISTANT_TENANT_DIR=/srv/assistant/home/.config/assistant/tenants/assistant, LIBRECHAT_CONFIG=/srv/assistant/home/.local/state/assistant/assistant/librechat.yaml)
warning: websearch has no measurement on record; run with --record once 3 tools looks right
websearch: 3 of 3 mounted, 0 denied, 1,061 tokens -> chat
warning: dispatch has no measurement on record; run with --record once 11 tools looks right
dispatch: 11 of 11 mounted, 0 denied, 6,436 tokens -> chat
warning: watch has no measurement on record; run with --record once 6 tools looks right
watch: 6 of 6 mounted, 0 denied, 1,570 tokens -> chat
warning: pages has no measurement on record; run with --record once 7 tools looks right
pages: 7 of 7 mounted, 0 denied, 2,812 tokens -> chat
warning: artifacts has no measurement on record; run with --record once 4 tools looks right
artifacts: 4 of 4 mounted, 0 denied, 2,204 tokens -> chat
chat: 0 eager tools, 671 of 20,000 budget tokens (3%)
updated Assistant     agent_rt1SQLuBdxJvlxVnNlwvp  31 tools, prompt 715 tokens
parsed ok, 1 specs
restart the api for it to be read: docker compose -f /opt/assistant/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env restart api
running: docker compose -f /srv/assistant/product/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env restart api
waiting for http://127.0.0.1:3080/health ...
feature browser: skipped (feature disabled)
feature memory: skipped (feature disabled)
feature budgetGuard: skipped (feature disabled)
feature adminPanel: skipped (feature disabled)
feature meilisearch: skipped (feature disabled)
feature usageReport: skipped (feature disabled)
feature eval: skipped (feature disabled)
feature skills: skipped (feature disabled)
feature browserPanel: skipped (feature disabled)
server websearch: pass (tools/call ok)
server dispatch: skipped (no healthcheck)
server watch: pass (tools/call ok)
server pages: pass (tools/call ok)
server artifacts: pass (tools/call ok)
tunnel https://assistant.example.test: pass (answered through the proxy's own certificate (Caddy Local Authority - ECC Intermediate))
unit assistant-dispatch: pass
unit assistant-escalation: pass
unit assistant-websearch: pass
unit assistant-routine-notify: pass
unit assistant-watch: pass
unit assistant-pages: pass
unit assistant-artifacts: pass
unit assistant-proxy: pass
gates escalation-gates: pass
handoffs open-handoffs: skipped (harness container: browsers are headless, so there is no screen to hand over)
openid: skipped (auth.kind is not google-sso)
credential-root: skipped (profile is not ec2-nginx)
aws-static-key: skipped (models.endpoint is not bedrock)
public-ports: skipped (profile is not ec2-nginx)

Done.
  Open https://assistant.example.test and sign in as admin@example.test.
  The certificate is signed by the proxy's own authority. To trust it on a client: docker cp assistant-proxy:/data/caddy/pki/authorities/local/root.crt ./assistant-root.crt
  Files: /srv/assistant (tenant /srv/assistant/home/.config/assistant/tenants/assistant, credentials /srv/assistant/home/.config/assistant/credentials/assistant).
  Firewall: only ports 80 and 443 need to be reachable from outside (docs/install.md).
exit=0
```

## Signing in as the admin through the proxy

`POST https://assistant.example.test/api/auth/login` from a client container on the server (SNI and Host of the tenant, the proxy's own
certificate) answered 200 with a token. The installer itself proved the account is an ADMIN through `GET /api/user`
(`packages/install/admin.mjs`) before it went on.

## The full preset, with a real model, on a clean server (second round)

Same server, wiped (containers, volumes, `/srv/assistant`), the images rebuilt from the tree after the fixes below. The model is the
devbox's Anthropic-compatible gateway reached in gateway mode (`--model gateway --gateway-url http://172.24.0.1:4000`; the server was
attached to the gateway's bridge; the bearer token came from an environment variable passed by name and is not in any log).

```
sh /root/install.sh --version dev --head-image assistant-librechat:v0.8.8-rc3-product.202610191809.76e8607 \
   --domain assistant.example.test --ingress internal --features full --browser-host example.com \
   --model gateway --gateway-url http://172.24.0.1:4000 --chat-model claude-sonnet-5-5 --titles-model claude-haiku-4-5-20251001 \
   --admin-email admin@example.test --yes
```

```
artifacts: 4 of 4 mounted, 0 denied, 2,204 tokens -> chat
browser: 30 of 30 mounted, 0 denied, 0+ tokens, 30 unreadable -> chat
chat: 0 eager tools, 671 of 20,000 budget tokens (3%)
created Assistant     agent_rsf631DV5Hf80gy1lgYJv  61 tools, prompt 715 tokens
parsed ok, 1 specs
restart the api for it to be read: docker compose -f /opt/assistant/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env restart api
running: docker compose -f /srv/assistant/product/deploy/compose/compose.yml --project-directory /srv/assistant/home/.local/state/assistant/assistant --env-file /srv/assistant/home/.local/state/assistant/assistant/compose.env restart api
waiting for http://127.0.0.1:3080/health ...
feature memory: skipped (feature disabled)
feature adminPanel: skipped (feature disabled)
feature meilisearch: skipped (feature disabled)
feature skills: skipped (feature disabled)
server websearch: pass (tools/call ok)
server dispatch: skipped (no healthcheck)
server watch: pass (tools/call ok)
server pages: pass (tools/call ok)
server artifacts: pass (tools/call ok)
server browser: skipped (none)
tunnel https://assistant.example.test: pass (answered through the proxy's own certificate (Caddy Local Authority - ECC Intermediate))
unit assistant-dispatch: pass
unit assistant-escalation: pass
unit assistant-browser-broker: pass
unit assistant-docker-guard: pass
unit assistant-websearch: pass
unit assistant-budget-guard: pass
unit assistant-usage-report: pass
unit assistant-eval: pass
unit assistant-routine-notify: pass
unit assistant-watch: pass
unit assistant-pages: pass
unit assistant-artifacts: pass
unit assistant-browser-live: pass
unit assistant-proxy: pass
gates escalation-gates: pass
handoffs open-handoffs: skipped (harness container: browsers are headless, so there is no screen to hand over)
openid: skipped (auth.kind is not google-sso)
credential-root: skipped (profile is not ec2-nginx)
aws-static-key: skipped (models.endpoint is not bedrock)
public-ports: skipped (profile is not ec2-nginx)

Done.
  Open https://assistant.example.test and sign in as admin@example.test.
  The admin's password was generated: <throwaway, redacted>
  It is also in /srv/assistant/home/.config/assistant/credentials/assistant/librechat-login (readable by the install user only). Change it from the head's account menu.
  The certificate is signed by the proxy's own authority. To trust it on a client: docker cp assistant-proxy:/data/caddy/pki/authorities/local/root.crt ./assistant-root.crt
  Files: /srv/assistant (tenant /srv/assistant/home/.config/assistant/tenants/assistant, credentials /srv/assistant/home/.config/assistant/credentials/assistant).
  Firewall: only ports 80 and 443 need to be reachable from outside (docs/install.md).
exit=0
```

One short chat turn through the head's own API as the installed admin (`packages/evals/client.mjs`), and the browser container the broker
started through the docker guard, driven through the same HTTP client the head's browser mount uses (navigate to the one allowed host, snapshot):

```
chat turn answer: "pong"
navigate: "Successfully navigated to https://example.com/.\n## Pages\n1: Example Domain (https://example.com/) [selected]"
pages: "## Pages\n1: Example Domain (https://example.com/) [selected]"
browser snapshot: "## Latest page snapshot\nuid=3_0 RootWebArea \"Example Domain\" url=\"https://example.com/\"\n  uid=3_1 StaticText \"This domain is for use in documentation examples without needing permission. This is not a service; avoid rely"
```

The guard logged no refusal during the round. What stopped the browser in the first rounds, each fixed and covered by a test in
`packages/install/docker-guard.test.mjs`: the guard did not know the ids the docker CLI starts and waits on (and the `kill` verb it forwards);
it buffered `POST /containers/<id>/wait`, whose headers the CLI waits for before it starts the container; and a client that hung up on that call
crashed the guard, which left the egress sidecar without its second network.

## Not proven

arm64. A private registry pull (the login path is in `install.sh`, not exercised). The Settings service (it arrives with #171).

## The Settings service on the compose profile (third round, after merging #171 to #173)

A clean wipe and the same `standard` command: exit 0, `unit assistant-settings: pass` among the doctor rows, and `assistant-settings` listens on
`127.0.0.1:8328`. Its history route answers 401 without the key, and 401 with the key but no signed identity (the head sends both); a signed call from the head was not exercised here.

## After the security review (fourth round): split homes, per-service credentials, agents in their own containers, hardened guard

The same `full` command in gateway mode on a wiped server (exit 0, every `doctor` row green, including `assistant-docker-guard` and `assistant-settings`).
The probes below ran against that install.

```
--- browser through the guard
navigate: "Successfully navigated to https://example.com/.\n## Pages\n1: Example Domain (https://example.com/) [selected]"
pages: "## Pages\n1: Example Domain (https://example.com/) [selected]"
browser snapshot: "## Latest page snapshot\nuid=1_0 RootWebArea \"Example Domain\" url=\"https://example.com/\"\n  uid=1_1 StaticText \"This domain is for use in documentation examples without needing permission. This is not a service; avoid rely"
--- chat turn
chat turn answer: "pong"
--- agent container probe (from the dispatch container, through the agents guard)
```

The last block is a coding agent's container as dispatch starts it (`packages/harness-local/agent-container.mjs`) through the agents guard: no Mongo, no Settings
service, no host-loopback dispatch, no administrator's home, no credential in its environment, a read-only root, only the run's worktree writable; the one host address
it reaches is the bridge gateway, where dispatch answers `/worker/<run>` and nothing else (a `/mcp` request gets 404).

## Round 3 (second security review): re-proof on the fresh server

A clean `full` install on the throwaway Docker-in-Docker server, then the same install run again over it; both exit 0 with every unit and the escalation gates green.

- **Mongo authenticates.** `mongosh` with no credentials is `Unauthorized`; with the `assistant` user it reads `users` (the admin as ADMIN, `eval@<domain>` as USER). The head answered a chat turn ("pong") with the authenticated connection string, and `routine-notify` started against it. `compose.env` is 0600.
- **The eval is not the administrator.** Its copy holds `eval-login` and no `librechat-login`; the account is an ordinary user shared the head's agent as a viewer, and a chat turn as that account is accepted (before the share it was a 403).
- **The audit key** was made by the installer (0600, administrator's config home) and no service mounts that directory.
- **Browser through the guard** (navigate and snapshot of an allowed host) still works after the guard changes; the agent-container probe is unchanged (no Mongo, Settings or host-loopback dispatch, no admin home, root read-only, the worker channel only).
- **Re-run** on the same `/srv/assistant`: the tenant is kept, the credentials are kept, no second admin or eval account, Mongo keeps `--auth` through the `mongo-auth` marker, the eval account is shared again (idempotent).

## Round 4 (third review, B1): git on a worktree

The installer was run again over the same `/srv/assistant` with the new images (exit 0; `compose.env` now carries `ASSISTANT_DB_AUTH_MODE=--auth`, `ASSISTANT_DB_URI` and the user and password under the product's own names; Mongo still answers `Unauthorized` without credentials). Then, inside `assistant-dispatch`, a real repository and worktree with its record, an agent container started through the agents guard, and an agent that tries every edit of where its git directory is:

| what the agent does | answer |
| --- | --- |
| rewrite the worktree's `.git` pointer | `EROFS` |
| replace it (write a new file, rename over it) | `EBUSY` |
| write the entry's `commondir` or `gitdir` | `EROFS` |
| rename the entry directory (`worktrees/<name>`) | `WRITTEN` before the entry became a mount of its own; `EBUSY` after |
| append `core.fsmonitor` to the repository's `config`; write a hook; write `info/attributes` | `EROFS` each |
| `git add` and `git commit` | works (`HEAD`, the index and refs stay writable) |
| `git remote add` | fails: the configuration is read-only (the prompt says to push with `git push origin HEAD`) |

The unit tests carry the review's proof of concept: a bare git directory of the agent's with a `filter.x.clean` and a `.gitattributes` naming it. Against a plain `git status` it runs the filter; `worktreeGitSync` refuses (the pointer or `commondir` differs from the record) and with the pointer files intact it is pinned to the record and ignores the worktree's attributes, so the filter does not run.

## Round 5 (third review, R1 and the small items)

- **Git version.** The services and worker images moved from Debian bookworm (git 2.39.5) to trixie (`node:24-trixie-slim@sha256:7f486cab...`): `git --version` in both is **2.47.3**, the build runs `dpkg --compare-versions ... ge 2.40` and fails on an older git, and dispatch's server prints `git 2.47.3` at start in a container harness and exits 1 with the way out on an older one (unit-tested with a fake `git --version`).
- **Clean `full` install** on the throwaway server with the trixie images: exit 0, every unit and the gates green; a chat turn ("pong") and a browser snapshot through the guard; the agent tamper table of round 4 unchanged (`EROFS` / `EBUSY`, commit works, `git remote add` fails).
- **Reviewer's proofs of concept as tests** (each shows the attack working against a plain `git status`, then nothing running through `worktreeGitSync`, with `GIT_ATTR_SOURCE` left out): the bare git directory with a filter; a submodule whose git directory (inside the worktree's entry) carries `core.fsmonitor`, for `status`, `diff`, `diff-index` and `log`; `config.worktree` with `extensions.worktreeConfig` (switched on after the record: refused; recorded on: file made, mounted read-only, an edit refused).
- **Setup commands** run only in a worktree the call just made (test: the second `createWorktree` of the same name returns `setup: null` and the marker is untouched).
