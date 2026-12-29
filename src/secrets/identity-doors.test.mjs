// Every door of every service that asks who is calling, built the way its service builds it, against every identity that must not pass: none, expired,
// another audience, another tenant, one a service's own key signed for a person, and the old shared secret after its time. Then what the code reader and the
// browsers' broker are given, tried as keys: nothing of it makes an identity any door takes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, sign } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { IDENTITY_HEADER, SIGNERS, signIdentity } from "./identity.mjs";
import { KEYRING_FILE_ENV, keyringFile, readKeyring } from "./identity-key.mjs";
import { createAuthorizer, readServiceIdentityKey } from "./identity-service.mjs";
import { sharedIdentity, testIdentity } from "./identity.fixture.mjs";
import { asFiled, erasurePerson, exportPerson } from "../erasure/route.mjs";
import { createPersonJobs } from "../providers/person-jobs.mjs";
import { loadAccess } from "../services/settings/access.mjs";
import { REPOSITORY_CALLERS, SERVICE_CALLERS } from "../services/settings/http.mjs";
import { createModelRelay, RELAY_PATH } from "../services/websearch/model-relay.mjs";
import { writeTenant } from "../shared/multi-user.fixture.mjs";
import { addressSlots } from "../tenant/address-slots.mjs";
import { serviceAccess } from "../tenant/service-access.mjs";
import { loadTenant } from "../tenant/tenant.mjs";

const TENANT = "homebase";
const home = join(process.env.TMPDIR, "identity-doors");
// Not named after the tenant, as `/run/vera/tenant` is not: a door must take the tenant from the file.
const tenantDir = join(home, "tenant");
mkdirSync(home, { recursive: true });
writeTenant(tenantDir);
process.env.VERA_TENANT_DIR = tenantDir;
const tenant = loadTenant(tenantDir);
// An update from the shared secret long ago: its release is over.
const keys = testIdentity(TENANT, { upgraded: true, release: "r1", now: 0 });

const PERSON = { uid: "a".repeat(24), email: "alice@example.com" };
const PROJECT = "b".repeat(24);
const claimsFor = (aud) => ({ ...PERSON, aud, project: PROJECT, voice: "chat" });
const header = (value) => ({ [IDENTITY_HEADER]: value });

const authorized = (authorize) => (headers) => authorize(headers).ok;
const viaServiceAccess = (aud) => authorized(serviceAccess({ aud }).authorize);
const viaAuthorizer = (aud) => authorized(createAuthorizer({ tenant, tenantId: "tenant", aud }));
const erasure = (headers) => erasurePerson(headers, { tenant, key: readServiceIdentityKey(TENANT), secret: keys.shared }).ok;
const exporting = (headers) => exportPerson(headers, { tenant, key: readServiceIdentityKey(TENANT) }).ok;
const ownRules = authorized(createAuthorizer({ tenant, tenantId: "tenant", aud: "skills", outsiders: true }));
const ownFiles = authorized(serviceAccess({ aud: "workspace-files", outsiders: true }).authorize);
/** The doors that serve somebody outside the installation too. A door joins when its service knows what to answer them. */
const OPEN_TO_OUTSIDERS = new Set([erasure, exporting, ownRules, ownFiles]);

const access = await loadAccess({ tenantFile: join(tenantDir, "tenant.yaml"), identityKey: () => readServiceIdentityKey(TENANT) });
const settingsDoor = (aud, signers) => (headers) => access.identify(headers, aud, signers).ok;

/** The relay as the web search service serves it, up to the model call: a call it takes reaches the jobs. */
const relay = async (headers) => {
  let taken = false;
  const handle = createModelRelay({ tenant: () => tenant, jobs: { open: async () => ((taken = true), Promise.reject(new Error("no provider here"))) }, key: () => "r".repeat(64) });
  const req = Object.assign(new PassThrough(), { method: "POST", url: RELAY_PATH, headers: { authorization: `Bearer ${"r".repeat(64)}`, ...headers } });
  const res = Object.assign(new PassThrough(), { writeHead: () => {} });
  req.end(JSON.stringify({ system: "s", messages: [{ role: "user", content: "q" }], maxTokens: 10, timeoutMs: 1000 }));
  await handle(req, res);
  return taken;
};

