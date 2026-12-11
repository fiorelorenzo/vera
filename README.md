# assistant

One assistant platform, many tenants.

A tenant is a person or a team that talks to its own assistant: a persona with a name, one or
more **voices** (agents bound to one identity each, with the tools of that identity and nothing
else), long-term memory, and, where the tenant enables it, the ability to hand real work to
coding agents and read back what they did.

The head is a [LibreChat](https://github.com/danny-avila/LibreChat) clone kept in this repository as `apps/librechat`. Everything a tenant is, from the mark on the login page to
which MCP server a voice may call, is a file in that tenant's directory; the product itself
knows no person and no client.

## Quick start

```bash
git clone <this repository> assistant && cd assistant
corepack pnpm install
node packages/cli/bin/assistant.mjs render librechat --tenant example --out /tmp/assistant-example   # with ASSISTANT_TENANTS_ROOT=examples/tenants
```

On a machine with only Docker, `assistant install` makes a whole installation (`docs/install.md`).

A tenant lives outside this repository, in the tenants root (`ASSISTANT_TENANTS_ROOT`, default
`~/.config/assistant/tenants`): `assistant install` writes one there, `examples/tenants/example/` is a
complete invented one to read or copy, and `docs/tenants.md` has the install-time settings
(`<config home>/install.env`) and what happens when a tenant is missing.

`up` renders the tenant's config, starts the compose stack, waits for LibreChat's `/health`,
syncs its agents, and runs `doctor`. See `docs/cli.md` for `render`/`sync`/`doctor` on their
own.

## Layout

```
packages/
  core/           tenant model, the agent sync (voices, mounts, eager sets, ceilings), tool costing
  cli/            the `assistant` binary: render, sync, doctor, up
  harness-local/  the worker runner, the gate store and the budget guard
  dispatch-mcp/   MCP server that starts and reads coding-agent runs
  escalation/     turns a worker's question into a push notification that opens the head's tasks
                  panel or the question card, and takes the answer back
  browser-guard/  the stdio shim and the profile broker in front of Chrome
  memory/         Hindsight compose and the memory defences
deploy/
  compose/        compose.yml (parametric) and the env template the renderer fills in
  overlay/        brand assets stamped onto the fork image, per tenant
  fork/           import, upstream merge, base image and gate scripts for apps/librechat
  install/        the installer, the services image and the install proofs
apps/librechat    the LibreChat clone with this product's changes, a plain directory (`docs/fork.md`)
examples/         tenants/example: a complete invented tenant directory (tenant.yaml, prompts, legal, brand)
docs/             architecture, the fork contract, decisions, design brief
```

`apps/librechat` is outside the pnpm workspace: the fork has its own npm lockfile and build
(`docs/fork.md`). Take an upstream release into it with `node deploy/fork/upstream.mjs release`.

Orientation for agents and for the owner: `AGENTS.md`. The work lives in Linear, initiative
`assistant`.

## Licence

AGPL-3.0-only. The LibreChat fork keeps its MIT licence.
