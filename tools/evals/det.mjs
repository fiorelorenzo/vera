// The deterministic scenario tier: scenarios that run against a head whose model and
// MCP servers are scripted doubles (`double/`, `tools/det-stack.mjs`), so the result
// is a function of the code under test and nothing else. Separate from the live tier on
// purpose: no rubric, no judge, no subscription, no nightly. A scenario here states exactly
// what must have happened (which approval cards appeared, which tools the servers executed,
// what the reply said) and `checkDet` compares it, mechanically, to what did.
//
// A scenario file is JSON:
//   id        the file name without `.json`
//   voice     which voice's agent receives the turn
//   text      the user message; it starts with the `[det:<marker>]` its fixtures match on
//   decisions one per approval card the turn is expected to raise, in order: `approve`, `reject`,
//             or `{ "decision": "edit", "editedArguments": {...} }` (Edit in the card, then continue)
//   viaCard   optional, true: each card is answered by pressing the button of the composed approval card whose effect matches the
//             scripted decision, posting the card and button instead of a decision of its own, so the head reads the decision from its record
//   attach    optional, a file the person attaches to the message, as the composer does it: `{ "file": "<name under double/files/>",
//             "as": "upload" | "text" }` ("upload" is the attach menu's plain entry, the default; "text" is "Upload as Text"), and
//             `"size": { "width", "height" }` for a picture. The double tells the head's request to the model apart by what it carried
//             (`serve.mjs`: a `[double:document]` or `[double:picture]` line appended to the user message), so a fixture can answer
//             from the file only when the file reached the model
//   presses   optional, one entry per surface the voice presents (`present`), in order: the label of the button to press, or
//             `{ "press": "<label>", "values": { "<input id>": <value> } }` for what the person filled in first. The driver posts the
//             button's id and those values, which is all a press carries
//   expect    { cards, mcpCalls, finalTextIncludes }, every key required, and optionally `composed` and `presented`
//     cards              the cards raised, in order: `[{ tools: [name], subagent: bool }]`
//     mcpCalls           the `tools/call`s the MCP doubles executed, exactly, in order:
//                        `[{ server, tool, arguments }]`. An entry may instead be
//                        `{ "parallel": [{ server, tool, arguments }, ...] }` (two or more): calls
//                        the head issues in one step and may run in either order. That group
//                        is compared as a multiset (same calls, any order, none missing or
//                        extra); order between entries, and around a group, still matters.
//     composed           optional, one entry per card: `{ title, buttons: [effect, ...] }` the composed card must carry once the composer has
//                        answered (the card is on screen before that, so the driver waits for it; the card composer's words and the effects
//                        code gave its buttons), or `null` for a card drawn with today's wording
//     presented          optional, one entry per surface the voice presented: `{ title, buttons: [label, ...] }` as the pause carried it; `[]`
//                        when nothing paused. Goes with "presses" (one per entry)
//     shownFirst         optional, true: the pause was on screen with its card still composing before the composer answered (the card is
//                        drawn at once from the call, `status: "composing"`); the scenario's composer fixture holds its answer back
//     finalTextIncludes  a substring of the final reply
//   knownGap  optional string: the expectation describes the behaviour we want and the head
//             does not have it yet. The scenario is expected to FAIL; `GAP` is reported while
//             it does, and `GAP CLOSED` (a failing outcome) when it starts passing, so the
//             marker cannot outlive the defect it names.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const HERE = fileURLToPath(new URL(".", import.meta.url));
export const DET_SCENARIOS_ROOT = join(HERE, "scenarios-det");
/** The files a scenario's `attach` names: what a person would attach, kept beside the double's fixtures. */
export const DET_FILES_ROOT = join(HERE, "double", "files");
const ATTACH_TYPES = { ".pdf": "application/pdf", ".jpg": "image/jpeg", ".png": "image/png" };

const DECISIONS = new Set(["approve", "reject"]);
const isDecision = (d) =>
  DECISIONS.has(d) ||
  (d !== null && typeof d === "object" && d.decision === "edit" && d.editedArguments !== null && typeof d.editedArguments === "object" && !Array.isArray(d.editedArguments) && Object.keys(d).length === 2);