/** A host service's model job, up to the question to Settings: an identity it takes gets as far as asking. */
const jobs = (aud) => async (headers) => {
  const held = createPersonJobs({ tenant: () => ({ ...tenant, features: { ...tenant.features, settings: true } }), aud, bearer: () => "s", ledger: {}, fetch: async () => ({ ok: false }) });
  const error = await held.settle({ job: "memory", identity: headers[IDENTITY_HEADER] ?? "" }).catch((caught) => caught);
  return error.reason !== "no_identity";
};

/** `[service, door, audience, check]`, and `own`: the job's key that door takes besides the head's. */
const DOORS = [
  ["artifacts", "tools and pages", "artifacts", viaServiceAccess("artifacts")],
  ["browser-broker", "the raw door", "browser-broker", viaAuthorizer("browser-broker")],
  ["browser-live", "the panel", "browser-live", viaAuthorizer("browser-live")],
  ["code", "code_status", "code", viaServiceAccess("code")],
  ["code-reader", "tools and refresh", "code-read", viaServiceAccess("code-read")],
  ["code-reader", "a plan's report", "planning", viaServiceAccess("planning")],
  ["escalation", "questions, secrets, handoffs and screens", "escalation", viaAuthorizer("escalation")],
  ["memory-gate", "a person's model job", "memory", jobs("memory")],
  ["pages", "tools and pages", "pages", viaServiceAccess("pages")],
  ["planning", "tools and plans", "planning", viaServiceAccess("planning")],
  ["projects", "tools and pages", "projects", viaServiceAccess("projects")],
  ["skills", "tools and libraries", "skills", viaAuthorizer("skills")],
  ["skills", "a person's own rules files", "skills", ownRules],
  ["watch", "tools", "watch", viaAuthorizer("watch")],
  ["websearch", "a person's model job", "websearch", jobs("websearch")],
  ["websearch", "the research relay", "code-read", relay],
  ["workspace", "a voice's files", "workspace", viaServiceAccess("workspace")],
  ["workspace", "the Files page", "workspace-files", ownFiles],
  ["workspace", "the file tools as the person", "workspace-files", viaServiceAccess("workspace-files")],
  ["workspace", "a project's checks", "code-read", viaServiceAccess("code-read")],
  ["settings", "the Settings area", "settings", settingsDoor(undefined)],
  ...REPOSITORY_CALLERS.map((caller) => ["settings", `repositories for ${caller.aud}`, caller.aud, settingsDoor(caller.lists)]),
  ...SERVICE_CALLERS.map((caller) => ["settings", `the model of ${caller.aud}'s job`, caller.aud, settingsDoor(caller.accepts, caller.signer ? ["head", caller.signer] : ["head"]), caller.signer]),
  ...["artifacts", "code", "code-reader", "escalation", "memory-gate", "pages", "planning", "projects", "settings", "skills", "watch", "websearch", "workspace"].flatMap((service) => [
    [service, "erasure", "erasure", erasure],
    [service, "export", "export", exporting],
  ]),
];

const compose = parseYaml(readFileSync(fileURLToPath(new URL("../../deploy/compose/compose.yml", import.meta.url)), "utf8"), { merge: true });
const mounts = (service) => (compose.services[service].volumes ?? []).map(String);

test("every service given the public keys has a door in this table", () => {
  const verifiers = Object.keys(compose.services).filter((name) => !name.startsWith("api") && mounts(name).some((volume) => volume.endsWith(":/run/vera/identity.d:ro")));
  assert.deepEqual([...new Set(DOORS.map(([service]) => service))].sort(), [...verifiers, "settings"].sort());
});

