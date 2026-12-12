import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBrowser, tokenFileName } from "./lib/browser.mjs";
import { parseArgs } from "./lib/args.mjs";
import { CliError } from "./lib/errors.mjs";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "..", "tenant", "tenant.acme.fixture.yaml");

/** A throwaway tenant dir (acme fixture with its browser on, or as it is) and a clients directory (`<root>/creds`, the tenant's files under `acme/`). */
function withTenant(extra, fn) {
  const root = mkdtempSync(join(tmpdir(), "cli-browser-"));
  const raw = readFileSync(FIXTURE, "utf8").replace(/^(\s*)browser: false$/m, extra ? "$1browser: true" : "$&") + (extra ? `\n${extra}\n` : "");
  writeFileSync(join(root, "tenant.yaml"), raw);
  const prev = process.env.ASSISTANT_TENANT_DIR;
  process.env.ASSISTANT_TENANT_DIR = root;
  const after = () => {
    if (prev === undefined) delete process.env.ASSISTANT_TENANT_DIR;
    else process.env.ASSISTANT_TENANT_DIR = prev;
    rmSync(root, { recursive: true, force: true });
  };
  return Promise.resolve(fn(root)).finally(after);
}

const CONTAINER = `containerBrowser:
  secretFile: browser-master
  voices:
    acme:
      port: 19721`;

// The tenant fixture has one voice; the fake adapter below reports two profiles so the
// "every browser" and "only that one" paths are both observable.
const withVoices = (fn) => withTenant(CONTAINER, fn);

function fakeBrowsers() {
  const calls = [];
  return {
    calls,
    profileNames: ["acme", "outpost"],
    // A profile made from Settings is not in `profileNames` and is still a profile of the tenant (LOR-765).
    has: async (name) => ["acme", "outpost", "made-one"].includes(name),
    reset: async ({ name }) => {
      calls.push(["reset", name]);
      return { name, container: name === "acme", profileVolume: true };
    },
    token: (name) => `token-of-${name}`.padEnd(64, "0"),
  };
}

test("parseArgs accepts browser reset and token with --tenant and an optional --voice, and rejects anything else", () => {
  const a = parseArgs(["browser", "reset", "--tenant", "acme", "--voice", "alpha"]);
  assert.equal(a.command, "browser");
  assert.equal(a.subcommand, "reset");
  assert.equal(a.voice, "alpha");
  assert.equal(parseArgs(["browser", "token", "--tenant", "acme"]).subcommand, "token");
  assert.throws(() => parseArgs(["browser", "nuke", "--tenant", "acme"]), CliError);
  assert.throws(() => parseArgs(["browser", "reset"]), /--tenant is required/);
  assert.throws(() => parseArgs(["browser", "reset", "x", "--tenant", "acme"]), /unexpected argument/);
});

test("browser on a tenant whose browser feature is off is refused with exit 2", async () => {
  await withTenant("", async () => {
    await assert.rejects(
      runBrowser({ repoRoot: "/nonexistent", tenant: "acme", subcommand: "reset", out: () => {}, browsers: fakeBrowsers() }),
      (err) => err instanceof CliError && err.exitCode === 2 && /features\.browser is off/.test(err.message),
    );
  });
});

test("reset --voice resets only that browser; an unknown voice is refused before anything is reset", async () => {
  await withVoices(async () => {
    const browsers = fakeBrowsers();
    const lines = [];
    await runBrowser({ repoRoot: "/nonexistent", tenant: "acme", subcommand: "reset", voice: "outpost", out: (l) => lines.push(l), browsers });
    assert.deepEqual(browsers.calls, [["reset", "outpost"]]);
    assert.match(lines[0], /reset outpost: container was absent, profile volume deleted/);

    await assert.rejects(runBrowser({ repoRoot: "/nonexistent", tenant: "acme", subcommand: "reset", voice: "ghost", out: () => {}, browsers }), /no container browser for voice or profile "ghost"/);
    assert.equal(browsers.calls.length, 1);
  });
});

test("reset with no --voice covers every browser of the tenant", async () => {
  await withVoices(async () => {
    const browsers = fakeBrowsers();
    await runBrowser({ repoRoot: "/nonexistent", tenant: "acme", subcommand: "reset", out: () => {}, browsers });
    assert.deepEqual(browsers.calls, [["reset", "acme"], ["reset", "outpost"]]);
  });
});

test("token writes each voice's bearer to a 0600 file in the tenant's credentials directory and never prints it", async () => {
  await withVoices(async (root) => {
    const lines = [];
    await runBrowser({ repoRoot: "/nonexistent", tenant: "acme", subcommand: "token", out: (l) => lines.push(l), clientsDir: join(root, "creds"), browsers: fakeBrowsers() });
    const file = join(root, "creds", "acme", tokenFileName("acme"));
    assert.equal(readFileSync(file, "utf8").trim(), "token-of-acme".padEnd(64, "0"));
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.ok(existsSync(join(root, "creds", "acme", tokenFileName("outpost"))));
    assert.ok(lines.every((l) => !l.includes("token-of-")), "the value is never printed");
    assert.match(lines[0], new RegExp(`credentials: as "${tokenFileName("acme")}"`));
  });
});

test("token --voice names a profile made from Settings and writes its bearer like a voice's", async () => {
  await withVoices(async (root) => {
    await runBrowser({ repoRoot: "/nonexistent", tenant: "acme", subcommand: "token", voice: "made-one", out: () => {}, clientsDir: join(root, "creds"), browsers: fakeBrowsers() });
    assert.equal(readFileSync(join(root, "creds", "acme", tokenFileName("made-one")), "utf8").trim(), "token-of-made-one".padEnd(64, "0"));
    assert.ok(!existsSync(join(root, "creds", "acme", tokenFileName("acme"))), "only the one named");
  });
});
