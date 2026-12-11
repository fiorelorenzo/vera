// `assistant library import --tenant <id> --person <email> --from <dir> [--machine <id> --machine-skills <a,b,c>] [--notes <file>] [--dry-run]` (LOR-925):
// puts a skills corpus (`<dir>/skills/<name>/SKILL.md`, a `shared.md`, a `devbox.md`) into one person's library. The corpus is read here, on the
// machine that holds it (`packages/skills/import-corpus.mjs`); every write is made by the skills service, through that person's library with the person as the
// actor and `why: imported from <dir>`, so the lint, the name rules, the size limits, the history and the undo are the library's, not this command's
// (`packages/skills/operator-http.mjs`). A write the library refuses is listed with its reasons and the import goes on; a skill the person's library already
// has, and an always-on file or a machine's notes the person already has, are left as they are. `--dry-run` runs every check and writes nothing.
//
// What is listed and not imported: a vendored skill (the operator adds its upstream as a source), a deprecated one, a symlink (a product skill linked in).
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { clientsDir as installClientsDir } from "@assistant/core/install.mjs";
import { isMachineId } from "@assistant/core/library-layout.mjs";
import { resolveCredentialPath } from "@assistant/core/render-env.mjs";
import { readCorpus } from "../../skills/import-corpus.mjs";
import { CliError } from "./errors.mjs";
import { resolveTenant } from "./tenant-resolve.mjs";

const RULE_FILES = ["profile.md", "rules.md", "writing.md"];

/** The one line a refusal is listed on: what the library said, then each reason. */
const reasons = (answer) => [answer.message, ...(answer.problems ?? []).map((p) => (typeof p === "string" ? p : p.message))].filter(Boolean).join("; ");

/**
 * @param {{ tenant: string, person: string, from: string, machine?: string, machineSkills?: string[], notes?: string, dryRun?: boolean,
 *   out?: (line: string) => void, clientsDir?: string, fetchFn?: typeof fetch, tokenFn?: () => string }} args  `fetchFn` and `tokenFn` exist so a test can run the command against a fake service
 * @returns {Promise<{ exitCode: number, result: object }>}
 */