test("every door takes the head's identity and refuses every other", async (t) => {
  for (const [service, door, aud, check, own] of DOORS) {
    await t.test(`${service}: ${door}`, async () => {
      const good = claimsFor(aud);
      assert.equal(await check(header(signIdentity(good, keys.head))), true, "the head's own is taken");
      const refused = {
        "no identity": {},
        "an expired one": header(signIdentity(good, keys.head, { now: Date.now() - 120_000, ttlSec: 60 })),
        "another audience": header(signIdentity(claimsFor("somewhere-else"), keys.head)),
        "another tenant": header(signIdentity(good, { ...keys.head, tenant: "elsewhere" })),
        "the old secret after its time": header(sharedIdentity(good, keys.shared)),
      };
      for (const signer of Object.keys(SIGNERS).filter((name) => name !== "head" && name !== own)) refused[`the ${signer} key, for a person`] = header(signIdentity(good, keys.signer(signer)));
      for (const [what, headers] of Object.entries(refused)) assert.equal(await check(headers), false, what);
      assert.equal(await check(header(signIdentity({ uid: PERSON.uid, email: PERSON.email, aud, outside: true }, keys.head))), OPEN_TO_OUTSIDERS.has(check), "somebody outside the installation");
    });
  }
});

/** A value of the shared secret's time that carries `inner` as the new one, as the head wraps a member's during an update. */
const wrapped = (claims, inner) => sharedIdentity({ ...claims, v2: inner }, keys.shared);

test("no door takes an outside value posing as a member's, bare or inside the old one, while the old secret is still accepted", async () => {
  testIdentity(TENANT, { upgraded: true, release: "r1" });
  for (const [service, door, aud, check] of DOORS) {
    const outside = signIdentity({ uid: PERSON.uid, email: PERSON.email, aud, outside: true }, keys.head);
    assert.ok(outside.startsWith("v3."));
    // The signature covers the version, so the prefix cannot be changed.
    assert.equal(await check(header(`v2.${outside.slice(3)}`)), false, `relabelled: ${service} ${door}`);
    // A service reads the value carried inside only where it is a member's: an outside one there is nothing it takes.
    assert.equal(await check(header(wrapped({ uid: PERSON.uid, address: PERSON.email, aud }, outside))), false, `wrapped: ${service} ${door}`);
  }
});

/**
 * Every place of the services that judges an identity, and how many times it builds or calls a judge. A new one fails here until its door is in `DOORS` and this
 * table; so does a new door opened to somebody outside.
 */
const JUDGES = {
  "erasure/route.mjs": 3,
  "providers/person-jobs.mjs": 1,
  "services/artifacts/server.mjs": 2,
  "services/browser-broker/profile-broker.mjs": 1,
  "services/browser-live/live-server.mjs": 1,
  "services/code-reader/server.mjs": 4,
  "services/code/server.mjs": 2,
  "services/connect/connect.mjs": 1,
  "services/escalation/server.mjs": 2,
  "services/memory-gate/server.mjs": 1,
  "services/pages/server.mjs": 2,
  "services/planning/server.mjs": 2,
  "services/projects/server.mjs": 2,
  "services/settings/access.mjs": 1,
  "services/settings/service.mjs": 1,
  "services/skills/server.mjs": 3,
  "services/watch/server.mjs": 2,
  "services/websearch/model-relay.mjs": 1,
  "services/websearch/server.mjs": 1,
  "services/workspace/server.mjs": 5,
  "services/workspace/tools.mjs": 2,
  "tenant/scope.mjs": 3,
  "tenant/service-access.mjs": 3,
};
/** Where a door is opened to somebody outside, and how many there. */
const OPENS = { "erasure/route.mjs": 2, "services/settings/http.mjs": 1, "services/skills/server.mjs": 1, "services/workspace/server.mjs": 1 };

