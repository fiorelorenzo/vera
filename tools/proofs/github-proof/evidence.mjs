// LOR-813: where the GitHub App's secrets and the people's tokens are, and where they are not, after the GitHub proof's runs. Run by `github-proof.mjs` in a container of the services image
// that mounts what the proof collected in the Docker-in-Docker host read-only at /proof (the secrets the stand-in issued, one per line in `token`: the app's client secret and a line of its
// private key, every access, refresh and installation token; `docker inspect` and `docker logs` of every container, what the watchers saw while the runs went, the install root's sweep)
// and the tenant's git repository. It counts each exact string in each place.
//
//   node tools/proofs/github-proof/evidence.mjs --root <dir> [--tenant <id>]
//
// Exit 0 only when NONE of them is anywhere: the app's secrets and the people's tokens are sealed by the vault (a sealed file holds none of the strings) and live in the Settings service's
// memory; an installation token reaches a run through the run's own channel at the moment git or gh asks, and is in no environment, argument, file or record. The one place a person's
// token goes beyond the Settings service is none.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { layoutFor } from "../../../src/install/install.mjs";

const PROOF = "/proof";
const log = (line) => process.stdout.write(`${line}\n`);
const read = (file) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const occurrences = (text, list = needles) => list.reduce((sum, needle) => sum + (needle === "" ? 0 : text.split(needle).length - 1), 0);

const { values } = parseArgs({ options: { root: { type: "string" }, tenant: { type: "string", default: "assistant" } } });
const L = layoutFor(values.root, values.tenant);
const needles = [...new Set(read(`${PROOF}/token`).split("\n").map((l) => l.trim()).filter((l) => l.length >= 16))];
if (needles.length === 0) throw new Error("no secret to look for");
const problems = [];
const expect = (place, count, why = "must be 0") => {
  log(`  ${String(count).padStart(4)}  ${place}${count === 0 ? "" : `   <- ${why}`}`);
  if (count !== 0) problems.push(`${place}: ${count}`);
};
const info = (place, count, note) => log(`  ${String(count).padStart(4)}  ${place}   (${note})`);

