// The head restarted behind the door: the sequence an update uses to replace it, for a head whose image does not change. The machine is a small model: two heads
// that are up or down and a door that forwards to the one `head-switch/active` names, so a test fails if the door ever names a head that is not answering, which is
// what the 83 probes of 2026-12-17 saw as 502.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRAIN_MS, planRoll, rollHead } from "./lib/head-roll.mjs";
import { HEAD_PORT, NEXT_PORT, readActive, writeSwitch } from "../install/update/head-switch.mjs";

const IMAGE = "vera-librechat:v1-vera.7";
const BASE = ["compose", "-f", "/p/compose.yml", "--project-directory", "/state", "--env-file", "/state/compose.env"];

/** A state directory the way a render leaves it: the compose file of the product, `compose.env` naming the head's image, the door on the head. */
function install({ nextService = true, door = HEAD_PORT } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "head-roll-"));
  const outDir = join(dir, "state");
  mkdirSync(outDir);
  const composeFile = join(dir, "compose.yml");
  writeFileSync(composeFile, `services:\n  api:\n    image: x\n${nextService ? "  api-next:\n    image: y\n" : ""}  head-switch:\n    image: z\n`);
  writeFileSync(join(outDir, "compose.env"), `VERA_ROOT=/r\nLIBRECHAT_IMAGE=${IMAGE}\n`);
  writeSwitch(outDir, door);
  return { dir, outDir, composeFile, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/**
 * What the machine does. `heads` says which of the two are answering; the door forwards to `active`. `docker` calls are recorded with the door's port at that moment, and a
 * call that would cut a request off (restarting the head the door names, reloading the door onto a head that is down) fails the test where it happens.
 */
function machine({ outDir, heads = { [HEAD_PORT]: true, [NEXT_PORT]: false }, running = { "vera-head-switch": true, "vera-librechat-next": false }, nextNeverAnswers = false, openConnections = 0 }) {
  const calls = [];
  const clock = { t: 0 };
  const forwards = () => readActive(outDir);
  const io = {
    run: (cmd, args, options = {}) => {
      assert.equal(cmd, "docker");
      const text = args.join(" ");
      calls.push({ text, door: forwards(), env: options.env?.LIBRECHAT_IMAGE_NEXT });
      if (args[0] === "inspect") return { status: 0, stdout: `${running[args.at(-1)] ?? false}\n` };
      if (text.includes(" up -d --no-deps --force-recreate api-next")) {
        running["vera-librechat-next"] = true;
        heads[NEXT_PORT] = !nextNeverAnswers;
        return { status: 0 };
      }
      if (text.endsWith(" restart api")) {
        assert.notEqual(forwards(), HEAD_PORT, "the head is restarted while the door names it");
        heads[HEAD_PORT] = false;
        // It is answering again once it has started: `wait` sees it.
        return { status: 0 };
      }
      if (args[0] === "exec" && args[1] === "vera-head-switch") {
        assert.equal(heads[forwards()], true, `the door is reloaded onto the head on ${forwards()}, which is not answering`);
        return { status: 0 };
      }
      if (text.endsWith(" rm -sf api-next")) {
        assert.notEqual(forwards(), NEXT_PORT, "the next head is removed while the door names it");
        running["vera-librechat-next"] = false;
        heads[NEXT_PORT] = false;
        return { status: 0 };
      }
      return { status: 0 };
    },
    fetch: async (url, options = {}) => {
      const { port } = new URL(url);
      const answer = (status, head) => ({ status, headers: { get: (name) => (name === "x-vera-head" ? head : null) } });
      if (Number(port) === 3080) return options.headers?.["x-vera-probe"] ? (heads[forwards()] ? answer(200, String(forwards())) : answer(502, null)) : answer(heads[forwards()] ? 200 : 502, null);
      return answer(heads[Number(port)] ? 200 : 502, null);
    },
    sleep: async (ms) => void (clock.t += ms),
    now: () => clock.t,
    procNet: () => ["  sl local_address rem_address st\n", openConnections ? `  sl local_address rem_address st\n${`   0: 0100007F:${HEAD_PORT.toString(16).toUpperCase()} 0100007F:9999 01\n`.repeat(openConnections)}` : ""],
  };
  // `wait` is what `veractl` uses for `/health`: it comes true when the head on that port answers.
  const wait = async (url) => {
    const port = Number(new URL(url).port);
    if (port === HEAD_PORT && !heads[HEAD_PORT] && calls.some((c) => c.text.endsWith(" restart api"))) heads[HEAD_PORT] = true;
    return heads[port] === true;
  };
  return { io, wait, calls, heads, clock };
}

/** What a recorded docker call was for. */
const what = (c) => {
  if (c.text.includes(" up -d ")) return "start the next head";
  if (c.text.startsWith("exec vera-head-switch caddy reload")) return "reload the door";
  if (c.text.startsWith("exec vera-librechat-next ")) return "end the next head's streams";
  if (c.text.startsWith("exec vera-librechat ")) return "end the head's streams";
  if (c.text.endsWith(" restart api")) return "restart the head";
  if (c.text.endsWith(" rm -sf api-next")) return "remove the next head";
  return c.text;
};

test("a roll starts the next head, moves the door to it, restarts the head that was running while the door is elsewhere, moves the door back and removes the next head", async () => {
  const s = install();
  try {
    const m = machine({ outDir: s.outDir });
    const log = [];
    await rollHead({ base: BASE, outDir: s.outDir, image: IMAGE, mode: "roll", wait: m.wait, log: (l) => log.push(l) }, m.io);
    assert.deepEqual(
      m.calls.map((c) => [what(c), c.door]),
      [
        ["start the next head", HEAD_PORT],
        ["reload the door", NEXT_PORT],
        ["end the head's streams", NEXT_PORT],
        ["restart the head", NEXT_PORT],
        ["reload the door", HEAD_PORT],
        ["end the next head's streams", HEAD_PORT],
        ["remove the next head", HEAD_PORT],
      ],
    );
    assert.equal(m.calls[0].env, IMAGE, "the next head runs the head's own image, not whatever an earlier render left in the environment");
    assert.equal(readActive(s.outDir), HEAD_PORT, "the door ends on the head, as an update leaves it");
    assert.equal(m.heads[HEAD_PORT], true);
    assert.equal(m.heads[NEXT_PORT], false);
  } finally {
    s.done();
  }
});

test("a next head that never answers fails the apply before the door has moved or the head has been touched, and is removed", async () => {
  const s = install();
  try {
    const m = machine({ outDir: s.outDir, nextNeverAnswers: true });
    await assert.rejects(rollHead({ base: BASE, outDir: s.outDir, image: IMAGE, mode: "roll", wait: m.wait, log: () => {} }, m.io), /the next head did not answer on 127\.0\.0\.1:3082/);
    assert.equal(readActive(s.outDir), HEAD_PORT);
    assert.equal(m.heads[HEAD_PORT], true, "the head that was answering never stopped");
    assert.ok(!m.calls.some((c) => c.text.endsWith(" restart api") || c.text.includes("caddy reload")));
    assert.ok(m.calls.at(-1).text.endsWith(" rm -sf api-next"));
  } finally {
    s.done();
  }
});

test("a head that does not come back leaves the door on the next head, which answers, and says so", async () => {
  const s = install();
  try {
    const m = machine({ outDir: s.outDir });
    // The restart ends but the head never answers again.
    const wait = async (url) => (Number(new URL(url).port) === NEXT_PORT ? m.wait(url) : false);
    await assert.rejects(rollHead({ base: BASE, outDir: s.outDir, image: IMAGE, mode: "roll", wait, log: () => {} }, m.io), /the restarted head did not answer.*the door stays on the next head, which answers/);
    assert.equal(readActive(s.outDir), NEXT_PORT);
    assert.equal(m.heads[NEXT_PORT], true);
  } finally {
    s.done();
  }
});

test("a roll that stopped with the door on the next head is finished from the restart of the head that was running, without starting another next head", async () => {
  const s = install({ door: NEXT_PORT });
  try {
    const m = machine({ outDir: s.outDir, heads: { [HEAD_PORT]: true, [NEXT_PORT]: true }, running: { "vera-head-switch": true, "vera-librechat-next": true } });
    const plan = await planRoll({ composeFile: s.composeFile, outDir: s.outDir }, m.io);
    assert.deepEqual(plan, { mode: "resume", image: IMAGE });
    await rollHead({ base: BASE, outDir: s.outDir, image: IMAGE, mode: plan.mode, wait: m.wait, log: () => {} }, m.io);
    assert.ok(!m.calls.some((c) => c.text.includes("up -d")), "no second next head");
    assert.equal(readActive(s.outDir), HEAD_PORT);
    assert.equal(m.heads[NEXT_PORT], false);
  } finally {
    s.done();
  }
});

test("what a head is still answering is waited for, for a bounded time, before it is restarted", async () => {
  const s = install();
  try {
    const m = machine({ outDir: s.outDir, openConnections: 2 });
    const log = [];
    await rollHead({ base: BASE, outDir: s.outDir, image: IMAGE, mode: "roll", wait: m.wait, log: (l) => log.push(l) }, m.io);
    assert.ok(m.clock.t >= DRAIN_MS, "the head that was running was given the time");
    assert.match(log.join("\n"), /the head that was running: 2 connection\(s\) are still open after 120 s/);
    assert.equal(readActive(s.outDir), HEAD_PORT);
  } finally {
    s.done();
  }
});

test("the head is restarted in place, as before, when it cannot be rolled: no next head in the compose file, an update in the middle, a door that is stopped or names a head that does not answer", async () => {
  const plain = async (options, change = () => {}) => {
    const s = install(options);
    try {
      const m = machine({ outDir: s.outDir });
      change(s, m);
      return await planRoll({ composeFile: s.composeFile, outDir: s.outDir }, m.io);
    } finally {
      s.done();
    }
  };
  assert.match((await plain({ nextService: false })).plain, /no next head/);
  assert.match((await plain({}, (s) => writeFileSync(join(s.outDir, "image.next"), "vera-librechat:next\n"))).plain, /update is putting a release in place/);
  assert.match((await plain({}, (_s, m) => void (m.io.run = () => ({ status: 1 })))).plain, /door is not running/);
  assert.match((await plain({}, (_s, m) => void (m.heads[HEAD_PORT] = false))).plain, /door does not answer for the head on 3081/);
  assert.match((await plain({ door: NEXT_PORT }, (_s, m) => void (m.heads[NEXT_PORT] = true))).plain, /no next head there/);
  assert.match((await plain({}, (s) => writeFileSync(join(s.outDir, "compose.env"), "VERA_ROOT=/r\n"))).plain, /image is not recorded/);
});

test("a roll for a changed environment recreates the head that was running instead of restarting it", async () => {
  const s = install();
  try {
    const m = machine({ outDir: s.outDir });
    const wait = async (url) => {
      if (m.calls.some((c) => c.text.endsWith(" up -d --no-deps --force-recreate api"))) m.heads[HEAD_PORT] = true;
      return m.wait(url);
    };
    await rollHead({ base: BASE, outDir: s.outDir, image: IMAGE, mode: "roll", recreate: true, wait, log: () => {} }, m.io);
    assert.equal(m.calls.filter((c) => c.text.endsWith(" up -d --no-deps --force-recreate api")).length, 1);
    assert.equal(m.calls.some((c) => c.text.endsWith(" restart api")), false);
  } finally {
    s.done();
  }
});
