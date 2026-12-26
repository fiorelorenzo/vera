// The Unix sockets of the compose install: how a container reaches a service of the host.
//
// A service of the host's network namespace (the memory gate) used to listen on the gateway address of a docker bridge for the containers on it. A host
// firewall (UFW's default is "deny incoming") drops every packet from a container to the host's own addresses, the gateway included, so those paths were dead on
// any server that has one. A Unix socket in a directory the container is given is a file, not a packet to the host, and no firewall rule has a say in it:
//
//   <root>/run/sockets/memory/   Hindsight's model relay (the gate's process). The `hindsight-relay` service forwards a port of Hindsight's bridge to it.
//   <root>/run/sockets/sandbox/  The sandbox egress service's control socket (the workspace service asks it for a person's socket) and one directory `u-<id>` per person with that person's
//                                egress socket in it, the only part of this directory a sandbox run is given, read-only (`src/services/sandbox-egress`, docs/develop/servers/workspace.md).
//
// The directories belong to uid 1000, as every service does; the installer and `veractl up` make them (`ensureSocketDirs`).
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";

/** Where Hindsight's socket directory is, for the process that listens in it. */
export const MEMORY_SOCKETS_ENV = "VERA_MEMORY_SOCKETS";
/** Where the sandbox egress service's directory is: for it and the workspace service (at that path in their containers), and for the sandbox guard, which names the same path on the host. */
export const SANDBOX_SOCKETS_ENV = "VERA_SANDBOX_SOCKETS";

/** Hindsight's model relay: the socket the gate's process listens on, and the port of Hindsight's bridge the `hindsight-relay` service answers on. */
export const HINDSIGHT_RELAY = Object.freeze({ socket: "model-relay.sock", port: 8334, what: "Hindsight's model relay (the memory gate)" });

/** The socket directories of an installation under `root` (`VERA_ROOT`). */
export const socketDirsOf = (root) => ({ memory: join(root, "run", "sockets", "memory"), sandbox: join(root, "run", "sockets", "sandbox") });

/**
 * Makes the socket directories under `root` (readable by anyone who may open them, writable by the owner alone: only uid 1000 listens, and a socket's own mode says who
 * connects). A directory docker would otherwise create for a bind mount is root's, and no service could make a socket in it.
 * @returns {{ memory: string, sandbox: string }}
 */
export function ensureSocketDirs(root) {
  const dirs = socketDirsOf(root);
  for (const dir of Object.values(dirs)) {
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    try {
      chmodSync(dir, 0o755);
    } catch {
      // not ours to change (made by another user): what matters is that it exists and the services can write in it, which the services themselves say
    }
  }
  return dirs;
}
