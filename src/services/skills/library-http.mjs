// A person's library over HTTP: the skills, the always-on rules, each machine's notes and the proposals of the
// person the head signs for. It rides on the skills service's loopback port beside the team's routes, behind the same bearer,
// and the person is the one of the signed identity (`x-vera-identity`, audience `skills`), never a key or a name in the
// path or the body: a person reaches their own library and nobody else's. Reading needs only the identity; writing needs the
// `skills.create` capability of the person's role. Somebody outside the installation (an account only in a team) reaches their
// three rules files and nothing else here, and is asked for no capability: they hold none of the installation's.
//
//   GET    /v1/library/bundle                  one machine's whole view, for the machine the head's relay names, with an ETag
//   POST   /v1/library/mcp                     the `skills` MCP server a machine's coding agent talks to (library-mcp.mjs)
//   GET    /v1/library/skills                  the person's skills with who gets each, and the library's limits
//   GET    /v1/library/skills/:name            one skill with its body, references and every file of its folder (text, or base64 for anything else)
//   PUT    /v1/library/skills/:name            { description, body, references?, files?, audience?, origin?, why?, distinctFrom? } create or replace; `files` is the whole folder besides SKILL.md,
//                                              each { path, content | contentBase64 } (at most 40 files and 2,000,000 bytes with SKILL.md; lint.mjs)
//   POST   /v1/library/skills/:name/edit       { file?, oldText, newText, why? } one exact replacement
//   DELETE /v1/library/skills/:name            remove
//   GET    /v1/library/history[?name&machine&file&limit]  the commits that touched the library, newest first; `file` is one rules file or one machine's notes
//   POST   /v1/library/undo                    { commit, why? } undo one of them
//   GET    /v1/library/usage[?days]            in how many of the person's conversations each skill was reached for, over the last `days` (30 by default, at most 90): { days, since, skills: [{ name, conversations, uses, lastUsed }] }, a skill never reached for absent
//   GET    /v1/library/view[?machine]          what the person's coding agents get: the skills given to them with every file, and the three rules files (a dispatched run is given this)
//   GET    /v1/library/rules                   the three rules files, with the always-on size and its limit
//   PUT    /v1/library/rules/:file             { text, why? } profile.md, rules.md or writing.md
//   GET    /v1/library/machines/:id/notes      one machine's notes
//   PUT    /v1/library/machines/:id/notes      { text, why? }
//   GET    /v1/library/proposals[?state]       proposals to change the always-on text
//   POST   /v1/library/proposals               { target, before, after, why }
//   POST   /v1/library/proposals/:id           { decision: "approve" | "refuse", why? }
//
//   POST   /v1/library/skills/:name/audience   { voices?, agents?, machines?, why? } who gets a skill, and nothing of its text
//   GET    /v1/library/sources                 the external sources, each with its status and the skills it put here
//   POST   /v1/library/sources                 { id, url, path?, ref?, trust?, why? } add one and fetch it; `trust: true` takes this fetch's text-scan findings (credentials, addresses, instructions) and lists them in the status
//   POST   /v1/library/sources/:id/refresh     { ref?, trust?, why? } fetch it again; `ref` (a branch, a tag or a commit) pins it, null follows the default branch; `trust` as above, for this fetch alone
//   DELETE /v1/library/sources/:id             remove it and every skill it put here
//
// Errors are `{ ok: false, code, message, problems? }`, as the team's routes answer.
import { RULE_FILES, isMachineId } from "../../tenant/library-layout.mjs";
import { userKeyOf } from "../../tenant/memory-bank.mjs";
import { isValidSkillName } from "./lint.mjs";
import { OUTSIDE_MACHINE, SkillError, agentActor, personActor, runActor } from "./store.mjs";
import { HttpError, MAX_FOLDER_BODY, SHA, asText, filesOf, readJson, referencesOf, sendJson } from "./http-util.mjs";
import { buildBundle } from "./library-bundle.mjs";
import { createLibraryMcp } from "./library-mcp.mjs";
import { PRODUCT_REPO_ROOT } from "../../tenant/skill-trees.mjs";

const WRITE = "skills.create";

/** The audience a body names, or undefined when it names none. */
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

