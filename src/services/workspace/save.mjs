// `POST /v1/save`: where a browser mount puts a file into the calling voice's folder (docs/develop/servers/workspace.md, "Files from a browser").
//
// The file's bytes never pass through a model: the browser guard (`guard/workspace-tools.mjs`) fetches or prints them from the person's own Chrome
// profile and sends them here, and its tool answers with the path, size, type and hash only. This route is the one door for that, on the same loopback port
// and behind the same bearer as the MCP tools, and it asks the same two things of every call:
//
//   - the head's signed identity (`x-vera-identity`, audience `workspace`) naming the person AND the voice. The guard never signs anything: it hands on the value the head put in the
//     call's `_meta`, so the voice is the one the head mapped from the agent whose tool ran. A call with no voice, another audience or a bad signature is refused.
//   - what the tenant file says. The voice must be one the person may use, must mount the `workspace` server and must mount the browser mount named by `mount` (the guard's own
//     environment, never a tool argument), and that browser mount must be one the person reaches: a mount owned by another person is never theirs, whoever holds the voice.
//     An agent of the person's own (`../../tenant/own-voice.mjs`) mounts the workspace where the lending voice does; which browser it holds is in no file here, so the
//     person's own reach to the mount is what holds it.
//
// The name is sanitised here too, whatever the guard did: a segment never starts with a dot, holds no separator or control character and stays under 200 bytes, so no name can reach the
// service's own temporary files or leave the folder. A name that is taken is refused unless `overwrite` is set. The body is capped (`maxSaveBytes`, 25 MiB) and counted while it arrives.
import { createHash } from "node:crypto";
import { callingVoice } from "../../tenant/own-voice.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { isBrowserMount } from "../../../guard/gated-tools.mjs";

export const MAX_SAVE_BYTES = 25 * 1024 * 1024;
const MAX_SEGMENT_BYTES = 200;
const MAX_SEGMENTS = 8;
const MOUNT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

/** One path segment made safe to be a file name, or "" when nothing is left of it. */
export function sanitizeSegment(raw) {
  let name = String(raw).normalize("NFC").replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, "_").trim().replace(/^[.\s]+/, "").replace(/[.\s]+$/, "");
  if (Buffer.byteLength(name) <= MAX_SEGMENT_BYTES) return name;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  let stem = ext ? name.slice(0, dot) : name;
  while (Buffer.byteLength(stem) + Buffer.byteLength(ext) > MAX_SEGMENT_BYTES) stem = stem.slice(0, -1);
  return `${stem.replace(/[.\s]+$/, "")}${ext}`;
}

/** `{ ok: true, path }` with every segment sanitised, or `{ ok: false, error }` for a path that leaves the folder or has no file name. */
export function sanitizePath(raw) {
  if (typeof raw !== "string" || raw === "") return { ok: false, error: "name the file: path is required" };
  if (raw.includes("\0") || raw.startsWith("/") || raw.includes("\\")) return { ok: false, error: "path must be relative to your folder, with / between folders" };
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.length > MAX_SEGMENTS) return { ok: false, error: `path must name a file in at most ${MAX_SEGMENTS - 1} folders` };
  if (parts.includes("..")) return { ok: false, error: "path must stay inside your folder" };
  const clean = parts.map(sanitizeSegment);
  if (clean.some((part) => part === "")) return { ok: false, error: "a name in that path is empty once its dots, spaces and separator characters are removed" };
  return { ok: true, path: clean.join("/") };
}

const START = (buffer) => (prefix) => buffer.length >= prefix.length && prefix.every((byte, i) => buffer[i] === byte);
const BY_EXTENSION = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml", csv: "text/csv", json: "application/json", txt: "text/plain", html: "text/html", htm: "text/html", xml: "application/xml", zip: "application/zip", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" };

