// The HTTP API the head's project page and chat speak (behind the service's bearer, which `serveMcp` has already checked).
// Who is asking is the signed identity of each request. There is no answer route: a question is answered where every
// question is (a row of the head, an artifact), so there is one way in.
//
//   GET  /v1/plans?project=<id>            the plans of a project the person reads
//   GET  /v1/plans?conversation=<id>       their plans of one chat
//   GET  /v1/plans/<id>                    one plan of a project the person reads
//   POST /v1/plans/<id>/retry              go on again after it stopped
//   POST /v1/plans/<id>/drop               end it
//   POST /v1/plans/<id>/edit    { op, card, … }   one change of the proposal
//   POST /v1/plans/<id>/change  { text, card? }   ask the voice to redo a part
//   POST /v1/plans/<id>/keep               take back the changes a stopped plan has not made
//   POST /v1/plans/<id>/approve { version }       yes to that version of the proposal and no other
//   POST /v1/plans/<id>/undo               take back what filing made and nobody touched since
//   POST /v1/plans/<id>/seen    { version }       the version the person has looked at
// Every POST is the person's, on their own plan only.
import { PlanError } from "./error.mjs";

const ONE = /^\/v1\/plans\/(plan-[0-9a-f]{16})$/;
const ACT = /^\/v1\/plans\/(plan-[0-9a-f]{16})\/(retry|drop|edit|change|keep|approve|seen|undo)$/;
const PROJECT = /^[0-9a-f]{24}$/;
const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A card's body and title, escaped. */
const MAX_BODY = 64 * 1024;

async function bodyOf(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new PlanError("The request is too large.", 413);
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    /* refused below */
  }
  throw new PlanError("The body is not a JSON object.");
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./plans.mjs").createPlans>} deps.plans
 * @param {(headers: object) => { ok: boolean, caller?: object, status?: number, reason?: string }} deps.authorize
 */
export function createHttp({ plans, authorize, log = () => {} }) {
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
    return true;
  };

  return async function handle(req, res) {
    const who = authorize(req.headers);
    if (!who.ok) return send(res, who.status ?? 401, { error: who.reason });
    // A voice or a machine reads plans through its tools; these routes are the person's own.
    if (who.caller.voice || who.caller.machine) return send(res, 403, { error: "only the person, from the app" });
    const url = new URL(req.url, "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/v1/plans") {
        const project = url.searchParams.get("project");
        const conversation = url.searchParams.get("conversation");
        if (project && !PROJECT.test(project)) return send(res, 400, { error: "not a project" });
        if (conversation && !CONVERSATION.test(conversation)) return send(res, 400, { error: "not a conversation" });
        if (!project && !conversation) return send(res, 400, { error: "name a project or a conversation" });
        return send(res, 200, { plans: await plans.list(who.caller, project ? { project } : { conversation }) });
      }
      const one = req.method === "GET" && ONE.exec(url.pathname);
      if (one) return send(res, 200, { plan: await plans.one(who.caller, one[1]) });
      const act = req.method === "POST" && ACT.exec(url.pathname);
      if (act) return send(res, 200, { plan: await plans[act[2]](who.caller, act[1], await bodyOf(req)) });
      return false;
    } catch (error) {
      if (error instanceof PlanError) return send(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
      log({ level: "error", msg: "planning request failed", error: error.message });
      return send(res, 500, { error: "internal error" });
    }
  };
}
