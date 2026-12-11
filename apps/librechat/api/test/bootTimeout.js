/**
 * Budget for a `beforeAll` that boots the server, or the route tree of one, inside a spec.
 *
 * The hook's cost is the first `require` of that whole module graph, which the 30 s every file
 * gets does not cover on a shared box. Measured 2026-10-29 on this runner's box at load average 30
 * (`require('~/server')`, the rest of the hook took 7 s): 34 s with a warm transform cache, 86 s
 * with a cold one. The trunk suite failed on it in `index`, `csp`, `index.metrics`, `prompts`,
 * `grants` and `tools.contentFilter` on five pushes to main (LOR-717). Tests keep the 30 s default:
 * a request that hangs should still fail fast once the server is up.
 */
const BOOT_TIMEOUT_MS = 120_000;

module.exports = { BOOT_TIMEOUT_MS };
