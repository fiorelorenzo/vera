// A listener on a Unix socket, for a host service that is reached by a container through a directory it is given (`packages/core/agent-sockets.mjs`), never through a
// network address: a host firewall decides what reaches the host's addresses, and a file is not one of them (LOR-816).
//
// A socket file a service that was killed left behind is removed, since nothing else listens there (one service, one socket); anything that is not a socket at that path is
// never touched. The socket's mode is 0660: the services and the agents' containers are all uid 1000, and nobody else has a reason to connect.
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @param {{ create: () => import("node:http").Server, path: string, mode?: number }} options
 * @returns {Promise<{ path: string, server: import("node:http").Server, close: () => Promise<void> }>} resolves once the socket accepts connections; rejects, naming the path, when it cannot be made.
 */
export function listenOnSocket({ create, path, mode = 0o660 }) {
  // Node answers EACCES, not ENOENT, for a socket in a directory that is not there.
  if (!existsSync(dirname(path))) return Promise.reject(new Error(`cannot listen on ${path}: its directory does not exist (the installer and \`assistant up\` make it)`));
  try {
    if (lstatSync(path).isSocket()) unlinkSync(path);
  } catch (err) {
    if (err.code !== "ENOENT") return Promise.reject(new Error(`cannot listen on ${path}: ${err.message}`));
  }
  const server = create();
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(new Error(`cannot listen on ${path}: ${err.code === "ENOENT" ? "its directory does not exist (the installer and `assistant up` make it)" : err.code === "EACCES" ? "its directory is not writable by this service (it belongs to uid 1000)" : err.message}`));
    server.once("error", onError);
    server.listen(path, () => {
      server.off("error", onError);
      try {
        chmodSync(path, mode);
      } catch (err) {
        return server.close(() => reject(new Error(`cannot listen on ${path}: ${err.message}`)));
      }
      resolve({
        path,
        server,
        close: () => new Promise((done) => {
          server.close(() => done());
          server.closeAllConnections?.();
        }),
      });
    });
  });
}
