// `veractl export`: what it asks the head, what lands on the machine and who can read it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PASSPHRASE_ENV, runExportCommand } from "./export-cli.mjs";

const head = (asked) => async (_cmd, args) => {
  asked.push(args);
  if (args[0] === "cp") writeFileSync(args[2], "the archive", { mode: 0o644 });
  return { stdout: args[0] === "exec" ? `noise\nVERA_RESULT ${JSON.stringify({ ref: "r1", file: "/app/exports/r1.zip" })}\n` : "", stderr: "" };
};

test("the archive lands readable by its owner alone, and the installation keeps none", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "export-cli-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const asked = [];
  assert.equal(await runExportCommand(["--root", "/srv/vera", "--out", out, "--person", "ada@example.com"], { exec: head(asked), log: () => {} }), 0);
  const [name] = readdirSync(out);
  assert.match(name, /^vera-person-.*\.zip$/);
  assert.equal(statSync(join(out, name)).mode & 0o777, 0o600);
  assert.deepEqual(asked.at(-1).slice(-2), ["--drop", "r1"]);
  assert.ok(asked[0].includes("ada@example.com"));
});

test("asked to encrypt, what is written opens with openssl and nothing is left in the clear", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "export-cli-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const env = { [PASSPHRASE_ENV]: "a long passphrase" };
  assert.equal(await runExportCommand(["--out", out, "--encrypt"], { env, exec: head([]), log: () => {} }), 0);
  const [name, ...others] = readdirSync(out);
  assert.equal(others.length, 0);
  assert.match(name, /\.zip\.enc$/);
  assert.doesNotMatch(readFileSync(join(out, name), "latin1"), /the archive/);
  const plain = execFileSync("openssl", ["enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "600000", "-md", "sha256", "-in", join(out, name), "-pass", "pass:a long passphrase"]);
  assert.equal(plain.toString(), "the archive");
});

test("a run that fails or is interrupted leaves no copy behind, in the clear or half encrypted", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "export-cli-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const env = { [PASSPHRASE_ENV]: "a long passphrase" };
  const during = (end) => async (cmd, args) => {
    if (args[0] !== "cp") return head([])(cmd, args);
    writeFileSync(args[2], "half of the archive");
    return end();
  };
  assert.equal(await runExportCommand(["--out", out, "--encrypt"], { env, exec: during(() => Promise.reject(new Error("no space"))), log: () => {} }), 1);
  assert.deepEqual(readdirSync(out), []);

  for (const [signal, code] of [["SIGHUP", 129], ["SIGINT", 130], ["SIGTERM", 143]]) {
    const exits = [];
    let left;
    const interrupted = during(() => {
      process.emit(signal);
      left = readdirSync(out);
      throw new Error("the process would be gone");
    });
    await runExportCommand(["--out", out], { exec: interrupted, exit: (status) => exits.push(status), log: () => {} });
    assert.deepEqual([exits, left], [[code], []], signal);
  }
});
