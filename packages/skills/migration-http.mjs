// The operator's side of the move into the libraries (LOR-920), on the skills service's loopback port behind its bearer, with no person's
// identity: only `assistant skills forget-database-copies` calls it, and nothing calls that by itself.
//
//   GET  /v1/migration                          what the last run did (the same object `/status` carries as `migration`)
//   POST /v1/migration/forget-database-copies   { dryRun?, discardFiles? } deletes the head's database copies of the personal skills of
//                                               the people whose copy the status records as complete, and answers what it deleted
//
// Errors are `{ ok: false, code, message }`, as the other two APIs answer.
import { HttpError, readJson, sendJson } from "./http-util.mjs";

/**
 * @param {{ migration: ReturnType<import("./migrate-libraries.mjs").createMigration>, log?: (event: object) => void }} deps
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean>} serves a request under `/v1/migration` (true) or leaves it (false)
 */
export function createMigrationRoutes({ migration, log = () => {} }) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/v1/migration" && !url.pathname.startsWith("/v1/migration/")) return false;
    try {
      if (url.pathname === "/v1/migration" && req.method === "GET") {
        sendJson(res, 200, migration.status());
        return true;
      }
      if (url.pathname === "/v1/migration/forget-database-copies" && req.method === "POST") {
        const body = await readJson(req);
        for (const field of ["dryRun", "discardFiles"]) {
          if (body[field] !== undefined && typeof body[field] !== "boolean") throw new HttpError(400, `${field} must be true or false`);
        }
        const result = await migration.forgetDatabaseCopies({ dryRun: body.dryRun === true, discardFiles: body.discardFiles === true });
        log({ level: "info", msg: "database copies of personal skills forgotten", dryRun: result.dryRun, people: result.people.filter((p) => p.deleted.length).length });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }
      throw new HttpError(404, "not found", "not_found");
    } catch (err) {
      if (err instanceof HttpError) sendJson(res, err.status, { ok: false, code: err.code, message: err.message });
      else {
        log({ level: "error", msg: "migration request failed", error: String(err?.message ?? err) });
        sendJson(res, 500, { ok: false, code: "internal", message: "the skills service could not do that" });
      }
      return true;
    }
  };
}