test("every judge of an identity in the sources is a known one, and so is every door open to somebody outside", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const found = { judges: {}, opens: {} };
  for (const name of readdirSync(root, { recursive: true })) {
    // The verifier itself, and what only tests load, judge for nobody.
    if (!name.endsWith(".mjs") || /(\.test|\.fixture)\.mjs$|node_modules|^secrets\//.test(name)) continue;
    const source = readFileSync(join(root, name), "utf8");
    const judges = source.match(/\b(serviceAccess|createAuthorizer|verifyIdentity|callerFromHeaders|createErasureRoute)\(|\.identify\(/g)?.length;
    const opens = source.match(/outsiders: true/g)?.length;
    if (judges) found.judges[name] = judges;
    if (opens) found.opens[name] = opens;
  }
  assert.deepEqual(found, { judges: JUDGES, opens: OPENS });
});

test("the owner's address erases nobody, whatever account is signed with it", () => {
  const asked = (who) => erasurePerson(header(signIdentity({ aud: "erasure", uid: "c".repeat(24), ...who }, keys.head)), { tenant, key: readServiceIdentityKey(TENANT), secret: keys.shared });
  for (const outside of [false, true]) {
    assert.equal(asked({ email: tenant.access.owner, outside }).status, 403, outside ? "somebody outside" : "a member");
    assert.equal(asked({ email: PERSON.email, outside }).ok, true);
  }
});

test("an address the file names still finds somebody outside's records, and nothing of what the file keys to it", () => {
  const { email: listed } = addressSlots(tenant).find((slot) => slot.email !== tenant.access.owner);
  const asked = (read, aud, email, outside) => read(header(signIdentity({ aud, uid: "c".repeat(24), email, outside }, keys.head)), { tenant, key: readServiceIdentityKey(TENANT), secret: keys.shared }).person;
  for (const [read, aud] of [[erasurePerson, "erasure"], [exportPerson, "export"]]) {
    const named = asked(read, aud, listed, true);
    assert.deepEqual([named.addresses, asFiled(named).addresses], [[listed], []], aud);
    assert.equal(asFiled(named).email, `${"c".repeat(24)}@outside.invalid`, aud);
    assert.deepEqual(asFiled(asked(read, aud, "sam@elsewhere.example", true)).addresses, ["sam@elsewhere.example"], aud);
    // A member is matched by their address as before.
    assert.deepEqual(asFiled(asked(read, aud, listed, false)).addresses, [listed], aud);
  }
});

test("the outside doors, which run in the head's own process, are taken as the head by the services they call", async () => {
  for (const [service, , aud, check] of DOORS.filter(([name, door]) => ["projects", "skills", "memory-gate"].includes(name) && door !== "erasure" && door !== "export")) {
    assert.equal(await check(header(signIdentity({ ...claimsFor(aud), machine: "outside-app" }, keys.head))), true, service);
  }
});

/** Every string the files and environment of a compose service hold, tried as a key. */
function held(service) {
  const found = new Set(Object.values(compose.services[service].environment).map(String));
  const keyring = readFileSync(keyringFile(TENANT), "utf8");
  for (const volume of mounts(service)) {
    if (volume.includes("identity.d")) found.add(keyring), JSON.parse(keyring).keys.forEach((key) => found.add(key.publicKey));
    assert.ok(!/identity\.key|\.pem:/.test(volume), `${service} is given ${volume}`);
  }
  // What its own credentials copy holds: the keys of its bearers, which are no identity's.
  for (const value of ["CODE_READER_API_KEY", "model-relay.key", "code-check.key", "browser-gate.key"]) found.add(`${value}-${"v".repeat(48)}`);
  return [...found];
}

test("what the code reader and the browsers' broker hold makes no identity that any door takes, not even while the old secret is still accepted", async () => {
  // The release of the update: the services that hold the old secret take it, so a forger who had it would be let in.
  testIdentity(TENANT, { upgraded: true, release: "r1" });
  const pages = DOORS.find(([service]) => service === "pages")[3];
  assert.equal(await pages(header(sharedIdentity(claimsFor("pages"), keys.shared))), true, "the window is open");
  const kids = [...readKeyring(keyringFile(TENANT)).keys.keys()];
  for (const service of ["code-reader", "browser-broker"]) {
    for (const secret of held(service)) {
      for (const [, door, aud, check] of DOORS) {
        const forged = [sharedIdentity(claimsFor(aud), secret)];
        let key = null;
        try {
          key = createPrivateKey(secret);
        } catch {
          // Not a private key.
        }
        if (key) {
          for (const kid of kids) {
            const body = `v2.${Buffer.from(JSON.stringify({ kid, tid: TENANT, ...claimsFor(aud), iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 60 })).toString("base64url")}`;
            forged.push(`${body}.${sign(null, Buffer.from(body), key).toString("base64url")}`);
          }
        }
        for (const value of forged) assert.equal(await check(header(value)), false, `${service} forged one for ${door}`);
      }
    }
  }
});
