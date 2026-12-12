// LOR-800: where the secrets of the Google wizard proof are, and where they are not, after its steps. Run by `google-proof.mjs` in a container of the services image that mounts what the proof
// collected in the Docker-in-Docker host at /proof (the clients it made, what the stand-in for Google was handed, `docker inspect` and `docker logs` of every container, what each Google
// process's environment holds) and the installation's root. It looks for every secret of the run, by category, in every place, and says which hits are by design.
//
//   node tools/proofs/google-proof/evidence.mjs --root <dir> [--tenant <id>]
//
// The secrets: the client secret of each account's Google client; the authorization codes the stand-in issued; the PKCE verifiers it was shown; the states it was given; the tokens it issued.
// Exit 0 only when each is in no place but the ones the design puts it in. The stand-in itself is the double that must see them, and is left out of the logs it is not counted in.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import { layoutFor } from "../../../src/install/install.mjs";
import { FIRST, SECOND } from "./steps.mjs";

const PROOF = "/proof";
const STUB_CONTAINER = "google-stub";
const log = (line) => process.stdout.write(`${line}\n`);
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const occurrences = (text, needle) => (needle === "" ? 0 : text.split(needle).length - 1);
const mode = (path) => (statSync(path).mode & 0o777).toString(8);

const { values } = parseArgs({ options: { root: { type: "string" }, tenant: { type: "string", default: "assistant" } } });
const L = layoutFor(values.root, values.tenant);
const problems = [];
const expect = (place, count, why = "must be 0") => {
  log(`  ${String(count).padStart(4)}  ${place}${count === 0 ? "" : `   <- ${why}`}`);
  if (count !== 0) problems.push(`${place}: ${count}`);
};
const info = (place, count, note) => log(`  ${String(count).padStart(4)}  ${place}   (${note})`);
const need = (ok, what) => {
  if (!ok) problems.push(what);
  log(`  ${ok ? "ok  " : "FAIL"}  ${what}`);
};

// ---- the secrets ---------------------------------------------------------------------------------------------------------------------
const clients = JSON.parse(read(`${PROOF}/clients.json`) || "[]");
const stub = read(`${PROOF}/stub-log/secrets.jsonl`).split("\n").filter(Boolean).map((l) => JSON.parse(l));
/** value -> category */
const secrets = new Map();
const add = (category, value) => {
  if (typeof value === "string" && value.length >= 16) secrets.set(value, category);
};
for (const c of clients) add(`client secret (${c.label})`, c.secret);
for (const e of stub) {
  add("authorization code", e.code);
  add("PKCE verifier", e.verifier);
  add("state", e.state);
  add("access token", e.accessToken);
  add("refresh token", e.refreshToken);
}
const categories = [...new Set(secrets.values())].sort();
const countBy = (value) => [...secrets].filter(([, c]) => c === value).length;
log(`the secrets of the run, as the stand-in for Google saw them: ${categories.map((c) => `${c} x${countBy(c)}`).join(", ")}`);
need(["client secret (main)", "client secret (work)", "authorization code", "PKCE verifier", "state", "access token", "refresh token"].every((c) => categories.includes(c)), "every kind of secret was made by the run (so none of the counts below is of an empty list)");
const hitsIn = (text) => {
  const hits = new Map();
  for (const [value, category] of secrets) if (text.includes(value)) hits.set(category, (hits.get(category) ?? 0) + occurrences(text, value));
  return hits;
};
const hitsLine = (hits) => (hits.size === 0 ? "none" : [...hits].map(([c, n]) => `${c} ${n}`).join(", "));