/** Loads one scenario file, naming it in every error. */
export function loadDetScenario(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  const id = path.split("/").pop().replace(/\.json$/, "");
  const bad = (what) => {
    throw new Error(`${path}: ${what}`);
  };
  if (raw.id !== id) bad(`"id" must equal the file name (${id}), got ${JSON.stringify(raw.id)}`);
  if (typeof raw.voice !== "string" || !raw.voice) bad('needs a string "voice"');
  if (typeof raw.text !== "string" || !/^\[det:[a-z0-9-]+\] /.test(raw.text)) bad('"text" must start with a "[det:<marker>] " the fixtures match on');
  if (!Array.isArray(raw.decisions) || !raw.decisions.every(isDecision)) bad('"decisions" must be an array of "approve" | "reject" | { "decision": "edit", "editedArguments": {...} }');
  const { expect } = raw;
  if (!Array.isArray(expect?.cards)) bad('"expect.cards" must be an array');
  for (const card of expect.cards) {
    if (!Array.isArray(card?.tools) || card.tools.length === 0 || typeof card.subagent !== "boolean") bad('every card needs "tools" (non-empty) and a boolean "subagent"');
  }
  if (!Array.isArray(expect.mcpCalls)) bad('"expect.mcpCalls" must be an array');
  for (const entry of expect.mcpCalls) {
    if (entry !== null && typeof entry === "object" && "parallel" in entry) {
      if (Object.keys(entry).length !== 1 || !Array.isArray(entry.parallel) || entry.parallel.length < 2) bad('a "parallel" mcpCalls entry must be { "parallel": [two or more calls] } and nothing else');
      if (entry.parallel.some((c) => c === null || typeof c !== "object" || "parallel" in c)) bad('a "parallel" group holds plain calls, not nested groups');
    }
  }
  if (expect.composed !== undefined) {
    if (!Array.isArray(expect.composed) || expect.composed.length !== expect.cards.length) bad('"expect.composed" must have one entry per card');
    for (const entry of expect.composed) {
      if (entry !== null && (typeof entry?.title !== "string" || !Array.isArray(entry.buttons) || !entry.buttons.every((effect) => typeof effect === "string"))) bad('a "composed" entry is null or { "title": string, "buttons": [effect, ...] }');
    }
  }
  const isPress = (press) => (typeof press === "string" ? press !== "" : typeof press?.press === "string" && typeof press.values === "object");
  if (raw.presses !== undefined && (!Array.isArray(raw.presses) || !raw.presses.every(isPress))) bad('"presses" must be an array of button labels, or { "press", "values" }');
  if (expect.presented !== undefined) {
    if (!Array.isArray(expect.presented) || expect.presented.length !== (raw.presses ?? []).length) bad('"expect.presented" must have one entry per "presses" label');
    for (const entry of expect.presented) {
      if (typeof entry?.title !== "string" || !Array.isArray(entry.buttons) || !entry.buttons.every((label) => typeof label === "string")) bad('a "presented" entry is { "title": string, "buttons": [label, ...] }');
    }
  } else if (raw.presses !== undefined && raw.presses.length > 0) bad('"presses" goes with "expect.presented"');
  if (expect.shownFirst !== undefined && (expect.shownFirst !== true || expect.composed === undefined)) bad('"expect.shownFirst" must be true, and goes with "expect.composed"');
  if (raw.viaCard !== undefined && raw.viaCard !== true) bad('"viaCard" must be true when present');
  if (raw.attach !== undefined) {
    const { file, as = "upload", size, ...rest } = raw.attach ?? {};
    if (typeof file !== "string" || file !== file.split("/").pop() || !(extname(file) in ATTACH_TYPES)) bad(`"attach.file" must be the name of a ${Object.keys(ATTACH_TYPES).join(", ")} file under double/files/`);
    if (!existsSync(join(DET_FILES_ROOT, file))) bad(`"attach.file" ${file} is not under ${DET_FILES_ROOT}`);
    if (as !== "upload" && as !== "text") bad('"attach.as" must be "upload" or "text"');
    if (Object.keys(rest).length > 0) bad(`"attach" has no field ${Object.keys(rest)[0]}`);
    const picture = ATTACH_TYPES[extname(file)].startsWith("image/");
    if (picture !== (size !== undefined) || (picture && !(Number.isInteger(size?.width) && Number.isInteger(size?.height)))) bad('a picture needs "attach.size": { "width", "height" }, and nothing else has one');
  }
  if (typeof expect.finalTextIncludes !== "string" || !expect.finalTextIncludes) bad('"expect.finalTextIncludes" must be a non-empty string');
  if (raw.knownGap !== undefined && (typeof raw.knownGap !== "string" || !raw.knownGap)) bad('"knownGap" must be a non-empty string when present');
  if (raw.decisions.length !== expect.cards.length) bad(`${expect.cards.length} card(s) expected but ${raw.decisions.length} decision(s) scripted`);
  return { id, voice: raw.voice, text: raw.text, decisions: raw.decisions, presses: raw.presses ?? [], expect, knownGap: raw.knownGap, viaCard: raw.viaCard === true, attach: raw.attach, path };
}

