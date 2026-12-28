// The person's own view of the workspace, over HTTP: what the head's Files page asks (docs/develop/servers/workspace.md, "The Files page's routes").
//
//   GET  /v1/person/list?path=<path>     the folder's entries `{ name, type, size, modifiedAt }` (a folder also says `empty`); no path is the top: one folder per voice the person uses
//                                        (a voice with no file yet included, so it is a place to move a file to)
//   GET  /v1/person/file?path=<path>     one file's bytes, `content-type` from its extension, up to 25 MiB
//   GET  /v1/person/trash                the trashed items of every folder `{ id, voice, path, deletedAt }`, newest first
//   POST /v1/person/move                 `{ from, to }`: a file or folder to a place inside a voice's folder (nothing at the destination yet)
//   POST /v1/person/delete               `{ path }`: to the trash, never gone
//   POST /v1/person/restore              `{ id, voice }`: a trashed item back where it was, when the place is free
//   POST /v1/person/upload?path=<path>   the raw bytes of a new file, into a folder of a voice the person uses, under `/v1/put`'s name rules, quota and
//                                        25 MiB cap; a name already taken is refused, nothing is overwritten
//
// Paths start with the voice's name (the person sees every folder). Rides on the service's own loopback port behind the same bearer as the MCP endpoint
// (`WORKSPACE_API_KEY`), and the identity must be the signed one of audience `workspace-files`, which only the head's Files page signs and which names no
// voice: a voice's own identity (audience `workspace`) is refused here, and the person's is refused on `/v1/file`. The person is the identity's, never a
// query or a body: a name outside each route's allowlist is a 400, so a `userId` or a `voice` that is not one of the route's own cannot be sent along.
//
// Somebody outside the installation (an account only in a team) has a plain file area of one folder, `main`: they list, read, upload and delete in it.
// No voice of the tenant is theirs, and move, trash and restore answer 403.
import { canUseVoice } from "../../tenant/capabilities.mjs";
import { isOwnVoice } from "../../tenant/own-voice.mjs";
import { MAX_FILE_REF_BYTES } from "./file-http.mjs";
import { typeOfName } from "./file-types.mjs";
import { MAX_SAVE_BYTES, readCapped, sanitizePath } from "./save.mjs";

const MAX_BODY_BYTES = 16 * 1024;
/** The one folder of somebody outside the installation. */
const OUTSIDE_FOLDER = "main";
const OUTSIDE_ACTIONS = new Set(["list", "file", "upload", "delete"]);
/** Whether `path` starts inside their folder; `..` is refused by the store, which every path goes through. */
const inOutsideFolder = (path) => String(path).split("/").find((part) => part !== "" && part !== ".") === OUTSIDE_FOLDER;
const OUTSIDE_REFUSAL = { error: `your files are in the folder ${OUTSIDE_FOLDER}`, code: "refused" };

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
  return true;
};

const statusOf = (result) => result.status ?? (result.error === "not found" ? 404 : 400);

/**
 * What a refusal is, as a word the head's page words in the person's language (`code` of the answer): the store's own message is English prose and is never
 * what a person reads. `busy` is a voice's run still writing its folder, `taken` a place that is not free, `too_large` a file over the cap, `refused` anything else.
 */
const codeOf = (result) =>
  result.status === 409 ? "busy" : result.status === 413 ? "too_large" : result.error === "not found" ? "not_found" : /already/.test(result.error) ? "taken" : "refused";
const refusal = (res, result) => json(res, statusOf(result), { error: result.error, code: codeOf(result) });

/** The JSON object a POST carries, or null (the answer is already sent) when it is not one or passes the cap. */
function readBody(req, res) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const refuse = (status, error) => {
      if (done) return;
      done = true;
      json(res, status, { error });
      req.resume();
      resolve(null);
    };
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0;
        refuse(413, "that request is too large");
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (body === null || typeof body !== "object" || Array.isArray(body)) return refuse(400, "the body must be a JSON object");
        done = true;
        resolve(body);
      } catch {
        refuse(400, "the body must be JSON");
      }
    });
    req.on("error", () => refuse(400, "the body could not be read"));
  });
}

