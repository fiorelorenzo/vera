// The one definition of a desktop's container (docs/develop/servers/desktop-container.md, "Run"): the workspace service's adapter builds its create body here and the sandbox guard
// (`src/install/docker-guard.mjs`, `DOCKER_GUARD_MODE=sandbox`) judges the same shape, so what the service asks for and what the guard allows cannot drift.
//
// A desktop is one container of the desktop image, as uid 1000, with no capability, no privilege gain, a read-only root, no network interface at all (`NetworkMode: none`), and two
// directories made for it alone, under `desktops/u-<person>/<voice>/<id>/` of the workspace directory: the one with its document at `/data/documents` and the one its front listens in,
// on a Unix socket, at `/run/desktop`. No person's folder, home or key is ever part of it.
import { SANDBOX_PERSON, SANDBOX_USER, SANDBOX_VOICE, bindOf } from "./sandbox-shape.mjs";

export const DESKTOP_LABEL = "com.vera.desktop";
export const DESKTOP_TENANT_LABEL = "com.vera.desktop.tenant";
export const DESKTOP_PERSON_LABEL = "com.vera.desktop.person";
export const DESKTOP_VOICE_LABEL = "com.vera.desktop.voice";
export const DESKTOP_ID_LABEL = "com.vera.desktop.id";
/** The directory of the workspace directory that holds every desktop's own: outside `people/`, so no file tool, Files page or run reaches it, and left out of a backup. */
export const DESKTOP_DIR = "desktops";
export const DESKTOP_ID = "[0-9a-f]{32}";
export const DESKTOP_PREFIX = (tenantId) => `vera-desktop-${tenantId}--`;
export const desktopName = ({ tenant, person, voice, id }) => `${DESKTOP_PREFIX(tenant)}${person}--${voice}--${id}`;

/** Where the two directories are in the container, and their names under the desktop's own. */
export const DESKTOP_DOCUMENTS = "/data/documents";
export const DESKTOP_RUN = "/run/desktop";
export const DESKTOP_DIRS = Object.freeze({ documents: DESKTOP_DOCUMENTS, sock: DESKTOP_RUN });
/** The front's socket in `sock/` (`deploy/desktop-container/entrypoint.mjs` listens on it). */
export const DESKTOP_SOCKET = "front.sock";
/** The service's own user, so what a desktop writes is the service's to remove. */
export const DESKTOP_USER = SANDBOX_USER;
export const DESKTOP_PIDS = 512;
export const DESKTOP_NANO_CPUS = 2e9;
const MIB = 1024 ** 2;
export const DESKTOP_TMPFS_BYTES = 256 * MIB;
export const DESKTOP_TMPFS_OPTIONS = `rw,nosuid,nodev,size=${DESKTOP_TMPFS_BYTES / MIB}m`;
/**
 * The disk of a desktop, which Docker cannot bound for a bind mount on a plain host: the kernel holds each file to `DESKTOP_FILE_BYTES` (`RLIMIT_FSIZE`), and the service measures the two
 * directories while it is open and closes it past `DESKTOP_DISK_BYTES` or `DESKTOP_DISK_ENTRIES`. What is written between two measurements is not bounded.
 */
export const DESKTOP_FILE_BYTES = 200 * MIB;
export const DESKTOP_DISK_BYTES = 500 * MIB;
export const DESKTOP_DISK_ENTRIES = 2000;
/** The longest document put into a desktop or read out of it, the cap of a file saved into the workspace. */
export const DESKTOP_DOCUMENT_BYTES = 25 * MIB;
/** The kinds of an empty document (`deploy/desktop-container/document.mjs`). */
export const DESKTOP_KINDS = Object.freeze(["writer", "calc", "impress"]);
export const DESKTOP_TOKEN = /^[0-9a-f]{64}$/;

/** Whether `name` is one plain file of a desktop's document directory: no path, no hidden name, no control character. */
export const documentName = (name) => typeof name === "string" && Buffer.byteLength(name) <= 200 && /^[^./\\\p{Cc}][^/\\\p{Cc}]*$/u.test(name);

/** A desktop's own directory, from `desktops/`: what a handle is. */
export const desktopHandle = (person, voice, id) => `u-${person}/${voice}/${id}`;
export const DESKTOP_HANDLE = new RegExp(`^u-(${SANDBOX_PERSON})/(${SANDBOX_VOICE})/(${DESKTOP_ID})$`);

/** The two binds of a desktop, as the daemon sees them: `hostRoot` is the workspace directory on the host. */
export const desktopBinds = (hostRoot, handle) => Object.entries(DESKTOP_DIRS).map(([dir, to]) => bindOf({ from: `${hostRoot}/${DESKTOP_DIR}/${handle}/${dir}`, to }));

export const desktopLabels = ({ tenant, person, voice, id }) => ({ [DESKTOP_LABEL]: "true", [DESKTOP_TENANT_LABEL]: tenant, [DESKTOP_PERSON_LABEL]: person, [DESKTOP_VOICE_LABEL]: voice, [DESKTOP_ID_LABEL]: id });

/**
 * The create body of one desktop. Only the keys the guard knows are present.
 * @param {{ image: string, tenant: string, person: string, voice: string, id: string, hostRoot: string, token: string, document?: string, app?: string, memory: number, pids?: number }} desktop
 *   `document` a file of its document directory to open, else `app` the kind of an empty one; `memory` in bytes, with no swap.
 */
export function desktopCreateBody({ image, tenant, person, voice, id, hostRoot, token, document, app, memory, pids = DESKTOP_PIDS }) {
  return {
    Image: image,
    User: DESKTOP_USER,
    Labels: desktopLabels({ tenant, person, voice, id }),
    Env: [`DESKTOP_TOKEN=${token}`, document === undefined ? `DESKTOP_APP=${app}` : `DESKTOP_DOCUMENT=${document}`],
    HostConfig: {
      Binds: desktopBinds(hostRoot, desktopHandle(person, voice, id)),
      NetworkMode: "none",
      AutoRemove: false,
      Init: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": DESKTOP_TMPFS_OPTIONS },
      PidsLimit: pids,
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: DESKTOP_NANO_CPUS,
      Ulimits: [{ Name: "fsize", Soft: DESKTOP_FILE_BYTES, Hard: DESKTOP_FILE_BYTES }],
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "1" } },
    },
  };
}

// The keys of a create body, which is all the guard allows.
const SAMPLE = desktopCreateBody({ image: "i", tenant: "t", person: "p", voice: "v", id: "0", hostRoot: "/r", token: "", app: "writer", memory: 1 });
export const DESKTOP_TOP_KEYS = new Set(Object.keys(SAMPLE));
export const DESKTOP_HOST_KEYS = new Set(Object.keys(SAMPLE.HostConfig));
