// The one definition of a desktop's container (docs/develop/servers/desktop-container.md, "Run"): the workspace service's adapter builds its create body here and the sandbox guard
// (`src/install/docker-guard.mjs`, `DOCKER_GUARD_MODE=sandbox`) judges the same shape, so what the service asks for and what the guard allows cannot drift.
//
// A desktop is one container of the desktop image, as uid 1000, with no capability, no privilege gain, a read-only root, no network interface at all (`NetworkMode: none`) and NO writable
// directory of the host: its documents are a tmpfs, charged to its memory, and the one directory bound into it, read-only, is `desktops/u-<person>/<voice>/<id>/` of the workspace
// directory, which this service alone writes and listens in (`desktop-link.mjs`). No person's folder, home or key is ever part of it.
import { KINDS, MAX_DOCUMENT_BYTES, documentName } from "../../../deploy/desktop-container/document.mjs";
import { SANDBOX_PERSON, SANDBOX_USER, SANDBOX_VOICE, bindOf } from "./sandbox-shape.mjs";

export { documentName };
/** The longest document put into a desktop or read out of it, and the kinds of an empty one, as the desktop's own front holds them. */
export const DESKTOP_DOCUMENT_BYTES = MAX_DOCUMENT_BYTES;
export const DESKTOP_KINDS = KINDS;

export const DESKTOP_LABEL = "com.vera.desktop";
export const DESKTOP_TENANT_LABEL = "com.vera.desktop.tenant";
export const DESKTOP_PERSON_LABEL = "com.vera.desktop.person";
export const DESKTOP_VOICE_LABEL = "com.vera.desktop.voice";
export const DESKTOP_ID_LABEL = "com.vera.desktop.id";
/** The directory of the workspace directory that holds every desktop's own: outside `people/`, so no file tool, Files page or run reaches it, and left out of a backup. */
export const DESKTOP_DIR = "desktops";
/** The directory of the workspace directory that holds what was saved in a desktop and not copied back (`desktop-drafts.mjs`): outside `people/` too, and left out of a backup. */
export const DRAFT_DIR = "drafts";
export const DESKTOP_ID = "[0-9a-f]{32}";
export const DESKTOP_PREFIX = (tenantId) => `vera-desktop-${tenantId}--`;
export const desktopName = ({ tenant, person, voice, id }) => `${DESKTOP_PREFIX(tenant)}${person}--${voice}--${id}`;

/** Where the documents are in the container, in memory, and where the service's socket directory is bound, read-only. */
export const DESKTOP_DOCUMENTS = "/data/documents";
export const DESKTOP_RUN = "/run/desktop";
/** The socket the service listens on in that directory, and the desktop's front connects to (`deploy/desktop-container/entrypoint.mjs`). */
export const DESKTOP_SOCKET = "front.sock";
/** The service's own user, so what a desktop writes is the service's to remove. */
export const DESKTOP_USER = SANDBOX_USER;
export const DESKTOP_PIDS = 512;
export const DESKTOP_NANO_CPUS = 2e9;
const MIB = 1024 ** 2;
export const DESKTOP_TMPFS_BYTES = 256 * MIB;
/** The only places of a desktop that hold what it writes, both in its memory: its temporary files and its documents. */
export const DESKTOP_TMPFS = Object.freeze({
  "/tmp": `rw,nosuid,nodev,size=${DESKTOP_TMPFS_BYTES / MIB}m`,
  [DESKTOP_DOCUMENTS]: `rw,nosuid,nodev,noexec,size=${DESKTOP_TMPFS_BYTES / MIB}m,mode=0700,uid=1000,gid=1000`,
});
export const DESKTOP_TOKEN = /^[0-9a-f]{64}$/;

/** A desktop's own directory, from `desktops/`: what a handle is. */
export const desktopHandle = (person, voice, id) => `u-${person}/${voice}/${id}`;
export const DESKTOP_HANDLE = new RegExp(`^u-(${SANDBOX_PERSON})/(${SANDBOX_VOICE})/(${DESKTOP_ID})$`);

/** The one bind of a desktop, as the daemon sees it: `hostRoot` is the workspace directory on the host. */
export const desktopBinds = (hostRoot, handle) => [bindOf({ from: `${hostRoot}/${DESKTOP_DIR}/${handle}`, to: DESKTOP_RUN, readOnly: true })];

export const desktopLabels = ({ tenant, person, voice, id }) => ({ [DESKTOP_LABEL]: "true", [DESKTOP_TENANT_LABEL]: tenant, [DESKTOP_PERSON_LABEL]: person, [DESKTOP_VOICE_LABEL]: voice, [DESKTOP_ID_LABEL]: id });

/**
 * The create body of one desktop. Only the keys the guard knows are present.
 * @param {{ image: string, tenant: string, person: string, voice: string, id: string, hostRoot: string, token: string, memory: number, pids?: number }} desktop
 *   `memory` in bytes, with no swap, the tmpfs included.
 */
export function desktopCreateBody({ image, tenant, person, voice, id, hostRoot, token, memory, pids = DESKTOP_PIDS }) {
  return {
    Image: image,
    User: DESKTOP_USER,
    Labels: desktopLabels({ tenant, person, voice, id }),
    Env: [`DESKTOP_TOKEN=${token}`],
    HostConfig: {
      Binds: desktopBinds(hostRoot, desktopHandle(person, voice, id)),
      NetworkMode: "none",
      AutoRemove: false,
      Init: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      ReadonlyRootfs: true,
      Tmpfs: { ...DESKTOP_TMPFS },
      PidsLimit: pids,
      Memory: memory,
      MemorySwap: memory,
      NanoCpus: DESKTOP_NANO_CPUS,
      // A crash writes no core file, which would land on the host.
      Ulimits: [{ Name: "core", Soft: 0, Hard: 0 }],
      LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "1" } },
    },
  };
}

// The keys of a create body, which is all the guard allows.
const SAMPLE = desktopCreateBody({ image: "i", tenant: "t", person: "p", voice: "v", id: "0", hostRoot: "/r", token: "", memory: 1 });
export const DESKTOP_TOP_KEYS = new Set(Object.keys(SAMPLE));
export const DESKTOP_HOST_KEYS = new Set(Object.keys(SAMPLE.HostConfig));
