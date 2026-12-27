// Shared by the tests of this package: a tenant directory made from the `homebase` fixture in a scratch folder, a stand-in
// for the capability check, an executor that records what it was asked, and the service core wired to all of them over a real
// git repository. Not a test file itself.
import { parse as parseYaml } from "yaml";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IMPLIED } from "../../tenant/capabilities.mjs";
import { openAudit } from "./audit.mjs";
import { createJobs } from "./jobs.mjs";
import { createErasedEntries } from "./erased-entries.mjs";
import { createSettings } from "./settings.mjs";
import { openStore } from "./store.mjs";
import { openBroker } from "../secrets-broker/service.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const FIXTURE = join(HERE, "..", "..", "tenant", "tenant.homebase.fixture.yaml");

export const ADMIN = { email: "admin@example.com", name: "Ada Admin", userId: "u-admin" };
export const EDITOR = { email: "editor@example.com", name: "Ed Editor", userId: "u-editor" };
export const READER = { email: "reader@example.com", name: "Rae Reader", userId: "u-reader" };
export const USERMGR = { email: "usermgr@example.com", name: "Uma Manager", userId: "u-usermgr" };
export const NOBODY = { email: "nobody@example.com", name: "No Body", userId: "u-nobody" };
// two people who hold no capability of their own.
export const ALICE = { email: "alice@example.com", name: "Alice Dev", userId: "u-alice" };
export const BOB = { email: "bob@example.com", name: "Bob Dev", userId: "u-bob" };
// A person who names and grants the keys machines read, and may see the Settings area, and holds nothing else.
export const KEEPER = { email: "keeper@example.com", name: "Kay Keeper", userId: "u-keeper" };

const GRANTS = {
  [ADMIN.email]: ["settings.read", "settings.write", "credentials.write", "users.manage", "secrets.write"],
  [KEEPER.email]: ["settings.read", "secrets.write"],
  [ALICE.email]: [],
  [BOB.email]: [],
  [EDITOR.email]: ["settings.read", "settings.write"],
  [READER.email]: ["settings.read"],
  [USERMGR.email]: ["settings.read", "users.manage"],
};
/** Same signature as `can` in src/tenant/capabilities.mjs, including what a grant holds besides itself (`IMPLIED`). */
export const can = (tenant, email, capability) => {
  const held = GRANTS[email] ?? [];
  return tenant !== null && (held.includes(capability) || held.some((grant) => IMPLIED[grant]?.includes(capability)));
};

export function fakeExecutor({ fail = {} } = {}) {
  const steps = [];
  return {
    steps,
    async run(step) {
      steps.push(step);
      const key = step.kind === "apply" ? `apply:${step.class}` : step.kind;
      if (fail[key]) return { ok: false, code: 1, output: typeof fail[key] === "string" ? fail[key] : "boom" };
      return { ok: true, code: 0, output: "fine" };
    },
  };
}

/** A tenant directory `<scratch>/tenants/homebase/` with the fixture as `tenant.yaml`, a prompt file and the credentials folder. */
export function makeTenantDir() {
  const scratch = mkdtempSync(join(tmpdir(), "settings-test-"));
  const root = join(scratch, "tenants");
  const dir = join(root, "homebase");
  mkdirSync(join(dir, "prompts", "voice"), { recursive: true });
  mkdirSync(join(dir, "legal"), { recursive: true });
  mkdirSync(join(dir, "brand"), { recursive: true });
  writeFileSync(join(dir, "tenant.yaml"), readFileSync(FIXTURE, "utf8"));
  writeFileSync(join(dir, "prompts", "voice", "chat.md"), "You are Aria.\n");
  const clients = join(scratch, "credentials");
  mkdirSync(join(clients, "homebase"), { recursive: true });
  // The tenant file as it stands, which is what says whose a sealed value is.
  const tenant = () => parseYaml(readFileSync(join(dir, "tenant.yaml"), "utf8"));
  return { scratch, root, dir, clients, tenant, cleanup: () => rmSync(scratch, { recursive: true, force: true }) };
}