/** `{ ...picked }` of `body` when it holds exactly the allowed names, each a string; else a message. */
function pick(body, names) {
  const stray = Object.keys(body).filter((key) => !names.includes(key));
  if (stray.length) return { error: `unknown field(s): ${stray.slice(0, 4).map((key) => String(key).slice(0, 32)).join(", ")}; allowed: ${names.join(", ")}` };
  for (const name of names) if (typeof body[name] !== "string" || body[name] === "") return { error: `${name} is required` };
  return { value: Object.fromEntries(names.map((name) => [name, body[name]])) };
}

/**
 * @param {{ workspace: ReturnType<import("./workspace.mjs").createWorkspace>, authorize: (headers: Record<string, unknown>) => { ok: true, caller: { userId: string, email?: string, voice?: string } } | { ok: false, status?: number, reason: string }, tenant: () => object | null }} deps `authorize` is the one of audience `workspace-files`
 * @returns {(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<boolean>} serves `/v1/person/*` (true) or leaves the request (false)
 */
export function createPersonRoutes({ workspace, authorize, tenant, maxBytes = MAX_SAVE_BYTES }) {
  /** The voices whose folder this person has a right to: those they use that mount the workspace. Somebody outside the installation has their one folder. */
  const voicesOf = (caller) => {
    if (caller.outside) return [OUTSIDE_FOLDER];
    const current = tenant();
    return (current?.voices ?? []).filter((voice) => voice.servers?.includes("workspace") && canUseVoice(current, caller.email, voice.id)).map((voice) => voice.id);
  };

  /** The folders at the top: the ones on disk, then the voices that have none yet. */
  async function topFolders(caller) {
    const listed = await workspace.list(caller, { path: "" }, { markEmpty: true });
    if (!listed.ok) return listed;
    const entries = listed.entries.filter((entry) => entry.type === "folder" && (!caller.outside || entry.name === OUTSIDE_FOLDER));
    const known = new Set(entries.map((entry) => entry.name));
    for (const voice of voicesOf(caller)) if (!known.has(voice)) entries.push({ name: voice, type: "folder", size: 0, modifiedAt: null, empty: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    return { ok: true, path: "", entries, truncated: false };
  }

  /** A new file from the person's own device: the same checks as a voice's `/v1/put`, under the voice the path names. */
  async function upload(req, res, caller, url) {
    const refuse = (status, error, code) => {
      req.resume();
      return json(res, status, { error, code });
    };
    const names = [...url.searchParams.keys()];
    if (names.length !== 1 || names[0] !== "path") return refuse(400, "this route takes the query parameter path, and nothing else", "refused");
    const named = sanitizePath(url.searchParams.get("path"));
    if (!named.ok) return refuse(400, named.error, "refused");
    const [voice, ...rest] = named.path.split("/");
    if (caller.outside && voice !== OUTSIDE_FOLDER) return refuse(400, OUTSIDE_REFUSAL.error, OUTSIDE_REFUSAL.code);
    // The folder of an agent of the person's own is theirs as soon as something is in it: no list here names their agents.
    // One a run holds (409) is there too: the save then says it is busy.
    const own = rest.length > 0 && isOwnVoice(voice) ? await workspace.stat(caller, { path: voice }) : null;
    const theirs = rest.length > 0 && (voicesOf(caller).includes(voice) || own?.ok === true || own?.status === 409);
    if (!theirs) return refuse(400, "a file goes inside an agent's folder", "refused");
    if (Number(req.headers["content-length"]) > maxBytes) return refuse(413, `a file is capped at ${maxBytes} bytes`, "too_large");
    const buffer = await readCapped(req, res, maxBytes);
    if (buffer === null) return true;
    if (buffer.length === 0) return json(res, 400, { error: "the file is empty: nothing was saved", code: "refused" });
    const saved = await workspace.save({ ...caller, voice }, { path: rest.join("/"), buffer });
    if (saved.ok) return json(res, 200, { path: `${voice}/${rest.join("/")}`, size: saved.size });
    const code = /already/.test(saved.error) ? "taken" : saved.status === 409 ? "busy" : saved.status === 413 ? "too_large" : "refused";
    return json(res, saved.status ?? 400, { error: saved.error, code });
  }

  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const [, v1, person, action, ...more] = url.pathname.split("/");
    if (v1 !== "v1" || person !== "person") return false;
    const method = { list: "GET", file: "GET", trash: "GET", move: "POST", delete: "POST", restore: "POST", upload: "POST" }[action];
    if (more.length > 0 || method === undefined) return json(res, 404, { error: "not found" });
    if (req.method !== method) {
      req.resume();
      return json(res, 405, { error: "method not allowed" });
    }
    const who = authorize(req.headers);
    if (!who.ok) {
      req.resume();
      return json(res, who.status ?? 401, { error: who.reason });
    }
    const { caller } = who;
    if (caller.voice) {
      req.resume();
      return json(res, 403, { error: "an agent's identity is not the person's: the Files page names no agent" });
    }
    if (caller.outside && !OUTSIDE_ACTIONS.has(action)) {
      req.resume();
      return json(res, 403, { error: "this is not part of your file area", code: "refused" });
    }
    const send = (result) => (result.ok ? json(res, 200, { ...result, ok: undefined }) : refusal(res, result));

    if (method === "GET") {
      const names = [...url.searchParams.keys()];
      const allowed = action === "trash" ? [] : ["path"];
      if (names.some((name) => !allowed.includes(name)) || new Set(names).size !== names.length) return json(res, 400, { error: `unknown query parameter; allowed: ${allowed.join(", ") || "none"}` });
      if (action === "trash") return send(await workspace.trash(caller));
      const path = url.searchParams.get("path") ?? "";
      if (caller.outside && path !== "" && !inOutsideFolder(path)) return json(res, 400, OUTSIDE_REFUSAL);
      if (action === "list") return send(path === "" ? await topFolders(caller) : await workspace.list(caller, { path }, { markEmpty: true }));
      if (path === "") return json(res, 400, { error: "path is required" });
      const file = await workspace.readFile(caller, { path, maxBytes: MAX_FILE_REF_BYTES });
      if (!file.ok) return refusal(res, file);
      res.writeHead(200, {
        "content-type": typeOfName(file.path),
        "content-length": String(file.buffer.length),
        "cache-control": "no-store",
        "x-vera-file-name": encodeURIComponent(file.path.split("/").pop()),
        "x-vera-file-modified": file.modifiedAt,
      });
      res.end(file.buffer);
      return true;
    }

    if (action === "upload") return upload(req, res, caller, url);

    if ([...url.searchParams.keys()].length > 0) {
      req.resume();
      return json(res, 400, { error: "this route takes a JSON body, no query" });
    }
    const body = await readBody(req, res);
    if (body === null) return true;
    const picked = pick(body, { move: ["from", "to"], delete: ["path"], restore: ["id", "voice"] }[action]);
    if (picked.error) return json(res, 400, { error: picked.error });
    const args = picked.value;
    if (caller.outside && !inOutsideFolder(args.path)) return json(res, 400, OUTSIDE_REFUSAL);
    if (action === "delete") return send(await workspace.delete(caller, args));
    if (action === "restore") return send(await workspace.restore(caller, args));
    // A file goes into a voice's folder: one that exists, or one of the voices the person uses. A new top-level folder no voice owns is not a place.
    const top = await topFolders(caller);
    if (!top.ok) return refusal(res, top);
    if (!top.entries.some((entry) => entry.name === args.to.split("/").find((part) => part !== "" && part !== "."))) return json(res, 400, { error: "the destination goes inside an agent's folder", code: "refused" });
    return send(await workspace.move(caller, args));
  };
}
