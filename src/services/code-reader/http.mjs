// The code reader's HTTP API, behind the service's bearer (`CODE_READER_API_KEY`, checked by `serveMcp` before this):
//
//   POST /v1/refresh { project?, repository }   bring the copy to the branch's head; needs the signed identity (audience `code-read`) of a chat in the project
//   POST /v1/forget  { project, repository? }   a link was removed (or all of a project's): erase what was held for it
//
// The project is the one in the signed identity: with none there is nothing to find, and a body that names another one is refused.
import { IDENTITY_HEADER } from "../../secrets/identity.mjs";

const STATUS = { not_found: 404, paused: 409, invalid: 400, too_large: 413, busy: 429, unavailable: 502 };
const MAX_BODY = 4096;

async function jsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * @param {object} deps
 * @param {ReturnType<import("./reader.mjs").createReader>} deps.reader
 * @param {(headers: object) => { ok: boolean, caller?: { project?: string }, status?: number, reason?: string }} deps.authorize
 */
export function createHttp({ reader, authorize, log = () => {} }) {
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
    return true;
  };

  return async function handle(req, res) {
    if (req.method !== "POST" || (req.url !== "/v1/refresh" && req.url !== "/v1/forget")) return false;
    const body = await jsonBody(req);
    if (!body) return send(res, 400, { code: "invalid", message: "the body is not a JSON object" });
    try {
      if (req.url === "/v1/forget") {
        await reader.forget({ project: body.project, repository: body.repository });
        return send(res, 200, {});
      }
      const who = authorize(req.headers);
      if (!who.ok) return send(res, who.status, { code: "unauthorized", message: who.reason });
      const { project } = who.caller;
      if (!project || (body.project !== undefined && body.project !== project)) return send(res, 404, { code: "not_found", message: "no such project" });
      return send(res, 200, await reader.refresh({ project, repository: body.repository, identity: req.headers[IDENTITY_HEADER] }));
    } catch (error) {
      if (!STATUS[error.code] || error.name !== "CodeReaderError") {
        log({ level: "error", msg: "request failed", path: req.url, error: String(error.message).slice(0, 300) });
        return send(res, 500, { code: "unavailable", message: "the code reader failed" });
      }
      return send(res, STATUS[error.code], { code: error.code, message: error.message, ...(error.reason ? { reason: error.reason } : {}) });
    }
  };
}
