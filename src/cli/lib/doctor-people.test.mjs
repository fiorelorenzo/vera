import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyOps } from "../../services/settings/ops.mjs";
import { moveOps } from "../../tenant/address-slots.mjs";
import { parseTenantText } from "../../tenant/tenant.mjs";
import { checkPeopleAddresses, strandedAccounts } from "./doctor-people.mjs";
import { parse as parseYaml } from "yaml";

const FIXTURE = fileURLToPath(new URL("../../tenant/tenant.homebase.fixture.yaml", import.meta.url));
const SUE_ID = "000000000000000000000002";
const OWNER_ID = "000000000000000000000009";

/** The homebase fixture with Sue in a role, her own voice, her browser mount and the inbox sender that delivers to her; the owner has a recorded id. */
const text = readFileSync(FIXTURE, "utf8")
  .replace('      userId: "000000000000000000000001"\n', '      userId: "000000000000000000000001"\n    - name: sue\n      tokenRef: SUE_INBOX_TOKEN\n      userId: "000000000000000000000002"\n      email: sue@example.com\n')
  .replace("  DISPATCH_INBOX_TOKEN: librechat-inbox.token\n", "  DISPATCH_INBOX_TOKEN: librechat-inbox.token\n  SUE_INBOX_TOKEN: sue-inbox.token\n")
  .replace("  owner: sam@example.com\n", `  owner: sam@example.com\n  ownerUserId: "${OWNER_ID}"\n`)
  .replace("\nvoices:\n", "\nvoices:\n  - { id: sue-notes, label: Notes, description: Sue's own, prompt: prompts/voice/chat.md, avatar: { kind: initial, hue: homebase }, model: claude/claude-opus-5, servers: [memory], ceiling: 5000, owner: sue@example.com }\n")
  .replace(/(  - name: browser-studio\n[\s\S]*?\n    owner: )sam@example\.com/, "$1sue@example.com")
  .concat("\nroles:\n  - name: Support\n    capabilities: {}\n    members: [sue@example.com]\n    grants: [settings.read]\n");

const load = (source) => parseTenantText(source, "tenant.yaml");
const accounts = (email) => [
  { id: OWNER_ID, email: "sam@example.com" },
  { id: SUE_ID, email },
  { id: "000000000000000000000003", email: "someone@example.com" },
];

test("a person renamed only at the provider is found with what they hold, and the doctor row warns with counts only", async () => {
  const tenant = load(text);
  const found = strandedAccounts(tenant, accounts("susan@example.org"));
  assert.deepEqual(found.map((p) => [p.email, p.was, p.voices, p.servers, p.senders]), [["susan@example.org", ["sue@example.com"], ["sue-notes"], ["browser-studio"], ["sue"]]]);
  const row = await checkPeopleAddresses(tenant, { accounts: accounts("susan@example.org") });
  assert.equal(row.name, "people-addresses");
  assert.equal(row.status, "warn", "a warning: it must not fail an apply");
  assert.match(row.reason, /^1 account was renamed at the provider and not in the file: they are a member now and have lost 1 voice, 1 server .* 0 keys and 1 push route between them\. Change the address in Settings/);
  // The report is job output readable with settings.read: no address, person or voice is named in it.
  assert.doesNotMatch(row.reason, /susan|sue|notes|browser-studio|example/);
});

test("once the address is moved in the file the row passes, and it never named the unlisted accounts that hold nothing", async () => {
  const tenant = load(text);
  const moved = load(applyOps(text, moveOps(parseYaml(text), "sue@example.com", "susan@example.org")));
  assert.equal((await checkPeopleAddresses(moved, { accounts: accounts("susan@example.org") })).status, "pass");
  // Nobody renamed: Sue signs in with the address the file lists; the account nobody lists (someone@) has no sender and holds nothing.
  assert.equal((await checkPeopleAddresses(tenant, { accounts: accounts("sue@example.com") })).status, "pass");
});

test("the owner's account renamed at the provider is found through the id the file records for the owner", () => {
  const tenant = load(text);
  const found = strandedAccounts(tenant, [{ id: OWNER_ID, email: "samuel@example.org" }]);
  assert.equal(found.length, 1);
  assert.equal(found[0].owner, true);
  assert.deepEqual(found[0].was, ["sam@example.com"]);
  assert.ok(found[0].servers.length > 0, "the owner's browser mounts are named");
});

test("the row reads the head's accounts as the sync account and is skipped, not failed, when it cannot", async () => {
  const tenant = load(text);
  const dir = mkdtempSync(join(tmpdir(), "doctor-people-"));
  try {
    const skipped = await checkPeopleAddresses(tenant, { clientsDir: dir });
    assert.equal(skipped.status, "skipped");
    assert.match(skipped.reason, /could not be read/);
    mkdirSync(join(dir, tenant.id), { recursive: true });
    writeFileSync(join(dir, tenant.id, "librechat-login"), "email: vera-sync@example.test\npass: not-a-real-password\n");
    const jwt = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url")}.y`;
    const fetchImpl = async (url) => {
      if (url.endsWith("/api/auth/login")) return { ok: true, status: 200, json: async () => ({ token: jwt }) };
      return { ok: true, status: 200, json: async () => ({ users: accounts("susan@example.org").map((a) => ({ id: a.id, email: a.email, provider: "openid" })), total: 3 }) };
    };
    const row = await checkPeopleAddresses(tenant, { clientsDir: dir, base: "http://head", fetchImpl });
    assert.equal(row.status, "warn");
    assert.match(row.reason, /^1 account was renamed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
