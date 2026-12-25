import { test } from "node:test";
import assert from "node:assert/strict";
import { createMachineNotify, MAX_PER_HOUR } from "./machine-notify.mjs";
import { notificationsIn } from "../notify/notifications.mjs";

const ADA = { userId: "u-ada" };

function setup(outcome = { sent: 1 }) {
  const pushes = [];
  const clock = { at: 1_000_000 };
  const { send } = createMachineNotify({ push: async (payload, to) => (pushes.push({ ...payload, ...to }), outcome), words: () => notificationsIn("en"), now: () => clock.at });
  return { send, pushes, clock };
}

test("a notification reaches its person alone, opens with the machine's name and opens a page of the app", async () => {
  const { send, pushes } = setup();
  assert.equal((await send({ machine: "laptop", name: "Work laptop", title: "Build finished", link: "/artifacts/report" }, ADA)).status, 200);
  assert.equal(pushes[0].userId, "u-ada");
  assert.deepEqual([pushes[0].from, pushes[0].text], ["Work laptop: done", "Build finished."]);
  assert.equal(pushes[0].path, "/artifacts/report");
});

test("progress is taken and pushed to nobody; a problem is pushed", async () => {
  const { send, pushes } = setup();
  assert.deepEqual((await send({ machine: "laptop", title: "3 of 7", class: "progress" }, ADA)).body, { ok: true, sent: 0 });
  assert.equal(pushes.length, 0);
  await send({ machine: "laptop", title: "disk full", class: "problem" }, ADA);
  assert.deepEqual([pushes[0].from, pushes[0].text], ["laptop: problem", "Disk full."]);
});

test("an address elsewhere, an unknown class and a flood are refused", async () => {
  const { send, pushes, clock } = setup();
  for (const bad of [{ link: "https://example.com" }, { link: "//example.com" }, { link: "/c/new?prompt=send&submit=true" }, { link: "/settings?area=usage" }, { link: "/artifacts/report?x=1" }, { class: "urgent" }, { title: " " }]) {
    assert.equal((await send({ machine: "laptop", title: "x", ...bad }, ADA)).status, 400);
  }
  const burst = await Promise.all(Array.from({ length: MAX_PER_HOUR + 3 }, () => send({ machine: "laptop", title: "x" }, ADA)));
  assert.equal(burst.filter((answer) => answer.status === 429).length, 3);
  assert.equal(pushes.length, MAX_PER_HOUR);
  clock.at += 61 * 60_000;
  assert.equal((await send({ machine: "laptop", title: "x" }, ADA)).status, 200);
});

test("a notification no device took is said", async () => {
  const { send } = setup({ sent: 0, reason: "no device is subscribed" });
  assert.deepEqual((await send({ machine: "laptop", title: "x" }, ADA)).body, { ok: false, code: "no-device", reason: "no device is subscribed" });
});
