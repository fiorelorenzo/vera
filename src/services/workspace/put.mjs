// `POST /v1/put`: where the head puts a file of the conversation (one the person uploaded in the chat) into the calling voice's folder
// (docs/develop/servers/workspace.md, "Files between the chat and the workspace"; the head's side is `api/server/services/mcpWorkspaceChat.js`).
//
//   POST /v1/put?path=<relative path>[&overwrite=1]     the raw bytes as the body; answers { ok, path, size, type, sha256, previousVersion? }
//
// The bytes go from LibreChat's file store to here and never through a model. It rides on the service's own loopback port behind the same bearer as the MCP tools and
// asks what `POST /v1/save` asks, minus the browser mount: the head's signed identity (`x-vera-identity`, audience `workspace`) naming the person AND the voice (the one the
// head mapped from the agent whose tool ran), a voice that is one of the installation's, that the person may use and that mounts the `workspace` server. The name is
// sanitised as a browser save's is, a name that is taken is refused unless `overwrite` is set (the old file goes to the trash), and the body is capped at 25 MiB.
import { createHash } from "node:crypto";
import { canUseVoice } from "../../tenant/capabilities.mjs";
import { json, MAX_SAVE_BYTES, readCapped, sanitizePath, typeOf } from "./save.mjs";

/**
 * @param {{ workspace: { save: Function }, authorize: (headers: object) => { ok: boolean, status?: number, reason?: string, caller?: any }, tenant: () => object | null, maxBytes?: number }} deps
 */
export function createPutHandler({ workspace, authorize, tenant, maxBytes = MAX_SAVE_BYTES }) {
  return async (req, res) => {
    const url = new URL(req.url, "http://workspace.invalid");
    if (url.pathname !== "/v1/put") return false;
    const refuse = (status, error) => {
      req.resume();
      json(res, status, { ok: false, error });
      return true;
    };
    if (req.method !== "POST") return refuse(405, "method not allowed");
    const who = authorize(req.headers);
    if (!who.ok) return refuse(who.status ?? 401, who.reason);
    const { caller } = who;
    if (!caller.voice) return refuse(403, "this identity names no voice: a file is put into a voice's folder");
    const current = tenant();
    const voice = current?.voices?.find((entry) => entry.id === caller.voice);
    if (!voice) return refuse(403, "this voice is not one of the installation's");
    if (!canUseVoice(current, caller.email, voice.id)) return refuse(403, "this person does not use this voice");
    if (!voice.servers.includes("workspace")) return refuse(403, "this voice does not mount the workspace");
    const named = sanitizePath(url.searchParams.get("path"));
    if (!named.ok) return refuse(400, named.error);
    const overwrite = url.searchParams.get("overwrite") === "1";
    const buffer = await readCapped(req, res, maxBytes);
    if (buffer === null) return true;
    if (buffer.length === 0) return refuse(400, "the file is empty: nothing was saved");
    const saved = await workspace.save(caller, { path: named.path, buffer, overwrite });
    if (!saved.ok) return refuse(saved.status ?? (/quota/.test(saved.error) ? 507 : 400), saved.error);
    json(res, 200, { ok: true, path: saved.path, size: saved.size, type: typeOf(buffer, saved.path), sha256: createHash("sha256").update(buffer).digest("hex"), ...(saved.previousVersion ? { previousVersion: saved.previousVersion } : {}) });
    return true;
  };
}