/** Every scenario under `root`, sorted by id; `scenarioId` narrows to one and throws when it
 * names nothing (a typo must not read as "all green"). */
export function loadDetScenarios({ scenarioId, root = DET_SCENARIOS_ROOT } = {}) {
  const files = readdirSync(root).filter((name) => name.endsWith(".json")).sort();
  const wanted = scenarioId ? files.filter((name) => name === `${scenarioId}.json`) : files;
  if (wanted.length === 0) throw new Error(scenarioId ? `no deterministic scenario "${scenarioId}" under ${root}` : `no deterministic scenarios under ${root}`);
  return wanted.map((name) => loadDetScenario(join(root, name)));
}

/**
 * What a turn did, from the head's side. Sends the scenario's text, then answers each approval
 * card with the next scripted decision until the generation ends, and reads the finished reply.
 *
 * The contract it speaks is the fork's own resumable-generation one: `GET /api/agents/chat/
 * status/:id` reports `status: "requires_action"` with a `pendingAction` (its `payload.
 * action_requests` name the paused calls, `payload.subagent` is present when the pause is
 * inside a subagent), and `POST /api/agents/chat/resume` carries one decision per
 * `tool_call_id`. A card is answered once: right after a resume the status can still show the
 * same action for a poll or two, which must not be read as a second card.
 *
 * `client`/`transcript` are `client.mjs`/`transcript.mjs` (imported by the caller after it set
 * the env they read at load); `fetchFn` and `sleep` are test seams. A 503 from the status route
 * is retried until the deadline, since the head means it as "ask again".
 */