/** What the bytes are: their own magic first, then the file name's extension, else a text guess; the model reads this to tell a PDF from a login page that answered 200. */
export function typeOf(buffer, name) {
  const at = START(buffer);
  if (at([0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
  if (at([0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (at([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (at([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString("latin1") === "RIFF" && buffer.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  const head = buffer.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (head.startsWith("<!doctype html") || head.startsWith("<html")) return "text/html";
  if (at([0x50, 0x4b, 0x03, 0x04])) return BY_EXTENSION[String(name).split(".").pop().toLowerCase()] ?? "application/zip";
  const byName = BY_EXTENSION[String(name).split(".").pop().toLowerCase()];
  if (byName) return byName;
  return buffer.subarray(0, 4096).includes(0) ? "application/octet-stream" : "text/plain";
}

export const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

/** The body, or null (after answering 413) when it passes `max` bytes; it is counted as it arrives and the socket is dropped past the cap. */
export function readCapped(req, res, max) {
  return new Promise((resolve) => {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > max) {
      json(res, 413, { ok: false, error: `a saved file is capped at ${max} bytes` });
      req.resume();
      return resolve(null);
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      if (size > max) return;
      size += chunk.length;
      if (size > max) {
        // The answer first, then the socket goes: nothing past the cap is read.
        res.once("finish", () => req.destroy());
        chunks.length = 0;
        json(res, 413, { ok: false, error: `a saved file is capped at ${max} bytes` });
        return resolve(null);
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}

/**
 * The `http` handler `serveMcp` takes: answers `POST /v1/save` and nothing else.
 * @param {{ workspace: { save: Function }, authorize: (headers: object) => { ok: boolean, status?: number, reason?: string, caller?: any }, tenant: () => object | null, maxBytes?: number }} deps
 */
export function createSaveHandler({ workspace, authorize, tenant, maxBytes = MAX_SAVE_BYTES }) {
  return async (req, res) => {
    const url = new URL(req.url, "http://workspace.invalid");
    if (url.pathname !== "/v1/save") return false;
    if (req.method !== "POST") {
      json(res, 405, { ok: false, error: "method not allowed" });
      return true;
    }
    const who = authorize(req.headers);
    if (!who.ok) {
      req.resume();
      json(res, who.status ?? 401, { ok: false, error: who.reason });
      return true;
    }
    const { caller } = who;
    const refuse = (status, error) => {
      req.resume();
      json(res, status, { ok: false, error });
      return true;
    };
    if (!caller.voice) return refuse(403, "this identity names no agent: a file is saved into an agent's folder");
    const mount = url.searchParams.get("mount") ?? "";
    if (!MOUNT.test(mount) || !isBrowserMount(mount)) return refuse(400, "mount names a browser mount");
    const current = tenant();
    const { voice, own, refused } = callingVoice(current, caller);
    if (refused) return refuse(403, refused);
    if (!voice.servers.includes("workspace")) return refuse(403, "this agent does not mount the workspace");
    if (!own && !voice.servers.includes(mount)) return refuse(403, "this agent does not mount that browser");
    const server = current.servers.find((entry) => entry.name === mount);
    if (!server || !canReachServer(current, caller, mount)) return refuse(403, "that browser profile is not this person's to use");
    const named = sanitizePath(url.searchParams.get("path"));
    if (!named.ok) return refuse(400, named.error);
    const overwrite = url.searchParams.get("overwrite") === "1";
    const buffer = await readCapped(req, res, maxBytes);
    if (buffer === null) return true;
    if (buffer.length === 0) {
      json(res, 400, { ok: false, error: "the file is empty: nothing was saved" });
      return true;
    }
    const saved = await workspace.save(caller, { path: named.path, buffer, overwrite });
    if (!saved.ok) {
      json(res, saved.status ?? (/quota/.test(saved.error) ? 507 : 400), { ok: false, error: saved.error });
      return true;
    }
    json(res, 200, { ok: true, path: saved.path, size: saved.size, type: typeOf(buffer, saved.path), sha256: createHash("sha256").update(buffer).digest("hex"), ...(saved.previousVersion ? { previousVersion: saved.previousVersion } : {}) });
    return true;
  };
}
