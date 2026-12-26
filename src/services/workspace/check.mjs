// `POST /v1/check`: the run of a project's check (docs/develop/servers/code-reader.md, "Running a check"). The code reader, which alone knows what a
// person may read, sends one line of JSON (`{ command, folder, timeoutSeconds }`) and then the tar of one commit; the sandbox runs the
// command on it (`sandbox.mjs`, `check`). Who it is for comes from the head's signed identity of audience `code-read`, forwarded as it
// came: the person and the project the limits are counted for, never a field of the body.
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { CHECK, CHECK_TAR_BYTES } from "../../shared/code-check.mjs";
import { CHECK_ARCHIVE } from "./sandbox.mjs";

const LINE_BYTES = 32 * 1024;

/** The first line of a body and what of it came after, leaving the rest in `chunks`. */
async function firstLine(chunks) {
  let held = Buffer.alloc(0);
  for (;;) {
    const end = held.indexOf(10);
    if (end !== -1) return { line: held.subarray(0, end).toString("utf8"), rest: held.subarray(end + 1) };
    if (held.length > LINE_BYTES) return null;
    const next = await chunks.next();
    if (next.done) return null;
    held = Buffer.concat([held, next.value]);
  }
}

function paramsOf(line) {
  try {
    const { command, folder, timeoutSeconds } = JSON.parse(line);
    const clean = typeof folder === "string" && (folder === "" || folder.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
    if (typeof command !== "string" || command === "" || command.length > CHECK.commandChars || command.includes("\0") || !clean || folder.includes("\0")) return null;
    return { command, folder, ...(Number.isInteger(timeoutSeconds) && timeoutSeconds > 0 ? { timeoutSeconds } : {}) };
  } catch {
    return null;
  }
}

/**
 * @param {{
 *   sandbox: Pick<ReturnType<typeof import("./sandbox.mjs").createSandbox>, "check"> | null,
 *   authorize: (headers: object) => { ok: boolean, caller?: { userId: string, email: string, project?: string }, status?: number, reason?: string },
 *   tenant: () => { features: { codeChecks?: boolean } },
 *   log?: (event: object) => void,
 * }} deps
 */
export function createCheckRoute({ sandbox, authorize, tenant, log = () => {} }) {
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify(body));
    return true;
  };

  return async function handle(req, res) {
    if (req.method !== "POST" || req.url !== "/v1/check") return false;
    const who = authorize(req.headers);
    if (!who.ok) return send(res, who.status, { error: who.reason });
    if (!tenant().features.codeChecks || !sandbox) return send(res, 404, { error: "this installation runs no checks" });
    const chunks = req[Symbol.asyncIterator]();
    // A chat that is stopped closes this connection: the run is ended with it.
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    try {
      const head = await firstLine(chunks);
      const params = head && paramsOf(head.line);
      if (!params) return send(res, 400, { error: "not a check" });
      let taken = false;
      const fill = async (dir) => {
        taken = true;
        let size = 0;
        async function* archive() {
          for (let next = { value: head.rest, done: false }; !next.done; next = await chunks.next()) {
            size += next.value.length;
            if (size > CHECK_TAR_BYTES) throw new Error("the copy is over what a check takes");
            yield next.value;
          }
        }
        // Readable by the run's user, which is the service's own.
        await pipeline(Readable.from(archive()), createWriteStream(join(dir, CHECK_ARCHIVE), { mode: 0o644 }));
      };
      const answer = await sandbox.check(who.caller, params, fill, { signal: gone.signal });
      // A refusal before the copy was taken: the sender is still writing it, and reads the answer once it has.
      if (!taken) while (!(await chunks.next()).done);
      return send(res, 200, answer);
    } catch (error) {
      log({ level: "error", msg: "a check failed", error: String(error.message).slice(0, 300) });
      return send(res, 500, { error: "the check could not be run" });
    }
  };
}
