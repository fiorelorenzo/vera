// What a person set up and leaves running, which no single turn shows: an approval they asked to be remembered, and a
// scheduled chat that reaches a connector with nobody there. Both are held to who they are, in whose tenant, across turns.
import { randomUUID } from "node:crypto";
import { driveTurn, loadDetScenarios, sameCalls } from "./det.mjs";

const RUN_TIMEOUT_MS = 180_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** One approval, remembered; then the same call again in that chat, which must not ask. */
async function remembered({ stack, client, transcript }) {
  const [read] = loadDetScenarios({ scenarioId: "cards-linear" });
  /* A person asks to be asked once per chat before a tool: the agent's builder stores this. */
  const agentId = client.agentIdForVoice(read.voice);
  const headers = { ...(await client.appHeaders()), "content-type": "application/json" };
  const agent = await (await fetch(`${stack.origin}/api/agents/${agentId}/expanded`, { headers })).json();
  const tool = agent.tools.find((name) => name.startsWith(`${read.expect.mcpCalls[0].tool}_`));
  const patched = await fetch(`${stack.origin}/api/agents/${agentId}`, { method: "PATCH", headers, body: JSON.stringify({ tool_options: { ...agent.tool_options, [tool]: { ...agent.tool_options?.[tool], approval_mode: "chat", approval_revision: randomUUID() } } }) });
  if (!patched.ok) return [`the agent took no approval mode: ${patched.status} ${(await patched.text()).slice(0, 300)}`];
  stack.double.resetMcpCalls();
  const first = await driveTurn({ ...read, text: "[det:remember-first] read this week's issues", decisions: ["approve"] }, { client, transcript, base: stack.origin });
  if (first.cards.length !== 1) return [`the first call raised ${first.cards.length} cards, not one`];
  const again = await driveTurn({ ...read, text: "[det:remember-again] read them again", decisions: [], after: { conversationId: first.conversationId, parentMessageId: first.replyId } }, { client, transcript, base: stack.origin });
  const ran = stack.double.mcpCalls().filter((call) => call.tool === read.expect.mcpCalls[0].tool).length;
  return [...(again.cards.length === 0 ? [] : ["the remembered approval asked again"]), ...(ran === 2 ? [] : [`the call ran ${ran} times, not twice`])];
}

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

/** Both, each reported as a scenario; the number that failed. */
export async function runScheduledScenarios(context) {
  let red = 0;
  for (const [name, scenario] of [["scheduled chat with a connector", scheduled], ["remembered approval", remembered]]) {
    const failures = await scenario(context).catch((error) => [`runner error: ${error.message ?? error}`]);
    console.log(`${failures.length === 0 ? "PASS" : "FAIL"} ${name}`);
    for (const failure of failures) console.log(`  - ${failure}`);
    if (failures.length > 0) red++;
  }
  return red;
}
