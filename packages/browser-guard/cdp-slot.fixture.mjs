// Test support for LOR-522, not shipped. A browser profile's CDP port is `939<slot>` (the registry's
// own invariant of the host's Chrome registry), so a test that runs the shim against a
// browser has to sit on one of ten ports, and `node --test` runs the files side by side. Checking
// that a port is free and binding it later races another file doing the same, so a slot is taken by
// creating a lock directory (atomic), kept by the pid that made it, and given back when the test
// ends. A directory whose pid is gone is a crashed test and is taken over.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
};
const free = (port) => new Promise((resolve) => {
  const s = createServer();
  s.once("error", () => resolve(false));
  s.listen(port, "127.0.0.1", () => s.close(() => resolve(true)));
});

/** Waits for a free slot among `slots` and returns `{ slot, port, release }`. */
export async function acquireCdpSlot({ slots = [9, 8, 0], timeoutMs = 120_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    for (const slot of slots) {
      const dir = join(tmpdir(), `assistant-cdp-slot-${slot}`);
      try {
        mkdirSync(dir);
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        let owner = 0;
        try {
          owner = Number(readFileSync(join(dir, "pid"), "utf8"));
        } catch {
          // Being created right now, or left half-made: the next round looks again.
        }
        if (owner && !alive(owner)) rmSync(dir, { recursive: true, force: true });
        continue;
      }
      writeFileSync(join(dir, "pid"), String(process.pid));
      const port = Number(`939${slot}`);
      if (!(await free(port))) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      const release = () => rmSync(dir, { recursive: true, force: true });
      process.once("exit", release);
      return { slot, port, release };
    }
    if (Date.now() > deadline) throw new Error(`no CDP slot among ${slots.join(", ")} became free in ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 250));
  }
}
