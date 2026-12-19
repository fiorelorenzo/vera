// What the memory gate's cleanup asks of the skills service when it compares a person's memories with their rules and skills (`../memory-gate/library-conflicts.mjs`,
// docs/skills.md, "Memories that contradict a rule or a skill"). A service-to-service API: it rides on the skills service's loopback port behind the service's own bearer
// (`SKILLS_API_KEY`) and carries no signed identity, because the cleanup runs on a schedule, with nobody signed in. The person is named in the path, and what the caller may do
// is narrower than what the person may do from the head:
//
//   GET  /v1/maintenance/people/:key/texts                  the person's always-on text (each rules file and each machine's notes, with the `target` a proposal names) and their library
//                                                            skills in full, each with the date of its last change
//   GET  /v1/maintenance/team/skills                        the team's skills in full, each with the date of its last change
//   POST /v1/maintenance/people/:key/proposals              { target, before, after, why, evidence?, ref? } open a proposal to change the always-on text, as the cleanup (never a write); `ref`
//                                                            makes it idempotent: the proposal with that `ref` is answered when it exists, in any state
//   GET  /v1/maintenance/people/:key/proposals/:id          one proposal with its state
//   POST /v1/maintenance/people/:key/proposals/:id          { decision: "approve" | "refuse", why? } the person's answer to it, which the memory gate carries out for them
//   POST /v1/maintenance/people/:key/skills/:name/edit      { oldText, newText, why, dryRun? } one exact replacement in a library skill, as the person: the library's lint, one commit, an undo; `dryRun` checks it and writes nothing
//   POST /v1/maintenance/team/skills/:name/edit             { oldText, newText, why, by, dryRun? } the same in a team skill body, as the administrator `by`: the team's lint, one commit, an undo
//
// Errors are `{ ok: false, code, message, problems? }`, as the other two APIs answer. The commit of an edit comes back, and it is undone the way every other is: the library's
// `/v1/library/undo` for the person, the team's `/v1/team/undo` for an administrator.
import { isPersonKey } from "../../tenant/library-layout.mjs";
import { isValidSkillName } from "./lint.mjs";
import { SkillError, cleanupActor, personActor, teamActor } from "./store.mjs";
import { HttpError, asText, readJson, sendJson } from "./http-util.mjs";

const PROPOSAL_ID = /^[0-9a-f]{12}$/;

/** The text of an exact excerpt replaced once, or a refusal saying why not. */
function replaceOnce(text, oldText, newText) {
  if (typeof oldText !== "string" || oldText === "") throw new HttpError(400, "oldText must be a non-empty exact excerpt");
  if (typeof newText !== "string") throw new HttpError(400, "newText must be text");
  const count = text.split(oldText).length - 1;
  if (count !== 1) throw new SkillError(count === 0 ? "old_text was not found" : "old_text matches more than once", ["old_text must match exactly one place in the skill"]);
  return text.replace(oldText, () => newText);
}

/**
 * @param {{ store: ReturnType<import("./store.mjs").createStore>, log?: (event: object) => void }} deps
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean>} serves a request under `/v1/maintenance/` (true) or leaves it (false)
 */
