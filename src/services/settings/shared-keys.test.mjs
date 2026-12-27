// A thing of a person that becomes everybody's, or theirs again: sealed with their own key, it keeps opening through the change, the next render and the update that
// moves it, and nobody types it again.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseDocument } from "yaml";
import { INSTALLATION, readHolders } from "../../secrets/holder-keys.mjs";
import { credentialAad, envelopeInfo, readCredential } from "../../secrets/vault.mjs";
import { renderSecrets, resolveCredentialPath } from "../../render/render-env.mjs";
import { loadTenant } from "../../tenant/tenant.mjs";
import { adoptHolderKeys } from "./secret-census.mjs";
import { ADMIN, EDITOR, makeSettings } from "./test-support.mjs";

const VALUE = `kv-${Math.random().toString(36).slice(2)}-of-one-person`;
const personal = (text) => text
  .replace("\ncredentials:\n", "\ncredentials:\n  ANNA_TOKEN: annas.token\n")
  .replace("\nservers:\n", `\nservers:\n  - name: notes\n    owner: ${ADMIN.email}\n    auth: { kind: header, header: Authorization, ref: ANNA_TOKEN, scheme: Bearer }\n    transport: { kind: streamable-http, url: https://notes.example.test/mcp }\n    chatMenu: false\n    timeout: 60000\n    identity: notes\n    approval: { ask: [] }\n`)
  // A connector is used by a voice.
  .replace("\n      - linear-homebase\n", "\n      - linear-homebase\n      - notes\n");

test("a person's connector key stays usable when it is shared, unshared and named twice, through the change, the next render and the update", async (t) => {
  const s = await makeSettings({ tenantText: personal });
  const was = process.env.VERA_VAULT_KEY_FILE;
  process.env.VERA_VAULT_KEY_FILE = s.env.VERA_VAULT_KEY_FILE;
  t.after(() => {
    if (was === undefined) delete process.env.VERA_VAULT_KEY_FILE;
    else process.env.VERA_VAULT_KEY_FILE = was;
    s.cleanup();
  });
  const out = mkdtempSync(join(tmpdir(), "shared-keys-"));
  const tenant = () => loadTenant(s.dir);
  // The other credential files a render reads, as the installation has them.
  for (const [ref, value] of Object.entries(tenant().credentials)) {
    if (ref === "ANNA_TOKEN") continue;
    const path = resolveCredentialPath(s.clients, tenant(), value);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `value-of-${ref}\n`);
  }
  await s.settings.change(ADMIN, { credentials: [{ ref: "ANNA_TOKEN", action: "set", value: VALUE }] });
  const file = resolveCredentialPath(s.clients, tenant(), tenant().credentials.ANNA_TOKEN);
  const holders = () => readHolders("homebase", { env: s.env }).holders;
  const kidOf = () => envelopeInfo(readFileSync(file, "utf8")).kid;
  const installation = () => holders()[INSTALLATION]?.current;
  const theirs = () => Object.values(holders()).find((holder) => holder.names?.addresses.includes(ADMIN.email)).current;
  assert.equal(kidOf(), theirs(), "a person's connector key is sealed with their key");

  const read = () => readCredential(file, { aad: credentialAad("homebase", "ANNA_TOKEN"), tenant: tenant(), env: s.env });
  const rendered = () => {
    renderSecrets(tenant(), { clientsDir: s.clients, outDir: out });
    return readFileSync(join(out, "secrets.env"), "utf8").includes(`ANNA_TOKEN=${VALUE}\n`);
  };
  const update = () => adoptHolderKeys({ tenant: tenant(), env: s.env, settingsDir: join(s.state, "settings") });
  const server = () => tenant().servers.findIndex((each) => each.name === "notes");
  const change = async (...ops) => {
    const result = await s.settings.change(ADMIN, { ops });
    assert.equal(result.unchanged, false);
    await s.jobs.idle();
    assert.equal(s.jobs.get(result.job.id).status, "done");
  };
  /** A hand edit of the file, which the next render and update take as it is: Settings itself gives no two connectors one credential, and no key of a role a person's. */
  const edit = (change) => {
    const doc = parseDocument(readFileSync(join(s.dir, "tenant.yaml"), "utf8"));
    change(doc);
    writeFileSync(join(s.dir, "tenant.yaml"), doc.toString());
  };
  /** The change holds, the next render reads the value, and the update moves it to `key` with nothing typed again. */
  const stays = async (made, key, what) => {
    await made();
    assert.equal(read(), VALUE, what);
    assert.equal(rendered(), true, what);
    assert.deepEqual(update().failed, [], what);
    assert.equal(kidOf(), key(), what);
    assert.equal(read(), VALUE, what);
  };
  /** A second connector on the same credential, mounted by the voice the first one is. */
  const another = (owner) => () => edit((doc) => {
    const second = { name: "notes-too", ...(owner ? { owner } : {}), auth: { kind: "header", header: "Authorization", ref: "ANNA_TOKEN", scheme: "Bearer" }, transport: { kind: "streamable-http", url: "https://notes.example.test/mcp" }, chatMenu: false, timeout: 60000, identity: "notes", approval: { ask: [] } };
    doc.addIn(["servers"], doc.createNode(second));
    doc.addIn(["voices", 0, "servers"], "notes-too");
  });
  const remove = () => edit((doc) => {
    const { servers, voices } = doc.toJS();
    doc.deleteIn(["voices", 0, "servers", voices[0].servers.indexOf("notes-too")]);
    doc.deleteIn(["servers", servers.findIndex((each) => each.name === "notes-too")]);
  });

  await stays(() => change({ op: "unset", path: ["servers", server(), "owner"] }), installation, "the connector made everybody's");
  await stays(() => change({ op: "set", path: ["servers", server(), "owner"], value: ADMIN.email }), theirs, "theirs again");
  await stays(another(undefined), installation, "a connector of everybody names the credential too");
  await stays(remove, theirs, "and no longer does");
  await stays(another(EDITOR.email), installation, "a second person's connector names it");
  await stays(remove, theirs, "and no longer does");
  await stays(() => edit((doc) => doc.setIn(["secrets", "team-notes"], doc.createNode({ credential: "ANNA_TOKEN", class: "shared", roles: ["admin"] }))), installation, "shared by a key of a role");
});