const AGENT_NAME = /^[a-z0-9-]{1,32}$/;

/** The header a dispatched run's calls carry (set by the dispatch server from the run's own record, as the artifacts service has it) and the ids a run has. */
const RUN_HEADER = "x-vera-run";
const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** How many times a day somebody outside the installation writes their rules files. */
export const OUTSIDE_WRITES_A_DAY = 100;
const DAY_MS = 86_400_000;

/**
 * Who writes: a dispatched run (`x-vera-run`: the same person's library, the actor `run`, one daily budget for all that person's runs), the person, or, when the head names a machine (`x-vera-machine`, which only the head's machine relay sets, after it
 * checked the machine's key, and which the head never forwards from a caller), the coding agent of that machine
 * (`x-vera-agent`, `unknown` when it is absent or not a name).
 */
function actorOf(headers, key) {
  const machine = headers["x-vera-machine"];
  const run = headers[RUN_HEADER];
  if (run !== undefined) {
    if (typeof run !== "string" || !RUN_ID.test(run)) throw new HttpError(400, "the run id is malformed");
    if (machine !== undefined) throw new HttpError(400, "a caller is a run or a machine, not both");
    return runActor(key, run);
  }
  if (machine === undefined) return personActor(key);
  if (typeof machine !== "string" || !(machine === OUTSIDE_MACHINE || isMachineId(machine))) throw new HttpError(400, "x-vera-machine is not a machine id");
  const agent = headers["x-vera-agent"];
  return agentActor(key, { machine, agent: typeof agent === "string" && AGENT_NAME.test(agent) ? agent : "unknown" });
}

/**
 * @param {{
 *   store: ReturnType<import("./store.mjs").createStore>,
 *   authorize: (headers: Record<string, unknown>, capability?: string) => { ok: true, caller: { userId: string, email: string } } | { ok: false, status: number, reason: string },
 *   authorizeAnyone?: (headers: Record<string, unknown>) => ReturnType<typeof authorize>, the door of the rules files, open to somebody outside too
 *   usage?: (args: { key: string, days: number }) => Promise<{ since: string, byName: Map<string, { uses: number, conversations: number, lastUsed: string | null }> }>,
 *   log?: (event: object) => void,
 *   repoRoot?: string,
 * }} deps
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean>} serves a request under `/v1/library/` (true) or leaves it (false)
 */