export async function driveTurn(scenario, { client, transcript, base, fetchFn = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), pollMs = 500, timeoutMs = 90_000 }) {
  const agentId = client.agentIdForVoice(scenario.voice);
  const files = scenario.attach ? [await attachFile(scenario.attach, { client, agentId })] : [];
  const sent = await client.sendMessage({ agentId, text: scenario.text, files });
  const conversationId = sent.conversationId;
  const headers = await client.appHeaders();
  const cards = [];
  const composed = [];
  const presented = [];
  let shownFirst = false;
  let answered = null;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await fetchFn(`${base}/api/agents/chat/status/${encodeURIComponent(conversationId)}`, { headers });
    // `503 SERVER_NOT_READY` with `Retry-After: 1` is the route's own "ask again": a snapshot
    // that changed under the read, or terminal persistence still being written. Seen right
    // after a subagent's resume finished. Anything else not ok is a real failure.
    if (res.status === 503) {
      if (Date.now() >= deadline) throw new Error(`${scenario.id}: status still answered 503 after ${timeoutMs}ms`);
      await sleep(pollMs);
      continue;
    }
    if (!res.ok) throw new Error(`${scenario.id}: status answered ${res.status}`);
    const status = await res.json();
    if (!status.active) break;
    const pending = status.status === "requires_action" ? status.pendingAction : null;
    // A scenario that pins the composed card waits for the composer's words: the pause is on screen at once with the card still composing.
    const composing = scenario.expect?.composed !== undefined && pending?.card?.status === "composing";
    if (composing) shownFirst = true;
    const presentedCard = pending?.payload?.type === "ask_user_question" ? presentedCardOf(pending.payload.questions) : null;
    if (pending && pending.actionId !== answered && presentedCard) {
      presented.push({ title: presentedCard.title, buttons: presentedCard.buttons.map((b) => b.label) });
      const scripted = scenario.presses[presented.length - 1];
      const label = scripted?.press ?? scripted;
      const button = presentedCard.buttons.find((b) => b.label === label);
      if (!button) throw new Error(`${scenario.id}: presented surface ${presented.length} has no button "${label ?? "(none scripted)"}" (${presentedCard.buttons.map((b) => b.label).join(", ")})`);
      const answers = { card: button.id, ...(presentedCard.hasForm && { form: JSON.stringify(scripted?.values ?? {}) }) };
      const resume = await fetchFn(`${base}/api/agents/chat/resume`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ conversationId, actionId: pending.actionId, agent_id: agentId, endpoint: "agents", answers }),
      });
      if (!resume.ok) throw new Error(`${scenario.id}: resume answered ${resume.status}: ${(await resume.text()).slice(0, 200)}`);
      answered = pending.actionId;
    } else if (pending && pending.actionId !== answered && !composing) {
      const requests = pending.payload?.action_requests ?? [];
      cards.push({ tools: requests.map((r) => r.name), subagent: Boolean(pending.payload?.subagent) });
      composed.push(pending.card ? { title: pending.card.title, buttons: pending.card.buttons.map((b) => b.effect) } : null);
      const decision = scenario.decisions[cards.length - 1];
      if (!decision) {
        throw new Error(`${scenario.id}: approval card ${cards.length} (${requests.map((r) => r.name).join(", ")}) appeared but the scenario scripts ${scenario.decisions.length} decision(s)`);
      }
      const resume = await fetchFn(`${base}/api/agents/chat/resume`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          conversationId,
          actionId: pending.actionId,
          agent_id: agentId,
          endpoint: "agents",
          decisions: requests.map((r) => ({ tool_call_id: r.tool_call_id, ...(typeof decision === "string" ? { decision } : decision) })),
          ...(scenario.viaCard ? { card: cardClick(pending.card, decision) } : {}),
        }),
      });
      if (!resume.ok) throw new Error(`${scenario.id}: resume answered ${resume.status}: ${(await resume.text()).slice(0, 200)}`);
      answered = pending.actionId;
    }
    if (Date.now() >= deadline) throw new Error(`${scenario.id}: generation still ${status.status} after ${timeoutMs}ms`);
    await sleep(pollMs);
  }
  const { reply } = await transcript.waitForReply(conversationId, { timeoutMs: 30_000 });
  const { toolCalls, finalText } = transcript.normalize(reply);
  return { conversationId, cards, composed, presented, shownFirst, toolCalls, finalText };
}

/** Uploads the file a scenario attaches, as the person's own, and returns what the message carries for it. */
async function attachFile({ file, as = "upload", size }, { client, agentId }) {
  return client.uploadFile({ agentId, name: file, type: ATTACH_TYPES[extname(file)], bytes: readFileSync(join(DET_FILES_ROOT, file)), asText: as === "text", size });
}

/** The surface a `present` pause carries, from the paused batch's own questions: its title, its buttons (id, label) and whether it asks for values; null for any other question. */
export function presentedCardOf(questions) {
  const choice = Array.isArray(questions) ? questions.find((q) => q?.id === "card" && q.kind === "present") : null;
  if (!choice || !Array.isArray(choice.options)) return null;
  return { title: choice.header ?? "", buttons: choice.options.map((o) => ({ id: o.value, label: o.label })), hasForm: questions.some((q) => q.id === "form") };
}

/** The card and button a scripted decision presses: `approve` is the card's approve button, `reject` its decline. A scenario that asks for
 * this on a card the head did not compose fails here, naming it. */
export function cardClick(card, decision) {
  const effect = decision === "approve" ? "approve" : decision === "reject" ? "decline" : null;
  const button = card?.buttons?.find((b) => b.effect === effect);
  if (!button) throw new Error(`the scenario answers through the composed card, but the card has no ${effect ?? "matching"} button (${JSON.stringify(card ?? null)})`);
  return { id: card.id, buttonId: button.id };
}

