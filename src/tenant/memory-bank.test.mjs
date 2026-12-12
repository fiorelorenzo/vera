import { test } from "node:test";
import assert from "node:assert/strict";
import { BANK_PLACEHOLDER, bankFor, bankTemplate, groupBank, groupServer, personalServer, voiceTags, isClientVoiceOf } from "./memory-bank.mjs";

const personal = { name: "memory", memory: "personal", identity: "homebase", scope: "user" };
const group = { name: "team-memory", memory: "group", identity: "team-homebase", scope: "install" };
const tenant = (...servers) => ({ access: { owner: "o@example.com" }, servers, voices: [{ id: "chat" }, { id: "acme", client: "acme" }] });
const owner = { userId: "a".repeat(24), email: "o@example.com", isOwner: true };
const other = { userId: "0123456789abcdef01234567", email: "b@example.com", isOwner: false };

test("the owner keeps the bare identity, anyone else gets identity-userKey", () => {
  assert.equal(bankFor(tenant(personal), owner), "homebase");
  assert.equal(bankFor(tenant(personal), other), "homebase-0123456789abcdef01234567");
});
test("a malformed id throws, a missing id throws", () => {
  for (const userId of ["../x", "A B", "a/b", "", undefined, "x".repeat(65)]) assert.throws(() => bankFor(tenant(personal), { userId, isOwner: false }));
});
test("the bank resolves through the personal server whatever its name or its position", () => {
  const renamed = { ...personal, name: "my-archive" };
  assert.equal(bankFor(tenant(group, renamed), other), "homebase-0123456789abcdef01234567");
  assert.equal(personalServer(tenant(group, renamed)).name, "my-archive");
  assert.throws(() => bankFor(tenant({ name: "memory", identity: "x", scope: "user" }), owner), /no personal memory server/);
  assert.throws(() => bankFor(tenant(group), owner), /no personal memory server/);
});
test("the template always carries the placeholder", () => {
  assert.equal(bankTemplate(tenant(personal)), BANK_PLACEHOLDER);
  assert.throws(() => bankTemplate(tenant(group)));
});
test("the group server and its fixed bank", () => {
  assert.equal(groupServer(tenant(personal, group)).name, "team-memory");
  assert.equal(groupBank(tenant(personal, group)), "team-homebase");
  assert.equal(groupServer(tenant(personal)), null);
  assert.equal(groupBank(tenant(personal)), null);
});
test("a voice's tags are its client's and come from the tenant file only", () => {
  assert.deepEqual(voiceTags(tenant(personal), "acme"), ["client:acme"]);
  assert.deepEqual(voiceTags(tenant(personal), "chat"), []);
  assert.equal(voiceTags(tenant(personal), "nobody"), null);
  assert.equal(isClientVoiceOf({ id: "acme", client: "acme" }), true);
  assert.equal(isClientVoiceOf({ id: "chat" }), false);
  assert.equal(isClientVoiceOf({ id: "chat", client: "" }), false);
});