// ---- docker inspect ------------------------------------------------------------------------------------------------------------------
log("\ndocker inspect of every container of the host (the services, the guards, the head, its database, the Google accounts' container, the stand-in):");
const inspected = JSON.parse(read(`${PROOF}/evidence/inspect.json`) || "[]");
let commandHits = 0;
const envHits = [];
for (const c of inspected) {
  commandHits += hitsIn(JSON.stringify([c.Path, c.Args, c.Config?.Cmd, c.Config?.Entrypoint, c.Config?.Labels, c.HostConfig?.Binds])).size;
  const env = (c.Config?.Env ?? []).join("\n");
  const found = hitsIn(env);
  if (found.size > 0 && c.Name.replace(/^\//, "") !== STUB_CONTAINER) envHits.push(`${c.Name.replace(/^\//, "")} (${hitsLine(found)})`);
}
expect(`Path, Args, Cmd, Entrypoint, labels and binds of ${inspected.length} containers`, commandHits);
expect(`Env of those containers other than the stand-in's (${envHits.join("; ") || "none holds one"})`, envHits.length);
const gws = inspected.find((c) => c.Name.replace(/^\//, "") === "assistant-gws-accounts");
need(Boolean(gws), "the Google accounts' container is among them");
info("the Google accounts' container: its Env, as the engine keeps it", (gws?.Config?.Env ?? []).length, `${(gws?.Config?.Env ?? []).map((e) => e.split("=")[0]).join(", ")}: no client id or secret among them`);
info("its label com.assistant.gws-accounts", 1, `${gws?.Config?.Labels?.["com.assistant.gws-accounts"]}: the digest of the accounts and their client files, a hash`);

// ---- docker logs ---------------------------------------------------------------------------------------------------------------------
log("\ndocker logs:");
const logsDir = `${PROOF}/evidence/logs`;
const logFiles = existsSync(logsDir) ? readdirSync(logsDir).sort() : [];
let logHits = 0;
const perLog = [];
for (const f of logFiles) {
  const name = f.replace(/\.log$/, "");
  if (name === STUB_CONTAINER) continue;
  const hits = hitsIn(read(join(logsDir, f)));
  logHits += hits.size;
  if (/^assistant-(settings|librechat|gws-accounts)$/.test(name)) perLog.push(`${name}: ${hitsLine(hits)}`);
}
expect(`docker logs of ${logFiles.length - 1} containers, the stand-in's excepted (${perLog.join("; ")})`, logHits);
const gwsLog = read(`${logsDir}/assistant-gws-accounts.log`);
info("the Google accounts' log: lines of the redirect hand-over (`GET /oauth2callback?...`)", occurrences(gwsLog, "/oauth2callback?"), "uvicorn's access log is off (FASTMCP_LOG_LEVEL=WARNING in compose.yml): the request line carries the code");
need(occurrences(gwsLog, "/oauth2callback?") === 0, "no request line of the redirect hand-over is in the Google accounts' log");
const prefixes = [...secrets].filter(([, c]) => c === "state").filter(([s]) => gwsLog.includes(s.slice(0, 8))).length;
info("the Google accounts' log: states of which its first 8 characters are logged by the server itself (`Auth flow started ... State: <8 characters>`)", prefixes, "not the state: 8 of 32 characters");
const stubLog = read(`${logsDir}/${STUB_CONTAINER}.log`);
info("the stand-in's own container log", hitsIn(stubLog).size, "it is the double that must see them; it writes them only to its own secrets file");

// ---- the Settings service's own records ---------------------------------------------------------------------------------------------
log("\nthe Settings service's records and the tenant's history:");
const auditLines = read(`${L.state}/settings/audit.jsonl`).split("\n").filter(Boolean);
const auditActions = [...new Set(auditLines.map((l) => { try { return JSON.parse(l).action; } catch { return null; } }).filter(Boolean))].sort();
log(`  the audit trail: ${auditLines.length} entries; Google actions: ${auditActions.filter((a) => a.startsWith("google-account.")).join(", ")}`);
need(auditActions.includes("google-account.client") && auditActions.includes("google-account.sign-in.start") && auditActions.includes("google-account.sign-in.end"), "the audit trail records the client file, and the start and the end of a sign-in");
expect("the audit trail (audit.jsonl)", hitsIn(auditLines.join("\n")).size);
const jobsDir = `${L.state}/settings/jobs`;
const jobFiles = existsSync(jobsDir) ? readdirSync(jobsDir) : [];
expect(`the ${jobFiles.length} job records (${jobsDir.replace(L.root, "<root>")})`, jobFiles.filter((f) => hitsIn(read(join(jobsDir, f))).size > 0).length);
const history = execFileSync("git", ["-C", L.tenantsRoot, "log", "-p", "--all", "--format=%H %s"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const commits = history.split("\n").filter((l) => /^[0-9a-f]{40} /.test(l)).length;
expect(`git log -p --all of the tenant repository (${commits} commits, ${history.length} bytes)`, hitsIn(history).size);
expect("tenant.yaml", hitsIn(read(join(L.tenantDir, "tenant.yaml"))).size);
log(`        subjects: ${history.split("\n").filter((l) => /^[0-9a-f]{40} /.test(l)).map((l) => l.slice(41)).slice(0, 8).join(" | ")}`);

// ---- the files of the install ---------------------------------------------------------------------------------------------------------
log("\nevery file of the install root (the tenant and its credentials, the rendered state, the services' state, the Google accounts' stores), read once:");
const compose = read(`${L.state}/compose.env`);
const dataDir = /^ASSISTANT_DATA=(.*)$/m.exec(compose)?.[1]?.trim() ?? "";
const PRUNE = new Set(["node_modules", ".git", "overlay", "build", ".cache", "mongo", "mongodb", "meili", "meilisearch", "db"]);
const MAX_BYTES = 8 * 1024 * 1024;
const files = [];
function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!PRUNE.has(entry.name)) walk(path);
    } else if (entry.isFile() && lstatSync(path).size <= MAX_BYTES) files.push(path);
  }
}
for (const dir of new Set([L.svcHome, L.home, ...(dataDir ? [join(dataDir, "gws-accounts")] : [])])) walk(dir);
const swept = [...new Set(files)];
log(`  ${swept.length} files under ${[L.svcHome, L.home].map((d) => d.replace(L.root, "<root>")).join(", ")} and ${dataDir ? `${dataDir.replace(L.root, "<root>")}/gws-accounts` : "(no data directory named in compose.env)"}`);

/** Where a secret may be, by design: [path pattern, the categories allowed there, a note]. */
const tenant = values.tenant;
const rel = (path) => relative(L.root, path);
const DESIGN = [
  [new RegExp(`^admin/\\.config/assistant/credentials/${tenant}/${FIRST.clientFile}$`), ["client secret (main)"], "the client file of the account added by hand: a plain file a person put there, 0600, as before this change"],
  [new RegExp(`^admin/\\.local/state/assistant/${tenant}/svc/gws-accounts/credentials/${tenant}/(${FIRST.clientFile}|${SECOND.clientFile})$`), ["client secret (main)", "client secret (work)"], "the copy only the Google accounts' container is given (read-only mount), opened from the vault by the render, 0600"],
  [/gws-accounts\/gws-(main|work)\/credentials\/[^/]+@[^/]+\.json$/, ["client secret (main)", "client secret (work)", "access token", "refresh token"], "the account's own sign-in, which the Google Workspace server keeps (0600): its tokens, with the client they were issued to"],
  [/gws-accounts\/gws-(main|work)\/credentials\/oauth_states\.json$/, ["PKCE verifier", "state"], "a sign-in that was started and not finished (refused consent, a cancelled one): the server keeps its state and verifier until they expire (ten minutes)"],
];
const bad = [];
const byPlace = new Map();
for (const path of swept) {
  let text;
  try {
    text = readFileSync(path, "latin1");
  } catch {
    continue;
  }
  const hits = hitsIn(text);
  if (hits.size === 0) continue;
  const r = rel(path);
  const design = DESIGN.find(([pattern]) => pattern.test(r));
  const outside = design ? [...hits.keys()].filter((c) => !design[1].includes(c)) : [...hits.keys()];
  byPlace.set(r, { hits, design, outside, mode: mode(path) });
  if (r.endsWith("proof-canary.txt")) continue;
  if (outside.length > 0) bad.push(`${r}: ${outside.join(", ")}`);
}
const foundCanary = [...byPlace.keys()].some((p) => p.endsWith("proof-canary.txt"));
info("positive control: a file made for the purpose that holds a secret of the run is found by the same sweep", foundCanary ? 1 : 0, "the sweep is not blind");
if (!foundCanary) problems.push("the sweep did not find its own control file");
for (const [path, { hits, design, outside, mode: m }] of [...byPlace].sort()) {
  if (path.endsWith("proof-canary.txt")) continue;
  if (outside.length === 0) {
    const pinned = { "gws-main": FIRST.email, "gws-work": SECOND.email }[/gws-accounts\/(gws-(?:main|work))\//.exec(path)?.[1]];
    const address = /credentials\/([^/]+@[^/]+)\.json$/.exec(path)?.[1];
    const stray = address !== undefined && pinned !== undefined && address !== pinned;
    info(path.replace(/^admin\/\.local\/state\/assistant\/[^/]+\//, "<state>/"), hits.size, `${stray ? `NOT the pinned address (${pinned}): the sign-in of another Google account that the wrong-account attempt left in the store; by design of the server, ` : "by design, "}mode ${m}: ${design[2]}; holds ${hitsLine(hits)}`);
  }
  else expect(path, outside.length, `holds ${outside.join(", ")}: not a place the design gives it`);
}
if (bad.length === 0) log("  no file holds a secret outside the places above");
for (const account of [FIRST, SECOND]) {
  const states = join(dataDir, "gws-accounts", account.name, "credentials", "oauth_states.json");
  if (!dataDir || !existsSync(states)) {
    info(`${account.name}: oauth_states.json`, 0, "no sign-in is open or left in its store");
    continue;
  }
  const open = Object.values(JSON.parse(read(states) || "{}")).filter((s) => typeof s?.code_verifier === "string");
  info(`${account.name}: oauth_states.json holds the PKCE verifier of ${open.length} sign-in(s) that were started and not finished`, open.length, `by design of the server: mode ${mode(states)}, in its own store, removed when a sign-in is consumed (every sign-in that completed is gone from it, the sweep above found no completed one's verifier) and when its ten minutes end`);
}
const cp = byPlace.get(rel(join(L.state, "svc/gws-accounts/credentials", tenant, SECOND.clientFile)));
need(Boolean(cp) && cp.mode === "600" && cp.hits.has("client secret (work)"), "the plaintext copy of the wizard's client file, the only one, is in the Google accounts' own mount and is mode 0600");
const copies = [...byPlace.keys()].filter((p) => byPlace.get(p).hits.has("client secret (work)") && !/gws-work\/credentials\//.test(p));
need(copies.length === 1, `the wizard's client secret is, outside the account's own sign-in file, in ONE file (${copies.join(", ")})`);
for (const [p, v] of byPlace) if (/svc\/gws-accounts\/credentials/.test(p)) need(v.mode === "600", `${p} is mode 0600`);

// ---- the vault -----------------------------------------------------------------------------------------------------------------------
const sealedPath = join(L.credentialDir, SECOND.clientFile);
const sealed = read(sealedPath);
info(`the vault's file for the wizard's client (${existsSync(sealedPath) ? `${sealed.length} bytes, begins "${sealed.slice(0, 19)}", mode ${mode(sealedPath)}` : "missing"})`, hitsIn(sealed).size, "sealed: it must not hold either part of the client in the clear");
need(existsSync(sealedPath) && sealed.startsWith("assistant-vault:v2:") && hitsIn(sealed).size === 0, "the file under the credentials root is a vault envelope");

// ---- the Google processes' own environment --------------------------------------------------------------------------------------------
log("\nthe environment of each process of the Google accounts' container (read inside it with its own user, the secret given on stdin):");
const processes = JSON.parse(read(`${PROOF}/evidence/gws-env.json`) || "[]");
for (const p of processes) log(`  pid ${p.pid} ${p.cmd}: holds the client secret of main ${p.main}, of work ${p.work}`);
const guardOf = (name) => processes.filter((p) => p.cmd.includes("guard.py") && p.mount === name);
need(guardOf("gws-work").length === 1 && guardOf("gws-work")[0].work === true && guardOf("gws-work")[0].main === false, "the process of gws-work holds the work client's secret, and not the main one's: by design its environment is where the secret is for the account");
need(guardOf("gws-main").length === 1 && guardOf("gws-main")[0].main === true && guardOf("gws-main")[0].work === false, "the process of gws-main holds the main client's secret, and not the work one's");
const supervisor = processes.filter((p) => p.cmd.startsWith("/app/.venv/bin/python /opt/gws/accounts.py"));
need(supervisor.length === 1 && supervisor[0].main === false && supervisor[0].work === false, "the supervisor's own environment (the parent of both) holds neither");

if (problems.length > 0) {
  log(`\nA SECRET IS WHERE IT SHOULD NOT BE, OR A CONTROL FAILED: ${problems.join("; ")}`);
  process.exit(1);
}
log("\nevery secret of the run is in no place but the ones the design puts it in");