const EXECUTED_CALLS_FAILURE = "executed tool calls:";

/** Whether the executed calls are what `expected` lists: in order, except that a
 * `{ parallel: [...] }` entry consumes the next `parallel.length` executed calls and matches
 * them as a multiset. */
export function sameCalls(executed, expected) {
  let at = 0;
  for (const entry of expected) {
    if (entry !== null && typeof entry === "object" && Array.isArray(entry.parallel)) {
      const got = executed.slice(at, at + entry.parallel.length);
      at += entry.parallel.length;
      if (got.length !== entry.parallel.length) return false;
      const left = [...got];
      for (const want of entry.parallel) {
        const i = left.findIndex((c) => isDeepStrictEqual(c, want));
        if (i < 0) return false;
        left.splice(i, 1);
      }
    } else {
      if (at >= executed.length || !isDeepStrictEqual(executed[at], entry)) return false;
      at += 1;
    }
  }
  return at === executed.length;
}

/** The mechanical comparison. Returns the list of failures (empty when the outcome is what the
 * scenario said). `mcpCalls` is what the MCP doubles executed, as `double.mcpCalls()` returns. */
export function checkDet(outcome, mcpCalls, expect) {
  const failures = [];
  if (!isDeepStrictEqual(outcome.cards, expect.cards)) {
    failures.push(`approval cards: expected ${JSON.stringify(expect.cards)}, saw ${JSON.stringify(outcome.cards)}`);
  }
  if (expect.composed !== undefined && !isDeepStrictEqual(outcome.composed, expect.composed)) {
    failures.push(`composed cards: expected ${JSON.stringify(expect.composed)}, saw ${JSON.stringify(outcome.composed)}`);
  }
  if (expect.presented !== undefined && !isDeepStrictEqual(outcome.presented, expect.presented)) {
    failures.push(`presented cards: expected ${JSON.stringify(expect.presented)}, saw ${JSON.stringify(outcome.presented)}`);
  }
  if (expect.shownFirst === true && outcome.shownFirst !== true) {
    failures.push("the card was never seen composing: the pause was only on screen once the composer had answered");
  }
  const executed = mcpCalls.map(({ server, tool, arguments: args }) => ({ server, tool, arguments: args }));
  if (!sameCalls(executed, expect.mcpCalls)) {
    failures.push(`${EXECUTED_CALLS_FAILURE} expected ${JSON.stringify(expect.mcpCalls)}, the servers ran ${JSON.stringify(executed)}`);
  }
  if (!outcome.finalText.includes(expect.finalTextIncludes)) {
    failures.push(`final reply: expected to contain ${JSON.stringify(expect.finalTextIncludes)}, got ${JSON.stringify(outcome.finalText)}`);
  }
  return failures;
}

/** `pass` | `fail` | `gap` | `gap-closed` from the failures and the scenario's `knownGap`. Only
 * `pass` and `gap` leave the run green. A known gap is the named defect and nothing else: the
 * denied tool ran (the executed-calls failure) while the cards and the reply are as scripted.
 * Any other failure alongside it, or instead of it, is a head broken some other way and reads
 * `fail`, so a fork that starts refusing by raising a card or by erroring the turn turns the
 * run red instead of hiding behind the marker. */
export function verdict(scenario, failures) {
  if (scenario.knownGap === undefined) return failures.length === 0 ? "pass" : "fail";
  if (failures.length === 0) return "gap-closed";
  return failures.every((f) => f.startsWith(EXECUTED_CALLS_FAILURE)) ? "gap" : "fail";
}

/** Runs one scenario against a started stack: clears the MCP call log so the comparison is
 * this turn's alone, drives the turn, reads the log back. */
export async function runDetScenario(scenario, { stack, client, transcript, ...seams }) {
  stack.double.resetMcpCalls();
  const outcome = await driveTurn(scenario, { client, transcript, base: stack.origin, ...seams });
  const failures = checkDet(outcome, stack.double.mcpCalls(), scenario.expect);
  return { scenario, outcome, failures, verdict: verdict(scenario, failures) };
}
