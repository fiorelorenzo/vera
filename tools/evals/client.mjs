// Talks to a live Vera deployment as a real logged-in user: log in once, cache the
// bearer token, POST a scripted turn to a named voice's agent. `appHeaders()` is copied
// verbatim from `src/shared/tool-cost.mjs`'s own helper (down to the literal user-agent
// string) rather than re-derived, so this file's login behavior can never drift from the one
// other script in this repo that already talks to the running app as a user: LibreChat's
// `uaParser` middleware answers "Illegal request" to anything without a browser user-agent,
// measured there first.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultStateDir } from "../../src/secrets/browser-gate-key.mjs";
import { librechatLoginFile, tenantId } from "../../src/tenant/tenant-dir.mjs";

const BASE = process.env.LIBRECHAT_URL ?? "http://127.0.0.1:3080";

// The root parent id LibreChat itself uses for a conversation's first message
// (librechat-data-provider's `Constants.NO_PARENT`, packages/data-provider/src/types/
// config.ts:3864). A fresh scenario turn passes this explicitly rather than omitting
// `parentMessageId`, matching the shape every real client submission carries.
const NO_PARENT = "00000000-0000-0000-0000-000000000000";

let cachedHeaders = null;
/** `fetchFn` is a test seam (mirroring `sendMessage`'s own); production callers pass none. */
export async function appHeaders(fetchFn = fetch) {
  if (cachedHeaders) return cachedHeaders;
  const creds = readFileSync(librechatLoginFile(tenantId), "utf8");
  const email = creds.match(/^email:\s*(.+)$/m)?.[1]?.trim();
  const password = creds.match(/^pass:\s*(.+)$/m)?.[1]?.trim();
  if (!email || !password) throw new Error("no credentials for the app");
  const login = await fetchFn(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!login.ok) throw new Error(`login failed: ${login.status}`);
  const { token } = await login.json();
  cachedHeaders = {
    authorization: `Bearer ${token}`,
    "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36",
  };
  return cachedHeaders;
}

/** Voice -> agent_id, read from the file `sync-agents.mjs` (src/render/sync-agents.mjs)
 * already rendered for the running deployment (AGENTS.md's "How the deployment runs"). This
 * package never renders that map itself, only reads what the live app was synced from, so a
 * scenario's `voice` always resolves to the agent actually mounted with that voice's tools. */
export function agentIdForVoice(voice, tenant) {
  // The tenant is only needed to find the default file: a caller that names the file (the deterministic tier
  // does, for its throwaway stack) has no tenant configured and must not be asked for one.
  const path = process.env.VERA_AGENTS_JSON ?? join(defaultStateDir(tenant ?? tenantId()), "agents.json");
  const map = JSON.parse(readFileSync(path, "utf8"));
  const agentId = map[voice];
  if (!agentId) throw new Error(`no agent_id for voice "${voice}" in ${path} (known voices: ${Object.keys(map).join(", ") || "none"})`);
  return agentId;
}

/**
 * Sends one turn to a live agent. Returns as soon as the server admits the generation, not
 * when it finishes: the resumable protocol (api/server/controllers/agents/request.js, "v2")
 * hands back `{ streamId, conversationId, status: "started" }` immediately and runs the turn
 * async, which is what makes polling (transcript.mjs's `waitForReply`) the adequate strategy
 * this issue's spec calls out, in place of consuming the SSE stream. `endpoint` and `agent_id`
 * both have to be in the body, not just the URL: `canAccessAgentFromBody` (api/server/
 * middleware/accessResources/canAccessAgentFromBody.js:176-181) reads `req.body.endpoint`
 * and silently substitutes the ephemeral-agent id when it is missing, which would grade the
 * wrong agent's behavior against the rubric without ever failing loudly.
 *
 * `fetchFn` is a test seam (mirroring this package's other injected-callable convention);
 * production callers pass none.
 */
export async function sendMessage({
  agentId, text, conversationId = "new", parentMessageId = NO_PARENT, files = [], fetchFn = fetch,
}) {
  const headers = await appHeaders(fetchFn);
  const payload = JSON.stringify({
    endpoint: "agents",
    agent_id: agentId,
    text,
    conversationId,
    parentMessageId,
    generationProtocolVersion: 2,
    ...(files.length > 0 ? { files } : {}),
  });
  const res = await fetchFn(`${BASE}/api/agents/chat/agents`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", "X-LibreChat-Generation-Protocol": "2" },
    body: payload,
  });
  const body = await res.json().catch(() => null);
  if (res.ok && body?.status === "started") return body; // { streamId, conversationId, generationCreatedAt, status: "started", generationProtocolVersion }
  throw new Error(`sendMessage failed: ${res.status} ${JSON.stringify(body)}`);
}

/**
 * Attaches a file to the next message the way the composer does: one multipart upload to the head, as the person's own
 * attachment (`message_file`), to the voice's agent. `asText` is the attach menu's "Upload as Text" (the context
 * destination); without it the upload names no destination and the head routes it. Returns the file record the head
 * answers with, reduced to what a message carries (`files` of `sendMessage`). A photo takes the image route, as it does
 * in the composer, which also sends the picture's size: `size` is its `{ width, height }`.
 */
export async function uploadFile({ agentId, name, type, bytes, asText = false, size, fetchFn = fetch }) {
  const headers = await appHeaders(fetchFn);
  const isImage = type.startsWith("image/");
  const file_id = randomUUID();
  const form = new FormData();
  form.append("endpoint", "agents");
  form.append("endpointType", "");
  form.append("file", new Blob([bytes], { type }), encodeURIComponent(name));
  form.append("file_id", file_id);
  if (isImage && size) {
    form.append("width", String(size.width));
    form.append("height", String(size.height));
  }
  form.append("message_file", "true");
  if (asText) form.append("tool_resource", "context");
  form.append("agent_id", agentId);
  const res = await fetchFn(`${BASE}/api/files${isImage ? "/images" : ""}`, { method: "POST", headers, body: form });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.file_id) throw new Error(`uploadFile failed: ${res.status} ${JSON.stringify(body)}`);
  return { file_id: body.file_id, filepath: body.filepath, filename: body.filename ?? name, type: body.type ?? type, height: body.height, width: body.width };
}

export const constants = { NO_PARENT, BASE };
