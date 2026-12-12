// The memory section of a worker's brief (LOR-644, LOR-638): when to recall, what to retain, whose archive it is and where a fact for
// the group goes. Pure, so a test can read it without a tenant or a run.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MEMORY_PROMPT_FILE = join(dirname(fileURLToPath(import.meta.url)), "dispatch-memory-section.md");

/**
 * The section, or nothing when the run has no archive (the tenant has no personal memory server, or its memory feature is off).
 * The worker's memory tools are scoped to the archive of the person who dispatched the run, so the brief names no bank.
 * @param {boolean} active
 */
export function renderMemorySection(active) {
  if (!active) return "";
  return `${readFileSync(MEMORY_PROMPT_FILE, "utf8").trimEnd()}\n\n`;
}
