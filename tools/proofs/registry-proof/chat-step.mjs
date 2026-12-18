// What the registry proof asks of the installation it made from the registry's images, run INSIDE it (`registry-proof.mjs` starts this in a container of the services image, with
// the installation's root mounted at its own path, as `install.sh` starts the installer): the administrator signs in to the head and a chat turn is answered by the model double.
// Every request goes through the door a person uses (the head's HTTP API).
//
//   node tools/proofs/registry-proof/chat-step.mjs --root <dir> [--tenant <id>]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { layoutFor } from "../../../src/install/install.mjs";
import { HEAD, log, signIn, until } from "../head-client.mjs";

/** What the turn asks the model double and what it must answer: `fixtures/chat.json` matches on the first. */
export const CHAT_PROMPT = "[reg:chat] say that the installation answers";
export const CHAT_REPLY = "The installation answers.";

async function chat(L) {
  const session = await signIn(L);
  log(`signed in to the head as ${session.email}`);
  const agents = JSON.parse(readFileSync(join(L.state, "agents.json"), "utf8"));
  const agentId = agents.chat;
  if (!agentId) throw new Error(`no agent for the chat voice in agents.json (voices: ${Object.keys(agents).join(", ") || "none"})`);
  const sent = await fetch(`${HEAD}/api/agents/chat/agents`, {
    method: "POST",
    headers: { ...session.headers, "content-type": "application/json", "X-LibreChat-Generation-Protocol": "2" },
    body: JSON.stringify({ endpoint: "agents", agent_id: agentId, text: CHAT_PROMPT, conversationId: "new", parentMessageId: "00000000-0000-0000-0000-000000000000", generationProtocolVersion: 2 }),
  });
  const started = await sent.json().catch(() => null);
  if (!sent.ok || started?.status !== "started") throw new Error(`the head did not take the turn: ${sent.status} ${JSON.stringify(started)}`);
  log(`turn started in conversation ${started.conversationId}`);
  const reply = await until("the chat reply", async () => {
    const res = await fetch(`${HEAD}/api/messages/${encodeURIComponent(started.conversationId)}`, { headers: session.headers });
    if (!res.ok) return null;
    const message = [...(await res.json())].reverse().find((m) => m.isCreatedByUser === false);
    return message && message.unfinished !== true ? message : null;
  }, { timeoutMs: 180_000, everyMs: 2500 });
  const parts = Array.isArray(reply.content) ? reply.content.filter((p) => p?.type === "text").map((p) => p.text ?? "").join("") : "";
  const text = (parts || reply.text || "").trim();
  if (!text.includes(CHAT_REPLY)) throw new Error(`the reply is not the model double's answer: ${JSON.stringify(text.slice(0, 300))}`);
  log(`reply: ${text}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({ options: { root: { type: "string" }, tenant: { type: "string", default: "vera" } } });
  if (!values.root) {
    process.stderr.write("usage: chat-step.mjs --root <dir> [--tenant <id>]\n");
    process.exit(2);
  }
  try {
    await chat(layoutFor(values.root, values.tenant));
  } catch (e) {
    process.stderr.write(`FAILED: ${e.message}\n`);
    process.exit(1);
  }
}
