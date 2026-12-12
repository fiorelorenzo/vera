// Test support, not shipped. A fake debugging port or a real Chrome is started by a child (a fake `chrome-devtools-mcp`, `chrome --remote-debugging-port`)
// and the shim derives the port from the `--browserUrl` it is given, so the test has to know the number before the child binds it. Between the check here
// and the child's bind the port is free for anyone, so it is drawn below the kernel's ephemeral range (Linux hands out 32768 to 60999 to every `listen(0)`
// and every outgoing connection): a port the kernel gave this check would be the next one it gives another test's server, which is how a concurrent file
// took the port first and the child died on `EADDRINUSE`. Below that range only other callers of this function draw, at random, from some twelve thousand.
// (A fixed range such as 939x made `node --test`'s concurrent files fight over `EADDRINUSE`.)
import { createServer } from "node:net";

const LOW = 20000;
const HIGH = 32767;

function bindable(port) {
  return new Promise((resolve) => {
    const server = createServer();
    server.unref();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

/** A loopback TCP port nobody holds now, outside the range the kernel gives `listen(0)`. */
export async function freePort() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const port = LOW + Math.floor(Math.random() * (HIGH - LOW + 1));
    if (await bindable(port)) return port;
  }
  throw new Error(`no free loopback port between ${LOW} and ${HIGH} after 50 tries`);
}
