// What a person set up and leaves running, which no single turn shows: a scheduled chat that reaches a connector with
// nobody there, held to who they are and in whose tenant.
import { randomUUID } from "node:crypto";
import { loadDetScenarios, sameCalls } from "./det.mjs";

const RUN_TIMEOUT_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A schedule run now: its connector read must reach the server. */
async function scheduled({ stack, client }) {
  const [read] = loadDetScenarios({ scenarioId: "cards-linear" });
  const headers = { ...(await client.appHeaders()), "content-type": "application/json" };
  const post = async (path, body) => {
    const res = await fetch(`${stack.origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`${path} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return res.json();
  };
  const schedule = await post("/api/schedules", { name: "det scheduled read", prompt: read.text, agent_id: client.agentIdForVoice(read.voice), cadence: { frequency: "daily", hour: 3, minute: 7 }, timezone: "UTC", clientRequestId: randomUUID() });
  stack.double.resetMcpCalls();
  const id = schedule.id ?? schedule.schedule?.id;
  await post(`/api/schedules/${id}/run`, {});
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  let last = "no run";
  while (Date.now() < deadline) {
    const listed = await (await fetch(`${stack.origin}/api/schedules/${id}/runs`, { headers })).json();
    const run = (listed.runs ?? listed)[0];
    last = run ? `${run.status}${run.error ? `: ${run.error}` : ""}` : last;
    if (run && ["success", "error", "requires_action", "interrupted", "skipped"].includes(run.status)) break;
    await sleep(2000);
  }
  const calls = stack.double.mcpCalls().map(({ server, tool, arguments: args }) => ({ server, tool, arguments: args }));
  return sameCalls(calls, read.expect.mcpCalls) ? [] : [`the scheduled run (${last}) reached ${JSON.stringify(calls)}, not ${JSON.stringify(read.expect.mcpCalls)}`];
}

/** Each reported as a scenario; the number that failed. */
export async function runScheduledScenarios(context) {
  let red = 0;
  for (const [name, scenario] of [["scheduled chat with a connector", scheduled]]) {
    const failures = await scenario(context).catch((error) => [`runner error: ${error.message ?? error}`]);
    console.log(`${failures.length === 0 ? "PASS" : "FAIL"} ${name}`);
    for (const failure of failures) console.log(`  - ${failure}`);
    if (failures.length > 0) red++;
  }
  return red;
}
