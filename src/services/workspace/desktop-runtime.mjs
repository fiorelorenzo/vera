// The Docker adapter of the runtime interface (`runner/runtime.mjs`) for a desktop: a container that stays up, of the body `desktop-shape.mjs` builds, reached only through the connections
// its front opens to a socket this process listens on (`desktop-link.mjs`). The socket's directory, made for it alone under `desktops/` of the workspace directory and bound read-only,
// is all there is of a desktop on the host: it writes nothing there, so removing it is a plain removal (docs/develop/servers/desktop-container.md).
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readdir, rm, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { defineRuntime } from "../../../runner/runtime.mjs";
import { desktopLink } from "./desktop-link.mjs";
import {
  DESKTOP_DIR, DESKTOP_HANDLE, DESKTOP_ID_LABEL, DESKTOP_LABEL, DESKTOP_PERSON_LABEL, DESKTOP_PIDS, DESKTOP_TENANT_LABEL, DESKTOP_VOICE_LABEL, desktopCreateBody, desktopHandle, desktopName,
} from "./desktop-shape.mjs";

const listDir = (dir) => readdir(dir).catch((error) => (error.code === "ENOENT" ? [] : Promise.reject(error)));

/**
 * @param {{ client: ReturnType<typeof import("./docker-api.mjs").dockerClient>, root: string, hostRoot: string, tenantId: string }} options
 *   `root` is the workspace directory as this process sees it, `hostRoot` as the daemon does.
 */
export function desktopRuntime({ client, root, hostRoot, tenantId }) {
  const base = join(root, DESKTOP_DIR);
  /** The listening end of each desktop made here: one of before this process started has none, and is only removed. */
  const links = new Map();

  function parse(handle) {
    const match = DESKTOP_HANDLE.exec(handle);
    if (!match) throw new Error("not a desktop's handle");
    return { person: match[1], voice: match[2], id: match[3] };
  }
  const nameOf = (handle) => desktopName({ tenant: tenantId, ...parse(handle) });
  const dirOf = (handle) => (parse(handle), join(base, handle));

  async function destroy(handle) {
    const name = nameOf(handle);
    links.get(handle)?.close();
    links.delete(handle);
    await client.remove(name);
    const dir = dirOf(handle);
    await rm(dir, { recursive: true, force: true });
    // The voice's and the person's directories go with their last desktop.
    for (const parent of [dirname(dir), dirname(dirname(dir))]) {
      if (await rmdir(parent).then(() => false, () => true)) break;
    }
  }

  return defineRuntime(
    { service: true, sweep: true, call: true, outbound: [], takes: ["name", "image", "secrets", "limits"], limits: ["memory", "pids"], secrets: ["DESKTOP_TOKEN"] },
    {
      /** `name` is the voice. */
      async create({ owner, name: voice, image, secrets = {}, limits }) {
        const id = randomBytes(16).toString("hex");
        const handle = desktopHandle(owner.person, voice, id);
        if (owner.use !== "desktop" || !DESKTOP_HANDLE.test(handle)) throw new Error("a desktop belongs to a person and an agent");
        const dir = dirOf(handle);
        await mkdir(base, { recursive: true, mode: 0o700 });
        await mkdir(dirname(dir), { recursive: true });
        await mkdir(dir);
        try {
          // The desktop's user may be another than this one: it looks the socket up, and writes nothing (the bind is read-only).
          await chmod(dir, 0o755);
          links.set(handle, await desktopLink(dir));
          await client.create(nameOf(handle), desktopCreateBody({ image, tenant: tenantId, person: owner.person, voice, id, hostRoot, token: secrets.DESKTOP_TOKEN, memory: limits.memory, pids: limits.pids ?? DESKTOP_PIDS }));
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
      async call(handle, options) {
        const link = links.get(handle);
        if (!link) throw new Error("the desktop is gone");
        return link.call(options);
      },
    },
  );
}
