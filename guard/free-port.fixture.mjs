// Test support, not shipped. A fake debugging port or a real Chrome is started by a child (a fake `chrome-devtools-mcp`, `chrome --remote-debugging-port`)
// and the shim derives the port from the `--browserUrl` it is given, so the test has to know the number before the child binds it. The kernel hands
// out an ephemeral port: no two test files, and no two suites on one machine, are given the same one at the same moment, and none lands on a port the
// machine itself serves. (A fixed range such as 939x made `node --test`'s concurrent files fight over `EADDRINUSE`.)
import { createServer } from "node:net";

/** A free loopback TCP port, chosen by the kernel. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
