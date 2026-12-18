// A directory read through a throwaway container that the guard in front of the engine refuses is an error to report, not a directory with nothing in it
// (a backup would otherwise leave the credentials out of the copy and say it had finished).
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createDocker } from "./docker.mjs";

/** A `spawn` whose child exits with `code` after writing `stdout` and `stderr`. */
const fakeSpawn = ({ code, stdout = "", stderr = "" }) => () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  setImmediate(() => {
    child.stdout.end(stdout);
    child.stderr.end(stderr);
    setImmediate(() => child.emit("close", code, null));
  });
  return child;
};

test("a guard's refusal of the read is thrown with what it said, and a directory that is not there is still an empty answer", async () => {
  const refused = createDocker({ spawn: fakeSpawn({ code: 125, stderr: "docker: Error response from daemon: docker-guard: mount source /srv/x is not the backup directory the owner configured." }) });
  await assert.rejects(refused.pathsPresent("/srv/x", "services:test", ["a"]), /reading \/srv\/x was refused: .*docker-guard/);
  const absent = createDocker({ spawn: fakeSpawn({ code: 125, stderr: "docker: Error response from daemon: invalid mount config for type \"bind\": bind source path does not exist: /srv/y" }) });
  assert.deepEqual(await absent.pathsPresent("/srv/y", "services:test", ["a"]), []);
  const there = createDocker({ spawn: fakeSpawn({ code: 0, stdout: "a\nb\n" }) });
  assert.deepEqual(await there.pathsPresent("/srv/z", "services:test", ["a", "b", "c"]), ["a", "b"]);
});

/** A child that closes its stdout, then exits `lateMs` later; `kills` collects what it was sent. */
const lateExit = (kills, lateMs, stdout = "bytes") => () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.killed = false;
  child.kill = (signal) => {
    kills.push(signal);
    child.killed = true;
    setImmediate(() => child.emit("close", null, signal));
  };
  setImmediate(() => child.stdout.end(stdout));
  setTimeout(() => {
    child.exitCode = 0;
    child.emit("close", 0, null);
  }, lateMs);
  return child;
};

test("a source that was read to its end is not killed while its process is still exiting, and one abandoned half way is", async () => {
  const kills = [];
  const whole = createDocker({ spawn: lateExit(kills, 30) });
  const got = [];
  for await (const chunk of whole.source(["x"], "reading x")) got.push(String(chunk));
  assert.equal(got.join(""), "bytes");
  assert.deepEqual(kills, [], "its exit 0 is its answer");

  const half = createDocker({ spawn: lateExit(kills, 1000, "a long answer") });
  for await (const chunk of half.source(["x"], "reading x")) {
    void chunk;
    break;
  }
  assert.deepEqual(kills, ["SIGTERM"], "a reader that stops early ends the process");
});

test("a container's health is what its check says, and `none` for one with no check or no such container", async () => {
  assert.equal(await createDocker({ spawn: fakeSpawn({ code: 0, stdout: "healthy\n" }) }).healthOf("vera-hindsight"), "healthy");
  assert.equal(await createDocker({ spawn: fakeSpawn({ code: 0, stdout: "none\n" }) }).healthOf("vera-hindsight"), "none");
  assert.equal(await createDocker({ spawn: fakeSpawn({ code: 1, stderr: "Error: No such container" }) }).healthOf("vera-hindsight"), "none");
});
