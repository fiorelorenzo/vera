// The HTTP API the head's project page speaks (behind the service's bearer, which `serveMcp` has already checked). Who is asking is
// the signed identity of each request; a write here is the person's.
//
//   GET    /v1/projects
//   GET    /v1/projects/<id>/brief          its brief and the one of the project it sits under
//                                           `<id>` = `frame` is the person's own frame for new projects
//   GET    /v1/projects/<id>/context?tools=1 the block a chat of the project carries, within the reach of the identity's voice
//   GET    /v1/projects/<id>/pages
//   GET    /v1/projects/<id>/page?path=       the page as text (`text: null` for a document that is not text)
//   PUT    /v1/projects/<id>/page             { path, content, base }
//   DELETE /v1/projects/<id>/page             { path, base }
//   GET    /v1/projects/<id>/file?path=       a document's bytes
//   PUT    /v1/projects/<id>/file?path=&base= a document's bytes, as the request body
//   GET    /v1/projects/<id>/history?path=&limit=
//   POST   /v1/projects/<id>/undo             { commit }
//   GET    /v1/projects/<id>/proposals        what voices proposed and waits for the person
//   POST   /v1/projects/<id>/proposals/<pid>  { accept }
//   POST   /v1/projects/<id>/first-brief      the owner puts the first question aside
//   POST   /v1/projects/<id>/first-brief/arm  { words } the owner sends an answer on the question's screen
import { textOf } from "./projects.mjs";
import { ProjectError } from "./store.mjs";

const STATUS = { not_found: 404, forbidden: 403, conflict: 409, invalid: 400, too_large: 413 };
const PROJECT = /^\/v1\/projects\/([A-Za-z0-9_-]{1,80})\/(pages|page|file|history|undo|brief|context|gone|first-brief|first-brief\/arm|proposals|proposals\/[0-9a-f]{16})$/;
/** A JSON body carries one page of at most 1 MiB, escaped. */
const MAX_JSON_BYTES = 4 * 1024 * 1024;

/** Who a write through this API is by: the person, or the machine their identity names (a folder import). */
export const person = (caller) => (caller.machine ? { kind: "machine", machine: caller.machine, email: caller.email } : { kind: "person", email: caller.email });

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        req.removeAllListeners("data");
        req.resume();
        reject(new ProjectError("too_large", `the request is larger than ${limit} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function jsonBody(req) {
  const raw = await readBody(req, MAX_JSON_BYTES);
  try {
    const value = JSON.parse(raw.toString("utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    /* refused below */
  }
  throw new ProjectError("invalid", "the body is not a JSON object");
}

const listed = ({ id, name, description, parentId, voice, access }) => ({ id, name, description, parentId, voice, access });

/**
 * @param {object} deps
 * @param {ReturnType<import("./projects.mjs").createProjects>} deps.projects
 * @param {(headers: object) => { ok: boolean, caller?: object, status?: number, reason?: string }} deps.authorize
 * @param {number} deps.fileBytes  the largest document
 */
export function createHttp({ projects, authorize, fileBytes, log = () => {} }) {
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  async function route(req, res, caller, url) {
    if (url.pathname === "/v1/projects" && req.method === "GET") return send(res, 200, { projects: (await projects.list(caller)).map(listed) });
    const match = PROJECT.exec(url.pathname);
    if (!match) return false;
    const [, id, what] = match;
    const path = url.searchParams.get("path") ?? undefined;
    if (what.startsWith("proposals/")) {
      if (req.method !== "POST") return false;
      // The yes is a person's: a call made through a voice or a machine cannot give it, whatever it holds.
      if (caller.voice || caller.machine) return send(res, 403, { error: "only the person accepts or discards a proposal" });
      const body = await jsonBody(req);
      if (typeof body.accept !== "boolean") throw new ProjectError("invalid", "accept is true or false");
      return send(res, 200, await projects.decide(caller, id, what.slice("proposals/".length), body.accept, person(caller)));
    }
    switch (`${req.method} ${what}`) {
      case "GET pages": {
        const { project, pages, firstBrief } = await projects.pages(caller, id);
        return send(res, 200, { project: listed(project), pages, firstBrief });
      }
      case "POST first-brief":
        if (caller.voice || caller.machine) return send(res, 403, { error: "only the person puts the question aside" });
        await projects.putFirstBriefAside(caller, id);
        return send(res, 200, {});
      case "POST first-brief/arm": {
        if (caller.voice || caller.machine) return send(res, 403, { error: "only the person answers the first question" });
        await projects.armFirstBrief(caller, id, (await jsonBody(req)).words);
        return send(res, 200, {});
      }
      case "GET context":
        return send(res, 200, { block: await projects.context(caller, id, { tools: url.searchParams.get("tools") === "1" }) });
      case "GET proposals":
        return send(res, 200, { proposals: await projects.pending(caller, id) });
      // The head says a project was deleted; what goes is decided by its database, never by the call.
      case "POST gone":
        if (caller.voice || caller.machine) return send(res, 403, { error: "only the head says a project was deleted" });
        return send(res, 200, { removed: await projects.removeGone(id) });
      case "GET brief":
        return send(res, 200, await projects.brief(caller, id));
      case "GET page": {
        const { content, ...page } = await projects.read(caller, id, path);
        return send(res, 200, { ...page, text: textOf(content) });
      }
      case "PUT page": {
        const body = await jsonBody(req);
        if (typeof body.content !== "string") throw new ProjectError("invalid", "content is the page's text");
        return send(res, 200, await projects.write(caller, id, [{ path: body.path, content: body.content, base: body.base }], person(caller)));
      }
      case "DELETE page": {
        const body = await jsonBody(req);
        if (!body.base) throw new ProjectError("invalid", "base is the version you are removing");
        return send(res, 200, await projects.write(caller, id, [{ path: body.path, content: null, base: body.base }], person(caller), { op: "delete" }));
      }
      case "GET file": {
        const file = await projects.read(caller, id, path);
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": file.content.length,
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.path.split("/").pop())}`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(file.content);
        return true;
      }
      case "PUT file": {
        const content = await readBody(req, fileBytes);
        return send(res, 200, await projects.write(caller, id, [{ path, content, base: url.searchParams.get("base") }], person(caller), { op: "upload" }));
      }
      case "GET history":
        return send(res, 200, { changes: await projects.history(caller, id, { path, limit: url.searchParams.get("limit") }) });
      case "POST undo": {
        const body = await jsonBody(req);
        return send(res, 200, await projects.undo(caller, id, body.commit, person(caller)));
      }
      default:
        return false;
    }
  }

  return async function handle(req, res) {
    const who = authorize(req.headers);
    if (!who.ok) {
      send(res, who.status ?? 401, { error: who.reason });
      return true;
    }
    try {
      const done = await route(req, res, who.caller, new URL(req.url, "http://localhost"));
      return done !== false;
    } catch (error) {
      if (error instanceof ProjectError) {
        send(res, STATUS[error.code] ?? 400, { error: error.message, code: error.code, ...(error.current !== undefined ? { current: error.current } : {}) });
        return true;
      }
      log({ level: "error", msg: "request failed", path: req.url?.split("?")[0], error: String(error?.message ?? error) });
      send(res, 500, { error: "the request failed" });
      return true;
    }
  };
}
