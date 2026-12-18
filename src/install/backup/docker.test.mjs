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

test("the state of a container is its status and the image it was created from; a missing one is null, and a refusal or a dead engine is an error and not a missing container", async () => {
  assert.deepEqual(await createDocker({ spawn: fakeSpawn({ code: 0, stdout: "exited\tghcr.io/x/hindsight:1.2.1@sha256:abc\n" }) }).stateOf("vera-hindsight"), { status: "exited", image: "ghcr.io/x/hindsight:1.2.1@sha256:abc" });
  assert.equal(await createDocker({ spawn: fakeSpawn({ code: 1, stderr: "Error: No such container: vera-hindsight" }) }).stateOf("vera-hindsight"), null);
  await assert.rejects(createDocker({ spawn: fakeSpawn({ code: 1, stderr: "Error response from daemon: docker-guard: container vera-hindsight is not one this service reads" }) }).stateOf("vera-hindsight"), /reading the state of vera-hindsight failed.*docker-guard/);
  await assert.rejects(createDocker({ spawn: fakeSpawn({ code: 1, stderr: "Cannot connect to the Docker daemon" }) }).stateOf("vera-hindsight"), /failed/);
});

test("a tar that exits 1 (a file changed while it was read) is accepted and tells the reader; one that exits 2 fails", async () => {
  const codes = [];
  const read = async (code) => {
    const docker = createDocker({ spawn: fakeSpawn({ code, stdout: "tar bytes" }) });
    for await (const _ of docker.tarVolumeOut("vera_openwa-data", "services:test", { onExit: (c) => codes.push(c) })) void _;
  };
  await read(0);
  await read(1);
  assert.deepEqual(codes, [0, 1]);
  await assert.rejects(read(2), /reading the volume vera_openwa-data failed \(exit 2\)/);
  assert.deepEqual(codes, [0, 1], "a failure is thrown, not reported as a warning");
});
