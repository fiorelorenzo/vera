import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL_TOOLS_PIN, isOpenEnded, isOthersConnector, isPersonalConnector, isPinnedPersonal } from "./open-ended-server.mjs";

const oauth = { name: "notes", auth: { kind: "oauth" }, gateUnclassified: true };

test("a connector each person signs in to, whose unclassified tools ask and that no voice narrows, is mounted without a list", () => {
  assert.equal(isOpenEnded(oauth, [], []), true);
  assert.equal(isOpenEnded({ ...oauth, auth: { kind: "oauth-user" } }, [], []), true);
  assert.equal(`${ALL_TOOLS_PIN}${oauth.name}`, "sys__all__sys_mcp_notes");
});

test("a server whose unclassified tools would run unasked is never mounted without a list", () => {
  assert.equal(isOpenEnded({ ...oauth, gateUnclassified: false }, [], []), false);
  const { gateUnclassified, ...unset } = oauth;
  assert.equal(gateUnclassified, true);
  assert.equal(isOpenEnded(unset, [], []), false);
});

test("a voice that keeps or denies tools of the server by name needs the list, so the sync stops instead of ignoring it", () => {
  assert.equal(isOpenEnded(oauth, [{}], []), false);
  assert.equal(isOpenEnded(oauth, [], [{}]), false);
});

test("a key or no sign-in has a list the sync account can read, so an empty one is a failure", () => {
  assert.equal(isOpenEnded({ ...oauth, auth: { kind: "header" } }, [], []), false);
  assert.equal(isOpenEnded({ ...oauth, auth: { kind: "none" } }, [], []), false);
});

// LOR-838: a connector a person added for themselves is reached by that person alone, the sync account included.
const personal = { name: "crm", owner: "ann@example.com", auth: { kind: "header" }, gateUnclassified: true };

test("a connector with an owner that is not a browser mount is a person's own, whatever it signs in with", () => {
  assert.equal(isPersonalConnector(personal), true);
  assert.equal(isPersonalConnector({ ...personal, auth: { kind: "none" } }), true);
  assert.equal(isPersonalConnector({ ...personal, owner: undefined }), false, "a shared one is listed by the sync account");
  assert.equal(isPersonalConnector({ name: "browser-ann", owner: "ann@example.com" }), false, "a browser mount is the installation's");
});

test("a personal connector is mounted as a whole only when its unclassified tools ask and no voice narrows it by name", () => {
  assert.equal(isPinnedPersonal(personal, [], []), true);
  assert.equal(isPinnedPersonal({ ...personal, gateUnclassified: false }, [], []), false);
  assert.equal(isPinnedPersonal(personal, [{}], []), false);
  assert.equal(isPinnedPersonal(personal, [], [{}]), false);
  assert.equal(isPinnedPersonal({ ...personal, owner: undefined }, [], []), false);
});

test("the sync lists its own account's connectors and pins everybody else's (LOR-839)", () => {
  assert.equal(isOthersConnector(personal, "ann@example.com"), false, "the owner's own: listed, so its voices keep their tool lists");
  assert.equal(isOthersConnector(personal, " Ann@Example.com "), false, "the same account, however it is written");
  assert.equal(isOthersConnector(personal, "sam@example.com"), true);
  assert.equal(isOthersConnector({ ...personal, owner: undefined }, "sam@example.com"), false, "a shared connector is listed");
  assert.equal(isOthersConnector({ name: "browser-acme", owner: "ann@example.com" }, "sam@example.com"), false, "a browser mount is the installation's");
});
