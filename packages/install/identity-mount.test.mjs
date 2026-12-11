// A compose service whose code reads the head's identity key at run time must be given it. The skills service verified every call of the team skills' API
// with a key it was never mounted, so the Settings area's Skills page answered "identity refused: no identity key" on every installation; the web search
// service, on a plan, could not tell which account was given to it for the same reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { SERVICES } from "./service-spec.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const compose = parse(readFileSync(join(ROOT, "deploy/compose/compose.yml"), "utf8"), { merge: true });
const KEY_READERS = new Set(["packages/core/identity-service.mjs", "packages/core/identity-key.mjs"]);
// Not followed: read only to render files (the CLI's render, the env render), or only when a run asks for a GitHub token (which only dispatch does).
const NOT_AT_RUN_TIME = new Set(["packages/core/render-env.mjs", "packages/cli/lib/render.mjs", "packages/core/github-settings.mjs"]);
// A service that runs the CLI runs one of its commands, and the CLI's entry imports every command: its closure says nothing about that one.
const CLI = "packages/cli/bin/assistant.mjs";

/** The product files a script imports, transitively (relative and `@assistant/<package>/...` specifiers). */
function closure(entry) {
  const seen = new Set();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (seen.has(file) || NOT_AT_RUN_TIME.has(file) || !existsSync(join(ROOT, file))) continue;
    seen.add(file);
    const text = readFileSync(join(ROOT, file), "utf8");
    for (const match of text.matchAll(/(?:^|\s)(?:import|export)[^"'`;]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gm)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      if (spec.startsWith(".")) queue.push(join(dirname(file), spec));
      else if (spec.startsWith("@assistant/")) queue.push(`packages/${spec.slice("@assistant/".length)}`);
    }
  }
  return seen;
}

const mountsKey = (service) =>
  (service.volumes ?? []).some((volume) => String(volume).endsWith(":/run/assistant/identity.key:ro") || /^\$\{ASSISTANT_HOME[^}]*\}:\$\{ASSISTANT_HOME/.test(String(volume)));

test("every compose service whose code reads the identity key is given it", () => {
  const missing = [];
  for (const [name, spec] of Object.entries(SERVICES)) {
    const service = compose.services[name];
    if (!service || !spec.script || spec.script === CLI) continue;
    const reads = [...closure(spec.script)].some((file) => KEY_READERS.has(file));
    if (reads && !mountsKey(service)) missing.push(name);
  }
  assert.deepEqual(missing, []);
});
