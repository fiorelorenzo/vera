// The jobs of the payer scenarios, each done for one person the way the product does it: through the head for a chat, a delegated
// run, a schedule and a card, through the service that does it for the others, and for memory through the relay Hindsight calls.
// Every function answers what the person was told (a refusal's words), or null when the job was taken up.
import { randomUUID } from "node:crypto";
import { signIdentity, IDENTITY_HEADER } from "../../../src/secrets/identity.mjs";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const NO_PARENT = "00000000-0000-0000-0000-000000000000";
const SKILLS_URL = "http://127.0.0.1:8323/mcp";
const WEBSEARCH_URL = "http://127.0.0.1:8320/mcp";

/** Waits for `check` to answer something, or fails naming `what`. */
export async function until(check, what, timeoutMs = 90_000, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}`);
    await sleep(everyMs);
  }
}

async function json(stack, person, path, { method = "GET", body, headers = {} } = {}) {
  const res = await fetch(`${stack.origin}${path}`, { method, headers: { ...person.headers, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  let value = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = text;
  }
  return { status: res.status, value };
}

/** The finished reply of a conversation's last turn, as `{ error, text }`: the error's words where the turn ended in one. */
export async function replyOf(stack, person, conversationId) {
  await until(async () => (await json(stack, person, `/api/agents/chat/status/${conversationId}`)).value?.active === false, `the turn of ${conversationId}`);
  const messages = stack.mongo(`db.messages.find({ conversationId: ${JSON.stringify(conversationId)}, isCreatedByUser: false }, { _id: 0, content: 1, text: 1 }).sort({ createdAt: -1 }).limit(1).toArray()`);
  const content = messages[0]?.content ?? [];
  const error = content.find((part) => part.type === "error");
  return { error: error ? String(error.error) : null, text: content.filter((part) => part.type === "text").map((part) => part.text).join("") };
}

/** A number on each new chat's first message, which the title call repeats: how a model call is told to its conversation. */
let chatNumber = 0;
const numbered = (text) => `${text} #${(chatNumber += 1)}`;
const keep = (stack, text, conversationId) => (stack.chats ??= new Map()).set(text.slice(text.lastIndexOf("#")), conversationId);

/** Sends one turn of a new conversation on a voice and waits for it; answers `{ conversationId, refusal }`. */
export async function turn(stack, person, voice, message, extra = {}) {
  const text = numbered(message);
  const { status, value } = await json(stack, person, "/api/agents/chat/agents", {
    method: "POST",
    headers: { "X-LibreChat-Generation-Protocol": "2" },
    body: { endpoint: "agents", agent_id: stack.agentIds[voice], text, conversationId: "new", parentMessageId: NO_PARENT, generationProtocolVersion: 2, ...extra },
  });
  if (value?.status !== "started") return { conversationId: null, refusal: `${status} ${JSON.stringify(value)}` };
  keep(stack, text, value.conversationId);
  const reply = await replyOf(stack, person, value.conversationId);
  return { conversationId: value.conversationId, refusal: reply.error };
}

/** A chat turn that asks for the gated write: the card is composed, approved, and the turn finishes. */
export async function card(stack, person, message) {
  const text = numbered(message);
  const { value } = await json(stack, person, "/api/agents/chat/agents", {
    method: "POST",
    headers: { "X-LibreChat-Generation-Protocol": "2" },
    body: { endpoint: "agents", agent_id: stack.agentIds.chat, text, conversationId: "new", parentMessageId: NO_PARENT, generationProtocolVersion: 2 },
  });
  if (value?.status !== "started") return { refusal: JSON.stringify(value) };
  const { conversationId } = value;
  keep(stack, text, conversationId);
  let seen = null;
  const paused = await until(async () => {
    const status = (await json(stack, person, `/api/agents/chat/status/${conversationId}`)).value;
    seen = { status: status?.status, active: status?.active, card: status?.pendingAction?.card?.status ?? null };
    if (status?.active === false) return { done: true };
    const pending = status?.status === "requires_action" ? status.pendingAction : null;
    return pending && pending.card?.status !== "composing" ? { pending } : null;
  }, "the approval card").catch((error) => {
    throw new Error(`${error.message} (${conversationId}, last seen ${JSON.stringify(seen)}, calls ${JSON.stringify(stack.proxy("/calls").map((call) => `${call.model}:${call.status}`))})`);
  });
  if (paused.pending) {
    const { actionId, payload } = paused.pending;
    const resumed = await json(stack, person, "/api/agents/chat/resume", {
      method: "POST",
      body: { conversationId, actionId, agent_id: stack.agentIds.chat, endpoint: "agents", decisions: payload.action_requests.map((request) => ({ tool_call_id: request.tool_call_id, decision: "approve" })) },
    });
    if (resumed.status !== 200) throw new Error(`resume answered ${resumed.status}: ${JSON.stringify(resumed.value)}`);
  }
  return { refusal: (await replyOf(stack, person, conversationId)).error };
}

