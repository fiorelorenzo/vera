// True while a run's supervisor process is there: its pid, and that pid still being a supervisor and not something the kernel gave the number to since.
// Read by the reaper (nothing is removed under a live supervisor) and by the person's stop (`stopRun`, dispatch.mjs): the two must agree on what "there" means.
import { readFileSync } from "node:fs";

export function supervisorAlive(record) {
  const pid = Number(record?.supervisorPid);
  if (!pid) return false;
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("worker-supervisor");
  } catch {
    return false;
  }
}
