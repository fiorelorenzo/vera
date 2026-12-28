// A voice's file, by path, over HTTP: what the head reads to hand a workspace file to another tool (`servers[].fileRefs` of the tenant file,
// docs/develop/servers/workspace.md, "Handing a file to another tool"). The bytes go from here to the head's call and never through a model.
//
//   GET /v1/file?path=<path in the voice's folder>        the file's bytes, `content-type` from its extension, up to 25 MiB
//   GET /v1/file/stat?path=<path>                         `{ path, name, type, size, modifiedAt, sha256 }`, what an approval card names and the head holds the send to
//                                                         (the digest is of the bytes now in the folder, so it reads the file)
//
// Rides on the service's own loopback port behind the same bearer as the MCP endpoint (`WORKSPACE_API_KEY`). On every call the signed
// identity of the person (`x-vera-identity`, audience `workspace`) with the `voice` claim: the voice's folder is the only one a path is
// read from, so no query names a person or a voice, and a call without the voice is refused. The same rules as `workspace_read`: a path
// that leaves the folder or crosses a symlink is refused, and a folder a run is writing is closed (409).
import { createHash } from "node:crypto";
import { typeOfName } from "./file-types.mjs";

/** Largest file handed to another tool: the cap of a mail attachment, and what the head can hold in memory as base64. */
export const MAX_FILE_REF_BYTES = 25 * 1024 * 1024;

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
  return true;
};

const statusOf = (result) => result.status ?? (result.error === "not found" ? 404 : 400);

/**
 * @param {{ workspace: ReturnType<import("./workspace.mjs").createWorkspace>, authorize: (headers: Record<string, unknown>) => { ok: true, caller: { userId: string, voice?: string } } | { ok: false, status?: number, reason: string } }} deps
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean>} serves `/v1/file` and `/v1/file/stat` (true) or leaves the request (false)
 */
export function createFileRoutes({ workspace, authorize }) {
  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/v1/file" && url.pathname !== "/v1/file/stat") return false;
    if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
    const who = authorize(req.headers);
    if (!who.ok) return json(res, who.status ?? 401, { error: who.reason });
    if (!who.caller.voice) return json(res, 403, { error: "this identity names no agent: a file is read from an agent's own folder" });
    const path = url.searchParams.get("path");
    if (path === null || path === "") return json(res, 400, { error: "path is required" });
    const file = await workspace.readFile(who.caller, { path, maxBytes: MAX_FILE_REF_BYTES });
    if (!file.ok) return json(res, statusOf(file), { error: file.error });
    const sha256 = createHash("sha256").update(file.buffer).digest("hex");
    if (url.pathname === "/v1/file/stat") {
      return json(res, 200, { path: file.path, name: file.path.split("/").pop(), type: typeOfName(file.path), size: file.size, modifiedAt: file.modifiedAt, sha256 });
    }
    res.writeHead(200, {
      "content-type": typeOfName(file.path),
      "content-length": String(file.buffer.length),
      "cache-control": "no-store",
      "x-vera-file-name": encodeURIComponent(file.path.split("/").pop()),
      "x-vera-file-sha256": sha256,
      "x-vera-file-modified": file.modifiedAt,
    });
    res.end(file.buffer);
    return true;
  };
}
