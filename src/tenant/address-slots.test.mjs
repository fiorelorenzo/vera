import { test } from "node:test";
import assert from "node:assert/strict";
import { addressSlots, holdingsOf, isNamed, moveOps, slotsOf } from "./address-slots.mjs";

const config = {
  access: { owner: "Owner@Example.com" },
  roles: [{ name: "Support", members: ["sue@example.com", "SID@example.com"] }],
  voices: [{ id: "chat" }, { id: "notes", owner: "sue@example.com" }],
  servers: [{ name: "crm" }, { name: "browser-sue", owner: "sue@example.com" }],
  inbox: { senders: [{ name: "dispatch", userId: "1" }, { name: "sue", userId: "2", email: "Sue@example.com" }] },
  models: { providers: [{ id: "claude", grants: [{ who: "sue@example.com", models: ["*"] }, { who: "role:Support", models: ["*"] }, { who: "service:titles", models: ["*"] }] }] },
  secrets: { deploy: { owner: "sue@example.com", grants: [{ surface: "machine:a" }, { person: "sue@example.com" }] } },
};

test("every place the file keys a person by address is a slot, and a role or service in a model grant is not", () => {
  const sue = slotsOf(config, " SUE@example.com ");
  assert.deepEqual(
    sue.map((slot) => [slot.kind, slot.path.join(".")]),
    [
      ["member", "roles.0.members.0"],
      ["voice", "voices.1.owner"],
      ["server", "servers.1.owner"],
      ["sender", "inbox.senders.1.email"],
      ["model-grant", "models.providers.0.grants.0.who"],
      ["secret", "secrets.deploy.owner"],
      ["secret-grant", "secrets.deploy.grants.1.person"],
    ],
  );
  assert.equal(addressSlots(config).length, sue.length + 2, "the owner and the colleague are the two others");
  assert.equal(isNamed(config, "owner@example.com"), true);
  assert.equal(isNamed(config, "nobody@example.com"), false);
});

test("moving an address gives one set per slot, in the lowercase of the new address", () => {
  const ops = moveOps(config, "sue@example.com", "Susan@Example.org");
  assert.equal(ops.length, 7);
  assert.ok(ops.every((op) => op.op === "set" && op.value === "susan@example.org"));
  assert.deepEqual(moveOps(config, "nobody@example.com", "x@example.org"), []);
});

test("what an address holds besides its role is named by the voice, server, key and sender", () => {
  assert.deepEqual(holdingsOf(config, "sue@example.com"), { voices: ["notes"], servers: ["browser-sue"], secrets: ["deploy"], senders: ["sue"] });
  assert.deepEqual(holdingsOf(config, "sid@example.com"), { voices: [], servers: [], secrets: [], senders: [] });
});
