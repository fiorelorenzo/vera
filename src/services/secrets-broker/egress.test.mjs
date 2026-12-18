// A key that says `inject` is lent to the sandbox egress service and to nobody else: the service leases it for one of the hosts the key names, its leases are its own, and a sandbox's own
// job is told where the service adds it and is refused the value. A machine reads it as it always did.
import test from "node:test";
import assert from "node:assert/strict";
import { BrokerError } from "../../secrets/broker-client.mjs";
import { OWNER, VALUE, makeBroker } from "./broker.fixture.mjs";

const refused = (status, code) => (err) => err instanceof BrokerError && err.status === status && (code === undefined || err.code === code);

test("a machine reads an injected key as it always did: the key is injected into a sandbox's requests, not withdrawn from the person's machines", async (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  f.seal("linear-api", `${VALUE}-linear`);
  f.edit((text) => `${text}
  linear-api:
    file: secrets/linear-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.linear.test"], header: X-Api-Key }
    grants:
      - { surface: machine:box-two }
`);
  const read = await f.broker.issue({ kind: "machine", machine: "box-two", person: OWNER }, { secret: "linear-api", reveal: true });
  assert.equal(read.value, `${VALUE}-linear`);
});

// --- a person's sandbox: the same proxy, asked as a job through the sandbox egress service ------------------------------------------------------------------------------------

const SANDBOX = (over = {}) => ({ kind: "job", job: "sandbox-u1", person: OWNER, via: "egress", ...over });
const sandboxFixture = (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  f.seal("sandbox-api", `${VALUE}-sandbox`);
  f.edit((text) => `${text}
  sandbox-api:
    file: secrets/sandbox-api.secret
    owner: ${OWNER}
    inject: { hosts: ["api.sandbox.test"], header: Authorization, prefix: "Bearer " }
    grants:
      - { person: ${OWNER}, surface: sandbox }
`);
  return f;
};

test("the egress service leases an injected key for a person's sandbox, for one host of the key, and reads it; the sandbox itself, as a job, is refused it", async (t) => {
  const f = sandboxFixture(t);
  assert.deepEqual((await f.broker.grants(SANDBOX())).secrets.map((s) => s.name), ["sandbox-api"], "the proxy is listed the injected key and no other");
  await assert.rejects(f.broker.issue(SANDBOX(), { secret: "sandbox-api", scope: "host:elsewhere.test" }), refused(403, "egress_only"));
  await assert.rejects(f.broker.issue(SANDBOX(), { secret: "sandbox-api" }), refused(403, "egress_only"));
  const { lease } = await f.broker.issue(SANDBOX(), { secret: "sandbox-api", scope: "host:api.sandbox.test" });
  assert.deepEqual([lease.holder.kind, lease.holder.via, lease.holder.job], ["job", "egress", "sandbox-u1"]);
  assert.equal((await f.broker.use(SANDBOX(), lease.id)).value, `${VALUE}-sandbox`);
  // The sandbox with a job's token of its own asks for itself: refused, and told where the proxy adds it; and it cannot use or give back the proxy's lease.
  const job = { kind: "job", job: "sandbox-u1", person: OWNER, allowed: ["sandbox-api"] };
  await assert.rejects(f.broker.issue(job, { secret: "sandbox-api", allowJob: true }), (err) => refused(403, "egress_only")(err) && /api\.sandbox\.test/.test(err.message) && !err.message.includes(VALUE));
  await assert.rejects(f.broker.use(job, lease.id, { allowJob: true }), refused(404, "not_found"));
  // Another person's sandbox is another principal: the lease is not theirs to read.
  await assert.rejects(f.broker.use(SANDBOX({ job: "sandbox-u2" }), lease.id), refused(404, "not_found"));
});

test("only a service says a job asks through the egress: a body that names a job without it, or any other way, is refused, and a person with no sandbox grant is given nothing", async (t) => {
  const f = sandboxFixture(t);
  await assert.rejects(f.broker.issue({ kind: "job", job: "sandbox-u1", person: OWNER, allowed: ["sandbox-api"] }, { secret: "sandbox-api", scope: "host:api.sandbox.test" }), refused(400, "invalid"), "a job's token is built by the broker, never from a request body");
  await assert.rejects(f.broker.issue(SANDBOX({ via: "run" }), { secret: "sandbox-api" }), refused(400, "invalid"));
  await assert.rejects(f.broker.issue({ kind: "run", run: "ENG-1149", runId: "run_1", person: OWNER, via: "egress" }, { secret: "sandbox-api", scope: "host:api.sandbox.test" }), refused(400, "invalid"), "a run's egress proxy is no caller any more");
  await assert.rejects(f.broker.issue(SANDBOX({ job: "../x" }), { secret: "sandbox-api", scope: "host:api.sandbox.test" }), refused(400, "invalid"));
  await assert.rejects(f.broker.issue(SANDBOX({ person: "member@example.com" }), { secret: "sandbox-api", scope: "host:api.sandbox.test" }), refused(404, "not_found"));
  assert.deepEqual((await f.broker.grants(SANDBOX({ person: "member@example.com" }))).secrets, []);
});
