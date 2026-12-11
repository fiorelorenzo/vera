// The operator's side of putting a corpus into a person's library (LOR-925), on the skills service's loopback port behind its bearer, with no
// signed identity: only `assistant library import` calls it, and it names the person by email in the body. Every write goes through the
// person's library with the person as the actor, exactly as if they had made it from the head: the lint, the name rules, the size limits, one
// commit per change with the reason, and an undo. Nothing here skips a check the head's own routes make; what it lacks is the person's
// capability check, which is the operator's bearer.
//
//   POST /v1/operator/library/skills   { person, name, description, body, files?, audience?, origin?, source?, why, dryRun? }
//                                      adds the skill when the person's library has none of that name; an existing one is kept as it is
//   POST /v1/operator/library/rules    { person, file, text, why, dryRun? }  one of profile.md, rules.md, writing.md, only when it is empty
//   POST /v1/operator/library/notes    { person, machine, text, why, dryRun? }  one machine's notes, only when they are empty
//
// An answer is `{ ok: true, action: "create"|"update"|"kept"|..., ... }`; a refusal is `{ ok: false, code: "refused", message, problems }`,
// as the library's own routes answer. `dryRun` runs every check and writes nothing.
import { RULE_FILES, isMachineId } from "@assistant/core/library-layout.mjs";
import { isValidSkillName } from "./lint.mjs";
import { SkillError, personActor } from "./store.mjs";
import { HttpError, MAX_FOLDER_BODY, asText, filesOf, readJson, sendJson } from "./http-util.mjs";

const PREFIX = "/v1/operator/library/";

/** The audience a body names (`voices`, `agents`, `machines`), or undefined. */
function audienceOf(value) {
  if (value === undefined) return undefined;
  const ok =
    value !== null &&
    typeof value === "object" &&
    (value.voices === undefined || (Array.isArray(value.voices) && value.voices.every((v) => typeof v === "string"))) &&
    (value.agents === undefined || typeof value.agents === "boolean") &&
    (value.machines === undefined || value.machines === null || (Array.isArray(value.machines) && value.machines.every((m) => typeof m === "string")));
  if (!ok) throw new HttpError(400, "audience is { voices?: string[], agents?: boolean, machines?: string[] | null }");
  return { voices: value.voices, agents: value.agents, machines: value.machines };
}

/**
 * @param {{
 *   store: ReturnType<import("./store.mjs").createStore>,
 *   resolvePerson: (email: string) => Promise<string | null>,
 *   log?: (event: object) => void,
 * }} deps  `resolvePerson` answers the person key of an email, or null when the installation has no such person.
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean>} serves a request under `/v1/operator/library/` (true) or leaves it (false)
 */
export function createOperatorRoutes({ store, resolvePerson, log = () => {} }) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith(PREFIX)) return false;
    const send = (code, body) => {
      sendJson(res, code, body);
      return true;
    };
    try {
      if (req.method !== "POST") throw new HttpError(404, "not found", "not_found");
      const route = url.pathname.slice(PREFIX.length);
      if (!["skills", "rules", "notes"].includes(route)) throw new HttpError(404, "not found", "not_found");
      const body = await readJson(req, MAX_FOLDER_BODY);
      if (typeof body.person !== "string" || !body.person.trim()) throw new HttpError(400, "person (an email) is required");
      if (body.dryRun !== undefined && typeof body.dryRun !== "boolean") throw new HttpError(400, "dryRun must be true or false");
      const why = asText(body.why, "why");
      const key = await resolvePerson(body.person);
      if (!key) throw new HttpError(404, "this installation has no such person", "no_such_person");
      const lib = store.library(key);
      const actor = personActor(key);
      // An import copies text that exists: the style rules (the em dash) are not applied to it, every safety scan is.
      const meta = { why, dryRun: body.dryRun === true, imported: true };

      if (route === "skills") {
        const name = asText(body.name, "name");
        if (!isValidSkillName(name)) throw new SkillError("the skill was refused", ["name must be lowercase words joined by hyphens (at most six words, 48 characters), starting with a letter"]);
        // A library only grows by an import: a skill the person already has (written, edited or imported before) is theirs and stays as it is.
        if (await lib.get(name)) return send(200, { ok: true, action: "kept", name, reason: "the library already has a skill of this name" });
        const result = await lib.write(
          { name, description: asText(body.description, "description"), body: asText(body.body, "body"), files: filesOf(body.files), audience: audienceOf(body.audience), origin: asText(body.origin, "origin"), source: asText(body.source, "source") },
          actor,
          meta,
        );
        log({ level: "info", msg: "operator library skill written", name, action: result.action, dryRun: meta.dryRun });
        return send(200, { ok: true, ...result });
      }
      if (route === "rules") {
        const file = asText(body.file, "file");
        if (!RULE_FILES.includes(file)) throw new SkillError("no such rules file", [`the rules files are ${RULE_FILES.join(", ")}`]);
        if (typeof body.text !== "string") throw new HttpError(400, "text is required");
        const current = (await lib.rules.get()).files[file.replace(/\.md$/, "")];
        if (current.trim() !== "") return send(200, { ok: true, action: "kept", file, reason: "the person already has this file" });
        return send(200, { ok: true, ...(await lib.rules.write(file, body.text, actor, meta)) });
      }
      const machine = asText(body.machine, "machine");
      if (!isMachineId(machine)) throw new SkillError("not a machine id", ["a machine id is lowercase letters, digits and hyphens, at most 40"]);
      if (typeof body.text !== "string") throw new HttpError(400, "text is required");
      if ((await lib.notes.get(machine)).text.trim() !== "") return send(200, { ok: true, action: "kept", machine, reason: "the person already has notes for this machine" });
      return send(200, { ok: true, ...(await lib.notes.write(machine, body.text, actor, meta)) });
    } catch (err) {
      if (err instanceof HttpError) return send(err.status, { ok: false, code: err.code, message: err.message });
      if (err instanceof SkillError) return send(400, { ok: false, code: "refused", message: err.message, problems: err.problems });
      log({ level: "error", msg: "operator library request failed", error: String(err?.message ?? err) });
      return send(500, { ok: false, code: "internal", message: "the skills service could not do that" });
    }
  };
}