// ---- docker inspect of every container that exists now ------------------------------------------------------------------------------
log("docker inspect of every container of the host (the services, the guards, the head, the stand-in):");
const inspected = JSON.parse(read(`${PROOF}/evidence/inspect.json`) || "[]");
let commandHits = 0;
let envHits = [];
for (const c of inspected) {
  commandHits += occurrences(JSON.stringify([c.Path, c.Args, c.Config?.Cmd, c.Config?.Entrypoint, c.Config?.Labels, c.HostConfig?.Binds]));
  if ((c.Config?.Env ?? []).some((e) => needles.some((n) => e.includes(n)))) envHits.push(c.Name.replace(/^\//, ""));
}
expect(`Path, Args, Cmd, Entrypoint, labels and binds of ${inspected.length} containers`, commandHits);
expect(`Env of those ${inspected.length} containers (${envHits.join(", ") || "none holds it"})`, envHits.length);

// ---- the agent containers, inspected while they ran ----------------------------------------------------------------------------------
log("the agent containers of the runs (inspected and logged by a watcher while they ran; each is removed when its run ends):");
const agentsDir = `${PROOF}/agents`;
const names = existsSync(agentsDir) ? readdirSync(agentsDir).filter((f) => f.endsWith(".inspect.json")).map((f) => f.replace(/\.inspect\.json$/, "")).sort() : [];
let withToken = 0;
for (const name of names) {
  const [c] = JSON.parse(read(`${agentsDir}/${name}.inspect.json`));
  const env = c?.Config?.Env ?? [];
  const ghNames = env.map((e) => e.split("=")[0]).filter((n) => n.startsWith("GH_")).sort();
  const assistantNames = env.map((e) => e.split("=")[0]).filter((n) => /^ASSISTANT_(RUN|GITHUB)/.test(n)).sort();
  const inEnv = env.filter((e) => needles.some((n) => e.includes(n))).map((e) => e.split("=")[0]);
  const inCommand = occurrences(JSON.stringify([c.Path, c.Args, c.Config?.Cmd, c.Config?.Entrypoint, c.Config?.Labels, c.HostConfig?.Binds]));
  const inLog = occurrences(read(`${agentsDir}/${name}.log`));
  if (inEnv.length > 0) withToken += 1;
  log(`  ${name.replace(/^assistant-agent-[a-z0-9-]*--/, "")}: ASSISTANT_*/GH_* in Env: [${assistantNames.concat(ghNames).join(", ")}]; a secret or token is in Env of: [${inEnv.join(", ")}]; Path/Args/Cmd/Entrypoint/labels/binds: ${inCommand}; logs (${read(`${agentsDir}/${name}.log`).length} bytes): ${inLog}`);
  if (inCommand > 0 || inLog > 0) problems.push(`${name}: command ${inCommand}, log ${inLog}`);
}
expect(`agent containers whose Env holds a secret or a token (${names.length} inspected)`, withToken);

// ---- docker logs ---------------------------------------------------------------------------------------------------------------------
log("docker logs:");
const logsDir = `${PROOF}/evidence/logs`;
const logFiles = existsSync(logsDir) ? readdirSync(logsDir).sort() : [];
let logHits = 0;
const perLog = [];
for (const f of logFiles) {
  const n = occurrences(read(join(logsDir, f)));
  logHits += n;
  perLog.push(`${f.replace(/\.log$/, "")}=${n}`);
}
expect(`docker logs of ${logFiles.length} containers (${perLog.filter((p) => /^assistant-(dispatch|settings)=/.test(p)).join(", ")})`, logHits);
const agentLogHits = names.reduce((sum, name) => sum + occurrences(read(`${agentsDir}/${name}.log`)), 0);
expect(`docker logs of the ${names.length} agent containers`, agentLogHits);

// ---- processes -----------------------------------------------------------------------------------------------------------------------
log("ps argv inside the containers, read from /proc as fast as a shell loop goes, from before the first clone to the last run (each distinct line once):");
for (const service of ["dispatch", "settings"]) {
  const lines = read(`${PROOF}/argv-${service}.log`).split("\n").map((l) => l.trim()).filter(Boolean);
  const passes = Math.max(0, ...lines.filter((l) => /^#\d+$/.test(l)).map((l) => Number(l.slice(1))));
  const argv = lines.filter((l) => !/^#\d+$/.test(l));
  const gitLines = argv.filter((l) => /(^|[ /])git( |$)/.test(l));
  const dockerRuns = argv.filter((l) => /^docker run /.test(l));
  const hits = argv.filter((l) => needles.some((n) => l.includes(n))).length;
  info(`${service}: ${passes} passes over the process table, ${argv.length} distinct argv lines, ${gitLines.length} of git, ${dockerRuns.length} of \`docker run\``, hits, "lines holding the token");
  if (hits > 0) problems.push(`argv of ${service}: ${hits}`);
  if (service === "dispatch") {
    for (const l of gitLines.filter((x) => /\b(clone|fetch|push)\b/.test(x)).slice(0, 6)) log(`        git argv: ${l.replace(/^.* (?=(clone|fetch|push)\b)/, "git … ").replace(/\/srv\/assistant\/home\/projects\//g, "<projects>/").slice(0, 260)}`);
    for (const l of dockerRuns.slice(0, 2)) log(`        docker run argv: ${l.replace(/-v [^ ]+/g, "-v …").slice(0, 420)}`);
    const names = [...new Set(dockerRuns.flatMap((l) => [...l.matchAll(/(?:^| )-e (GH_[A-Z_]+)/g)].map((m) => m[1])))];
    log(`        the environment variables \`docker run\` was given by name, GH_* among them: ${names.join(", ") || "none"}`);
  }
}

// ---- the supervisors' configuration ---------------------------------------------------------------------------------------------------
log("the supervisor configuration file of each run (written 0600 for a moment, copied the instant it appeared):");
const supervisorDir = `${PROOF}/supervisor`;
const configs = existsSync(supervisorDir) ? readdirSync(supervisorDir).filter((f) => f.endsWith(".json")).sort() : [];
let configHits = 0;
for (const f of configs) {
  const text = read(join(supervisorDir, f));
  configHits += occurrences(text);
  let passEnv = "?";
  try {
    passEnv = (JSON.parse(text).container?.passEnv ?? []).filter((n) => /^(GH_|ANTHROPIC)/.test(n)).join(", ") || "no GH_* name";
  } catch {
    // reported as "?"
  }
  log(`        ${f.replace(/^dispatch-|\.supervisor$/g, "").replace(/\.json$/, "")}: ${text.length} bytes; container.passEnv, the names that start GH_ or ANTHROPIC: [${passEnv}]`);
}
expect(`supervisor configuration files (${configs.length} copied)`, configHits);
if (configs.length === 0) problems.push("no supervisor configuration was copied");

// ---- files ---------------------------------------------------------------------------------------------------------------------------
const count = (dir, pattern) => (existsSync(dir) ? readdirSync(dir).filter((f) => pattern.test(f)).length : 0);
const auditLines = read(`${L.state}/settings/audit.jsonl`).split("\n").filter(Boolean);
const auditActions = [...new Set(auditLines.map((l) => { try { return JSON.parse(l).action; } catch { return null; } }).filter(Boolean))].sort();
log(`in scope of the sweep and of the counts below: ${count(join(L.svcHome, ".local/state/agent-pickup/runs"), /\.json$/)} run records and ${count(join(L.svcHome, ".local/state/agent-pickup/runs"), /\.events\.jsonl$/)} run event logs, the audit trail (${auditLines.length} entries, actions: ${auditActions.join(", ")}), the credentials directory (${count(L.credentialDir, /./)} files), the services' credential copies, the tenant's files`);
log("files of the install root (the services' state, the tenant and its credentials, the run records, the supervisors' files), swept about once a second while the runs went, and once more at the end:");
const control = read(`${PROOF}/canary.log`).split("\n").map((l) => l.trim()).filter(Boolean);
const found = control.some((p) => p.endsWith("/proof-canary.txt"));
info("positive control: a file holding the token, made for the purpose, is found by the same sweep", found ? 1 : 0, "the sweep is not blind");
if (!found) problems.push("the sweep did not find its own control file");
const swept = [...new Set(read(`${PROOF}/sweep.log`).split("\n").map((l) => l.trim()).filter(Boolean))].sort();
for (const path of swept) expect(path.replace(values.root, "<root>"), 1);
info("files of the install root holding one (run records, event logs, supervisor configs, the audit trail, the Settings service's github directory, the vault's files, the tenant's files, the services' state)", swept.length, "must be 0");
const settingsGithub = join(L.state, "settings", "github");
log(`        the app's and the people's records, sealed by the vault ("assistant-vault:v2:..."): ${existsSync(settingsGithub) ? readdirSync(settingsGithub, { recursive: true }).filter((f) => f.endsWith(".json")).join(", ") : "none"}`);

// ---- the tenant's history ------------------------------------------------------------------------------------------------------------
log("the tenant's git history and its working file:");
const history = execFileSync("git", ["-C", L.tenantsRoot, "log", "-p", "--all", "--format=%H %s"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const commits = history.split("\n").filter((l) => /^[0-9a-f]{40} /.test(l)).length;
expect(`git log -p --all of the tenant repository (${commits} commits, ${history.length} bytes)`, occurrences(history));
expect("tenant.yaml", occurrences(read(join(L.tenantDir, "tenant.yaml"))));
const subjects = history.split("\n").filter((l) => /^[0-9a-f]{40} /.test(l)).map((l) => l.slice(41));
log(`        subjects: ${subjects.slice(0, 8).join(" | ")}`);

if (problems.length > 0) {
  log(`A SECRET OR A TOKEN IS WHERE IT SHOULD NOT BE: ${problems.join("; ")}`);
  process.exit(1);
}
log(`none of the ${needles.length} secrets and tokens the stand-in issued is in any of these places`);
