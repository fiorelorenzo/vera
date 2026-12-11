// What each service of the installation is given, from the tenant (service-values.mjs): which services run, on which ports, with which credential files and settings.
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { UNITS, UNIT_TENANT_FEATURE, defaultRepoRoot, featuresFromTenant, mergeValues } from "./service-values.mjs";

const enabled = (features) => UNITS.filter((unit) => features[unit.feature] !== false).map((unit) => unit.output);

// A tenant's own `features` object (LOR-397), not this module's private unit-feature-keyed shape: `featuresFromTenant` translates one into the other via `UNIT_TENANT_FEATURE`.
function tenantWithFeatures(overrides = {}) {
  const { providerKind = "subscription", ...featureOverrides } = overrides;
  return {
    id: "homebase",
    models: { providers: [{ id: "claude", kind: providerKind, label: "Claude", models: [{ id: "m", label: "M" }] }] },
    features: { dispatch: true, escalation: true, browser: true, memory: true, inboxPush: true, budgetGuard: true, meilisearch: false, ...featureOverrides },
  };
}

function withClientsDir(dir, fn) {
  const before = process.env.ASSISTANT_CLIENTS_DIR;
  process.env.ASSISTANT_CLIENTS_DIR = dir;
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.ASSISTANT_CLIENTS_DIR;
    else process.env.ASSISTANT_CLIENTS_DIR = before;
  }
}

test("a service is the tenant's own flag's: dispatch and browser off take their services with them, the others stay", () => {
  const out = enabled(mergeValues({}, tenantWithFeatures({ dispatch: false, browser: false })).features);
  assert.ok(!out.includes("assistant-dispatch.service") && !out.includes("assistant-browser-broker.service"));
  assert.ok(out.includes("assistant-escalation.service") && out.includes("assistant-budget-guard.service"));
});

test("with every gated feature off only the services with no tenant flag are left (the web search, which always runs)", () => {
  const features = mergeValues({}, tenantWithFeatures({ dispatch: false, escalation: false, browser: false, budgetGuard: false, memory: false })).features;
  const left = enabled(features);
  for (const unit of UNITS.filter((u) => UNIT_TENANT_FEATURE[u.feature] !== null)) assert.ok(!left.includes(unit.output), `${unit.output} should have been skipped`);
  assert.deepEqual(left, ["assistant-websearch.service"]);
  assert.ok(!left.some((name) => /tunnel/.test(name)), "no host tunnel service: the ingress is the compose project's");
});

test("the skills service runs only for a tenant that turns the feature on, on that tenant's own port", () => {
  assert.ok(!enabled(mergeValues({}, tenantWithFeatures({ skills: false })).features).includes("assistant-skills.service"));
  const on = mergeValues({}, { ...tenantWithFeatures({ skills: true }), skills: { port: 8399 } });
  assert.ok(enabled(on.features).includes("assistant-skills.service"));
  assert.equal(on.ports.skills, 8399);
});

test("the budget guard runs only where there is a window to read: a plan, or a per-user allowance", () => {
  const guard = (tenant) => featuresFromTenant(tenant).budgetGuard;
  assert.equal(guard(tenantWithFeatures({ budgetGuard: true })), true, "a plan has windows");
  assert.equal(guard(tenantWithFeatures({ budgetGuard: true, providerKind: "anthropic" })), false, "an API key has no subscription window to guard");
  assert.equal(guard({ ...tenantWithFeatures({ budgetGuard: true, providerKind: "anthropic" }), spend: { perUser: { start: 1, refill: 1, interval: { value: 1, unit: "days" } } } }), true, "a per-user allowance is a window");
  assert.equal(guard(tenantWithFeatures({ budgetGuard: false })), false);
});

// LOR-560: the notifier runs one pass per inbox sender and the watcher posts each alert as the user it belongs to, so neither is pinned to one user or one token file.
function tenantPosting({ senders, watchPort = 8324, ...features } = {}) {
  return {
    ...tenantWithFeatures({ routineNotify: true, watch: true, ...features }),
    credentials: { INBOX_TOKEN: "inbox.token", WATCH_API_KEY: "watch.token", OTHER_TOKEN: { path: "personal/other.token" } },
    inbox: { senders: senders ?? [{ name: "dispatch", tokenRef: "INBOX_TOKEN", userId: "000000000000000000000001" }] },
    servers: [{ name: "watch", transport: { kind: "streamable-http", url: `http://127.0.0.1:${watchPort}/mcp` } }],
  };
}

test("the notifier and the watch server run only when their flags are on; they pin no single inbox user or token file, and the watch server's port and bearer are the tenant's", () => {
  assert.ok(!enabled(mergeValues({}, tenantWithFeatures({})).features).some((name) => /routine-notify|assistant-watch/.test(name)));
  const v = withClientsDir("/srv/clients", () => mergeValues({}, tenantPosting({ watchPort: 8377 })));
  assert.ok(enabled(v.features).includes("assistant-routine-notify.service") && enabled(v.features).includes("assistant-watch.service"));
  assert.equal(v.ports.watch, 8377);
  assert.equal(v.ownerUserId, "");
  assert.equal(v.inboxTokenFile, "");
  assert.equal(v.watchTokenFile, "/srv/clients/homebase/watch.token", "the file `WATCH_API_KEY` names, the one doctor reads");
  const several = [
    { name: "a", tokenRef: "INBOX_TOKEN", userId: "000000000000000000000001" },
    { name: "b", tokenRef: "OTHER_TOKEN", userId: "000000000000000000000002" },
  ];
  const many = mergeValues({}, tenantPosting({ senders: several }));
  assert.deepEqual([many.ownerUserId, many.inboxTokenFile], ["", ""], "several users: none pinned");
  assert.throws(() => mergeValues({}, tenantPosting({ senders: [] })), /no inbox\.senders/);
});