export function createMaintenanceRoutes({ store, log = () => {} }) {
  const libraryOf = (key) => {
    if (!isPersonKey(key)) throw new HttpError(400, "not a person key");
    return store.library(key);
  };
  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/v1/maintenance/")) return false;
    let status = 500;
    const send = (code, body) => {
      status = code;
      sendJson(res, code, body);
      return true;
    };
    const seg = url.pathname.split("/").slice(3); // after /v1/maintenance
    try {
      if (seg[0] === "people" && seg.length >= 3) {
        const lib = libraryOf(seg[1]);
        const key = seg[1];
        if (seg[2] === "texts" && seg.length === 3 && req.method === "GET") {
          const rules = [];
          for (const entry of lib.alwaysOn()) {
            const last = (await lib.history({ file: entry.target, limit: 1 }))[0];
            rules.push({ ...entry, updatedAt: last?.at ?? null });
          }
          const skills = [];
          for (const row of await lib.list()) {
            if (row.error) continue;
            const skill = await lib.get(row.name);
            if (skill && !skill.error) skills.push({ scope: "library", name: row.name, description: skill.description, body: skill.body, updatedAt: row.updatedAt });
          }
          return send(200, { key, rules, skills });
        }
        if (seg[2] === "proposals") {
          if (seg.length === 3 && req.method === "POST") {
            const body = await readJson(req);
            const result = await lib.proposals.create(
              { target: asText(body.target, "target"), before: asText(body.before, "before") ?? "", after: asText(body.after, "after"), why: asText(body.why, "why"), ...(body.evidence && typeof body.evidence === "object" ? { evidence: body.evidence } : {}), ...(typeof body.ref === "string" ? { ref: body.ref } : {}) },
              cleanupActor(key),
            );
            log({ level: "info", msg: "memory cleanup opened a proposal", proposal: result.id, person: key });
            return send(200, { ok: true, ...result });
          }
          if (seg.length === 4 && PROPOSAL_ID.test(seg[3])) {
            if (req.method === "GET") {
              const found = (await lib.proposals.list()).find((p) => p.id === seg[3]);
              if (!found) throw new HttpError(404, "no such proposal", "not_found");
              return send(200, { ok: true, proposal: found });
            }
            if (req.method === "POST") {
              const body = await readJson(req);
              const result = await lib.proposals.decide(seg[3], asText(body.decision, "decision"), personActor(key), { why: asText(body.why, "why") });
              log({ level: "info", msg: "proposal decided for the person by the memory gate", proposal: seg[3], state: result.state, person: key });
              return send(200, { ok: true, ...result });
            }
          }
        }
        if (seg[2] === "skills" && seg.length === 5 && seg[4] === "edit" && req.method === "POST") {
          if (!isValidSkillName(seg[3])) throw new HttpError(404, "no such skill", "not_found");
          const body = await readJson(req);
          const result = await lib.edit({ name: seg[3], oldText: asText(body.oldText, "oldText"), newText: asText(body.newText, "newText") }, personActor(key), { why: asText(body.why, "why"), dryRun: body.dryRun === true });
          log({ level: "info", msg: "library skill edited on the person's answer", name: seg[3], person: key });
          return send(200, { ok: true, ...result });
        }
      }
      if (seg[0] === "team" && seg[1] === "skills") {
        if (seg.length === 2 && req.method === "GET") {
          const skills = [];
          for (const row of await store.teamList()) {
            const skill = await store.teamGet(row.name);
            if (skill) skills.push({ scope: "team", name: row.name, description: skill.description, body: skill.body, updatedAt: row.updatedAt });
          }
          return send(200, { skills });
        }
        if (seg.length === 4 && seg[3] === "edit" && req.method === "POST") {
          if (!isValidSkillName(seg[2])) throw new HttpError(404, "no such skill", "not_found");
          const body = await readJson(req);
          const by = asText(body.by, "by");
          if (!by) throw new HttpError(400, "by names who answered");
          const skill = await store.teamGet(seg[2]);
          if (!skill) throw new HttpError(404, "no such skill", "not_found");
          const next = replaceOnce(skill.body, asText(body.oldText, "oldText"), asText(body.newText, "newText"));
          const result = await store.teamWrite({ name: seg[2], description: skill.description, body: next }, teamActor(by), { why: asText(body.why, "why"), dryRun: body.dryRun === true });
          log({ level: "info", msg: "team skill edited on an administrator's answer", name: seg[2] });
          return send(200, { ok: true, ...result });
        }
      }
      throw new HttpError(404, "not found", "not_found");
    } catch (err) {
      if (err instanceof HttpError) return send(err.status, { ok: false, code: err.code, message: err.message });
      if (err instanceof SkillError) {
        const gone = /^no skill named|^no such (change|proposal)/.test(err.message);
        return send(gone ? 404 : err.kind === "conflict" ? 409 : 400, { ok: false, code: gone ? "not_found" : "refused", message: err.message, problems: err.problems.map((message) => ({ message })) });
      }
      log({ level: "error", msg: "maintenance request failed", error: String(err?.message ?? err) });
      return send(500, { ok: false, code: "internal", message: "the skills service could not do that" });
    } finally {
      log({ level: "debug", msg: "maintenance request", method: req.method, path: url.pathname, status });
    }
  };
}
