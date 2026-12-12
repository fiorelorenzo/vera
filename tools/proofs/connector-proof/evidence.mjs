// LOR-772, LOR-773: where the key of the key-protected connector is, and where it is not, after the connector proof's steps. Run by `connector-proof.mjs` in a container of the services
// image that mounts what the proof collected in the Docker-in-Docker host read-only at /proof (the key it made, `docker inspect` and `docker logs` of every container, the sweep of the
// install root) and the tenant's git repository. It counts the exact key string in each place and says which counts are by design.
//
//   node tools/proofs/connector-proof/evidence.mjs --root <dir> [--tenant <id>]
//
// Exit 0 only when the key is in no place but the ones the design puts it in: the credential file (sealed in the vault: it must not hold the key in the clear), the head's own environment
// (the head reads a connector's key from `secrets.env`, which compose hands it as environment: `env_file`) and the rendered `secrets.env` it comes from.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { layoutFor } from "../../../src/install/install.mjs";

const PROOF = "/proof";
const HEAD = "assistant-librechat";
const log = (line) => process.stdout.write(`${line}\n`);
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const occurrences = (text, needle) => (needle === "" ? 0 : text.split(needle).length - 1);

const { values } = parseArgs({ options: { root: { type: "string" }, tenant: { type: "string", default: "assistant" } } });
const L = layoutFor(values.root, values.tenant);
const key = read(`${PROOF}/key`).trim();
if (key === "") throw new Error("no key to look for");
const problems = [];
const expect = (place, count, why = "must be 0") => {
  log(`  ${String(count).padStart(4)}  ${place}${count === 0 ? "" : `   <- ${why}`}`);
  if (count !== 0) problems.push(`${place}: ${count}`);
};
const info = (place, count, note) => log(`  ${String(count).padStart(4)}  ${place}   (${note})`);

// ---- docker inspect of every container that exists now ------------------------------------------------------------------------------
log("docker inspect of every container of the host (the services, the guards, the head, its database, the stand-in):");
const inspected = JSON.parse(read(`${PROOF}/evidence/inspect.json`) || "[]");
let commandHits = 0;
const envHits = [];
for (const c of inspected) {
  commandHits += occurrences(JSON.stringify([c.Path, c.Args, c.Config?.Cmd, c.Config?.Entrypoint, c.Config?.Labels, c.HostConfig?.Binds]), key);
  if ((c.Config?.Env ?? []).some((e) => e.includes(key))) envHits.push(c.Name.replace(/^\//, ""));
}
expect(`Path, Args, Cmd, Entrypoint, labels and binds of ${inspected.length} containers`, commandHits);
const elsewhere = envHits.filter((n) => n !== HEAD);
expect(`Env of those ${inspected.length} containers other than the head's (${elsewhere.join(", ") || "none holds it"})`, elsewhere.length);
info(`Env of the head (${HEAD})`, envHits.includes(HEAD) ? 1 : 0, "by design: the head expands `${CONN_...}` of the rendered librechat.yaml from its environment, and compose hands it secrets.env as environment; the engine keeps what a container was started with");
if (!envHits.includes(HEAD)) problems.push("the head's environment does not hold the key: the connector would not have worked");

// ---- docker logs ---------------------------------------------------------------------------------------------------------------------
log("docker logs:");
const logsDir = `${PROOF}/evidence/logs`;
const logFiles = existsSync(logsDir) ? readdirSync(logsDir).sort() : [];
let logHits = 0;
const perLog = [];
for (const f of logFiles) {
  const n = occurrences(read(join(logsDir, f)), key);
  logHits += n;
  perLog.push(`${f.replace(/\.log$/, "")}=${n}`);
}
expect(`docker logs of ${logFiles.length} containers (${perLog.filter((p) => /^(assistant-(settings|librechat)|mcp-stub)=/.test(p)).join(", ")})`, logHits);

// ---- files ---------------------------------------------------------------------------------------------------------------------------
const auditLines = read(`${L.state}/settings/audit.jsonl`).split("\n").filter(Boolean);
const auditActions = [...new Set(auditLines.map((l) => { try { return JSON.parse(l).action; } catch { return null; } }).filter(Boolean))].sort();
log(`in scope of the sweep and of the counts below: the audit trail (${auditLines.length} entries, actions: ${auditActions.join(", ")}), the credentials directory (${existsSync(L.credentialDir) ? readdirSync(L.credentialDir).length : 0} files), the rendered state, the tenant's files`);
expect("the audit trail (audit.jsonl)", occurrences(auditLines.join("\n"), key));
log("files of the install root (the tenant and its credentials, the rendered state, the services' state), swept once after the steps:");
const control = read(`${PROOF}/canary.log`).split("\n").map((l) => l.trim()).filter(Boolean);
const found = control.some((p) => p.endsWith("/proof-canary.txt"));
info("positive control: a file holding the key, made for the purpose, is found by the same sweep", found ? 1 : 0, "the sweep is not blind");
if (!found) problems.push("the sweep did not find its own control file");
const swept = [...new Set(read(`${PROOF}/sweep.log`).split("\n").map((l) => l.trim()).filter(Boolean))].sort();
const allowed = (path) => /\/secrets\.env$/.test(path);
for (const path of swept) {
  if (allowed(path)) info(path.replace(values.root, "<root>"), 1, "by design: the plain file compose hands the head as its environment, rendered from the credentials directory by `assistant render`");
  else expect(path.replace(values.root, "<root>"), 1);
}
if (!swept.some(allowed)) problems.push("the sweep did not find the key in secrets.env: the head would not have had it");
const vault = join(L.credentialDir, "conn_github_key.secret");
const sealed = read(vault);
info(`the vault's file for the key (${existsSync(vault) ? `${sealed.length} bytes, begins "${sealed.slice(0, 19)}"` : "missing"})`, occurrences(sealed, key), "sealed: it must not hold the key in the clear");
if (!existsSync(vault) || occurrences(sealed, key) !== 0) problems.push("the vault's file is missing or holds the key in the clear");

// ---- the tenant's history ------------------------------------------------------------------------------------------------------------
log("the tenant's git history and its working file:");
const history = execFileSync("git", ["-C", L.tenantsRoot, "log", "-p", "--all", "--format=%H %s"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const commits = history.split("\n").filter((l) => /^[0-9a-f]{40} /.test(l)).length;
expect(`git log -p --all of the tenant repository (${commits} commits, ${history.length} bytes)`, occurrences(history, key));
expect("tenant.yaml", occurrences(read(join(L.tenantDir, "tenant.yaml")), key));
const subjects = history.split("\n").filter((l) => /^[0-9a-f]{40} /.test(l)).map((l) => l.slice(41));
log(`        subjects: ${subjects.slice(0, 8).join(" | ")}`);

if (problems.length > 0) {
  log(`THE KEY IS WHERE IT SHOULD NOT BE: ${problems.join("; ")}`);
  process.exit(1);
}
log("the key is in no place but the ones the design puts it in");
