// LOR-798: `up` waits, bounded, for the containers `docker compose up -d` started and that are not ready (a hosted Google account answers its healthcheck about 45 s
// after it starts), because the sync asks the head for their tools: `gws-a exposes no tools after three attempts`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePs, waitForServices } from "./lib/compose-wait.mjs";

const row = (service, state, health = "") => ({ service, state, health });

/** A clock and a `list` that answers the rows of the poll it is on, one poll per `sleep`. */
function clock(polls) {
  let t = 0;
  let poll = 0;
  const log = [];
  return {
    log,
    list: async () => polls[Math.min(poll, polls.length - 1)],
    sleep: async (ms) => {
      t += ms;
      poll += 1;
    },
    now: () => t,
    out: (line) => log.push(line),
    seconds: () => t / 1000,
  };
}

test("a hosted container that is starting is waited for until it is healthy", async () => {
  const c = clock([
    [row("gws-accounts", "running", "starting"), row("watch", "running"), row("mongodb", "running", "healthy")],
    [row("gws-accounts", "running", "starting"), row("watch", "running"), row("mongodb", "running", "healthy")],
    [row("gws-accounts", "running", "healthy"), row("watch", "running"), row("mongodb", "running", "healthy")],
  ]);
  const result = await waitForServices({ list: c.list, sleep: c.sleep, now: c.now, log: c.out, timeoutMs: 180_000, everyMs: 2000 });
  assert.deepEqual(result, { waited: ["gws-accounts"], timedOut: [] });
  assert.equal(c.seconds(), 4);
  assert.equal(c.log.length, 1, "it says once what it waits for");
  assert.match(c.log[0], /waiting for gws-accounts to be ready/);
});

test("the wait is bounded: a container that never gets healthy is reported at the end and the others do not make it wait longer", async () => {
  const c = clock([[row("openwa", "running", "starting"), row("watch", "running")]]);
  const result = await waitForServices({ list: c.list, sleep: c.sleep, now: c.now, timeoutMs: 10_000, everyMs: 2000 });
  assert.deepEqual(result, { waited: ["openwa"], timedOut: ["openwa"] });
  assert.equal(c.seconds(), 10);
});

test("nothing is waited for when every container is settled: healthy, unhealthy, running with no healthcheck, or exited", async () => {
  const c = clock([[row("a", "running", "healthy"), row("b", "running", "unhealthy"), row("c", "running"), row("telegram-login", "exited")]]);
  const result = await waitForServices({ list: c.list, sleep: c.sleep, now: c.now });
  assert.deepEqual(result, { waited: [], timedOut: [] });
  assert.equal(c.seconds(), 0);
});

test("a container that is created or restarting is on its way up too", async () => {
  const c = clock([[row("mongodb", "running", "starting"), row("head-switch", "created"), row("telegram-mcp", "restarting")], [row("mongodb", "running", "healthy"), row("head-switch", "running"), row("telegram-mcp", "running", "healthy")]]);
  const result = await waitForServices({ list: c.list, sleep: c.sleep, now: c.now });
  assert.deepEqual(result, { waited: ["head-switch", "mongodb", "telegram-mcp"], timedOut: [] });
});

test("`docker compose ps --format json` is read as one object per line or as one array", () => {
  const objects = [{ Service: "gws-accounts", State: "running", Health: "starting" }, { Service: "watch", State: "running", Health: "" }];
  const expected = [row("gws-accounts", "running", "starting"), row("watch", "running")];
  assert.deepEqual(parsePs(objects.map((o) => JSON.stringify(o)).join("\n")), expected);
  assert.deepEqual(parsePs(JSON.stringify(objects)), expected);
  assert.deepEqual(parsePs(""), []);
});
