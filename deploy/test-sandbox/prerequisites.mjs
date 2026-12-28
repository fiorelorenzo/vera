// What a host test does when the machine lacks something it needs (a binary, a container engine, a socket). A skip that nobody sees
// proves nothing, so the rule is keyed on `CI`: on a machine with `CI` set the missing prerequisite fails the test file, naming
// it; anywhere else the test is skipped with the reason on the report. Use the result as a test's `skip` option:
//
//   test("...", { skip: needsBinary("python3") }, ...)
//   describe("...", { skip: needs("the container engine's socket", () => existsSync("/var/run/docker.sock")) }, ...)
//
// A tier that is not a prerequisite but a choice (a real omp, a real paid service) is `optIn`: it runs when the person names it and
// is skipped, with its reason, otherwise, in CI too.
import { accessSync, constants, existsSync } from "node:fs";
import path from "node:path";

export const inCi = (env = process.env) => Boolean(env.CI) && !/^(?:0|false)$/i.test(env.CI);

/** Whether `name` is an executable on PATH, without starting anything. */
export function hasBinary(name, env = process.env) {
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    try {
      accessSync(path.join(dir, name), constants.X_OK);
      return true;
    } catch {
      // not in this directory
    }
  }
  return false;
}

/** `false` when `present` (a boolean or a function that answers one) holds; otherwise the skip reason, or, in CI, a thrown error: the file fails and says what is missing. */
export function needs(what, present, env = process.env) {
  if (typeof present === "function" ? present() : present) return false;
  if (inCi(env)) throw new Error(`missing prerequisite in CI: ${what}. A test that needs it must not be skipped there.`);
  return `missing prerequisite: ${what}`;
}

export const needsBinary = (name, env = process.env) => needs(`${name} on PATH`, () => hasBinary(name, env), env);
/** The workspace's walk and removal of folders (`src/shared/tree.mjs`) goes through `/proc/self/fd`, which only Linux has. */
export const needsProc = (env = process.env) => needs("Linux with /proc mounted (/proc/self/fd), which the walk over a folder goes through", () => existsSync("/proc/self/fdinfo"), env);

/** `false` when `variable` is set; otherwise the reason this tier is off. Never fails: the tier is chosen, not required. */
export const optIn = (variable, what, env = process.env) => (env[variable] ? false : `opt-in tier, off: set ${variable} to ${what}`);
