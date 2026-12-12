// The MCP servers of a dispatch run, as omp reads them over RPC (LOR-1115).
//
// ACP gave each session its servers in `session/new` (a url and headers, held in memory). omp's RPC mode has no such command: it reads `mcp.json` from its agent directory
// and from the project, and the project's (and every other tool's, `.mcp.json`, `.claude/`, `.codex/`) is switched off for a worker (`mcp.enableProjectConfig: false` in the run's
// settings overlay, `worker-runner.mjs`). So the run's servers are written as the agent directory's `mcp.json` (`worker-runner.mjs` stages it, `agent-stage.mjs`, where omp
// reads it), and the secret in their headers is not in the file: a header is `${RUN_MCP_<SERVER>_<HEADER>}`, which omp expands from its environment (`docs/mcp-config.md`,
// "Discovery-time ${...} expansion"), and the value is in the environment of the agent's process alone, by name (the same way the container is given the relay's token).

const slug = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "");

/** The environment variable that carries one header of one server. */
export const headerEnvName = (server, header) => `RUN_MCP_${slug(server)}_${slug(header)}`;

/**
 * @param {Array<{ name: string, url: string, headers?: Record<string, string> }>} servers - what dispatch gives the run (`mcpServers` of the supervisor's config).
 * @returns {{ json: string, env: Record<string, string> }} the `mcp.json` text (no secret in it) and the environment that completes it.
 */
export function mcpFiles(servers = []) {
  const mcpServers = {};
  const env = {};
  for (const s of servers) {
    const headers = {};
    for (const [header, value] of Object.entries(s.headers ?? {})) {
      const name = headerEnvName(s.name, header);
      headers[header] = `\${${name}}`;
      env[name] = String(value);
    }
    mcpServers[s.name] = { type: "http", url: s.url, ...(Object.keys(headers).length ? { headers } : {}) };
  }
  return { json: `${JSON.stringify({ mcpServers }, null, 2)}\n`, env };
}
