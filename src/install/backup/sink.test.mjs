import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupDirectory, badBackupDir } from "./sink.mjs";

const NAME = "assistant-vera-20261101T030000Z.asbk";
const never = new Proxy({}, { get: () => () => { throw new Error("the engine was asked for a directory this process can write itself"); } });

test("a directory is refused when it is a system one, relative, holds a comma or a colon (a mount option), or is where the installation's keys are", () => {
  assert.match(badBackupDir("/etc/backups"), /system directory/);
  assert.match(badBackupDir("/"), /system directory/);
  assert.match(badBackupDir("/var/lib/docker/volumes"), /system directory/);
  assert.match(badBackupDir("copies"), /absolute/);
  assert.match(badBackupDir("/mnt/a/../b"), /\.\./);
  assert.match(badBackupDir("/mnt/a,readonly"), /spaces, commas, colons/);
  assert.match(badBackupDir("/mnt/a:/etc"), /spaces, commas, colons/);
  assert.match(badBackupDir("/srv/x/.config/assistant/backup", { keepOut: ["/srv/x/.config/assistant"] }), /keeps its keys/);
  assert.equal(badBackupDir("/mnt/offsite/assistant", { keepOut: ["/srv/x/.config/assistant"] }), null);
});

test("a copy is a `.part` until it is whole, and a copy that fails leaves nothing of that name behind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sink-"));
  const d = backupDirectory({ dir, docker: never });
  assert.equal(d.mode, "direct");
  const ok = d.open(NAME);
  ok.stream.end("the bytes");
  assert.deepEqual(await ok.finish(), { bytes: 9 });
  assert.equal(readFileSync(join(dir, NAME), "utf8"), "the bytes");
  assert.ok(!existsSync(join(dir, `${NAME}.part`)));

  const failed = d.open("assistant-vera-20261101T040000Z.asbk");
  failed.stream.write("half of it");
  failed.abort();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(readdirSync(dir), [NAME], "no part and no archive of the failed one");
});

test("only names this product gives a copy are written, listed or removed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sink-"));
  const d = backupDirectory({ dir, docker: never });
  assert.throws(() => d.open("../escape.asbk"), /not a name this product gives/);
  assert.throws(() => d.open("notes.txt"), /not a name this product gives/);
  writeFileSync(join(dir, NAME), "a");
  writeFileSync(join(dir, "assistant-vera-20261102T030000Z.asbk"), "b");
  writeFileSync(join(dir, "keep-me.txt"), "mine");
  mkdirSync(join(dir, "assistant-vera-20261103T030000Z.asbk.d"));
  assert.deepEqual((await d.list()).map((c) => c.name), ["assistant-vera-20261102T030000Z.asbk", NAME], "newest first");
  await d.remove(["keep-me.txt", "../keep-me.txt", NAME]);
  assert.deepEqual(readdirSync(dir).sort(), ["assistant-vera-20261102T030000Z.asbk", "assistant-vera-20261103T030000Z.asbk.d", "keep-me.txt"]);
});

test("a service that sees only its own home writes a directory outside it through a container, never into its own filesystem", async () => {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
  const asked = [];
  const docker = { run: async (args) => { asked.push(args.join(" ")); return { code: 0, stdout: "", stderr: "" }; } };
  const outside = backupDirectory({ dir: elsewhere, docker, image: "services:test", directUnder: [home] });
  assert.equal(outside.mode, "helper");
  assert.equal(await outside.probe(), null);
  assert.match(asked[0], /--user 1000:1000 .*--mount type=bind,src=[^ ]+,dst=\/d /, "a bind mount (it refuses a path that does not exist), as the services' user");
  assert.equal(backupDirectory({ dir: join(home, "backups"), docker: never, image: "services:test", directUnder: [home] }).mode, "direct");
});
