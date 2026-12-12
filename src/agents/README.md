# harness-local

What runs the coding agents, and what the escalation service keeps for them. (The package keeps its name until the restructure.)

- `gate-broker.mjs`: the gate store, a directory of files the escalation service owns (`AGENTS.md`, "A worker can ask back").
- `worker-runner.mjs`, `worker-supervisor.mjs`, `agent-container.mjs`, `agent-stage.mjs`: the worker runner. Every coding agent is omp in a container of the worker image, started with
  `docker run` by a detached supervisor, in a plain git worktree; a run cannot start without the worker image. The host's PATH and `~/.omp` are never read
  (`docs/servers/dispatch.md`, "What a worker sees").
- `budget-guard.mjs`: the log-only measurement of every limit window (LOR-440), the `budget-guard` compose service. It never stops or starts the head: the assistant must not go offline for real users as a side effect of
  coding-agent usage on the same subscription.
- `run-guards.mjs`, `worker-skills.mjs`, `omp-gate-extension.mjs`, `omp-mcp.mjs`, `rpc-events.mjs`: what an omp run is given and how its events and permission requests are read.

Nothing here depends on an orchestrator app, a host unit or a Chrome of the host's own.

## The budget guard

`budget-guard.mjs` reads every account of the subscription proxy and the `spend.perUser` allowance once, logs each reading (`~/.local/state/assistant-budget/log` in the service's own home), and tells the account's owner (or the administrators)
once per window when a limit gets close. With no numbers (a plan that reports no utilization) it logs why and goes on, rather than reading a missing figure as zero. If a future issue wants the guard to pause the head again for a tenant, it has to reopen that
trade-off explicitly (LOR-440, 2026-09-22), not "fix" this file back to what it was.
