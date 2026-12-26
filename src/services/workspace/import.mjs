// `workspace_import`: a file a hosted Google account hands back by link (`get_gmail_attachment_content`, `get_drive_file_download_url`), saved into the calling voice's folder
// without its bytes passing through a model (docs/develop/servers/workspace.md, "Files from a hosted Google account").
//
// The link is `http://localhost:<port>/attachments/<uuid>`, which only this machine reaches, so the service fetches it itself. That makes the tool a way to make the service issue a request, which is
// why it is narrow: the link must be the attachment endpoint of a hosted Google server (`hosted.kind: google-workspace`) that the person reaches and the calling voice mounts, by its own entry or by another entry with the same transport address, on that server's own
// loopback port and nothing else (the fetch goes to 127.0.0.1 on that port, built here from the parsed port and uuid, never from the text the model wrote). A redirect is never followed, only a 200 is
// accepted, and the body is capped at 25 MiB while it arrives. The name is cleaned as `POST /v1/save` cleans it, and a name that is taken is refused unless `overwrite` is set.
import { createHash } from "node:crypto";
import { canUseVoice } from "../../tenant/capabilities.mjs";
import { hostedOf, portOf } from "../../tenant/hosted-servers.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { MAX_SAVE_BYTES, sanitizePath, typeOf } from "./save.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost"]);
const ATTACHMENT = /^\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const FETCH_TIMEOUT_MS = 30_000;

const fail = (error) => ({ ok: false, error });

/** The port and uuid of a link that has the exact shape of a hosted server's attachment link, or null. */
function parseLink(raw) {
  if (typeof raw !== "string" || raw.length > 512) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" || !LOOPBACK_HOSTS.has(url.hostname) || url.username || url.password || url.search || url.hash || !url.port) return null;
  const match = ATTACHMENT.exec(url.pathname);
  return match ? { port: Number(url.port), uuid: match[1].toLowerCase() } : null;
}

/** The body up to `max` bytes, or null when it is longer (the rest is never read). */
async function readCapped(res, max) {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * @param {{ workspace: { save: Function }, tenant: () => object | null, fetchImpl?: typeof fetch, maxBytes?: number }} deps
 * @returns {(caller: { email?: string, voice?: string }, args: { url?: string, path?: string, overwrite?: boolean }) => Promise<object>}
 */
export function createImporter({ workspace, tenant, fetchImpl = fetch, maxBytes = MAX_SAVE_BYTES }) {
  return async function importLink(caller, { url, path, overwrite = false } = {}) {
    if (!caller?.voice) return fail("a file is saved into a voice's folder");
    if (typeof overwrite !== "boolean") return fail("overwrite must be true or false");
    const current = tenant();
    const voice = current?.voices?.find((entry) => entry.id === caller.voice);
    if (!voice) return fail("this voice is not one of the installation's");
    if (!canUseVoice(current, caller.email, voice.id)) return fail("this person does not use this voice");
    if (!voice.servers.includes("workspace")) return fail("this voice does not mount the workspace");
    const link = parseLink(url);
    const reasons = "url must be the temporary link a Google tool of yours answered with: http://localhost:<port>/attachments/<id>";
    if (!link) return fail(reasons);
    // The hosted account is the one the person reaches; the voice may mount it under its own name or through another entry that points at the same container (a narrowed `keep` list).
    const origin = (entry) => {
      try {
        const { hostname, port } = new URL(entry.transport?.url);
        return entry.transport?.kind === "streamable-http" ? `${hostname}:${port}` : null;
      } catch {
        return null;
      }
    };
    const hosted = hostedOf(current, "google-workspace").filter((entry) => portOf(entry) === link.port && canReachServer(current, caller, entry.name));
    const mounted = (current.servers ?? []).filter((entry) => voice.servers.includes(entry.name) && canReachServer(current, caller, entry.name));
    const server = hosted.find((account) => mounted.some((entry) => origin(entry) !== null && origin(entry) === origin(account)));
    if (!server) return fail(`${reasons}; no Google server this voice mounts is on port ${link.port}`);
    const named = sanitizePath(path);
    if (!named.ok) return fail(named.error);
    let res;
    try {
      res = await fetchImpl(`http://127.0.0.1:${link.port}/attachments/${link.uuid}`, { redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { accept: "*/*" } });
    } catch {
      return fail(`${server.name} did not answer: ask for the file again, the link may have expired`);
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      return fail(`${server.name} answered ${res.status} for that link: ask for the file again, the link may have expired`);
    }
    let buffer;
    try {
      buffer = await readCapped(res, maxBytes);
    } catch {
      return fail(`${server.name} stopped before the file was complete: ask for it again`);
    }
    if (buffer === null) {
      await res.body?.cancel().catch(() => {});
      return fail(`a saved file is capped at ${maxBytes} bytes`);
    }
    if (buffer.length === 0) return fail("the file is empty: nothing was saved");
    const saved = await workspace.save(caller, { path: named.path, buffer, overwrite });
    if (!saved.ok) return fail(saved.error);
    return { ok: true, path: saved.path, size: saved.size, type: typeOf(buffer, saved.path), sha256: createHash("sha256").update(buffer).digest("hex"), ...(saved.previousVersion ? { previousVersion: saved.previousVersion } : {}) };
  };
}
