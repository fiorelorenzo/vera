// LOR-1170: how the proxy holds the leases of the keys it adds: made when first needed, made again quietly when their clock runs out, and cut for the rest of the run when they were ended before it.
import test from "node:test";
import assert from "node:assert/strict";
import { Denied, createKeeper } from "./egress-leases.mjs";

const BINDING = { secret: "linear-api", host: "api.example.com", port: 443, header: "Authorization", prefix: "Bearer " };
const lease = (n, expiresAt) => ({ lease: { id: `ls_${String(n).padStart(24, "0")}`, expiresAt: new Date(expiresAt).toISOString() } });

/** A channel that answers from a script: each call is recorded as `METHOD path body`, and `answer(call)` gives `{ status, json }`. */
function channel(answer) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const call = { method: init.method, path: new URL(url).pathname.replace("/worker/LOR-1", ""), body: init.body ? JSON.parse(init.body) : undefined, auth: init.headers.authorization };
    calls.push(call);
    const made = await answer(call, calls.length);
    if (made === "down") throw new Error("ECONNREFUSED");
    return { status: made.status, json: async () => made.json ?? null };
  };
  return { fetchFn, calls };
}
const keeper = (answer, extra = {}) => {
  const c = channel(answer);
  let clock = 1_000_000;
  const k = createKeeper({ base: "http://127.0.0.1:8319/worker/LOR-1", key: "egress-key", fetchFn: c.fetchFn, now: () => clock, ...extra });
  return { k, calls: c.calls, tick: (ms) => { clock += ms; }, now: () => clock };
};
const rejectsWith = async (promise, check) => {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof Denied, `a Denied, not ${err}`);
    return check(err);
  }
  assert.fail("it did not refuse");
};

test("the keys the proxy adds are those of the run's list that say inject, one binding per host, with their port, header and prefix", async () => {
  const { k, calls } = keeper(() => ({ status: 200, json: { secrets: [{ name: "plain", type: "token" }, { name: "linear-api", type: "token", inject: { hosts: ["api.example.com", "alt.example.com:8443"], header: "X-Api-Key", prefix: "" } }, { name: "broken", inject: { hosts: "nope" } }] } }));
  assert.deepEqual(await k.bindings(), [
    { secret: "linear-api", host: "api.example.com", port: 443, header: "X-Api-Key", prefix: "" },
    { secret: "linear-api", host: "alt.example.com", port: 8443, header: "X-Api-Key", prefix: "" },
  ]);
  assert.deepEqual([calls[0].method, calls[0].path, calls[0].auth], ["GET", "/secrets", "Bearer egress-key"]);
});

test("a run that has ended has no bindings and is not alive; a channel that does not answer is neither, so a blip never ends the proxy", async () => {
  const ended = keeper(() => ({ status: 410, json: { error: "ended" } }));
  assert.equal(await ended.k.bindings(), null);
  assert.equal(await ended.k.alive(), false);
  assert.equal(await keeper(() => ({ status: 401 })).k.alive(), false);
  const blip = keeper(() => "down");
  assert.equal(await blip.k.alive(), true);
  await assert.rejects(blip.k.bindings(), /answered nothing/);
});

test("a lease is made for the host the first time it is needed, one for any number of requests at once, and each request reads the value from it", async () => {
  let reads = 0;
  const { k, calls, now } = keeper((call) => {
    if (call.path === "/leases") return { status: 201, json: lease(1, 1_000_000 + 900_000) };
    reads += 1;
    return { status: 200, json: { value: `v${reads}\n` } };
  });
  const values = await Promise.all([k.value(BINDING), k.value(BINDING), k.value(BINDING)]);
  assert.equal(calls.filter((c) => c.path === "/leases").length, 1, "one lease for three requests that came together");
  assert.deepEqual(calls.find((c) => c.path === "/leases").body, { secret: "linear-api", ttlSec: 900, host: "api.example.com" });
  assert.equal(values.length, 3);
  assert.ok(values.every((v) => /^v\d$/.test(v)), "a trailing newline of a sealed value is not part of the header");
  assert.equal(calls.filter((c) => c.path.endsWith("/value")).length, 3, "the value is read for each request, so the broker judges and records each");
  assert.ok(now() > 0);
});

