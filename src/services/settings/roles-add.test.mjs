// Roles that add, from Settings and the services that read a roster: the screen gives nobody a second role yet (a release before cannot load such a file), and
// every place that takes a person out of the file, moves them or looks them up finds them in every roster, `access.member.members` included.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { addressSlots, isNamed, moveOps } from "../../tenant/address-slots.mjs";
import { strandedAccounts } from "../../cli/lib/doctor-people.mjs";
import { eraseConfigOps } from "./erase-config.mjs";
import { applyOps } from "./ops.mjs";
import { ADMIN, makeSettings } from "./test-support.mjs";
import { PEER, makeBroker } from "../secrets-broker/broker.fixture.mjs";

const SUE = "sue@example.com";

const ROLES = `
roles:
  - name: Support
    capabilities: {}
    members: [sue@example.com, sid@example.com]
    grants: [settings.read]
  - name: Sales
    capabilities: {}
    members: []
`;

const withRoles = (access = "") => (text) => `${text.replace("  owner: sam@example.com\n", `  owner: ${ADMIN.email}\n${access}`)}\n${ROLES}`;

async function setup(t, tenantText = withRoles()) {
  const s = await makeSettings({ tenantText, can: (tenant, email, capability) => tenant !== null && realCan(tenant, email, capability) });
  t.after(s.cleanup);
  const config = () => parseYaml(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
  const change = async (ops) => s.settings.change(ADMIN, { ops, expectedRevision: (await s.settings.state(ADMIN)).revision });
  return { s, config, change };
}

const refused = (promise, match) =>
  assert.rejects(promise, (error) => {
    assert.match(JSON.stringify([error.message, error.problems]), match);
    return true;
  });

test("a change from Settings gives nobody a second role and writes none of the new keys", async (t) => {
  const { change, config } = await setup(t);
  await refused(change([{ op: "append", path: ["roles", 1, "members"], value: SUE }]), /sue@example\.com is already in a role/);
  await refused(change([{ op: "set", path: ["access", "member", "members"], value: [SUE] }]), /sue@example\.com: member beside a role is not set from here yet/);
  await refused(change([{ op: "set", path: ["access", "member", "members"], value: ["new@example.com"] }]), /new@example\.com: member beside a role/);
  await refused(change([{ op: "set", path: ["access", "member", "members"], value: [] }]), /member beside a role is not set from here yet/);
  await refused(change([{ op: "append", path: ["roles", 0, "members"], value: "Sue@Example.com" }]), /Sue@Example\.com is listed twice/);
  await refused(change([{ op: "set", path: ["features", "teams"], value: true }]), /set by the operator/);
  await refused(change([{ op: "set", path: ["access", "team"], value: { name: "Acme" } }]), /set by the operator/);
  assert.deepEqual(config().roles[1].members, [], "nothing was written");
  // Moving somebody is still one change: out of one role, into another.
  await change([{ op: "set", path: ["roles", 0, "members"], value: ["sid@example.com"] }, { op: "set", path: ["roles", 1, "members"], value: [SUE] }]);
  assert.deepEqual(config().roles.map((each) => each.members), [["sid@example.com"], [SUE]]);
});

/** A file written by hand with Sue in both roles and holding member beside them. */
const twice = (text) => withRoles("  member:\n    members: [sue@example.com]\n")(text).replace("    members: []\n", "    members: [sue@example.com]\n");

test("ending a person's access takes them out of every roster", async (t) => {
  const { s, config } = await setup(t, twice);
  await s.settings.endAccess(ADMIN, { email: SUE });
  assert.deepEqual(config().roles.map((each) => each.members), [["sid@example.com"], []]);
  assert.deepEqual(config().access.member.members, []);
});

test("erasing a person and changing their address reach every roster", async () => {
  const config = { access: { owner: ADMIN.email, member: { members: [SUE] } }, roles: [{ name: "a", members: [SUE] }, { name: "b", members: [SUE] }] };
  const applied = (ops) => parseYaml(applyOps(stringifyYaml(config), ops));
  const erased = applied(eraseConfigOps(config, [SUE]).ops);
  assert.deepEqual([erased.access.member.members, erased.roles[0].members, erased.roles[1].members], [[], [], []]);

  const moved = applied(moveOps(config, SUE, "susan@example.com"));
  assert.equal(isNamed(moved, SUE), false);
  assert.equal(addressSlots(moved).filter((slot) => slot.email === "susan@example.com").length, 3);
});

test("a key shared with a role is lent to whoever holds it as their second", async (t) => {
  const f = makeBroker();
  t.after(() => f.cleanup());
  const shared = `secrets:\n  second-key:\n    file: secrets/second-key.secret\n    class: shared\n    roles: [Sales]\n    owner: ${ADMIN.email}\n    grants:\n      - { surface: machine:ci-1 }\n`;
  const roles = `\nroles:\n  - name: Support\n    capabilities: {}\n    members: [${SUE}]\n  - name: Sales\n    capabilities: {}\n    members: [${SUE}]\n`;
  f.edit((text) => `${text.replace("secrets:\n", shared)}${roles}`);
  f.seal("second-key", "a-value");
  const { lease } = await f.broker.issue(PEER({ person: SUE }), { secret: "second-key" });
  assert.equal(lease.state, "active");
  await assert.rejects(f.broker.issue(PEER({ person: "sid@example.com" }), { secret: "second-key" }), (error) => error.status === 404);
});

test("a person listed only as a member beside a role is a listed person", () => {
  const tenant = { access: { owner: ADMIN.email, member: { members: [SUE] } }, roles: [], inbox: { senders: [{ name: "sue", userId: "u-sue", email: "old@example.com" }] } };
  assert.deepEqual(strandedAccounts(tenant, [{ id: "u-sue", email: SUE }]), []);
});
