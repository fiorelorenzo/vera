#!/usr/bin/env node
// On a pull request: when a file a person sees changed and no page under `docs/use` or `docs/administer` did, say so. A
// warning and nothing more (`ci.yml`, job `check`): most such changes need no page. Node's own modules, so it runs
// before any install.
//
//   node deploy/ci/docs-reminder.mjs <base ref>

import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** What a person looks at or runs: the head's screens and words, the client on their machine, what reaches their phone and chat. */
const SEEN = /^(apps\/librechat\/(client|packages\/(client|chat))\/src\/|connect\/|src\/services\/notify\/notifications\.mjs$|src\/render\/chat-strings\.mjs$)/;
const TEST = /\.(test|spec)\.[a-z]+$|(^|\/)(__tests__|__mocks__|test|e2e)\//;
const PAGE = /^docs\/(use|administer)\/.+\.md$/;

/** The files a person sees among `changed`, when no page for who uses or administers changed with them. */
export function missingPage(changed) {
  if (changed.some((file) => PAGE.test(file))) return [];
  return changed.filter((file) => SEEN.test(file) && !TEST.test(file));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const base = process.argv[2];
  if (!base) throw new Error("usage: docs-reminder.mjs <base ref>");
  const changed = execFileSync("git", ["diff", "--name-only", "-z", `${base}...HEAD`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  const seen = missingPage(changed);
  if (seen.length) {
    const more = seen.length > 5 ? ` and ${seen.length - 5} more` : "";
    console.log(`::warning title=No page changed::A person sees ${seen.slice(0, 5).join(", ")}${more}, and no page under docs/use or docs/administer changed. Add or update one if what they do or read is different.`);
  }
}
