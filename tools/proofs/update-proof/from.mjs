// What `update-proof.mjs --from` adds: a first release from another checkout, an installation with the services a person's identity reaches, and the
// calls made as that person the whole time. Each string is a script run inside a container of the installation.

/** Turns on, in a fresh installation's tenant file, the services that are called as a person (piped to `node --input-type=module -` in the services image). */
export const TENANT_SCRIPT = `
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import { layoutFor } from "/opt/vera/src/install/install.mjs";
const { parseDocument } = createRequire("/opt/vera/package.json")("yaml");
const L = layoutFor(process.env.VERA_ROOT, "vera");
const file = join(L.tenantDir, "tenant.yaml");
const doc = parseDocument(readFileSync(file, "utf8"));
const node = (value) => doc.createNode(value);
for (const flag of ["projects", "skills", "codeReader", "workspace"]) doc.setIn(["features", flag], true);
doc.set("skills", node({}));
mkdirSync(L.credentialDir, { recursive: true, mode: 0o700 });
const servers = (doc.toJS().servers ?? []).map((server) => server.name);
for (const [ref, name] of [["SKILLS_API_KEY", "skills.token"], ["CODE_READER_API_KEY", "code-reader.token"], ["PROJECTS_API_KEY", "projects.token"], ["WORKSPACE_API_KEY", "workspace.token"]]) {
  doc.setIn(["credentials", ref], name);
  writeFileSync(join(L.credentialDir, name), randomBytes(32).toString("hex") + "\\n", { mode: 0o600 });
}
for (const [name, port, ref, tool] of [["projects", 8335, "PROJECTS_API_KEY", "list_projects"], ["workspace", 8330, "WORKSPACE_API_KEY", "workspace_list"], ["skills", 8323, "SKILLS_API_KEY", "list_skills"]]) {
  if (servers.includes(name)) continue;
  doc.addIn(["servers"], node({ name, transport: { kind: "streamable-http", url: "http://127.0.0.1:" + port + "/mcp" }, auth: { kind: "header", header: "Authorization", ref, scheme: "Bearer" }, healthcheck: { tool, args: {} }, chatMenu: false, timeout: 60000, identity: "vera" }));
  doc.addIn(["voices", 0, "servers"], name);
}
// A connector of somebody else's (\`vendor.mjs\`), which the proof takes down across an update.
if (process.env.VENDOR_URL) {
  doc.setIn(["credentials", "VENDOR_API_KEY"], "vendor.token");
  writeFileSync(join(L.credentialDir, "vendor.token"), randomBytes(32).toString("hex") + "\\n", { mode: 0o600 });
  doc.addIn(["servers"], node({ name: "vendor", transport: { kind: "streamable-http", url: process.env.VENDOR_URL }, auth: { kind: "header", header: "Authorization", ref: "VENDOR_API_KEY", scheme: "Bearer" }, healthcheck: { tool: "find_parts", args: {} }, chatMenu: false, timeout: 60000, identity: "vera" }));
  doc.addIn(["voices", 0, "servers"], "vendor");
}
writeFileSync(file, String(doc));
const git = (...args) => execFileSync("git", ["-c", "user.email=proof@example.test", "-c", "user.name=proof", "-c", "safe.directory=*", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
git("add", "-A");
git("commit", "-q", "-m", "proof: the services that are called as a person");
`;

/** The services called, with the read each is asked for. */
export const CALLED = Object.freeze({ projects: ["list_projects"], workspace: ["workspace_list"], "code-reader": ["repo_tree"], skills: ["list_skills"], memory: ["list_memories", "recall"] });

/**
 * One round of reads of every service of `CALLED`, run in a head's container (`node -`, in `/app/api`) and made as the head makes them: the addresses and
 * headers of its own `librechat.yaml`, filled by its own resolver, so the identity is signed by the head that answers right now. Prints one line,
 * `CALLS <json>`: per service `ok`, or what refused it.
 */
export const HEAD_CALLS = `
require('module-alias').addAlias('~', '/app/api');
const fs = require('fs');
const yaml = require('js-yaml');
const { resolveTenantPlaceholders } = require('~/server/services/tenantMcp');
const CALLED = ${JSON.stringify(CALLED)};
const config = yaml.load(fs.readFileSync(process.env.CONFIG_PATH || '/app/librechat.yaml', 'utf8'));
const agents = JSON.parse(process.env.TENANT_VOICE_AGENTS || '{}');
const agentId = Object.keys(agents).find((id) => agents[id] === 'chat');
const user = { id: process.env.PROOF_USER_ID, email: process.env.PROOF_EMAIL };
const fill = (value) => resolveTenantPlaceholders(String(value).replace(/\\$\\{(\\w+)\\}/g, (_, name) => process.env[name] ?? ''), user, { agentId });
const read = (text) => JSON.parse(text.startsWith('{') ? text : text.split('\\n').find((line) => line.startsWith('data: ')).slice(6));
async function call(name, wanted) {
  const server = config.mcpServers[name];
  if (!server) return 'not mounted';
  const url = fill(server.url);
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  for (const [key, value] of Object.entries(server.headers || {})) headers[key] = fill(value);
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', ...(method.startsWith('notifications/') ? {} : { id: ++id }), method, params }), signal: AbortSignal.timeout(20000) });
    const session = res.headers.get('mcp-session-id');
    if (session) headers['mcp-session-id'] = session;
    const text = await res.text();
    if (!res.ok) throw new Error('http ' + res.status + ' ' + text.slice(0, 200));
    if (method.startsWith('notifications/')) return null;
    const answer = read(text);
    if (answer.error) throw new Error(answer.error.message);
    return answer.result;
  };
  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'update-proof', version: '1' } });
  await rpc('notifications/initialized', {});
  const listed = (await rpc('tools/list', {})).tools.map((tool) => tool.name);
  const tool = wanted.find((each) => listed.includes(each));
  if (!tool) return 'none of ' + wanted.join(', ') + ' among ' + listed.join(', ');
  const result = await rpc('tools/call', { name: tool, arguments: tool === 'recall' ? { query: 'proof' } : {} });
  return result.isError ? 'refused: ' + String(result.content?.[0]?.text).slice(0, 200) : 'ok';
}
(async () => {
  const out = {};
  for (const [name, wanted] of Object.entries(CALLED)) out[name] = await call(name, wanted).catch((error) => (error.cause?.code ? 'unreachable: ' + error.cause.code : 'failed: ' + error.message));
  console.log('CALLS ' + JSON.stringify(out));
  process.exit(0);
})();
`;

/** An answer that says the identity was not taken (as against a service that was being replaced and did not answer at all). */
export const isRefusal = (answer) => /identity|bad signature|names none|does not sign|http 40[13]|an update is running/i.test(answer);
/** The one refusal an update may show: the code reader is never given the old secret, so until the head has moved it says to try again. */
export const isExpected = (service, answer) => service === "code-reader" && answer.includes("an update is running, try again");