/**
 * What the service reaches the network with, in a test that does not give it a stand-in: each refuses as an unreachable host does, so no test of this package
 * connects to anything (`resolveHost` below answers every name with a public address, and a real transport would then go there).
 */
const unreachable = () => Object.assign(new Error("getaddrinfo ENOTFOUND (the tests of this package have no network)"), { code: "ENOTFOUND" });
const offlineFetch = async () => {
  throw unreachable();
};
const offlineTransport = () => {
  const req = new EventEmitter();
  req.destroy = () => req;
  req.write = () => true;
  req.setTimeout = () => req;
  req.end = () => void setImmediate(() => req.emit("error", unreachable()));
  return req;
};

/** Everything wired together. `resolveHost` answers every name with a public address unless a test passes another. */
export async function makeSettings({ executor = fakeExecutor(), rebuild = "queue", resolveHost = async () => [{ address: "93.184.216.34" }], env = {}, sharedRepo = false, browserProfilesFor, connectorTransport = offlineTransport, modelTransport = offlineTransport, proxyFetch = offlineFetch, openidFetch = offlineFetch, signInFetch = offlineFetch, codeFetch = offlineFetch, can: canOf = can, connectorCatalog, tenantText, challengeCounts, brokerFor = (engine) => engine, storeFor = (t) => openStore({ tenantDir: t.dir }) } = {}) {
  const t = makeTenantDir();
  if (sharedRepo) {
    // The live layout: the tenants root is the repository, with other tenants beside this one.
    mkdirSync(join(t.root, "other"), { recursive: true });
    writeFileSync(join(t.root, "other", "tenant.yaml"), "id: other\n");
    writeFileSync(join(t.root, "README.md"), "tenants\n");
    const git = (...args) => execFileSync("git", ["-C", t.root, "-c", "user.email=o@example.com", "-c", "user.name=owner", ...args], { encoding: "utf8" });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "tenants");
  }
  if (tenantText) writeFileSync(join(t.dir, "tenant.yaml"), tenantText(readFileSync(join(t.dir, "tenant.yaml"), "utf8")));
  const store = storeFor(t);
  await store.init();
  await store.snapshot();
  const state = join(t.scratch, "state");
  const audit = openAudit({ file: join(state, "audit.jsonl"), keyFile: join(t.scratch, "audit.key") });
  const jobs = createJobs({ dir: join(state, "jobs"), executor, rebuild });
  const childEnv = { ...process.env, VERA_CLIENTS_DIR: t.clients, VERA_VAULT_KEY_FILE: join(t.scratch, "vault.key"), ...env };
  // The secrets broker, in this process: the engine has the client's methods, so Settings is wired to it as it is to the real service.
  const engine = openBroker({ tenantDir: t.dir, stateDir: join(state, "broker"), env: childEnv });
  // `brokerFor` puts something between Settings and the engine (the real HTTP surface and client, for a test of the door).
  const broker = await brokerFor(engine);
  const erasedEntries = createErasedEntries({ file: join(state, "erased-entries.json"), key: () => "k".repeat(64) });
  const settings = createSettings({ tenantId: "homebase", tenantDir: t.dir, store, audit, jobs, erasedEntries, executor, scratchDir: state, can: canOf, env: childEnv, broker, resolveHost, ...(connectorCatalog ? { connectorCatalog } : {}), ...(browserProfilesFor ? { browserProfilesFor } : {}), ...(challengeCounts ? { challengeCounts } : {}), ...(connectorTransport ? { connectorTransport } : {}), ...(modelTransport ? { modelTransport } : {}), ...(proxyFetch ? { proxyFetch } : {}), openidFetch, signInFetch, codeFetch });
  return { ...t, store, audit, jobs, executor, settings, erasedEntries, broker: engine, env: childEnv, state };
}