export function createLibraryRoutes({ store, authorize, authorizeAnyone = authorize, usage = null, log = () => {}, repoRoot = PRODUCT_REPO_ROOT, now = Date.now }) {
  /*
   * When somebody outside the installation last wrote a rules file: each write is a commit they keep in the installation's history.
   * Kept in memory, so a restart forgets it.
   */
  const outsideWrites = new Map();
  const spendOutsideWrite = (key) => {
    const since = now() - DAY_MS;
    const recent = (outsideWrites.get(key) ?? []).filter((at) => at > since);
    if (recent.length >= OUTSIDE_WRITES_A_DAY) throw new HttpError(429, `you have changed your files ${OUTSIDE_WRITES_A_DAY} times in the last day: try again tomorrow`, "rate_limited");
    outsideWrites.set(key, [...recent, now()]);
  };
  /** As `authorize` for a member; somebody outside the installation passes on who they are, whatever `capability` asks of a member. */
  const ownFiles = (headers, capability) => {
    const anyone = authorizeAnyone(headers);
    return anyone.ok && !anyone.caller.outside ? authorize(headers, capability) : anyone;
  };
  /** The person's library and actor for a request's headers, after checking the identity (and, for a write, the capability). */
  function resolvePerson(headers, capability, check = authorize) {
    const checked = check(headers, capability);
    if (!checked.ok) throw new HttpError(checked.status, checked.reason, checked.status === 401 ? "unauthorized" : "forbidden");
    let key;
    try {
      key = userKeyOf(checked.caller.userId);
    } catch {
      throw new HttpError(401, "the identity names no user", "unauthorized");
    }
    const actor = actorOf(headers, key);
    return { lib: store.library(key), actor: checked.caller.outside ? Object.freeze({ ...actor, outside: true }) : actor, who: checked.caller.email ?? key, key };
  }
  const mcp = createLibraryMcp({ resolve: resolvePerson, log });
  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/v1/library/")) return false;
    let status = 500;
    let who = null;
    const send = (code, body) => {
      status = code;
      sendJson(res, code, body);
      return true;
    };
    const person = (capability, check) => {
      const found = resolvePerson(req.headers, capability, check);
      who = found.who;
      return found;
    };
    const seg = url.pathname.split("/").slice(3); // after /v1/library
    try {
      if (seg[0] === "mcp" && seg.length === 1) {
        await mcp(req, res);
        status = res.statusCode;
        return true;
      }
      if (seg[0] === "bundle" && seg.length === 1 && req.method === "GET") {
        const machine = req.headers["x-vera-machine"];
        if (typeof machine !== "string" || !isMachineId(machine)) throw new HttpError(400, "a machine bundle is read by a machine: x-vera-machine is required");
        const received = req.headers["x-vera-receives"];
        if (typeof received !== "string") throw new HttpError(400, "x-vera-receives is required");
        const have = new Set(received.split(",").map((part) => part.trim()));
        const { lib } = person();
        const { etag, body } = await buildBundle({ lib, team: await store.teamAgentSkills(), machine, receives: { memory: have.has("memory"), skills: have.has("skills"), rules: have.has("rules") }, repoRoot });
        if (req.headers["if-none-match"] === etag) {
          status = 304;
          res.writeHead(304, { etag, "cache-control": "no-store" });
          res.end();
          return true;
        }
        status = 200;
        const text = JSON.stringify(body);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", etag, "content-length": Buffer.byteLength(text) });
        res.end(text);
        return true;
      }
      if (seg[0] === "skills" && seg.length === 1 && req.method === "GET") {
        const { lib } = person();
        const { limits } = lib;
        return send(200, {
          skills: await lib.list(),
          canWrite: authorize(req.headers, WRITE).ok,
          limits: { bodyChars: limits.bodyChars, bodyLines: limits.bodyLines, descriptionMin: limits.descriptionMin, descriptionMax: limits.descriptionMax, referenceChars: limits.referenceChars, references: limits.references, files: limits.files, bytes: limits.bytes, max: limits.perPerson },
        });
      }
      if (seg[0] === "view" && seg.length === 1 && req.method === "GET") {
        const machine = url.searchParams.get("machine");
        if (machine !== null && !isMachineId(machine)) throw new HttpError(400, "machine is not a machine id");
        return send(200, await person().lib.view({ machine }));
      }
      if (seg[0] === "skills" && (seg.length === 2 || (seg.length === 3 && seg[2] === "edit"))) {
        const name = seg[1];
        if (!isValidSkillName(name)) throw new HttpError(404, "no such skill", "not_found");
        if (seg.length === 3) {
          if (req.method !== "POST") throw new HttpError(404, "not found", "not_found");
          const { lib, actor } = person(WRITE);
          const body = await readJson(req);
          const result = await lib.edit({ name, file: asText(body.file, "file"), oldText: asText(body.oldText, "oldText"), newText: asText(body.newText, "newText") }, actor, { why: asText(body.why, "why") });
          return send(200, { ok: true, ...result });
        }
        if (req.method === "GET") {
          const { lib } = person();
          const skill = await lib.get(name);
          if (!skill) throw new HttpError(404, "no such skill", "not_found");
          const { referenceFiles, ...rest } = skill;
          return send(200, { ...rest, references: referenceFiles });
        }
        if (req.method === "PUT") {
          const { lib, actor } = person(WRITE);
          const body = await readJson(req, MAX_FOLDER_BODY);
          const result = await lib.write(
            { name, description: asText(body.description, "description"), body: asText(body.body, "body"), references: referencesOf(body.references), files: filesOf(body.files), audience: audienceOf(body.audience), origin: asText(body.origin, "origin") },
            actor,
            { why: asText(body.why, "why"), distinctFrom: body.distinctFrom },
          );
          log({ level: "info", msg: "library skill written", name, action: result.action, by: who });
          return send(200, { ok: true, ...result });
        }
        if (req.method === "DELETE") {
          const { lib, actor } = person(WRITE);
          const result = await lib.remove(name, actor, {});
          log({ level: "info", msg: "library skill removed", name, by: who });
          return send(200, { ok: true, ...result });
        }
      }
      if (seg[0] === "skills" && seg.length === 3 && seg[2] === "audience" && req.method === "POST") {
        if (!isValidSkillName(seg[1])) throw new HttpError(404, "no such skill", "not_found");
        const { lib, actor } = person(WRITE);
        const body = await readJson(req);
        return send(200, { ok: true, ...(await lib.setAudience(seg[1], audienceOf(body), actor, { why: asText(body.why, "why") })) });
      }
      if (seg[0] === "sources") {
        const id = seg[1];
        /** `trust` is the person's yes to this one fetch: only `true` or absent. */
        const trustOf = (body) => {
          if (body.trust !== undefined && typeof body.trust !== "boolean") throw new HttpError(400, "trust must be true or false");
          return body.trust === true;
        };
        if (seg.length === 1 && req.method === "GET") {
          const { lib } = person();
          return send(200, { sources: store.sources(lib.key).list(), canWrite: authorize(req.headers, WRITE).ok, limits: { max: lib.limits.sourcesPerPerson } });
        }
        if (seg.length === 1 && req.method === "POST") {
          const { lib, actor } = person(WRITE);
          const body = await readJson(req);
          const optional = (value, label) => (value === null ? undefined : asText(value, label));
          const result = await store.sources(lib.key).add({ id: asText(body.id, "id"), url: asText(body.url, "url"), path: optional(body.path, "path"), ref: optional(body.ref, "ref") }, actor, { why: asText(body.why, "why"), trust: trustOf(body) });
          log({ level: "info", msg: "library source added", source: id ?? body.id, by: who });
          return send(200, { ok: true, ...result });
        }
        if (seg.length === 3 && seg[2] === "refresh" && req.method === "POST") {
          const { lib, actor } = person(WRITE);
          // No body is a plain refresh; a body says what to follow first. `ref: null` goes back to the default branch.
          const body = req.headers["content-type"] === undefined ? {} : await readJson(req);
          if (body.ref !== undefined && body.ref !== null && typeof body.ref !== "string") throw new HttpError(400, "ref must be text or null");
          return send(200, { ok: true, ...(await store.sources(lib.key).refresh(id, { ref: body.ref }, actor, { why: asText(body.why, "why"), trust: trustOf(body) })) });
        }
        if (seg.length === 2 && req.method === "DELETE") {
          const { lib, actor } = person(WRITE);
          const result = await store.sources(lib.key).remove(id, actor, {});
          log({ level: "info", msg: "library source removed", source: id, by: who });
          return send(200, { ok: true, ...result });
        }
      }
      if (seg[0] === "history" && seg.length === 1 && req.method === "GET") {
        const { lib } = person();
        const name = url.searchParams.get("name") ?? undefined;
        if (name !== undefined && !isValidSkillName(name)) throw new HttpError(404, "no such skill", "not_found");
        const limit = Number(url.searchParams.get("limit") ?? 20);
        const machine = url.searchParams.get("machine") ?? undefined;
        if (machine !== undefined && !isMachineId(machine)) throw new HttpError(400, "machine is not a machine id", "bad_request");
        // `file`: one rules file or one machine's notes (`rules/<file>.md`, `machines/<id>/notes.md`); the library says no such target to anything else.
        const file = url.searchParams.get("file") ?? undefined;
        return send(200, { entries: await lib.history({ name, machine, file, limit: Number.isFinite(limit) ? limit : 20 }) });
      }
      if (seg[0] === "usage" && seg.length === 1 && req.method === "GET") {
        const { key } = person();
        if (!usage) throw new HttpError(404, "usage is not read here", "not_found");
        const raw = url.searchParams.get("days");
        const days = raw === null ? 30 : Number(raw);
        if (!Number.isInteger(days) || days < 1 || days > 90) throw new HttpError(400, "days is a whole number from 1 to 90", "bad_request");
        let read;
        try {
          read = await usage({ key, days });
        } catch (err) {
          log({ level: "warn", msg: "library usage could not be read", error: String(err?.message ?? err) });
          throw new HttpError(503, "usage could not be read", "usage_unavailable");
        }
        const skills = [...read.byName].map(([name, one]) => ({ name, conversations: one.conversations, uses: one.uses, lastUsed: one.lastUsed })).sort((a, b) => b.conversations - a.conversations || a.name.localeCompare(b.name));
        return send(200, { days, since: read.since, skills });
      }
      if (seg[0] === "undo" && seg.length === 1 && req.method === "POST") {
        const { lib, actor } = person(WRITE);
        const body = await readJson(req);
        if (typeof body.commit !== "string" || !SHA.test(body.commit)) throw new HttpError(400, "commit must be a commit id");
        return send(200, { ok: true, ...(await lib.revert(body.commit, actor, { why: asText(body.why, "why") })) });
      }
      if (seg[0] === "rules" && seg.length === 1 && req.method === "GET") {
        return send(200, await person(undefined, ownFiles).lib.rules.get());
      }
      if (seg[0] === "rules" && seg.length === 2 && req.method === "PUT") {
        if (!RULE_FILES.includes(seg[1])) throw new HttpError(404, "no such rules file", "not_found");
        const { lib, actor, key } = person(WRITE, ownFiles);
        if (actor.outside) spendOutsideWrite(key);
        const body = await readJson(req);
        if (typeof body.text !== "string") throw new HttpError(400, "text is required");
        return send(200, { ok: true, ...(await lib.rules.write(seg[1], body.text, actor, { why: asText(body.why, "why") })) });
      }
      if (seg[0] === "machines" && seg.length === 3 && seg[2] === "notes") {
        if (!isMachineId(seg[1])) throw new HttpError(404, "no such machine", "not_found");
        if (req.method === "GET") return send(200, await person().lib.notes.get(seg[1]));
        if (req.method === "PUT") {
          const { lib, actor } = person(WRITE);
          const body = await readJson(req);
          if (typeof body.text !== "string") throw new HttpError(400, "text is required");
          return send(200, { ok: true, ...(await lib.notes.write(seg[1], body.text, actor, { why: asText(body.why, "why") })) });
        }
      }
      if (seg[0] === "proposals" && seg.length === 1) {
        if (req.method === "GET") return send(200, { proposals: await person().lib.proposals.list({ state: url.searchParams.get("state") ?? undefined }) });
        if (req.method === "POST") {
          const { lib, actor } = person(WRITE);
          const body = await readJson(req);
          const result = await lib.proposals.create({ target: asText(body.target, "target"), before: asText(body.before, "before") ?? "", after: asText(body.after, "after"), why: asText(body.why, "why") }, actor);
          return send(200, { ok: true, ...result });
        }
      }
      if (seg[0] === "proposals" && seg.length === 2 && req.method === "POST") {
        const { lib, actor } = person(WRITE);
        const body = await readJson(req);
        const result = await lib.proposals.decide(seg[1], asText(body.decision, "decision"), actor, { why: asText(body.why, "why") });
        log({ level: "info", msg: "proposal decided", id: seg[1], state: result.state, by: who });
        return send(200, { ok: true, ...result });
      }
      throw new HttpError(404, "not found", "not_found");
    } catch (err) {
      if (err instanceof HttpError) return send(err.status, { ok: false, code: err.code, message: err.message });
      if (err instanceof SkillError) {
        const gone = /^no skill named|^no such (change|proposal|source)/.test(err.message);
        if (err.kind === "fetch") return send(502, { ok: false, code: "fetch_failed", message: err.message, problems: [] });
        if (err.kind === "conflict") return send(409, { ok: false, code: "conflict", message: err.message, problems: err.problems.map((message) => ({ message })) });
        if (err.kind === "too_large") return send(413, { ok: false, code: "too_large", message: err.message, problems: err.problems.map((message) => ({ message })) });
        return send(gone ? 404 : 400, { ok: false, code: gone ? "not_found" : "refused", message: err.message, problems: err.problems.map((message) => ({ message })) });
      }
      log({ level: "error", msg: "library request failed", error: String(err?.message ?? err) });
      return send(500, { ok: false, code: "internal", message: "the skills service could not do that" });
    } finally {
      log({ level: "debug", msg: "library request", method: req.method, path: url.pathname, status, by: who });
    }
  };
}