export async function runLibraryImport({ tenant: tenantId, person, from, machine, machineSkills = [], notes, dryRun = false, out = console.log, clientsDir = installClientsDir(), fetchFn = fetch, tokenFn }) {
  if (!person) throw new CliError("library import: --person <email> is required", { exitCode: 2 });
  if (!from) throw new CliError("library import: --from <dir> is required", { exitCode: 2 });
  if (machine !== undefined && !isMachineId(machine)) throw new CliError(`library import: "${machine}" is not a machine id (lowercase letters, digits and hyphens, at most 40)`, { exitCode: 2 });
  if (machineSkills.length && !machine) throw new CliError("library import: --machine-skills needs --machine <id>: the machine those skills are restricted to", { exitCode: 2 });
  const { tenant } = resolveTenant(tenantId);
  if (!tenant.features.skills || !tenant.skills) throw new CliError(`library import: tenant "${tenant.id}" does not enable the skills feature`, { exitCode: 2 });
  let token;
  try {
    token = (tokenFn ?? (() => readFileSync(resolveCredentialPath(clientsDir, tenant, tenant.credentials.SKILLS_API_KEY), "utf8")))().trim();
  } catch (err) {
    throw new CliError(`library import: no SKILLS_API_KEY file to authenticate with (${err.code ?? err.message})`, { exitCode: 2 });
  }

  const dir = resolve(from);
  let corpus;
  try {
    corpus = readCorpus(dir, { machine: machine ?? null, machineSkills, notesFile: notes ? resolve(notes) : null });
  } catch (err) {
    throw new CliError(`library import: ${err.message}`, { exitCode: 2 });
  }
  const why = `imported from ${dir}`;
  const base = `http://127.0.0.1:${tenant.skills.port}/v1/operator/library`;

  /** One call to the service: its answer, or, for a refusal of the library, `{ ok: false, ... }`. Anything else (no person, no bearer, no service) stops the run. */
  async function call(route, body) {
    let res;
    let answer;
    try {
      res = await fetchFn(`${base}/${route}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ person, why, dryRun, ...body }),
        signal: AbortSignal.timeout(120_000),
      });
      answer = await res.json();
    } catch (err) {
      throw new CliError(`library import: the skills service is unreachable: ${err.message}`, { exitCode: 1 });
    }
    if (res.ok && answer.ok) return answer;
    if (answer.code === "refused" || answer.code === "too_large") return { ok: false, message: answer.message, problems: answer.problems ?? [] };
    if (answer.code === "no_such_person") throw new CliError(`library import: this installation has no person with the email ${person}`, { exitCode: 1 });
    throw new CliError(`library import: the service refused: ${answer.message ?? `status ${res.status}`}`, { exitCode: 1 });
  }

  const result = { dryRun, person, from: dir, imported: [], kept: [], refused: [], vendored: corpus.vendored, skipped: [...corpus.skipped], lenient: corpus.lenient, left: [], rules: [], notes: null };
  const say = (line) => out(line);

  for (const item of corpus.skills) {
    for (const left of item.left) result.left.push({ skill: item.name, ...left });
    if (item.unreadable) {
      result.refused.push({ name: item.name, reason: item.unreadable });
      continue;
    }
    const answer = await call("skills", {
      name: item.name,
      description: item.description,
      body: item.body,
      files: item.files,
      audience: { voices: [], agents: true, machines: item.machines },
      origin: "authored",
      ...(item.source ? { source: item.source } : {}),
    });
    if (!answer.ok) result.refused.push({ name: item.name, reason: reasons(answer) });
    else if (answer.action === "kept") result.kept.push({ name: item.name, reason: answer.reason });
    else result.imported.push({ name: item.name, action: answer.action, files: answer.files?.length ?? 0, unscanned: answer.unscanned ?? [], machines: item.machines });
  }

  for (const file of RULE_FILES) {
    const text = corpus.rules[file.replace(/\.md$/, "")];
    if (text === undefined) continue;
    const answer = await call("rules", { file, text });
    result.rules.push(!answer.ok ? { file, outcome: "refused", reason: reasons(answer) } : answer.action === "kept" ? { file, outcome: "kept", reason: answer.reason } : { file, outcome: "written" });
  }
  if (corpus.notes !== null) {
    if (!machine) result.notes = { outcome: "skipped", reason: "no --machine: notes belong to one machine" };
    else {
      const answer = await call("notes", { machine, text: corpus.notes });
      result.notes = { machine, ...(!answer.ok ? { outcome: "refused", reason: reasons(answer) } : answer.action === "kept" ? { outcome: "kept", reason: answer.reason } : { outcome: "written" }) };
    }
  }

  const would = dryRun ? "would " : "";
  for (const s of result.imported) {
    const more = [s.files ? `${s.files} file${s.files === 1 ? "" : "s"}` : null, s.unscanned.length ? `${s.unscanned.length} not scanned (kept as they are): ${s.unscanned.join(", ")}` : null, s.machines ? `machine ${s.machines.join(", ")}` : null].filter(Boolean);
    say(`${would}${dryRun ? "import" : "imported"} ${s.name}${more.length ? ` (${more.join("; ")})` : ""}`);
  }
  for (const s of result.kept) say(`kept ${s.name}: ${s.reason}`);
  for (const s of result.refused) say(`refused ${s.name}: ${s.reason}`);
  for (const s of result.vendored) say(`vendored ${s.name} (${s.origin}): not imported, add its upstream as a source`);
  for (const s of result.skipped) say(`skipped ${s.name}: ${s.reason}`);
  for (const s of result.left) say(`left out ${s.skill}/${s.path}: ${s.reason}`);
  if (corpus.lenient.length) say(`read leniently (the frontmatter is not strict YAML, a value is the rest of its line, as omp, Claude Code and Codex read it): ${corpus.lenient.join(", ")}`);
  for (const name of corpus.unknownMachineSkills) say(`warning: ${name} is named in --machine-skills and is not an imported skill of the corpus`);
  for (const r of result.rules) say(r.outcome === "written" ? `${would}${dryRun ? "write" : "wrote"} rules/${r.file}` : `${r.outcome} rules/${r.file}: ${r.reason}`);
  if (result.notes) {
    const where = result.notes.machine ? `machines/${result.notes.machine}/notes.md` : "the machine's notes";
    say(result.notes.outcome === "written" ? `${would}${dryRun ? "write" : "wrote"} ${where}` : `${result.notes.outcome} ${where}: ${result.notes.reason}`);
  }
  say(
    `${dryRun ? "dry run, nothing written: " : ""}${result.imported.length} ${dryRun ? "to import" : "imported"}, ${result.kept.length} kept, ${result.refused.length} refused, ${result.vendored.length} vendored (not imported), ${result.skipped.length} skipped`,
  );
  return { exitCode: 0, result };
}
