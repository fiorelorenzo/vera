// A compose service whose code checks an identity at run time must be given the public keys. The skills service verified every call of the team skills' API
// with a key it was never mounted, so the Settings area's Skills page answered "identity refused: no identity key" on every installation; the web search
// service, on a plan, could not tell which account was given to it for the same reason.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { SERVICES } from "./service-spec.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const compose = parse(readFileSync(join(ROOT, "deploy/compose/compose.yml"), "utf8"), { merge: true });
const KEY_READERS = new Set(["src/secrets/identity-service.mjs", "src/secrets/identity-key.mjs"]);
// Not followed: read only to render files (the CLI's render, the env render).
const NOT_AT_RUN_TIME = new Set(["src/render/render-env.mjs", "src/cli/lib/render.mjs"]);
// A service that runs the CLI runs one of its commands, and the CLI's entry imports every command: its closure says nothing about that one.
const CLI = "src/cli/bin/veractl.mjs";

/** The product files a script imports, transitively (relative specifiers). */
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
    }
  }
  return seen;
}

const mountsKey = (service) =>
  (service.volumes ?? []).some((volume) => String(volume).endsWith(":/run/vera/identity.d:ro") || /^\$\{VERA_HOME[^}]*\}:\$\{VERA_HOME/.test(String(volume)));

test("every compose service whose code checks an identity is given the public keys", () => {
  const missing = [];
  for (const [name, spec] of Object.entries(SERVICES)) {
    const service = compose.services[name];
    if (!service || !spec.script || spec.script === CLI) continue;
    const reads = [...closure(spec.script)].some((file) => KEY_READERS.has(file));
    if (reads && !mountsKey(service)) missing.push(name);
  }
  assert.deepEqual(missing, []);
});

// The old secret signs a value every service that holds it takes, for as long as an update's window is open.
test("the old secret reaches the head and the services that check it, and no other container", () => {
  const holds = Object.entries(compose.services).filter(([name, service]) => {
    if ((service.volumes ?? []).some((volume) => String(volume).includes("/identity/") && String(volume).includes(".key:"))) return true;
    const fromFile = (service.env_file ?? []).some((file) => String(file).endsWith("secrets.env"));
    const environment = Array.isArray(service.environment) ? service.environment : Object.entries(service.environment ?? {}).map(([key, value]) => `${key}=${value}`);
    return fromFile && !environment.includes("VERA_IDENTITY_KEY=") && name !== "api" && name !== "api-next";
  }).map(([name]) => name);
  const verifiers = Object.keys(compose.services).filter((name) => (compose.services[name].volumes ?? []).some((volume) => String(volume).includes(".keyring:")));
  for (const name of holds) assert.ok(verifiers.includes(name), `${name} holds the old identity secret and checks nothing`);
});
