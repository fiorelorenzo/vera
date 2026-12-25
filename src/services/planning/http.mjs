// The HTTP API the head's project page and chat speak (behind the service's bearer, which `serveMcp` has already checked).
// Who is asking is the signed identity of each request. There is no answer route: a question is answered where every
// question is (a row of the head, an artifact), so there is one way in.
//
//   GET  /v1/plans?project=<id>            the plans of a project the person reads
//   GET  /v1/plans?conversation=<id>       their plans of one chat
//   POST /v1/plans/<id>/retry              go on again after it stopped (their own plan only)
//   POST /v1/plans/<id>/drop               end it (their own plan only)
import { PlanError } from "./plan.mjs";

const ACT = /^\/v1\/plans\/(plan-[0-9a-f]{16})\/(retry|drop)$/;
const PROJECT = /^[0-9a-f]{24}$/;
const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
      const act = req.method === "POST" && ACT.exec(url.pathname);
      if (act) return send(res, 200, { plan: await plans[act[2]](who.caller, act[1]) });
      return false;
    } catch (error) {
      if (error instanceof PlanError) return send(res, error.status, { error: error.message });
      log({ level: "error", msg: "planning request failed", error: error.message });
      return send(res, 500, { error: "internal error" });
    }
  };
}