test("a lease whose clock ran out is made again without a word; a lease the broker ended early is a cut that lasts the rest of the run", async () => {
  let n = 0;
  let endedEarly = false;
  const { k, calls, tick } = keeper((call) => {
    if (call.path === "/leases") return { status: 201, json: lease(++n, 1_000_000 + 900_000 * n) };
    if (endedEarly) return { status: 409, json: { code: "lease_ended", error: "this lease ended (revoked): ask for a new one" } };
    return { status: 200, json: { value: "v" } };
  });
  assert.equal(await k.value(BINDING), "v");
  tick(901_000);
  assert.equal(await k.value(BINDING), "v");
  assert.equal(calls.filter((c) => c.path === "/leases").length, 2, "renewed when its clock ran out");
  // The broker says the lease expired before the proxy's own clock did: asked for again, once.
  let said = false;
  const skew = keeper((call) => {
    if (call.path === "/leases") return { status: 201, json: lease(1, 1_000_000 + 900_000) };
    if (!said) { said = true; return { status: 409, json: { code: "lease_ended", error: "this lease ended (expired): ask for a new one" } }; }
    return { status: 200, json: { value: "again" } };
  });
  assert.equal(await skew.k.value(BINDING), "again");
  // Ended before its clock: revoked. The host is closed for this run, and the broker is not asked for another lease.
  endedEarly = true;
  await rejectsWith(k.value(BINDING), (err) => assert.deepEqual([err.status, err.cut], [403, true]));
  const issued = calls.filter((c) => c.path === "/leases").length;
  await rejectsWith(k.value(BINDING), (err) => assert.equal(err.cut, true));
  await rejectsWith(k.ensure(BINDING), (err) => assert.equal(err.cut, true));
  assert.equal(calls.filter((c) => c.path === "/leases").length, issued, "no second lease on a key that was taken from the run");
  assert.deepEqual(k.state().map((s) => [s.cut !== null, s.lease]), [[true, null]]);
});

test("a key that is not lent (not granted any more, not set, declined, the run ended) closes the host; a broker that does not answer closes nothing", async () => {
  for (const [status, code] of [[404, "not_found"], [403, "declined"], [409, "not_set"], [410, "x"], [401, "x"]]) {
    const { k } = keeper(() => ({ status, json: { code, error: "a sentence" } }));
    await rejectsWith(k.ensure(BINDING), (err) => assert.deepEqual([err.status, err.cut], [403, true]));
  }
  let up = false;
  const { k, calls } = keeper((call) => {
    if (!up) return call.path === "/leases" ? { status: 502, json: { error: "the secrets broker does not answer" } } : "down";
    return call.path === "/leases" ? { status: 201, json: lease(1, 1_000_000 + 900_000) } : { status: 200, json: { value: "v" } };
  });
  await rejectsWith(k.value(BINDING), (err) => assert.deepEqual([err.status, err.cut], [502, false]));
  up = true;
  assert.equal(await k.value(BINDING), "v", "the next request asks again: nothing was cut");
  assert.ok(calls.length >= 3);
});

test("a key that asks first waits on the person's answer: the request is told to retry, the question's id is carried back, and the lease follows the yes", async () => {
  let answered = false;
  const { k, calls } = keeper((call) => {
    if (call.path !== "/leases") return { status: 200, json: { value: "v" } };
    if (call.body.ask === undefined) return { status: 202, json: { ask: "gate_1", state: "waiting" } };
    return answered ? { status: 201, json: lease(1, 1_000_000 + 900_000) } : { status: 202, json: { ask: "gate_1", state: "waiting" } };
  });
  await rejectsWith(k.ensure(BINDING), (err) => assert.deepEqual([err.status, err.cut, err.retryAfter], [503, false, 5]));
  await rejectsWith(k.value(BINDING), (err) => assert.equal(err.status, 503));
  assert.equal(calls.at(-1).body.ask, "gate_1", "the same question, not a second one");
  answered = true;
  assert.equal(await k.value(BINDING), "v");
  assert.deepEqual(k.state().map((s) => s.waiting), [false]);
  // A no is a cut.
  const no = keeper((call) => (call.body?.ask ? { status: 403, json: { code: "declined", error: "the person did not allow it" } } : { status: 202, json: { ask: "gate_2" } }));
  await rejectsWith(no.k.ensure(BINDING), (err) => assert.equal(err.status, 503));
  await rejectsWith(no.k.ensure(BINDING), (err) => assert.equal(err.cut, true));
});

test("a value that cannot go in a header is refused, and says nothing of what it was", async () => {
  for (const bad of ["two\nlines", "a\r\nX-Evil: 1", "", "tab\there", "naïve"]) {
    const { k } = keeper((call) => (call.path === "/leases" ? { status: 201, json: lease(1, 1_000_000 + 900_000) } : { status: 200, json: { value: bad } }));
    await rejectsWith(k.value(BINDING), (err) => {
      assert.equal(err.status, 502);
      assert.ok(!err.message.includes(bad.trim()) || bad.trim() === "");
    });
  }
});
