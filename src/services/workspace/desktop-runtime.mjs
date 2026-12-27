// The Docker adapter of the runtime interface (`runner/runtime.mjs`) for a desktop: a container that stays up, of the body `desktop-shape.mjs` builds, reached only through the Unix
// socket its front listens on and given files only through its document directory (docs/develop/servers/desktop-container.md). Both are directories made for it alone under
// `desktops/` of the workspace directory, removed with it. Everything in them is the desktop's to write and is treated as hostile: no link is followed, the socket is checked to be a
// socket and connected to through the descriptor that checked it, and reading is bounded.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rmdir } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { defineRuntime } from "../../../runner/runtime.mjs";
import {
  DESKTOP_DIR, DESKTOP_DIRS, DESKTOP_DISK_ENTRIES, DESKTOP_DOCUMENT_BYTES, DESKTOP_HANDLE, DESKTOP_ID_LABEL, DESKTOP_KINDS, DESKTOP_LABEL,
  DESKTOP_PERSON_LABEL, DESKTOP_PIDS, DESKTOP_SOCKET, DESKTOP_TENANT_LABEL, DESKTOP_VOICE_LABEL, desktopCreateBody, desktopHandle, desktopName, documentName,
} from "./desktop-shape.mjs";
import { removeTree } from "./workspace.mjs";

/** Linux's `O_PATH`, which Node names no constant for: a descriptor that only names a file, a socket among them. */
const O_PATH = 0o10000000;
const WALK_DEPTH = 8;

const gone = (error) => (error.code === "ENOENT" ? null : Promise.reject(error));
const listDir = (dir) => readdir(dir).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));

/**
 * @param {{ client: ReturnType<typeof import("./docker-api.mjs").dockerClient>, root: string, hostRoot: string, tenantId: string }} options
 *   `root` is the workspace directory as this process sees it, `hostRoot` as the daemon does.
 */
