// What a voice is told about its person's browser profiles (LOR-776): only that person's, with what each is signed in to, current at every read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { profilesFor, renderProfiles } from "./profile-listing.mjs";

const TENANT = {
  access: { owner: "owner@example.com" },
  roles: [{ name: "users", members: ["a@x.it", "b@x.it"], grants: ["browser.use"], connectors: [] }],
  servers: [
    { name: "browser-a", owner: "a@x.it", identity: "work-a", limit: "Ada's work: the company's Google and Linear." },
    { name: "browser-b", owner: "b@x.it", identity: "work-b" },
    { name: "browser-b2", owner: "b@x.it", identity: "bank-b" },
  ],
};
const A = { email: "a@x.it", isOwner: false };
const B = { email: "b@x.it", isOwner: false };
const mounts = [
  { name: "browser-a", port: 9401, label: {} },
  { name: "browser-b", port: 9402, label: {} },
  { name: "browser-b2", port: 9403, label: {} },
];
const entry = (name, port, extra = {}) => ({ name, cdpUrl: `http://127.0.0.1:${port}`, up: true, ...extra });
const registry = [
  entry("work-a", 9401, { purpose: "notes with a credential path /home/x/.secret" }),
  entry("work-b", 9402),
  entry("bank-b", 9403, { services: ["bancobpm"] }),
];
const signIn = (key, name, account) => ({ key, name, site: `${key}.example`, account, known: true, expiresAt: null, since: "2026-10-30T10:00:00Z" });
const read = (who, records) => profilesFor({ tenant: TENANT, caller: who, mounts, registry, records });

test("a person is told their own profiles and nobody else's, by name or by account", () => {
  const records = {
    "work-a": { accounts: { items: [signIn("google", "Google", "ada@example.com")] } },
    "work-b": { accounts: { items: [signIn("github", "GitHub", "bob-work")] } },
  };
  const forA = renderProfiles(read(A, records));
  assert.match(forA, /work-a \(browser-a\)/);
  assert.match(forA, /Google \(ada@example\.com\)/);
  for (const other of ["work-b", "bank-b", "GitHub", "bob-work", "Banco BPM", "browser-b"]) assert.doesNotMatch(forA, new RegExp(other), `A is never told "${other}"`);
  const forB = renderProfiles(read(B, records));
  assert.match(forB, /work-b \(browser-b\)/);
  assert.match(forB, /bank-b \(browser-b2\)/);
  assert.match(forB, /Banco BPM/, "the registry's own list of services is part of what a profile is signed in to");
  assert.doesNotMatch(forB, /work-a|Google|ada@example/);
});

test("a person with no profile of their own is told so, and a stranger is told nothing of anyone's", () => {
  assert.equal(renderProfiles(read({ email: "carol@example.com", isOwner: false }, {})), "This person has no browser profile you can use.");
});

test("an account the browser shows later is in the next read, and one that went is gone", () => {
  const records = { "work-a": { accounts: { items: [] } } };
  assert.match(renderProfiles(read(A, records)), /signed in to nothing known/);
  records["work-a"].accounts.items = [signIn("linear", "Linear", "acme")];
  assert.match(renderProfiles(read(A, records)), /Linear \(acme\)/);
  records["work-a"].accounts.items = [];
  assert.match(renderProfiles(read(A, records)), /signed in to nothing known/);
});

test("a site the person confirmed by hand in the browser wizard is told to the voice too (LOR-774)", () => {
  const records = { "work-a": { accounts: { items: [] }, confirmed: [{ host: "acme.io", account: "ada@acme.io", at: "2026-11-01T10:00:00Z" }] } };
  assert.match(renderProfiles(read(A, records)), /acme\.io \(ada@acme\.io\)/);
  assert.doesNotMatch(renderProfiles(read(B, records)), /acme\.io/);
});

test("the purpose is the mount's own line; the registry's notes of a profile Settings did not make never reach a model", () => {
  const [work] = read(A, {});
  assert.equal(work.purpose, "Ada's work: the company's Google and Linear.");
  assert.doesNotMatch(JSON.stringify(read(A, {})), /credential path|\.secret/);
  assert.equal(read(B, {})[0].purpose, "", "a mount with no line has no purpose rather than the operator's notes");
});

test("a profile made in Settings for the person is not listed until a mount drives it (it has no tools to call)", () => {
  const records = { scratch: { createdBy: "a@x.it", owner: "a@x.it" } };
  const withMade = profilesFor({ tenant: TENANT, caller: A, mounts, registry: [...registry, entry("scratch", 9404, { purpose: "scratch" })], records });
  assert.deepEqual(withMade.map((p) => p.profile), ["work-a"]);
});

test("without a readable registry a mount is still named by its identity, and its record is found", () => {
  const records = { "work-a": { accounts: { items: [signIn("google", "Google", "ada@example.com")] } } };
  const [p] = profilesFor({ tenant: TENANT, caller: A, mounts, registry: [], records });
  assert.deepEqual([p.profile, p.server, p.accounts], ["work-a", "browser-a", ["Google (ada@example.com)"]]);
});