/** A daily schedule, run once by hand. */
export async function schedule(stack, person) {
  const created = await json(stack, person, "/api/schedules", {
    method: "POST",
    body: { name: "Payers", prompt: "[payers:schedule] report", agent_id: stack.agentIds.chat, cadence: { frequency: "daily", hour: 3, minute: 0 }, timezone: "UTC", clientRequestId: randomUUID() },
  });
  if (created.status >= 300) return { refusal: `${created.status} ${JSON.stringify(created.value)}` };
  const id = created.value.id ?? created.value._id ?? created.value.schedule?.id;
  const run = await json(stack, person, `/api/schedules/${id}/run`, { method: "POST", body: {} });
  if (run.status >= 300) return { refusal: `${run.status} ${JSON.stringify(run.value)}` };
  const chat = await until(() => stack.mongo(`db.messages.findOne({ user: ${JSON.stringify(person.id)}, text: /\\[payers:schedule\\]/ }, { _id: 0, conversationId: 1 })`), `the run of the schedule of ${person.email}`, 45_000).catch(() => null);
  if (chat === null) {
    const runs = stack.mongo(`db.scheduleruns.find({ user: ObjectId(${JSON.stringify(person.id)}) }, { _id: 0, status: 1, error: 1 }).toArray()`);
    return { refusal: JSON.stringify(runs) };
  }
  return { refusal: (await replyOf(stack, person, chat.conversationId)).error };
}

/** Puts a person's conversations far enough back to count as quiet, and forgets their quick prompts: the head's job then writes them. */
export function quietQuickPrompts(stack, person) {
  const at = new Date(Date.now() - 45 * 60_000).toISOString();
  const user = JSON.stringify(person.id);
  stack.mongo(`(db.conversations.updateMany({ user: ${user} }, { $set: { updatedAt: ISODate(${JSON.stringify(at)}) } }), db.getCollectionNames().filter((n) => /quick/i.test(n)).forEach((n) => db.getCollection(n).deleteMany({ user: ${user} })), true)`);
}

/** A chat inside a new project, then put back far enough for the projects service's notes to read it. */
export async function projectChat(stack, person, text) {
  const project = await json(stack, person, "/api/projects", { method: "POST", body: { name: `Payers ${randomUUID().slice(0, 8)}` } });
  if (project.status >= 300) throw new Error(`creating a project answered ${project.status}: ${JSON.stringify(project.value)}`);
  const projectId = project.value._id ?? project.value.id ?? project.value.project?._id;
  const sent = await turn(stack, person, "chat", text, { chatProjectId: projectId });
  return sent;
}

export function backdate(stack, conversationId, minutes) {
  const at = JSON.stringify(new Date(Date.now() - minutes * 60_000).toISOString());
  const id = JSON.stringify(conversationId);
  stack.mongo(`(db.conversations.updateMany({ conversationId: ${id} }, { $set: { updatedAt: ISODate(${at}) } }), db.messages.updateMany({ conversationId: ${id} }, { $set: { createdAt: ISODate(${at}) } }), true)`);
}

/** One tool call to a service of the run, signed as the head signs one for the person. */
export function serviceTool(stack, person, { url, aud, credential, name, args }) {
  const identity = signIdentity({ uid: person.id, email: person.email, aud }, stack.identity);
  const { status, text } = stack.inside(url, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}`, "content-type": "application/json", accept: "application/json, text/event-stream", [IDENTITY_HEADER]: identity },
    body: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });
  const line = text.split("\n").find((l) => l.startsWith("data: "));
  let answer;
  try {
    answer = JSON.parse(line ? line.slice("data: ".length) : text);
  } catch {
    throw new Error(`${name} answered ${status}: ${text.slice(0, 300)}`);
  }
  const said = (answer.result?.content ?? []).map((part) => part.text ?? "").join("\n") || JSON.stringify(answer.error ?? answer);
  return { status, failed: Boolean(answer.result?.isError || answer.error), said };
}

export const reflect = (stack, person, conversationId) => serviceTool(stack, person, { url: SKILLS_URL, aud: "skills", credential: stack.credentials.SKILLS_API_KEY, name: "reflect_now", args: { conversation_id: conversationId } });
export const webSearch = (stack, person) => serviceTool(stack, person, { url: WEBSEARCH_URL, aud: "websearch", credential: stack.credentials.WEBSEARCH_API_KEY, name: "web_search", args: { query: "[payers:search] the weather" } });
export const webResearch = (stack, person) => serviceTool(stack, person, { url: WEBSEARCH_URL, aud: "websearch", credential: stack.credentials.WEBSEARCH_API_KEY, name: "web_research", args: { question: "[payers:research] what is the weather" } });

/** Hindsight's two requests for one person's archive, through the memory relay (`memory-call.mjs`), from inside the run. */
export function memory(stack, person) {
  const out = stack.compose(["exec", "-T", "-e", `PAYERS_GATE_KEY=${stack.gate}`, "payers-tools", "node", "/repo/tools/evals/payers/memory-call.mjs", person.id], { capture: true });
  return JSON.parse(out.stdout.trim().split("\n").at(-1));
}