export function desktopRuntime({ client, root, hostRoot, tenantId }) {
  const base = join(root, DESKTOP_DIR);

  function parse(handle) {
    const match = DESKTOP_HANDLE.exec(handle);
    if (!match) throw new Error("not a desktop's handle");
    return { person: match[1], voice: match[2], id: match[3] };
  }
  const nameOf = (handle) => desktopName({ tenant: tenantId, ...parse(handle) });
  const dirOf = (handle) => (parse(handle), join(base, handle));

  async function destroy(handle) {
    await client.remove(nameOf(handle));
    const dir = dirOf(handle);
    await removeTree(dir);
    // The voice's and the person's directories go with their last desktop.
    for (const parent of [dirname(dir), dirname(dirname(dir))]) {
      if (await rmdir(parent).then(() => false, () => true)) break;
    }
  }

  /** The bytes a directory holds on disk, never entering a link: `Infinity` when something cannot be read or there is too much to count. */
  async function walk(dir, seen, depth = 0) {
    // Read through a descriptor that followed no link, so a directory swapped for one meanwhile is not entered.
    const at = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch(gone);
    if (!at) return;
    try {
      for (const entry of await readdir(`/proc/self/fd/${at.fd}`, { withFileTypes: true })) {
        const path = `/proc/self/fd/${at.fd}/${entry.name}`;
        if ((seen.entries += 1) > DESKTOP_DISK_ENTRIES || depth >= WALK_DEPTH) seen.bytes = Infinity;
        if (seen.bytes === Infinity) return;
        if (entry.isDirectory()) await walk(path, seen, depth + 1);
        else seen.bytes += ((await lstat(path).catch(gone))?.blocks ?? 0) * 512;
      }
    } finally {
      await at.close();
    }
  }

  return defineRuntime(
    { service: true, sweep: true, call: true, files: true, outbound: [], takes: ["name", "image", "env", "secrets", "limits"], limits: ["memory", "pids"], secrets: ["DESKTOP_TOKEN"] },
    {
      /** `name` is the voice; `env` says what is opened: `DESKTOP_DOCUMENT` (a file `put` before `start`) or `DESKTOP_APP`. */
      async create({ owner, name: voice, image, env = {}, secrets = {}, limits }) {
        const { DESKTOP_DOCUMENT: document, DESKTOP_APP: app, ...rest } = env;
        const id = randomBytes(16).toString("hex");
        const handle = desktopHandle(owner.person, voice, id);
        if (owner.use !== "desktop" || !DESKTOP_HANDLE.test(handle)) throw new Error("a desktop belongs to a person and a voice");
        if (Object.keys(rest).length > 0 || (document === undefined) === (app === undefined) || (document === undefined ? !DESKTOP_KINDS.includes(app) : !documentName(document))) {
          throw new Error("a desktop opens one document of its own, or an empty one");
        }
        const dir = dirOf(handle);
        await mkdir(base, { recursive: true, mode: 0o700 });
        await mkdir(dirname(dir), { recursive: true });
        await mkdir(dir);
        try {
          for (const part of Object.keys(DESKTOP_DIRS)) {
            await mkdir(join(dir, part));
            // The container's user writes here; nothing but the service and that desktop reaches it.
            await chmod(join(dir, part), 0o777);
          }
          await client.create(nameOf(handle), desktopCreateBody({ image, tenant: tenantId, person: owner.person, voice, id, hostRoot, token: secrets.DESKTOP_TOKEN, document, app, memory: limits.memory, pids: limits.pids ?? DESKTOP_PIDS }));
        } catch (error) {
          await destroy(handle).catch(() => {});
          throw error;
        }
        return handle;
      },
      start: (handle) => client.start(nameOf(handle)),
      async exited(handle) {
        const name = nameOf(handle);
        const info = await client.inspect(name);
        if (info?.State?.Running) return null;
        const output = info ? await client.logs(name, { tailBytes: 2048 }) : null;
        return { name, tail: output?.stderr.toString("utf8") ?? "" };
      },
      /** The name is made of ids, never too long for the daemon. */
      nameLimit: () => null,
      destroy,
      /** Every desktop of this tenant there is anything of: a container the daemon holds, or a directory left without one. */
      async list() {
        const held = await client.listed(`${DESKTOP_LABEL}=true`, `${DESKTOP_TENANT_LABEL}=${tenantId}`);
        const handles = new Set(held.map(({ Labels: l }) => desktopHandle(l[DESKTOP_PERSON_LABEL], l[DESKTOP_VOICE_LABEL], l[DESKTOP_ID_LABEL])));
        for (const person of await listDir(base)) {
          for (const voice of await listDir(join(base, person))) {
            for (const id of await listDir(join(base, person, voice))) handles.add(`${person}/${voice}/${id}`);
          }
        }
        return [...handles].filter((handle) => DESKTOP_HANDLE.test(handle));
      },

      async call(handle, { method = "GET", path, headers = {}, body, signal }) {
        // The socket is pinned by a descriptor that follows no link, checked to be a socket and connected to through that descriptor, so what the desktop puts in its place
        // afterwards changes nothing. That name is also short whatever the workspace's path, which a Unix socket's must be (107 bytes).
        const at = await open(join(dirOf(handle), "sock", DESKTOP_SOCKET), O_PATH | constants.O_NOFOLLOW).catch(() => null);
        const found = at && (await at.stat());
        if (!found?.isSocket()) {
          await at?.close();
          throw new Error("the desktop's front is not there");
        }
        return new Promise((resolve, reject) => {
          // No agent: a pooled connection would be keyed by the descriptor's number, which the next desktop's socket reuses.
          const req = request({ socketPath: `/proc/self/fd/${at.fd}`, method, path, headers, signal, agent: false }, resolve);
          req.on("error", reject);
          req.on("close", () => {
            at.close().catch(() => {});
            // An answer that switches protocols closes the connection with neither a response nor an error.
            reject(new Error("the desktop's front did not answer"));
          });
          req.end(body);
        });
      },

      async put(handle, name, bytes) {
        if (!documentName(name) || bytes.length > DESKTOP_DOCUMENT_BYTES) throw new Error("not a document a desktop takes");
        // `wx` never writes over what is there, a link included.
        const file = await open(join(dirOf(handle), "documents", name), "wx", 0o666);
        try {
          await file.writeFile(bytes);
          await file.chmod(0o666);
        } finally {
          await file.close();
        }
      },
      async read(handle, name, { maxBytes = DESKTOP_DOCUMENT_BYTES } = {}) {
        if (!documentName(name)) return null;
        const file = await open(join(dirOf(handle), "documents", name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
        if (!file) return null;
        try {
          const st = await file.stat();
          // A second name may be a file of somewhere else.
          if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) return null;
          const buffer = Buffer.alloc(st.size);
          let read = 0;
          while (read < buffer.length) {
            const { bytesRead } = await file.read(buffer, read, buffer.length - read, read);
            if (bytesRead === 0) break;
            read += bytesRead;
          }
          return buffer.subarray(0, read);
        } finally {
          await file.close();
        }
      },
      async used(handle) {
        const seen = { entries: 0, bytes: 0 };
        for (const part of Object.keys(DESKTOP_DIRS)) await walk(join(dirOf(handle), part), seen).catch(() => (seen.bytes = Infinity));
        return seen.bytes;
      },
    },
  );
}
