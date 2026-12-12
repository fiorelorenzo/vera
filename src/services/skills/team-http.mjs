// The team skills' HTTP API (LOR-707): the one way an administrator writes, edits, removes and undoes the skills every voice
// gets. The Settings area's Skills area reaches it through the head's `/api/tenant/team-skills` proxy; nothing else writes under
// `<working copy>/team`.
//
// It rides on the skills service's own loopback port, behind the same bearer (`SKILLS_API_KEY`) as `/status` and the MCP
// endpoint, and on every call the signed identity of the person (`x-assistant-identity`, audience `skills`): the bearer says the
// caller is the head, the identity says on whose behalf, and the tenant file says what that person may do (`settings.read` to
// look, `settings.write` to change). Neither the person nor the capability ever comes from the body.
//
//   GET    /v1/team/skills            the team's skills, whether the caller may change them, and the lint's limits
//   GET    /v1/team/skills/:name      one skill with its body and references
//   PUT    /v1/team/skills/:name      { description, body, why?, references?, agents? } create or replace (the lint gate decides); `agents` says the person's coding agents get it too
//   DELETE /v1/team/skills/:name      remove
//   GET    /v1/team/catalog           every skill (product, team, learned) with who reads it, and the personal ones as counts (LOR-727)
//   GET    /v1/team/history[?name&limit]   the commits that touched the team's skills, newest first
//   POST   /v1/team/undo              { commit, why? } undo one such commit with a new commit
//
// Errors are `{ ok: false, code, message, problems? }`, the shape the Settings service answers, so the head reads both alike.
import { SkillError, teamActor } from "./store.mjs";
import { isValidSkillName } from "./lint.mjs";
import { HttpError, SHA, asText, readJson, referencesOf, sendJson } from "./http-util.mjs";

/** `agents` of a PUT body: whether the person's coding agents get the skill too (LOR-923); absent keeps what the skill has. */
function agentsOf(value) {
  if (value !== undefined && typeof value !== "boolean") throw new HttpError(400, "agents must be true or false");
  return value;
}

/**
 * @param {{
 *   store: ReturnType<import("./store.mjs").createStore>,
 *   authorize: (headers: Record<string, unknown>, capability: "settings.read" | "settings.write") => { ok: true, caller: { email: string } } | { ok: false, status: number, reason: string },
 *   catalog?: () => Promise<object>,
 *   log?: (event: object) => void,
 * }} deps
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean>} serves a request under `/v1/team/` (true) or leaves it (false)
 */
export function createTeamRoutes({ store, authorize, catalog = null, log = () => {} }) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (!url.pathname.startsWith("/v1/team/")) return false;
    let status = 500;
    let who = null;
    const send = (code, body) => {
      status = code;
      sendJson(res, code, body);
      return true;
    };
    const need = (capability) => {
      const checked = authorize(req.headers, capability);
      if (!checked.ok) throw new HttpError(checked.status, checked.reason, checked.status === 401 ? "unauthorized" : "forbidden");
      who = checked.caller.email;
      return checked.caller;
    };
    const seg = url.pathname.split("/").slice(3); // after /v1/team
    try {
      if (req.method === "GET" && seg[0] === "skills" && seg.length === 1) {
        need("settings.read");
        const canWrite = authorize(req.headers, "settings.write").ok;
        const { limits } = store;
        return send(200, {
          skills: await store.teamList(),
          canWrite,
          limits: { bodyChars: limits.bodyChars, bodyLines: limits.bodyLines, descriptionMin: limits.descriptionMin, descriptionMax: limits.descriptionMax, referenceChars: limits.referenceChars, references: limits.references, max: limits.perVoice },
        });
      }
      if (req.method === "GET" && seg[0] === "catalog" && seg.length === 1 && catalog) {
        need("settings.read");
        return send(200, await catalog());
      }
      if (seg[0] === "skills" && seg.length === 2) {
        const name = seg[1];
        if (!isValidSkillName(name)) throw new HttpError(404, "no such skill", "not_found");
        if (req.method === "GET") {
          need("settings.read");
          const skill = await store.teamGet(name);
          if (!skill) throw new HttpError(404, "no such skill", "not_found");
          const { referenceFiles, ...rest } = skill;
          return send(200, { ...rest, references: referenceFiles });
        }
        if (req.method === "PUT") {
          const caller = need("settings.write");
          const body = await readJson(req);
          const result = await store.teamWrite(
            { name, description: asText(body.description, "description"), body: asText(body.body, "body"), references: referencesOf(body.references), agents: agentsOf(body.agents) },
            teamActor(caller.email),
            { why: asText(body.why, "why") },
          );
          log({ level: "info", msg: "team skill written", name, action: result.action, by: who });
          return send(200, { ok: true, ...result });
        }
        if (req.method === "DELETE") {
          const caller = need("settings.write");
          const result = await store.teamRemove(name, teamActor(caller.email), {});
          log({ level: "info", msg: "team skill removed", name, by: who });
          return send(200, { ok: true, ...result });
        }
      }
      if (req.method === "GET" && seg[0] === "history" && seg.length === 1) {
        need("settings.read");
        const name = url.searchParams.get("name") ?? undefined;
        if (name !== undefined && !isValidSkillName(name)) throw new HttpError(404, "no such skill", "not_found");
        const limit = Number(url.searchParams.get("limit") ?? 20);
        return send(200, { entries: await store.teamHistory({ name, limit: Number.isFinite(limit) ? limit : 20 }) });
      }
      if (req.method === "POST" && seg[0] === "undo" && seg.length === 1) {
        const caller = need("settings.write");
        const body = await readJson(req);
        if (typeof body.commit !== "string" || !SHA.test(body.commit)) throw new HttpError(400, "commit must be a commit id");
        const result = await store.teamRevert(body.commit, teamActor(caller.email), { why: asText(body.why, "why") });
        log({ level: "info", msg: "team skill change undone", commit: body.commit, by: who });
        return send(200, { ok: true, ...result });
      }
      throw new HttpError(404, "not found", "not_found");
    } catch (err) {
      if (err instanceof HttpError) return send(err.status, { ok: false, code: err.code, message: err.message });
      if (err instanceof SkillError) {
        const gone = /^no skill named|^no such change/.test(err.message);
        return send(gone ? 404 : 400, { ok: false, code: gone ? "not_found" : "refused", message: err.message, problems: err.problems.map((message) => ({ message })) });
      }
      log({ level: "error", msg: "team skills request failed", error: String(err?.message ?? err) });
      return send(500, { ok: false, code: "internal", message: "the skills service could not do that" });
    } finally {
      log({ level: "debug", msg: "team skills request", method: req.method, path: url.pathname, status, by: who });
    }
  };
}
