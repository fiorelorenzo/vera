// How much memory the box can still give, and the floor under which nothing heavy is started. The browser broker and the desktops of the
// workspace service both read it: a Chrome or a desktop opened below the floor pushes the box into swap.
import { readFileSync } from "node:fs";

/** `MemAvailable` GB under which a browser or a desktop is not started. `BROWSER_MEMORY_FLOOR_GB` moves it, for a demonstration run. */
export const MEMORY_FLOOR_GB = Number(process.env.BROWSER_MEMORY_FLOOR_GB ?? 1.5);

// `MemAvailable` (not `MemFree`) is the kernel's own estimate of what can be given to a new
// process without swapping: it already folds in reclaimable cache and buffers the way
// `free -h`'s "available" column does, so it does not need a second accounting layered on top.
// It is also the only honest way to size a floor for Chrome (summed RSS counts shared memory once per process).
export function readAvailableMemoryGB() {
  const meminfo = readFileSync("/proc/meminfo", "utf8");
  const match = /^MemAvailable:\s+(\d+) kB$/m.exec(meminfo);
  if (!match) throw new Error("/proc/meminfo has no MemAvailable line");
  return Number(match[1]) / 1024 / 1024;
}