test("a credential under the home directory keeps %h in its path, so the values do not depend on whose checkout computed them", () => {
  const v = withClientsDir(join(homedir(), ".config", "assistant", "credentials"), () => mergeValues({}, tenantPosting()));
  assert.equal(v.watchTokenFile, "%h/.config/assistant/credentials/homebase/watch.token");
});

test("the repo root is written relative to the home directory when it lives there, wherever the checkout is", () => {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const saved = process.env.HOME;
  try {
    process.env.HOME = dirname(repoRoot);
    assert.equal(defaultRepoRoot(), `%h/${basename(repoRoot)}`);
    process.env.HOME = repoRoot;
    assert.equal(defaultRepoRoot(), "%h");
    process.env.HOME = join(repoRoot, "elsewhere");
    assert.equal(defaultRepoRoot(), repoRoot);
  } finally {
    process.env.HOME = saved;
  }
});

function tenantServingPages({ pagesPort = 8325 } = {}) {
  return {
    ...tenantWithFeatures({ pages: true }),
    credentials: { PAGES_API_KEY: "pages.token" },
    servers: [{ name: "pages", transport: { kind: "streamable-http", url: `http://127.0.0.1:${pagesPort}/mcp` } }],
  };
}

test("the pages service runs with features.pages, on the port of the tenant's pages server and its own bearer file, and drags no inbox service in; without the server or the key it is refused", () => {
  assert.ok(!enabled(mergeValues({}, tenantWithFeatures({})).features).some((name) => /assistant-pages/.test(name)));
  const v = withClientsDir("/srv/clients", () => mergeValues({}, tenantServingPages({ pagesPort: 8391 })));
  assert.ok(enabled(v.features).includes("assistant-pages.service"));
  assert.equal(v.ports.pages, 8391);
  assert.equal(v.pagesTokenFile, "/srv/clients/homebase/pages.token");
  assert.ok(!enabled(v.features).some((name) => /routine-notify|assistant-watch/.test(name)));
  assert.throws(() => mergeValues({}, { ...tenantServingPages(), servers: [] }), /features\.pages needs a `pages` server/);
  assert.throws(() => mergeValues({}, { ...tenantServingPages(), credentials: {} }), /PAGES_API_KEY/);
});

function tenantServingArtifacts({ port = 8327, artifacts } = {}) {
  return {
    ...tenantWithFeatures({ artifacts: true }),
    domain: "homebase.example.test",
    ...(artifacts ? { artifacts } : {}),
    credentials: { ARTIFACTS_API_KEY: "artifacts.token" },
    servers: [{ name: "artifacts", transport: { kind: "streamable-http", url: `http://127.0.0.1:${port}/mcp` } }],
  };
}

test("the artifacts service runs with features.artifacts, on its server's port, the directory the head mounts and its own key file; without the server or the key it is refused", () => {
  assert.ok(!enabled(mergeValues({}, tenantWithFeatures({})).features).some((name) => /assistant-artifacts/.test(name)));
  const v = withClientsDir("/srv/clients", () => mergeValues({}, tenantServingArtifacts({ port: 8391, artifacts: { dir: "/srv/artifacts", retentionDays: 30, noticeDays: 21, maxBytes: 1048576 } })));
  assert.equal(v.ports.artifacts, 8391);
  assert.equal(v.artifactsDir, "/srv/artifacts");
  assert.equal(v.artifactsTokenFile, "/srv/clients/homebase/artifacts.token");
  assert.equal(v.artifactsBaseUrl, "https://homebase.example.test/artifacts");
  assert.deepEqual([v.artifactsRetentionDays, v.artifactsMaxBytes], [30, 1048576]);
  const plain = mergeValues({}, tenantServingArtifacts());
  assert.deepEqual([plain.artifactsRetentionDays, plain.artifactsMaxBytes], [14, 33554432]);
  assert.match(plain.artifactsDir, /\/assistant\/homebase\/artifacts$/);
  assert.throws(() => mergeValues({}, { ...tenantServingArtifacts(), servers: [] }), /features\.artifacts needs an `artifacts` server/);
  assert.throws(() => mergeValues({}, { ...tenantServingArtifacts(), credentials: {} }), /ARTIFACTS_API_KEY/);
});

test("the live browser reader runs only with features.browserPanel, on the product's own port", () => {
  assert.ok(!enabled(mergeValues({}, tenantWithFeatures({})).features).includes("assistant-browser-live.service"));
  const v = mergeValues({}, tenantWithFeatures({ browserPanel: true }));
  assert.ok(enabled(v.features).includes("assistant-browser-live.service"));
  assert.equal(v.ports.live, 8326);
});

test("values without a tenant are refused", () => {
  assert.throws(() => mergeValues({}), /no tenant/);
  assert.equal(mergeValues({ tenant: "acme" }).tenant, "acme");
});
