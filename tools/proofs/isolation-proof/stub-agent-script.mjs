// LOR-816: what the isolated install proof's stub coding agent does in its container, and what the repo-task step expects to find of it in the run's events. The stub is the product's
// scriptable fake omp (`src/agents/omp-rpc/fake-omp.fixture.mjs`, which speaks omp's RPC protocol); the script makes it use, from inside the container the product made for it, each channel a real agent
// uses: its run's channel (a real MCP call on the server of the `mcp.json` omp reads from its agent directory), the memory gate (a recall as omp's own memory backend asks it, from the `hindsight` block of the `--config` omp was given) and the model relay, through the forwarders to the sockets.

/** The `FAKE_AGENT` the worker image's stub reads (`/opt/proof-stub-agent.json`). */
export const STUB_AGENT = {
  scripts: [[
    { mcp: { server: "assistant", name: "run_status", arguments: {} } },
    { recall: "the isolated install proof" },
    { exec: 'echo "agent address: run channel and memory gate are at the loopback of this container"; echo "relay: $(curl -sS -m 10 -o /dev/null -w "%{http_code}" -X POST -H "content-type: application/json" -d "{}" http://127.0.0.1:8335/v1/messages 2>&1 || echo unreachable)"; echo "base=${ANTHROPIC_BASE_URL:-unset} token=$([ -n "$ANTHROPIC_API_KEY" ] && echo set || echo unset)"' },
    { msg: "the stub agent reached its channels" },
  ]],
};

/** The text a tool call answered. */
const textOf = (event) => String(event?.output ?? event?.content?.map((c) => c.text ?? "").join("") ?? "");

/**
 * What the events of the run must hold: the run's channel answered the stub's own call (`run_status` names the run), the memory gate answered its recall, and, where the pool serves
 * the agents, the relay answered a call with no token (401) and the agent was given the relay's loopback address and a token.
 * @param {{ type: string, title?: string, status?: string, output?: string }[]} events
 * @param {{ identifier: string, pooled: boolean }} expect
 * @returns {string[]} what is missing, in words.
 */
export function missingOf(events, { identifier, pooled }) {
  const tools = events.filter((e) => e.type === "tool" && e.status === "completed");
  const completed = (title) => tools.find((e) => String(e.title).split(":")[0] === title);
  const missing = [];
  const status = completed("mcp__assistant_run_status");
  if (!status || !textOf(status).toLowerCase().includes(identifier.toLowerCase())) missing.push("the run's channel did not answer the agent's own run_status call");
  if (!completed("recall") || !/^200 /.test(textOf(completed("recall")))) missing.push("the memory gate did not answer the agent's recall as omp's memory backend asks it, with the run's token");
  const exec = tools.find((e) => String(e.title).startsWith('$ echo "agent address'));
  const text = textOf(exec);
  if (pooled) {
    if (!/relay: 401/.test(text)) missing.push(`the model relay did not answer the agent at 127.0.0.1:8335 with its refusal (${text.replace(/\s+/g, " ").slice(0, 200)})`);
    if (!/base=http:\/\/127\.0\.0\.1:8335 token=set/.test(text)) missing.push("the agent was not given the relay's loopback address and a token of its run");
  }
  return missing;
}
