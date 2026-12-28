// The Settings service's core, with no HTTP in it. One object per tenant that reads the configuration, accepts a
// change from an authenticated caller, validates it against the schema and the policy of what the head may write, commits
// it with the caller as author, applies what needs applying and records every outcome in the audit trail.
//
// A change goes through these steps, in this order, and stops at the first that refuses:
//   1. the caller holds a capability to change anything at all (`settings.write`, `credentials.write` or `users.manage`);
//   2. under the lock, hand edits in the tenant's folder are committed as a snapshot of their own;
//   3. the revision the caller saw is still the current one (a second admin's change is never silently overwritten);
//   4. `prepareChange`: operations applied to the YAML, every changed path checked against the policy and the connector,
//      credential and file rules, the result validated as a tenant;
//   5. the caller holds the capability of every path that changed;
//   6. the result is rendered in a scratch copy (`preflight`): a change that would not render is refused before it is saved;
//   7. credentials are written to the vault, files and `tenant.yaml` to the folder, one commit made; any failure restores
//      the folder to what it was;
//   8. the plan the restart class calls for is queued as a job, and the answer carries the job to poll.
import { modelJobs } from "../../providers/model-jobs.mjs";
import { pictureRoutesView } from "../../providers/picture-routes.mjs";
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import { parse as parseYaml } from "yaml";
import { LIBRECHAT_OWN_TOOLS, loadToolCosts } from "../../shared/tool-cost.mjs";
import { INITIATIVE_EVERY, OIDC_CREDENTIAL_REFS, isTenantEmail, parseTenantText } from "../../tenant/tenant.mjs";
import { checkOpenIdConfig } from "../../cli/lib/doctor-openid.mjs";
import { faceConfigOf } from "../../tenant/face-config.mjs";
import { CAPABILITY, CLASS_ORDER, annotateSchema } from "./fields.mjs";
import { ChangeError, IMAGE_FILE, TEXT_FILE, isInstallServer, prepareChange } from "./changes.mjs";
import { keepOutside } from "./outside.mjs";
import { canSend } from "./tool-levels.mjs";
import { isForeignVoiceFile, isMine, isPersonal, ownerOf, refsOfPersonal, touchesOwned, withoutPersonal } from "./personal.mjs";
import { createConnections } from "./connections.mjs";
import { agentConnectorCall, agentConnectorTools } from "./agent-connectors.mjs";
import { initiativeReads, initiativeSources, listedByRound, toolUse } from "./initiative-sources.mjs";
import { createMachineConnectors } from "./machine-connectors.mjs";
import { createBrokerClient } from "../../secrets/broker-client.mjs";
import { createSecrets } from "./secrets.mjs";
import { reconcileIndex } from "./secret-census.mjs";
import { createCredentials } from "./credentials.mjs";
import { serviceChanges } from "./feature-services.mjs";
import { isBearerRef } from "./browser-mounts.mjs";
import { CODE_KEYS_KIND, CODE_READER_REF, CODE_TOOLS_REF, createCodeSetup } from "./code-setup.mjs";
import { accessEndedSubject, addressChangedSubject, describeChange, languageOf, say, subjectFor } from "./text.mjs";
import { accessOf, accountAccess, mayConnectSome, normalizeEmail, ownerEmail, rosteredEmails, rostersOf } from "../../tenant/capabilities.mjs";
import { holdingsOf, isNamed, moveOps, slotsOf } from "../../tenant/address-slots.mjs";
import { endRefusal, grantedBeyond } from "./roster-rules.mjs";
import { StoreError } from "./store.mjs";
import { pathToString } from "./ops.mjs";
import { createBrowsers } from "./browsers.mjs";
import { createConnectorTest } from "./connector-test.mjs";
import { catalog as shippedCatalog } from "./connector-catalog/index.mjs";
import { isDatabaseServer } from "./connector-catalog/database.mjs";
import { MAX_TOOLS, classifyTools, createDiscover } from "./connector-discover.mjs";
import { checkProblem, openConnectorChecks, openConnectorPending } from "./connector-checks.mjs";
import { outagesOf } from "../../cli/lib/outside-servers.mjs";
import { acceptDigests, changesOf, digestsUnreadable, markSeen, readWatch, recordListed } from "../../shared/tool-watch.mjs";
import { createLogos } from "../../render/logos.mjs";
import { svgProblem } from "../../render/brand/svg-safety.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { TESTABLE_KINDS, createBedrockTest, createModelLister, createModelTest, openTestLog } from "./model-test.mjs";
import { createCatalog } from "./catalog.mjs";
import { credentialOf } from "../../providers/model-providers.mjs";
import { bedrockCredentialsDir } from "../../secrets/bedrock-credentials.mjs";
import { renameAddress } from "../../secrets/holder-keys.mjs";
import { clientsDir as installClientsDir, subscriptionProxyPort } from "../../tenant/install.mjs";
import { credentialRootFor } from "../../render/render-env.mjs";
import { loginFileOf, readLogin } from "../../install/oidc-accounts.mjs";
import { createSignIn } from "./sign-in.mjs";
import { listProxyModels, readApiKey } from "../../providers/subscription-proxy.mjs";
import { isOwnService } from "../../tenant/service-servers.mjs";
import { accountKindOf, entryIsOpen, refusedMessage } from "./own-accounts.mjs";
import { assertGoogleRoom, changesOwnConnectors, createOwnChangeCount, isAdministrator } from "./member-limits.mjs";
import { createClientUploads } from "./client-uploads.mjs";
import { googleClientFileFor } from "../../tenant/hosted-servers.mjs";
import { isMessagingServer } from "./servers.mjs";
import { notEnabled } from "../../shared/not-enabled.mjs";
import { checkStorageChange, completeStorageOps, createStorage } from "./storage.mjs";
import { checkMailChange, checkOwnerChange, completeMailOps } from "./mail.mjs";

const MAX_NOTE = 300;

class Mutex {
  #tail = Promise.resolve();
  run(fn) {
    const result = this.#tail.then(fn, fn);
    this.#tail = result.catch(() => {});
    return result;
  }
}

/** What a person wrote as the reason, safe to put in a commit message: text only, short, and never shaped like a trailer. */
const cleanNote = (note) =>
  typeof note === "string"
    ? note.replace(/\r/g, "").slice(0, MAX_NOTE).split("\n").map((line) => line.replace(/^(\s*)Settings-/i, "$1Settings: ")).join("\n").trim()
    : "";

/**
 * Whether a change does nothing but put people into roles who were in none: the head reads who holds a role as it is now
 * (`services/tenantSettings.js`), so this one is applied with nothing restarted. Taking somebody out of a role, or moving
 * them, still recreates the head, which also ends what they have open.
 */
function onlyAddsMembers(before, after, paths) {
  if (paths.length === 0 || !paths.every((path) => path[0] === "roles" && path[2] === "members")) return false;
  if (before.roles.length !== after.roles.length) return false;
  const listed = new Set([ownerEmail(before), ...rosteredEmails(before)]);
  return before.roles.every((role, index) => {
    const next = after.roles[index];
    if (next.name !== role.name) return false;
    const members = new Set(next.members.map(normalizeEmail));
    const held = new Set(role.members.map(normalizeEmail));
    return [...held].every((email) => members.has(email)) && [...members].every((email) => held.has(email) || !listed.has(email));
  });
}

/**
 * Why a change would give somebody a second role, or null. The host reads a person in several rosters, and `access.member.members`, and a release before loads
 * neither: a rollback has to load the file, so Settings writes them only from the release after the one that reads them.
 */
function secondRole(before, after) {
  const beside = new Set((before.access?.member?.members ?? []).map(normalizeEmail));
  const added = (after.access?.member?.members ?? []).map(normalizeEmail).find((email) => !beside.has(email));
  if (added !== undefined) return `${added}: member beside a role is not set from here yet`;
  // The key itself, even empty, is one a release before does not load.
  if (after.access?.member?.members !== undefined && before.access?.member?.members === undefined) return "member beside a role is not set from here yet";
  const twice = rosteredEmails(after).find((email) => rostersOf(after, email).length > Math.max(1, rostersOf(before, email).length));
  return twice === undefined ? null : `${twice} is already in a role, and Settings gives a person one for now: take them out of it in the same change`;
}

const maxClass = (a, b) => (CLASS_ORDER.indexOf(a) >= CLASS_ORDER.indexOf(b) ? a : b);

/**
 * @param {{
 *   tenantId: string, tenantDir: string, store: ReturnType<import("./store.mjs").openStore>,
 *   audit: ReturnType<import("./audit.mjs").openAudit>, jobs: ReturnType<import("./jobs.mjs").createJobs>,
 *   executor: { run(step: object): Promise<{ok: boolean, code: number|null, output: string}> }, scratchDir: string,
 *   can: (tenant: object|null, email: string|null, capability: string) => boolean,
 *   env?: NodeJS.ProcessEnv, resolveHost?: (host: string) => Promise<Array<{address: string}>>,
 *   browserProfilesFor?: (tenant: object) => object | Promise<object>, connectorTransport?: Function, modelTransport?: Function, proxyFetch?: typeof fetch,
 * }} options `browserProfilesFor` is how a tenant's browser profiles are reached (`browserProfilesFor(tenant)` of `harness-container/for-tenant.mjs`
 *   in the service, `wire.mjs`); without it there is none and the browser flow answers "not enabled". `connectorCatalog` is the catalog of supported connectors, `connector-catalog/index.mjs`'s `catalog` unless a test stands in its own: `{ match(server) }` is what `connector-adds.mjs` needs to tell a supported addition from a custom one, and the wizards' doors also use `entries()`, `get(id)` and `logo(id)`. `connectorTransport` and `modelTransport`
 *   stand in for `https.request` in a test (the connector test, the discovery probe and the logo lookup; the model providers' test call and list); `proxyFetch` stands in for `fetch` toward the subscription proxy's model list, `openidFetch` for the one toward a sign-in provider's discovery document (the check after a change to the OAuth client),
 *   `signInFetch` for the requests of a sign-in test (discovery, token, userinfo).
 */
export function createSettings({ tenantId, tenantDir, store, audit, jobs, erasedEntries = null, executor, scratchDir, stateDir = dirname(scratchDir), can, env = process.env, resolveHost, browserProfilesFor = () => ({ list: async () => notEnabled("Browser profiles are not available here.") }), connectorCatalog = shippedCatalog, connectorTransport, modelTransport, proxyFetch, openidFetch = (url) => fetch(url, { signal: AbortSignal.timeout(5000) }), signInFetch, storageFetch, codeFetch, bedrockTest = createBedrockTest(), broker = createBrokerClient({ env }), challengeCounts = () => ({}), ownChanges = createOwnChangeCount(), desktop = () => null }) {
  const lock = new Mutex();
  const credentials = createCredentials({ env });
  const signIn = createSignIn({ current: () => current(), readSecret: (tenant, ref) => credentials.readValue(tenant, ref), checkValue: credentials.checkValue, can, audit, ...(signInFetch ? { fetchFn: signInFetch } : {}) });
  const testLog = openTestLog({ file: join(scratchDir, "model-tests.json") });
  const yamlFile = join(tenantDir, "tenant.yaml");
  const connectorChecks = openConnectorChecks({ file: join(scratchDir, "connector-checks.json") });
  const connectorPending = openConnectorPending({ file: join(scratchDir, "connector-pending.json") });
  const clientUploads = createClientUploads({ file: join(scratchDir, "google-client-uploads.json") });
  let schemaCache;

  // ---- reading -------------------------------------------------------------------------------------------------------

  async function current() {
    // The database store: the folder follows the database first, and stands as it is while the database is away.
    await store.pull?.();
    const text = await readFile(yamlFile, "utf8");
    let tenant = null;
    let error = null;
    try {
      tenant = parseTenantText(text, "tenant.yaml");
    } catch (err) {
      error = err;
    }
    return { text, tenant, error, config: parseYaml(text) ?? {} };
  }

  function need(caller, tenant, capability, action) {
    const email = caller?.email ?? null;
    if (tenant === null) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw new ChangeError("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", { code: "broken", status: 409 });
    }
    if (!email || !can(tenant, email, capability)) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { capability } });
      throw new ChangeError(`this account does not hold ${capability}`, { code: "forbidden", status: 403 });
    }
  }

  /** Every capability a change needs (and `credentials.write` when it carries credentials), asked before any of its validation is said. */
  function authorizeChange(caller, tenant, capabilities, carriesCredentials, action) {
    const caps = new Set(capabilities);
    if (carriesCredentials) caps.add(CAPABILITY.credentials);
    for (const cap of caps) need(caller, tenant, cap, action);
  }

  async function sync() {
    // Hand edits become a commit of their own before anything reads or changes the revision.
    const lang = await langNow();
    await store.snapshot({ subject: say(lang, "hand_subject"), author: say(lang, "hand_author") });
  }

  /**
   * Whether Vera's own rounds are on for the installation and how often she looks, for the head, which asks at every check and for any
   * signed-in person: nothing of it is secret. Which model a person's round runs on is `accounts.model`'s answer for the `initiative` job.
   */
  async function initiative() {
    const { tenant } = await current();
    return { on: tenant?.features.initiative === true, everyMinutes: INITIATIVE_EVERY[tenant?.initiative.every] ?? INITIATIVE_EVERY["1h"] };
  }

  /** The probes of the voices the caller may use (`initiative-sources.mjs`); none while the configuration does not load. */
  async function initiativeProbes(caller) {
    const { tenant } = await current();
    if (tenant === null) return { voices: [] };
    /** A browser side that cannot be asked costs the visits of this answer and nothing else. */
    const signIns = await browsers.signInsByMount().catch(() => ({}));
    return initiativeSources(tenant, caller, signIns);
  }

  /** Which of the listed tools a round may call (`initiative-sources.mjs`); none while the configuration does not load. */
  async function initiativeToolReads(caller, body) {
    const { tenant } = await current();
    if (tenant === null) return { reads: {} };
    // What the head has just listed is the only look at a connector a person signs in to: kept before it is judged.
    return initiativeReads(tenant, caller, body, recordListed({ stateDir, tenant, listed: listedByRound(tenant, caller, body) }));
  }

  /** What a person's own agent may use of the connectors listed (`agent-connectors.mjs`); nothing answered while the file does not load. */
  async function agentConnectors(caller, body) {
    const { tenant } = await current();
    if (tenant === null) return { servers: {} };
    return agentConnectorTools(tenant, caller, body, readWatch(stateDir));
  }

  /** Whether an agent below "everything" may make one call (`agent-connectors.mjs`); not while the file does not load. */
  async function agentCall(caller, body) {
    const { tenant } = await current();
    if (tenant === null) return { allowed: false };
    return agentConnectorCall(tenant, caller, body, readWatch(stateDir));
  }

  /**
   * How the faces are drawn and what each voice wears, for the head, which asks as it serves a page and for any signed-in person: it
   * is what every one of them sees. Nothing where the file has no faces or does not load.
   */
  async function face() {
    const { tenant } = await current();
    const config = tenant === null ? undefined : faceConfigOf(tenant);
    return config ? { style: config.style, looks: config.looks } : {};
  }

  async function state(caller) {
    return lock.run(async () => {
      // Who is asking is settled before anything is written, a snapshot commit included.
      let cur = await current();
      need(caller, cur.tenant, CAPABILITY.read, "read");
      await sync();
      // Asked before the file is read again: a change that lands in between makes what is saved on this one a conflict.
      const revision = await store.head();
      // With the database store the sync may have brought the folder on: what is shown is read from after it, and judged on it.
      if (store.pull) need(caller, (cur = await current()).tenant, CAPABILITY.read, "read");
      // A connector a person added for themselves is shown to an administrator by its name and its owner, nothing more: in the
      // configuration it is a stub at its own place (what an edit addresses by index stays where it was), and the keys it names are not listed.
      const hidden = withoutPersonal(cur.config, caller.email);
      const personalRefs = refsOfPersonal(cur.config, "", { others: true });
      const connectors = (cur.tenant.servers ?? []).filter((server) => !isInstallServer(server) && !isPersonal(server)).map((server) => server.name);
      connectorPending.prune((cur.tenant.servers ?? []).map((server) => server.name));
      return {
        revision,
        config: hidden.config,
        // The caller's own are marked: Settings sends them to the Connections page, where they are managed, instead of listing them as somebody else's.
        personal: hidden.personal.map((each) => (each.owner === normalizeEmail(caller.email) ? { ...each, mine: true } : each)),
        credentials: credentials.list(cur.tenant, cur.config).filter((row) => !personalRefs.has(row.ref)),
        // The last test call of each provider: when, whether it passed, how long it took, how many models it listed.
        modelTests: testLog.read((cur.tenant.models?.providers ?? []).map((provider) => provider.id)),
        // The catalog: every model each provider lists, which are enabled, new, hidden or retired, and what uses a retired one.
        modelCatalog: catalog.view(cur.tenant),
        // Every job that calls a model, where the file names it and what Vera picks when it names none.
        modelJobs: modelJobs(cur.config),
        // Where a voice with `pictures: true` would make one, in the order the head tries them, with the credential each key route spends.
        pictureRoutes: pictureRoutesView(cur.tenant),
        jobs: jobs.list(5).map(({ id, status, message, summary, createdAt, finishedAt, restart, guard }) => ({ id, status, message, summary, createdAt, finishedAt, restart, ...(guard ? { guard } : {}) })),
        capabilities: Object.values(CAPABILITY).filter((c) => can(cur.tenant, caller.email, c)),
        // The last check of each connector: when, whether it passed, how many tools it listed and how many of them ask first.
        connectorChecks: connectorChecks.read(connectors),
        // The outside servers that did not answer the last sync, and since when (`outside-servers.mjs`).
        outages: outagesOf(stateDir, connectors),
        // What each connector changed since somebody last looked: the rules that match nothing and the tools nobody sorted (`shared/tool-watch.mjs`).
        toolWatch: changesOf(stateDir, (cur.tenant.servers ?? []).filter((server) => !isPersonal(server)).map((server) => server.name)),
        ...(digestsUnreadable(stateDir) ? { toolDigestsUnreadable: true } : {}),
        // How many tools of each connector Vera's own rounds use, and why the rest are skipped.
        toolUse: cur.tenant.features.initiative === true ? toolUse(cur.tenant, (cur.tenant.servers ?? []).filter((server) => !isPersonal(server)), readWatch(stateDir)) : {},
        // The servers that are the installation's own services or a person's browser: not connectors, so a role's picker leaves them out.
        ownServices: (cur.tenant.servers ?? []).filter((server) => isOwnService(server) || isPersonal(server)).map((server) => server.name),
        // The connectors with a tool that sends, the only ones the `send` level of access from outside adds anything to.
        sendConnectors: (cur.tenant.servers ?? []).filter(canSend).map((server) => server.name),
        ...(cur.tenant.features.desktop ? { desktop: desktop() } : {}),
      };
    });
  }

  /**
   * Somebody looked at what a connector changed (`POST /v1/connectors/<name>/seen`): the tools it lists now are known and the rules that match nothing are
   * not waited for, so the unsorted ones stop asking. Looking removes cards for everyone who uses a shared connector, so it needs `settings.write`; the
   * connector of one person is its owner's alone.
   */
  async function markToolsSeen(caller, name) {
    const action = "connector.tools_seen";
    const cur = await current();
    const server = (cur.tenant?.servers ?? []).find((each) => each.name === name);
    if (server && isPersonal(server)) savedConnector(caller, cur, name, action);
    else need(caller, cur.tenant, CAPABILITY.write, action);
    const before = readWatch(stateDir).servers;
    const entry = server && Object.hasOwn(before, name) ? markSeen(stateDir, name) : undefined;
    if (entry === undefined) throw new ChangeError("there is nothing to look at for a connector of that name", { code: "not_found", status: 404 });
    audit.record({ actor: caller, action, target: name.slice(0, 64), outcome: "ok", detail: { rules: before[name].quiet.length, tools: before[name].unclassified.length } });
    return { ok: true };
  }

  /**
   * Somebody read what tools of a connector now say of themselves and lets apps outside Vera have them again (`POST
   * /v1/connectors/<name>/accept`, `{ tools: { name: digest } }`): only the form that was shown is accepted. Who may is as for
   * `markToolsSeen`, which never does this: it was pressed about other things.
   */
  async function acceptTools(caller, name, body) {
    const action = "connector.tools_accepted";
    const cur = await current();
    const server = (cur.tenant?.servers ?? []).find((each) => each.name === name);
    if (server && isPersonal(server)) savedConnector(caller, cur, name, action);
    else need(caller, cur.tenant, CAPABILITY.write, action);
    const tools = body?.tools;
    if (tools === null || typeof tools !== "object" || Array.isArray(tools)) throw new ChangeError("send the tools to accept", { code: "invalid", status: 400 });
    const accepted = server ? acceptDigests(stateDir, name, tools) : 0;
    if (accepted === 0) throw new ChangeError("those tools changed again or are not waiting: look once more", { code: "conflict", status: 409 });
    audit.record({ actor: caller, action, target: name.slice(0, 64), outcome: "ok", detail: { tools: accepted } });
    return { ok: true, accepted };
  }

  async function schema(caller) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    schemaCache ??= annotateSchema();
    return schemaCache;
  }

  async function history(caller, { limit = 30, skip = 0 } = {}) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    const entries = await store.history({ limit: Math.min(Math.max(1, limit), 100), skip: Math.max(0, skip) });
    // The commit's subject stays as it was written; the page picks the line in the person's own language (`words`).
    return { entries: entries.map((entry) => ({ ...entry, words: { en: describeChange(entry, "en"), it: describeChange(entry, "it") } })) };
  }

  async function diff(caller, id) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    const entries = await store.history({ limit: 500 });
    const entry = entries.find((e) => e.id === id || e.id.startsWith(id));
    if (!entry) throw new ChangeError("there is no such change in this tenant's history", { code: "not_found", status: 404 });
    // A change made as a person's own is read by its author alone: what it holds is an address and a sign-in of theirs.
    const withheld = entry.personal === true && normalizeEmail(entry.author?.email) !== normalizeEmail(caller.email);
    return { entry, patch: withheld ? "" : await store.show(entry.id), ...(withheld ? { redacted: true } : {}) };
  }

  /** The text of a markdown file of the tenant (a voice's prompt, a legal page), for the Settings area's editor. */
  async function textFile(caller, rel) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    if (typeof rel !== "string" || !TEXT_FILE.test(rel)) throw new ChangeError("that is not a file the Settings area edits", { code: "forbidden", status: 403 });
    if (isForeignVoiceFile(cur.config, rel, caller.email)) throw new ChangeError("that is not a file the Settings area edits", { code: "forbidden", status: 403 });
    const bytes = await store.readWork(rel);
    return { path: rel, exists: bytes !== null, content: bytes === null ? "" : bytes.toString("utf8") };
  }

  /**
   * A picture of the tenant's `brand/` folder (a voice's logo, the mark), for the Settings area to draw next to the voice: base64 and its
   * type, never a path outside the folders the head writes images to. The head shows it through an `<img>`, which cannot run a script.
   */
  async function imageFile(caller, rel) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    if (typeof rel !== "string" || !IMAGE_FILE.test(rel)) throw new ChangeError("that is not a picture the Settings area shows", { code: "forbidden", status: 403 });
    if (isForeignVoiceFile(cur.config, rel, caller.email)) throw new ChangeError("that is not a picture the Settings area shows", { code: "forbidden", status: 403 });
    const bytes = await store.readWork(rel);
    if (bytes === null) return { path: rel, exists: false };
    const ext = rel.split(".").at(-1).toLowerCase();
    return { path: rel, exists: true, type: ext === "svg" ? "image/svg+xml" : ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg", base64: bytes.toString("base64") };
  }

  /**
   * The tools each server exposes and what each costs in the eager budget, from the tenant's measured `tool-costs.json` (the figures
   * `veractl sync` prices a voice's eager set with), plus LibreChat's own two tools. Read-only: raising a ceiling is the operator's.
   */
  async function tools(caller) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    const servers = {};
    // A personal connector's tools are its owner's to see: an administrator is told its name and owner, not what it can do.
    const personal = new Set((cur.tenant.servers ?? []).filter(isPersonal).flatMap((server) => [server.name, server.name.replace(/[^a-zA-Z0-9_-]/g, "_")]));
    for (const [key, cost] of Object.entries(loadToolCosts(tenantDir))) {
      const at = key.lastIndexOf("_mcp_");
      if (at < 1 || typeof cost !== "number" || personal.has(key.slice(at + 5))) continue;
      (servers[key.slice(at + 5)] ??= []).push({ name: key.slice(0, at), key, cost });
    }
    for (const list of Object.values(servers)) list.sort((a, b) => a.name.localeCompare(b.name));
    return { servers, own: LIBRECHAT_OWN_TOOLS };
  }

  async function auditLog(caller, options) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    return { entries: audit.list(options), chain: audit.verify() };
  }

  async function jobList(caller) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    return { jobs: jobs.list(20) };
  }

  async function job(caller, id) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.read, "read");
    const found = jobs.get(id);
    if (!found) throw new ChangeError("there is no such job", { code: "not_found", status: 404 });
    return found;
  }

  // ---- writing -------------------------------------------------------------------------------------------------------

  async function safeWrite(rel, bytes) {
    const target = resolve(tenantDir, rel);
    if (!target.startsWith(`${resolve(tenantDir)}${sep}`)) throw new ChangeError(`${rel} is outside the tenant's folder`, { code: "forbidden", status: 403 });
    await mkdir(dirname(target), { recursive: true });
    if (!(await realpath(dirname(target))).startsWith(await realpath(tenantDir))) throw new ChangeError(`${rel} resolves outside the tenant's folder`, { code: "forbidden", status: 403 });
    if (bytes === null) {
      await rm(target, { force: true });
      return;
    }
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, bytes, { mode: 0o644 });
    await rename(tmp, target);
  }

  async function preflight(afterText, files) {
    const dir = await mkdtemp(join(scratchDir, "preflight-"));
    try {
      const root = join(dir, "tenants");
      const copy = join(root, tenantId);
      await mkdir(copy, { recursive: true });
      for (const name of store.STORE_PATHS) if (existsSync(join(tenantDir, name))) await cp(join(tenantDir, name), join(copy, name), { recursive: true });
      await writeFile(join(copy, "tenant.yaml"), afterText);
      for (const file of files) {
        if (file.bytes === null) await rm(join(copy, file.path), { force: true });
        else {
          await mkdir(dirname(join(copy, file.path)), { recursive: true });
          await writeFile(join(copy, file.path), file.bytes);
        }
      }
      const result = await executor.run({ kind: "preflight", tenantsRoot: root, out: join(dir, "out") });
      if (!result.ok) {
        const last = result.output.trim().split("\n").filter(Boolean).slice(-3).join(" ").slice(0, 400);
        throw new ChangeError(`this change would not render, so it was not saved: ${last || "no detail"}`, { code: "preflight", status: 422, problems: [{ message: last }] });
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** The words of the history are the tenant's own language: read from the configuration as it is now. */
  const langNow = async () => languageOf((await current()).tenant);
  const subjectOf = (summary, lang) => subjectFor(summary.map((s) => s.path), lang);

  /**
   * The shared tail of `change`, `undo` and `importText`: everything after the caller said what the new files are.
   * Runs inside the lock.
   */
  /** A credential the service makes the value of itself, for a change of its own: a generated browser mount's bearer, the one of Vera Code's chat tools and the code reader's. */
  const isOwnRef = (ref) => isBearerRef(ref) || ref === CODE_TOOLS_REF || ref === CODE_READER_REF;

  async function commitChange({ caller, cur, verdict, creds = [], note = "", kind, action, extraTrailers = {}, subject, trusted = false, internal = false, onCommitted, batch = false, personal = false }) {
    const tenantNow = cur.tenant;
    // A provider a change adds, or whose key it re-points, has a key by the time it is applied: already set, or typed in this very change.
    // The render that applies it would otherwise stop at a missing file, after the change was saved.
    if (!trusted) {
      const typed = new Set(creds.filter((c) => c.action === "set").map((c) => c.ref));
      const state = new Map(credentials.list(verdict.tenant).map((row) => [row.ref, row]));
      const was = new Map((tenantNow.models?.providers ?? []).map((provider) => [provider.id, provider]));
      for (const [index, provider] of verdict.tenant.models.providers.entries()) {
        const ref = credentialOf(provider);
        if (ref === null) continue;
        const prior = was.get(provider.id);
        if (prior !== undefined && credentialOf(prior) === ref) continue;
        if (typed.has(ref) || state.get(ref)?.set === true) continue;
        const message = `"${provider.label}" has no key yet: type its key in the same change`;
        throw new ChangeError(message, { code: "invalid", status: 422, problems: [{ path: `models.providers[${index}].credential`, message }] });
      }
    }
    // Credentials: what the head may write, checked against the configuration it would leave.
    for (const c of creds) {
      // The bearer of a browser mount this service generates belongs to the installation like the mount does, and is written by the one flow that generates the mount (`browsers.mjs`), which names it `CONN_BROWSER_<PROFILE>_TOKEN`: only its value is checked.
      if (internal && c.action === "set" && isOwnRef(c.ref) && Object.hasOwn(verdict.tenant.credentials, c.ref)) {
        const bad = credentials.checkValue(c.value);
        if (bad) throw new ChangeError(bad, { code: "invalid", status: 422, problems: [{ path: `credentials.${c.ref}`, message: bad }] });
        continue;
      }
      const why = c.action === "set" ? credentials.check(verdict.tenant, c.ref) ?? credentials.checkValue(c.value, { pem: credentials.isPem(verdict.tenant, c.ref) }) : c.action === "remove" ? credentials.removal(tenantNow, c.ref) ?? (Object.hasOwn(verdict.tenant.credentials, c.ref) ? `${c.ref} is still listed in the configuration; remove it there too` : credentials.check(tenantNow, c.ref)) : "unknown credential action";
      if (why && !(trusted && c.action === "remove" && credentials.removal(tenantNow, c.ref) === null)) throw new ChangeError(why, { code: "invalid", status: 422, problems: [{ path: `credentials.${c.ref}`, message: why }] });
    }
    if (!trusted) {
      // A credential the change adds is created by it: its value is typed in the same change (or the render that applies it would
      // stop at a missing file), and its file is a new one, never a file somebody keeps (a token of the installation, another
      // credential's value), which the render would otherwise hand to the head under the new name.
      const typing = new Set(creds.filter((c) => c.action === "set").map((c) => c.ref));
      for (const ref of Object.keys(verdict.tenant.credentials)) {
        if (Object.hasOwn(tenantNow.credentials, ref)) continue;
        const problem = (message) => new ChangeError(message, { code: "invalid", status: 422, problems: [{ path: `credentials.${ref}`, message }] });
        if (!typing.has(ref)) throw problem(`the credential ${ref} has no value yet: type it in the same change`);
        const file = credentials.fileOf(verdict.tenant, ref);
        // A file of the vault can be somebody else's (a Google client file, a session's door), and a key pointed at it would write over it, or take it away with the key.
        // Only an administrator may take a vault file over; a person's own change names no file of its choosing at all, it is the key's name.
        const takeover = !internal && !isAdministrator(tenantNow, caller.email);
        if (file === null || (personal || takeover ? existsSync(file) : !credentials.freeForNew(file))) throw problem(`the file of ${ref} already exists; choose another name`);
        if (personal && verdict.tenant.credentials[ref] !== `${ref.toLowerCase()}.secret`) throw problem(`the file of ${ref} is ${ref.toLowerCase()}.secret, named after the key`);
      }
      const second = secondRole(tenantNow, verdict.tenant);
      if (second !== null) throw new ChangeError(second, { code: "invalid", status: 422, problems: [{ path: "roles", message: second }] });
      // Whoever may manage users may not hand out what they do not hold: no new grant, no new membership of a role that holds more,
      // no promotion to the administrators, and not a new owner.
      if (verdict.paths.some((path) => path[0] === "roles" || path[0] === "access")) {
        const beyond = grantedBeyond(tenantNow, verdict.tenant, (cap) => can(tenantNow, caller.email, cap));
        if (beyond.length > 0) throw new ChangeError(`you can only give what you hold yourself; this change would give ${beyond.join(", ")}`, { code: "forbidden", status: 403, problems: beyond.map((cap) => ({ path: "roles", message: `${cap} is not yours to give` })) });
      }
    }
    if (!trusted) checkStorageChange({ caller, before: tenantNow, after: verdict.tenant, paths: verdict.paths, creds, read: (ref) => credentials.readValue(tenantNow, ref) });
    if (!trusted) checkMailChange({ caller, before: tenantNow, paths: verdict.paths, creds });
    if (!trusted) checkOwnerChange({ caller, before: tenantNow, after: verdict.tenant });
    const caps = new Set(verdict.capabilities);
    if (creds.length > 0 && !verdict.ownKeys) caps.add(CAPABILITY.credentials);
    if (!trusted) for (const cap of caps) need(caller, tenantNow, cap, action);
    // How people sign in is the owner's, and a new OAuth client is one a test passed with; read before anything is written.
    const signInChange = trusted ? null : signIn.guard(caller, tenantNow, verdict.paths, creds);

    const filesChanged = [];
    for (const file of verdict.files) {
      const existing = await store.readWork(file.path);
      const same = file.bytes === null ? existing === null : existing !== null && existing.equals(file.bytes);
      if (!same) filesChanged.push(file);
    }
    const yamlChanged = verdict.afterText !== cur.text;
    if (!yamlChanged && filesChanged.length === 0 && creds.length === 0) return { unchanged: true, revision: await store.head() };

    const addsMembers = creds.length === 0 && filesChanged.length === 0 && onlyAddsMembers(tenantNow, verdict.tenant, verdict.paths);
    let restart = addsMembers ? "live" : verdict.restart;
    if (creds.length > 0) restart = maxClass(restart, "render");
    const roles = verdict.paths.some((p) => p[0] === "roles" || p[0] === "access");

    await preflight(verdict.afterText, filesChanged);

    // Write. Anything that fails from here puts the folder back as it was; credentials already sealed stay (they hold no
    // configuration, and the next attempt overwrites them).
    const writes = [];
    if (yamlChanged) writes.push({ path: "tenant.yaml", bytes: Buffer.from(verdict.afterText, "utf8") });
    writes.push(...filesChanged.map((f) => ({ path: f.path, bytes: f.bytes })));
    const prior = new Map();
    let commit = null;
    try {
      for (const c of creds) {
        if (c.action === "set") credentials.set(verdict.tenant, c.ref, c.value, { installation: internal && isOwnRef(c.ref) });
        else credentials.remove(tenantNow, c.ref, { installation: internal && isOwnRef(c.ref) });
        audit.record({ actor: caller, action: c.action === "set" ? "credential.set" : "credential.remove", target: c.ref, outcome: "ok", detail: {} });
      }
      for (const w of writes) {
        prior.set(w.path, await store.readWork(w.path));
        await safeWrite(w.path, w.bytes);
      }
      if (writes.length > 0) {
        const fields = verdict.summary.map((s) => s.path);
        commit = await store.commit({
          paths: writes.map((w) => w.path),
          author: { name: caller.name ?? caller.email, email: caller.email ?? "operator@vera.invalid" },
          subject: subject ?? subjectOf(verdict.summary, languageOf(tenantNow)),
          body: cleanNote(note),
          trailers: { Kind: kind, Fields: fields.join(", ").slice(0, 1800), Restart: restart, ...(caller.userId ? { Actor: caller.userId } : {}), ...extraTrailers },
        });
      }
    } catch (err) {
      await store.discard(writes.map((w) => w.path)).catch(() => {});
      audit.record({ actor: caller, action, outcome: "failed", detail: { message: String(err.message).slice(0, 300) } });
      throw err;
    }

    // The change is in the history from here: a caller that has to give something back when it did not happen is told it did.
    onCommitted?.();
    const summaryText = subject ?? subjectOf(verdict.summary, languageOf(tenantNow));
    const { enable, disable } = serviceChanges(tenantNow.features, verdict.tenant.features);
    // An undo is not checked: it is what a failed check does.
    const after = signInChange !== null && kind === "change" ? signInCheck(caller, commit, signInChange) : undefined;
    const desktopOn = verdict.tenant.features.desktop && !tenantNow.features.desktop;
    const queued = jobs.enqueue({ restart, services: verdict.services, roles, access: addsMembers, pictures: verdict.pictures, enable, disable, commit, actor: caller, summary: summaryText, desktopOn, after, batch });
    audit.record({
      actor: caller,
      action,
      target: commit,
      outcome: "ok",
      detail: { fields: verdict.summary.map((s) => s.path), restart, job: queued.id, credentials: creds.map((c) => ({ ref: c.ref, action: c.action })) },
    });
    // A new client id or secret cannot be proved from here (only a sign-in proves it), but a value that is empty or still the installer's marker is: say so now, in the result, since the
    // person otherwise learns it from a login page that has stopped working. The way back from a wrong value is another write, or the operator's edit of the credential file.
    const clientChanged = verdict.tenant.auth?.kind === "oidc" && creds.some((c) => c.action === "set" && OIDC_CREDENTIAL_REFS.includes(c.ref));
    const openid = clientChanged ? await checkOpenIdConfig(verdict.tenant, openidFetch, { clientsDir: installClientsDir(env), env }) : undefined;
    return { unchanged: false, revision: commit ?? (await store.head()), commit, summary: verdict.summary, restart, services: verdict.services, job: queued, ...(openid ? { openid } : {}) };
  }

  /** What runs once a change of how people sign in is applied: the doctor's `openid` row, and the earlier values put back when it fails. */
  const signInCheck = (caller, commit, replaced) => async ({ applied }) => {
    let failure = { code: "apply", reason: "the change could not be applied" };
    if (applied) {
      const row = await checkOpenIdConfig((await current()).tenant, openidFetch, { clientsDir: installClientsDir(env), env });
      if (row.status !== "fail") return null;
      failure = { code: row.code ?? "check", reason: row.reason };
    }
    await putSignInBack(caller, commit, replaced, failure);
    return { ...failure, reverted: true };
  };

  /** Puts back the configuration and the values as they were before a change of how people sign in, all of that save, and applies that. Signs nobody out. */
  async function putSignInBack(caller, commit, replaced, { code, reason }) {
    await lock.run(async () => {
      const { tenant } = await current();
      for (const [ref, { was, set }] of replaced) {
        // A value somebody set since is theirs.
        if (credentials.readValue(tenant, ref) !== set) continue;
        if (was === null) credentials.remove(tenant, ref, { installation: true });
        else credentials.set(tenant, ref, was);
        audit.record({ actor: caller, action: was === null ? "credential.remove" : "credential.set", target: ref, outcome: "ok", detail: {} });
      }
    });
    const lang = await langNow();
    // The undo applies what it puts back, the earlier client with it; a change of the client alone left no commit to undo.
    if (commit) await undo(caller, { commit, note: say(lang, "sign_in_put_back", { reason }) });
    else jobs.enqueue({ restart: "render", actor: caller, summary: say(lang, "sign_in_put_back", { reason }) });
    audit.record({ actor: caller, action: "sign_in.reverted", target: commit, outcome: "ok", detail: { code, reason: String(reason).slice(0, 300) } });
  }

  function refuse(caller, action, err) {
    if (err instanceof ChangeError || err instanceof StoreError) {
      audit.record({ actor: caller, action, outcome: err.code === "forbidden" ? "denied" : "refused", detail: { code: err.code, message: String(err.message).slice(0, 300), problems: (err.problems ?? []).slice(0, 10).map((p) => ({ path: p.path, message: String(p.message).slice(0, 200) })) } });
    }
    throw err;
  }

  /** Whoever is added by an address of somebody being erased would be erased with them: an imported file is bound by this too. */
  function refuseHeld(before, after) {
    if (after !== undefined && erasedEntries?.namesHeld?.({ before, after })) throw new ChangeError("that names an address that is being erased; it can be added again once the erasure is over", { code: "erasing", status: 409 });
  }

  /**
   * Whether an earlier version of the file gave a hosted Google account the name `name` to somebody else (or to the installation). The container keeps
   * an account's sign-in in a store of its name, so a new account under that name would answer with the old one's.
   */
  async function googleNameTaken(name, email) {
    for (const version of await store.versionsNaming("tenant.yaml", googleClientFileFor(name))) {
      const was = (parseYaml(version)?.servers ?? []).find((server) => server?.name === name && server.hosted?.kind === "google-workspace");
      if (was && normalizeEmail(was.owner) !== normalizeEmail(email)) return true;
    }
    return false;
  }

  /**
   * A change of one's own that restarts the head for everybody: a connector added, removed, keyed again or moved between voices. Counted by the hour, refused
   * past the count and applied with the others that wait, unless the caller administers the installation.
   * @param {boolean} mine whether the change is the caller's own
   * @param {boolean} restarts whether applying it restarts the head
   */
  function ownRestart(caller, before, mine, restarts) {
    if (!mine || !restarts || !caller?.email || before === null || isAdministrator(before, caller.email)) return false;
    ownChanges.assertRoom(before, caller.email);
    return true;
  }

  /**
   * What a change that adds a connector owned by a person must hold besides its capabilities, from whichever page it is made: a refused kind is refused
   * (the Connections page's change has said so already), a messaging account comes from linking it, and a Google account takes no name that was another's.
   */
  async function ownAccountGuard(caller, tenant, after, personal) {
    const had = new Set((tenant.servers ?? []).map((server) => server.name));
    for (const server of after.servers ?? []) {
      if (had.has(server.name)) continue;
      const kind = accountKindOf(server, connectorCatalog);
      if (!personal && kind !== null && normalizeEmail(server.owner) === normalizeEmail(caller.email)) {
        const account = kind === "database" ? "services" : kind;
        if (accountAccess(tenant, caller.email, account) === null) throw new ChangeError(refusedMessage(tenant, account), { code: "forbidden", status: 403 });
      }
      if (!personal && isMessagingServer(server) && !can(tenant, caller.email, CAPABILITY.write)) throw new ChangeError("a WhatsApp or Telegram account is added by linking it, from the Connections page", { code: "forbidden", status: 403 });
      if (server.hosted?.kind !== "google-workspace") continue;
      assertGoogleRoom(tenant, caller.email);
      const sentBy = clientUploads.holderOf(server.name);
      if ((sentBy !== null && sentBy !== normalizeEmail(server.owner) && !isAdministrator(tenant, caller.email)) || (await googleNameTaken(server.name, server.owner))) throw new ChangeError(`the name "${server.name}" was used by another account here: choose another name`, { code: "name_taken", status: 409 });
    }
  }

  /**
   * A change from the head: operations on `tenant.yaml`, files, credentials.
   *
   * `internal` is the service's own change on behalf of a caller (today: the classification of a connector's tools, `classifyConnector`): its
   * `action` is the name the audit trail records, its `guard(cur, verdict)` runs once the verdict is known and may refuse it, and the
   * capability of the paths it touches is not asked again (the caller of `change` already settled who may do this one thing). Everything
   * else stays: the revision the caller saw, the schema, the render in a scratch copy, the commit with the caller as author, the job. `internal.plan(cur, request)`, when it is given, gives
   * the operations once the configuration is read (a person's own WhatsApp or Telegram account, which the service adds and removes itself), as `personal.plan` does.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ ops?: object[], files?: object[], credentials?: Array<{ref: string, action: "set"|"remove", value?: string}>, expectedRevision?: string, note?: string }} request
   * @param {{ trusted?: boolean, internal?: { action: string, plan?: (cur: object, request: object) => object[], guard?: (cur: object, verdict: object) => void }, personal?: { action: string, fresh?: boolean, plan: (cur: object, request: object) => object[] } }} [options] `personal`: the change is a person's own,
   *   made from the Connections page (`connections.mjs`): `plan` gives the operations once the configuration is read (the service stamps the owner and mounts or unmounts the
   *   connector), the revision the caller saw is required (unless `fresh`: the plan is made from the configuration read under the lock, as a repository's add and remove are), and the change is judged by what it did to the file (`personal.mjs`), not by the capability of each path.
   */
  async function change(caller, request, { trusted = false, internal = null, personal = null } = {}) {
    const action = internal?.action ?? personal?.action ?? "change";
    return lock.run(async () => {
      let cur = await current();
      if (!trusted && !internal && !personal) {
        // A first, cheap gate: someone who holds none of the writing capabilities learns nothing about what else is refused, and
        // causes no write (the snapshot of hand edits comes after it).
        const any = [CAPABILITY.write, CAPABILITY.credentials, CAPABILITY.users, CAPABILITY.addSupported, CAPABILITY.addCustom, CAPABILITY.secrets].some((c) => cur.tenant && caller.email && can(cur.tenant, caller.email, c));
        if (!any) need(caller, cur.tenant, CAPABILITY.write, action);
      }
      await sync();
      // With the database store another writer's revision may have just been checked out: the change is made on that one.
      if (store.pull) cur = await current();
      try {
        const head = await store.head();
        if (personal && !personal.fresh && typeof request.expectedRevision !== "string") throw new ChangeError("send the revision you saw as `expectedRevision`", { code: "invalid", status: 422 });
        if (request.expectedRevision !== undefined && request.expectedRevision !== head) throw new ChangeError("someone changed the settings after you opened them; reload to see the latest", { code: "conflict", status: 409, problems: [{ message: head }] });
        if (!Array.isArray(request.credentials ?? []) || (request.credentials ?? []).length > 20) throw new ChangeError("a change carries at most 20 credentials", { code: "invalid", status: 400 });
        const creds = (request.credentials ?? []).map((c) => ({ ref: String(c?.ref ?? ""), action: c?.action, value: c?.value }));
        if (cur.tenant === null) throw new ChangeError("the current configuration does not load: ask the operator to undo the last change with `veractl config undo`", { code: "broken", status: 409 });
        // The key of another person's own connector is not set or removed by anyone else, an administrator included.
        if (!trusted && !internal && !personal) {
          const foreign = refsOfPersonal(cur.config, caller.email, { others: true });
          if (creds.some((c) => foreign.has(c.ref))) throw new ChangeError("that key belongs to another person's own connector: only its owner changes it", { code: "forbidden", status: 403 });
        }
        const ops = personal ? personal.plan(cur, request) : internal?.plan ? internal.plan(cur, request) : completeMailOps(cur.config, completeStorageOps(cur.config, request.ops ?? [], creds), creds);
        const verdict = await prepareChange({ text: cur.text, ops, afterText: trusted ? request.afterText : undefined, files: request.files ?? [], replacedRefs: creds.filter((c) => c.action === "set").map((c) => c.ref), trusted: trusted || internal !== null, actor: caller.email, personal: personal !== null, authorize: (caps, ownKeys) => authorizeChange(caller, cur.tenant, caps, creds.length > 0 && !ownKeys, action), ...(connectorCatalog ? { catalog: connectorCatalog } : {}), ...(resolveHost ? { resolve: resolveHost } : {}) });
        internal?.guard?.(cur, verdict);
        if (!trusted && !internal) await ownAccountGuard(caller, cur.tenant, verdict.tenant, personal !== null);
        refuseHeld(cur.text, verdict.afterText);
        const mine = personal !== null || internal?.action === "browser.mount" || changesOwnConnectors(cur.tenant, verdict.tenant, caller.email);
        const own = !trusted && ownRestart(caller, cur.tenant, mine, creds.length > 0 || verdict.restart !== "live");
        if (personal) {
          // A person's own change sets or removes the keys of their own connectors, and no other.
          const theirs = new Set([...refsOfPersonal(cur.config, caller.email), ...refsOfPersonal(verdict.tenant, caller.email)]);
          if (creds.some((c) => !theirs.has(c.ref))) throw new ChangeError("a key is set or removed for your own connectors, and for no other", { code: "forbidden", status: 403 });
        }
        const result = await commitChange({ caller, cur, verdict, creds, note: request.note, kind: trusted ? "import" : internal?.kind ?? "change", subject: internal?.subject, action, extraTrailers: personal || touchesOwned(cur.tenant, verdict.tenant) ? { Personal: "1" } : {}, trusted: trusted || internal !== null, internal: internal !== null, onCommitted: internal?.onCommitted, batch: own, personal: personal !== null });
        if (own && !result.unchanged) ownChanges.record(caller.email);
        if (!trusted && !internal && !result.unchanged) notePending(caller, cur.tenant, verdict.tenant);
        return result;
      } catch (err) {
        return refuse(caller, action, err);
      }
    });
  }

  /**
   * A connector a person just added whose tools could not be listed before it was signed in to (custom, dynamic registration, nothing classified yet)
   * is noted, with who added it, so that `classifyConnector` may later set which of its tools run freely. Every connector the configuration no
   * longer has is forgotten. Keeping this note is no part of the change: a failure here leaves the change as it was saved.
   */
  function notePending(caller, before, after) {
    try {
      connectorPending.prune((after.servers ?? []).map((server) => server.name));
      const had = new Set((before.servers ?? []).map((server) => server.name));
      for (const server of after.servers ?? []) {
        const auth = server.auth ?? {};
        if (had.has(server.name) || isInstallServer(server) || connectorCatalog.match(server)) continue;
        if (auth.kind !== "oauth" || auth.clientIdRef || auth.clientSecretRef || server.gateUnclassified !== true || (server.readTools ?? []).length > 0) continue;
        connectorPending.add(server.name, caller.email);
      }
    } catch {
      // See above.
    }
  }

  /** Puts the tenant back the way it was before the change `commit` made, merged with everything made since. */
  async function undo(caller, { commit: id, expectedRevision, note }, { trusted = false, personal = false } = {}) {
    const action = personal ? "connection.undo" : "undo";
    return lock.run(async () => {
      let cur = await current();
      if (!trusted && !personal) need(caller, cur.tenant, CAPABILITY.write, action);
      await sync();
      if (store.pull) {
        cur = await current();
        if (!trusted && !personal) need(caller, cur.tenant, CAPABILITY.write, action);
      }
      try {
        const head = await store.head();
        if (expectedRevision !== undefined && expectedRevision !== head) throw new ChangeError("someone changed the settings after you opened them; reload to see the latest", { code: "conflict", status: 409 });
        if (personal && cur.tenant === null) throw new ChangeError("the current configuration does not load: ask the operator to undo the last change with `veractl config undo`", { code: "broken", status: 409 });
        const entries = await store.history({ limit: 500 });
        const entry = entries.find((e) => e.id === id || (typeof id === "string" && id.length >= 7 && e.id.startsWith(id)));
        const theirs = entry !== undefined && normalizeEmail(entry.author?.email) === normalizeEmail(caller.email);
        // A person undoes the change they made as their own, and no other; for anyone else it is the same "no such change" whether or not it exists.
        if (!entry || (personal && !(entry.personal && theirs))) throw new ChangeError("there is no such change in this tenant's history", { code: "not_found", status: 404 });
        if (!trusted && !personal && entry.personal && !theirs) throw new ChangeError("that change made another person's own connector: only its owner undoes it", { code: "forbidden", status: 403 });
        if (entry.undone) throw new ChangeError("that change was already undone", { code: "conflict", status: 409 });
        if (entry.kind === CODE_KEYS_KIND) throw new ChangeError("that change replaced a key of Vera Code whose old value is not kept: set it up again in Settings, Code", { code: "conflict", status: 409 });
        if (entry.kind === "access") throw new ChangeError("ending a person's access or changing their address is not undone here: add the person again, or change the address back, from People and roles", { code: "conflict", status: 409 });
        const plan = await store.planUndo(entry.id);
        if (plan.conflicts.length > 0) throw new ChangeError(`later changes touch the same settings as this one (${plan.conflicts.join(", ")}); undo the later ones first`, { code: "conflict", status: 409 });
        const afterText = plan.files.has("tenant.yaml") ? keepOutside(cur.text, plan.files.get("tenant.yaml").toString("utf8")) : cur.text;
        const checkedFiles = [...plan.files.entries()].filter(([path]) => path !== "tenant.yaml").map(([path, bytes]) => ({ path, bytes, kind: path.endsWith(".md") ? "text" : "image" }));
        if (erasedEntries?.brings({ before: cur.text, after: afterText, commit: entry.id, history: entries })) throw new ChangeError("that change would put back the access of an account that was erased; it cannot be undone", { code: "erased", status: 409 });
        refuseHeld(cur.text, afterText);
        const verdict = await prepareChange({ text: cur.text, afterText, checkedFiles, trusted, actor: caller.email, personal, authorize: (caps) => authorizeChange(caller, cur.tenant, caps, false, action), ...(connectorCatalog ? { catalog: connectorCatalog } : {}), ...(resolveHost ? { resolve: resolveHost } : {}) });
        const own = !trusted && ownRestart(caller, cur.tenant, personal || changesOwnConnectors(cur.tenant, verdict.tenant, caller.email), verdict.restart !== "live");
        const undone = await commitChange({ batch: own, caller, cur, verdict, note, kind: "undo", action, extraTrailers: { Undoes: entry.id, ...(personal || touchesOwned(cur.tenant, verdict.tenant) ? { Personal: "1" } : {}) }, subject: say(languageOf(cur.tenant), "undo", { subject: entry.fields?.length ? subjectFor(entry.fields, languageOf(cur.tenant)) : entry.subject }).slice(0, 100), trusted });
        if (own && !undone.unchanged) ownChanges.record(caller.email);
        return undone;
      } catch (err) {
        return refuse(caller, action, err);
      }
    });
  }

  /** The operator at a shell: replaces `tenant.yaml` with `text` (bound by the schema, not by what the head may write). */
  const importText = async (caller, text, request = {}) => change(caller, { afterText: text, note: request.note ?? say(languageOf((await current()).tenant), "imported") }, { trusted: true });

  /** Runs a job's plan again (an apply that failed, once its cause is fixed). The change itself is already saved. */
  async function retry(caller, id) {
    return lock.run(async () => {
      const cur = await current();
      need(caller, cur.tenant, CAPABILITY.write, "apply");
      const old = jobs.get(id);
      if (!old) throw new ChangeError("there is no such job", { code: "not_found", status: 404 });
      if (old.status !== "failed") throw new ChangeError("only a job that failed is run again", { code: "conflict", status: 409 });
      // A job whose change was put back has nothing left to run again.
      if (old.guard?.reverted) throw new ChangeError("that change was put back: make it again", { code: "conflict", status: 409 });
      const queued = jobs.enqueue({ restart: old.restart, services: old.services, roles: old.roles, access: old.access, pictures: old.pictures, enable: old.enable, disable: old.disable, commit: old.commit, actor: caller, summary: old.summary, doctor: old.doctor !== false, desktopOn: old.desktopOn === true });
      audit.record({ actor: caller, action: "apply", target: old.id, outcome: "ok", detail: { restart: old.restart, job: queued.id } });
      return { job: queued };
    });
  }

  // ---- browsers and connectors ---------------------------------------------------------------------------------------

  // Logos: one fetcher for connectors and sites, behind the address policy of the connector test; its cache lives as long as this service.
  const logos = createLogos({ ...(resolveHost ? { resolveHost } : {}), ...(connectorTransport ? { transport: connectorTransport } : {}) });
  const browsers = createBrowsers({ ownChanges, file: join(scratchDir, "browser-profiles.json"), audit, tenantNow: async () => (await current()).tenant, can, adapterFor: browserProfilesFor, current, change, challengeCounts, logos, log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`) });
  // What a person sees of the connectors and browsers that are theirs, and the one change they make to them (`connections.mjs`).
  const connections = createConnections({ current, can, change, undo, head: () => store.head(), toolWatch: (names) => changesOf(stateDir, names), outages: (names) => outagesOf(stateDir, names), toolDigestsUnreadable: () => digestsUnreadable(stateDir), toolUse: (tenant, names) => (tenant.features.initiative === true ? toolUse(tenant, (tenant.servers ?? []).filter((server) => names.includes(server.name)), readWatch(stateDir)) : {}), credentials, connectorChecks, jobs, browsers, record: recordConnectorCheck, audit, history: () => store.history({ limit: 500 }) });
  // The connectors a connected machine of a person receives, asked by the head's relay (`machine-connectors.mjs`).
  const machineConnectors = createMachineConnectors({ current, stateDir });
  const storage = createStorage({ current, need, credentials, audit, ...(storageFetch ? { fetch: storageFetch } : {}) });
  const secrets = createSecrets({ current, can, audit, credentials, change, stateFile: join(scratchDir, "secret-reads.json"), broker, reindex: async () => { const { tenant } = await current(); if (tenant) reconcileIndex({ tenant, env, settingsDir: scratchDir }); }, env });
  const codeSetup = createCodeSetup({ change, current, can, credentials, audit, ...(codeFetch ? { fetch: codeFetch } : {}) });
  const connectorTest = createConnectorTest({ ...(resolveHost ? { resolveHost } : {}), ...(connectorTransport ? { transport: connectorTransport } : {}) });
  const discover = createDiscover({ ...(resolveHost ? { resolveHost } : {}), ...(connectorTransport ? { transport: connectorTransport } : {}) });
  const modelTest = createModelTest({ ...(resolveHost ? { resolveHost } : {}), ...(modelTransport ? { transport: modelTransport } : {}) });

  const invalid = (message) => new ChangeError(message, { code: "invalid", status: 422 });
  // eslint-disable-next-line no-control-regex
  const toolName = (text) => text.length >= 1 && text.length <= 120 && !/[\u0000-\u001f\u007f]/.test(text);

  /** A catalog entry is used by who may add the supported connectors, and by anybody connecting their own account of a kind that is everybody's. */
  function needEntry(caller, tenant, entry, action) {
    if (tenant !== null && caller?.email && entry && entryIsOpen(tenant, caller.email, entry)) return;
    need(caller, tenant, CAPABILITY.addSupported, action);
  }

  /** The capability a connector is added, and so tested and checked, under: the catalog's for one it lists, the custom one's for any other. */
  const capabilityOfServer = (server) => (connectorCatalog.match(server) ? CAPABILITY.addSupported : CAPABILITY.addCustom);

  /** Holds at least one of `capabilities`; the answer of a refusal names the first. */
  function needAny(caller, tenant, capabilities, action) {
    const email = caller?.email ?? null;
    if (tenant !== null && email && capabilities.some((capability) => can(tenant, email, capability))) return;
    need(caller, tenant, capabilities[0], action);
  }

  /**
   * A saved connector the caller may test or record a check of: `settings.write` or the capability of its kind. Throws the answer of a refusal.
   * A connector a person added for themselves is its owner's alone: they need nothing else to test it, and nobody else may, an administrator
   * included (another person who cannot read the settings is told there is no such connector).
   */
  function savedConnector(caller, cur, name, action) {
    const own = (cur.tenant?.servers ?? []).find((s) => s.name === name && isPersonal(s));
    if (own !== undefined) {
      if (ownerOf(own) === normalizeEmail(caller?.email)) return own;
      audit.record({ actor: caller, action, target: String(name).slice(0, 64), outcome: "denied", detail: { reason: "another person's own connector" } });
      if (caller?.email && can(cur.tenant, caller.email, CAPABILITY.read)) throw new ChangeError("that connector is another person's own: only its owner tests it", { code: "forbidden", status: 403 });
      throw new ChangeError("there is no connector with that name", { code: "not_found", status: 404 });
    }
    needAny(caller, cur.tenant, [CAPABILITY.write, CAPABILITY.addSupported, CAPABILITY.addCustom], action);
    if (typeof name !== "string") throw invalid("send the connector's name as `server`");
    const server = (cur.tenant.servers ?? []).find((s) => s.name === name);
    if (!server) throw new ChangeError("there is no connector with that name", { code: "not_found", status: 404 });
    if (isInstallServer(server)) throw new ChangeError("that connector belongs to the installation and is not tested from here", { code: "forbidden", status: 403 });
    needAny(caller, cur.tenant, [capabilityOfServer(server), CAPABILITY.write], action);
    return server;
  }

  /**
   * Whether a connector's address answers like an MCP server. Three ways to ask: before it is saved, with `url` (and the key typed, if any),
   * under the same address policy as saving one, which needs `connectors.add_custom`; with `catalog` (an entry's id) and the key typed when
   * the entry takes one, which needs `connectors.add_supported` and tests the address, header and scheme the CATALOG names (an address in the
   * body is never used); or for a connector already saved, with `server` (its name), which tests the saved address with the saved key and
   * needs `settings.write` or the capability of the connector's kind. The saved key is read here and sent to that one address only: it is not
   * returned, logged or audited, and an address cannot be chosen by the caller, so it cannot be sent anywhere the configuration does not
   * already send it. The audit entry names the host. The outcome of a saved connector's test is kept as its last check (`state().connectorChecks`).
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ url?: unknown, key?: unknown, server?: unknown, catalog?: unknown }} body
   */
  async function testConnector(caller, body = {}) {
    const action = "connector.test";
    const cur = await current();
    let { url, key } = body;
    let how = {};
    let saved = null;
    let from = {};
    if (body.server !== undefined) {
      const server = savedConnector(caller, cur, body.server, action);
      const auth = server.auth ?? { kind: "none" };
      if (auth.kind !== "header" && auth.kind !== "none") throw invalid("each person signs in to this connector with their own account, so there is nothing to test from here");
      if (server.hosted) throw invalid("this account is run by the installation itself, on its own loopback address, so its address is not tested from here; check it from its page");
      if (isDatabaseServer(server)) throw invalid("this database is reached by a process inside the head, with a connection only that process holds, so it is checked from its page, by the head");
      saved = server.name;
      url = server.transport.url;
      key = undefined;
      if (auth.kind === "header") {
        key = credentials.readValue(cur.tenant, auth.ref);
        if (key === null) {
          audit.record({ actor: caller, action, target: new URL(url).host.slice(0, 253), outcome: "failed", detail: {} });
          const answer = { ok: false, code: "no_key", reason: "No key is saved for this connector yet" };
          connectorChecks.record(saved, answer);
          return answer;
        }
        how = { header: auth.header, scheme: auth.scheme };
      }
    } else if (body.catalog !== undefined) {
      if (typeof body.catalog !== "string") throw invalid("send the catalog entry's id as `catalog`");
      const entry = connectorCatalog.get?.(body.catalog);
      needEntry(caller, cur.tenant, entry, action);
      if (!entry) throw new ChangeError("there is no such connector in the catalog", { code: "not_found", status: 404 });
      if (entry.auth.kind === "hosted" || entry.auth.kind === "database") throw invalid("this connector has no address of its own to test: the installation runs it, and it is checked once it is added");
      url = entry.url;
      key = entry.auth.kind === "key" ? body.key : undefined;
      how = entry.auth.kind === "key" ? { header: entry.auth.header, scheme: entry.auth.scheme } : {};
      from = { catalog: entry.id };
    } else {
      need(caller, cur.tenant, CAPABILITY.addCustom, action);
    }
    if (typeof url !== "string" || url === "" || url.length > 2048) throw invalid("send the connector's address as `url`");
    if (key !== undefined && key !== null && typeof key !== "string") throw invalid("the key is text");
    let host = null;
    try {
      host = new URL(url).host.slice(0, 253);
    } catch {
      host = null;
    }
    const { blocked, ...answer } = await connectorTest({ url, ...(key ? { key, ...how } : {}) });
    if (saved !== null) connectorChecks.record(saved, answer);
    audit.record({ actor: caller, action, target: host, outcome: answer.ok ? "ok" : blocked ? "refused" : "failed", detail: { ...from, ...(answer.status === undefined ? {} : { status: answer.status }) } });
    return answer;
  }

  /**
   * The last check of a saved connector, recorded by the head's own check route with the signed identity of the person who ran it
   * (`POST /v1/connectors/<name>/check`; it is not in the head's proxy list for a browser). Needs `settings.write` or the capability of the
   * connector's kind. The body is checked strictly and only what it is allowed to say is kept. The audit entry names the connector, never a value.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {string} name
   * @param {unknown} body
   */
  async function recordConnectorCheck(caller, name, body) {
    const action = "connector.check";
    const cur = await current();
    savedConnector(caller, cur, name, action);
    const problem = checkProblem(body);
    if (problem) throw invalid(problem);
    const entry = connectorChecks.record(name, body);
    audit.record({ actor: caller, action, target: name.slice(0, 64), outcome: "ok", detail: { passed: entry.ok, ...(entry.code === undefined ? {} : { code: entry.code }) } });
    return { ok: true, check: entry };
  }

  /**
   * The catalog of supported connectors for the wizard (`GET /v1/connectors/catalog`): each entry as the page draws it (no sources), and the names of the
   * connectors of the tenant that are exactly that entry (`added`). Who holds `connectors.add_supported` gets every entry; anyone else the ones of the kinds they may
   * connect their own account of (`needEntry`).
   * @param {{email: string, name?: string, userId?: string}} caller
   */
  async function connectorCatalogView(caller) {
    const cur = await current();
    const all = cur.tenant !== null && Boolean(caller?.email) && can(cur.tenant, caller.email, CAPABILITY.addSupported);
    if (!all && !(cur.tenant !== null && caller?.email && mayConnectSome(cur.tenant, caller.email))) need(caller, cur.tenant, CAPABILITY.addSupported, "connector.catalog");
    const servers = cur.tenant.servers ?? [];
    // A hosted entry and a person's own WhatsApp or Telegram are containers of the installation's own compose project, and they have no address of their own.
    const entries = (connectorCatalog.entries?.() ?? []).filter((entry) => all || entryIsOpen(cur.tenant, caller.email, entry)).map((entry) => ({
      id: entry.id,
      name: entry.name,
      summary: entry.summary,
      access: entry.access,
      url: entry.url ?? null,
      host: entry.url ? new URL(entry.url).host : null,
      auth: entry.auth,
      readTools: entry.readTools,
      check: { tool: entry.check.tool, arguments: entry.check.arguments ?? {}, ...(entry.check.otherwise ? { otherwise: entry.check.otherwise } : {}), noun: entry.check.noun },
      // A messaging entry is added once per person: it reads "Added" for the caller when they have an account of that kind, whatever name it has.
      added: servers.filter((server) => (entry.auth.kind === "messaging" ? server.hosted?.kind === entry.auth.hosted && ownerOf(server) === normalizeEmail(caller?.email) : connectorCatalog.match(server) === entry.id && !(isPersonal(server) && ownerOf(server) !== normalizeEmail(caller?.email)))).map((server) => server.name),
    }));
    return { entries };
  }

  /** The product's own logo of a catalog entry, `{ type, bytes }`, or null for an id the catalog does not have. For who may add or connect something of the list. */
  async function connectorCatalogLogo(caller, id) {
    const cur = await current();
    if (!(cur.tenant !== null && caller?.email && mayConnectSome(cur.tenant, caller.email))) need(caller, cur.tenant, CAPABILITY.addSupported, "connector.catalog");
    return connectorCatalog.logo?.(id) ?? null;
  }

  /** The logo the discovery answers with, `{ type, base64 }` or null: the icon the server declared, else its host's favicon; never for more than a few seconds. */
  async function discoveredLogo(url, icons) {
    const found = await Promise.race([logos.connector({ key: `discover|${url}`, url, probe: async () => ({ icons }) }), new Promise((done) => setTimeout(() => done(null), 6000).unref())]).catch(() => null);
    return found ? { type: found.type, base64: Buffer.from(found.bytes).toString("base64") } : null;
  }

  /**
   * What is at an address and how it wants to be signed in to (`POST /v1/connectors/discover`): the checklist, the sign-in kind, the server's
   * name, its tools when they can be listed, what each would do by default, and its logo. A probe that fails is an answer (a failed line), never an
   * error. Needs `connectors.add_custom`. The key, when typed, goes to that address only and is not returned, logged or audited.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ url?: unknown, key?: unknown, header?: unknown, scheme?: unknown }} body
   */
  async function discoverConnector(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.addCustom, "connector.discover");
    if (typeof body.url !== "string" || body.url === "" || body.url.length > 2048) throw invalid("send the connector's address as `url`");
    for (const field of ["key", "header", "scheme"]) if (body[field] !== undefined && body[field] !== null && typeof body[field] !== "string") throw invalid(`\`${field}\` is text`);
    const { icons, ...found } = await discover({ url: body.url, key: body.key ?? undefined, ...(typeof body.header === "string" ? { header: body.header } : {}), ...(typeof body.scheme === "string" ? { scheme: body.scheme } : {}) });
    const logo = found.checks.find((check) => check.id === "mcp")?.ok === true ? await discoveredLogo(body.url, icons) : null;
    return { ...found, logo };
  }

  /**
   * What each of these tools would do by default (`POST /v1/connectors/proposal`): `classifyTools` over names and `readOnly` hints the caller
   * listed, for a connector whose tools are only known after its sign-in. Pure: no network, nothing kept. Needs `connectors.add_custom`.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ tools?: unknown }} body
   */
  async function proposeTools(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.addCustom, "connector.proposal");
    if (!Array.isArray(body.tools) || body.tools.length > MAX_TOOLS) throw invalid(`send \`tools\` as a list of at most ${MAX_TOOLS} tools`);
    const tools = body.tools.map((tool, index) => {
      if (tool === null || typeof tool !== "object" || typeof tool.name !== "string" || !toolName(tool.name)) throw invalid(`tool ${index + 1} has no usable name`);
      if (tool.readOnly !== undefined && tool.readOnly !== null && typeof tool.readOnly !== "boolean") throw invalid(`tool ${index + 1}: \`readOnly\` is true, false or null`);
      return { name: tool.name, readOnly: tool.readOnly ?? null };
    });
    return { proposal: classifyTools(tools) };
  }

  /**
   * Sets which tools of a custom connector run freely, once (`POST /v1/connectors/<name>/classify`): for the connector a person just added with
   * a sign-in of their own (dynamic registration, so its tools could not be listed before the sign-in) and which still has nothing classified.
   * Needs `connectors.add_custom`, a record that this connector is waiting (written when a change added it, naming who did), and the caller to be
   * that person or to hold `settings.write`. The change is `servers[i].readTools` and no other field (the diff of the configuration is asserted),
   * made as the caller, with the revision they saw; the record is forgotten once it is made.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {string} name
   * @param {{ readTools?: unknown, expectedRevision?: unknown }} body
   */
  async function classifyConnector(caller, name, body = {}) {
    const action = "connector.classify";
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.addCustom, action);
    if (!Array.isArray(body.readTools) || body.readTools.length > MAX_TOOLS) throw invalid(`send \`readTools\` as a list of at most ${MAX_TOOLS} tool names`);
    const readTools = [...new Set(body.readTools.map((tool) => {
      if (typeof tool !== "string" || !toolName(tool)) throw invalid("a tool name is text of at most 120 characters, with no control character");
      return tool;
    }))];
    if (typeof body.expectedRevision !== "string") throw invalid("send the revision you saw as `expectedRevision`");
    const index = (cur.tenant.servers ?? []).findIndex((server) => server.name === name);
    const waiting = (server) => server !== undefined && !isInstallServer(server) && !connectorCatalog.match(server) && server.auth?.kind === "oauth" && !server.auth.clientIdRef && !server.auth.clientSecretRef && server.gateUnclassified === true && (server.readTools ?? []).length === 0;
    const refuseWith = (message, code, status) => {
      audit.record({ actor: caller, action, target: String(name).slice(0, 64), outcome: code === "forbidden" ? "denied" : "refused", detail: { code } });
      return new ChangeError(message, { code, status });
    };
    if (index < 0) throw new ChangeError("there is no connector with that name", { code: "not_found", status: 404 });
    if (isPersonal(cur.tenant.servers[index]) && ownerOf(cur.tenant.servers[index]) !== normalizeEmail(caller.email)) throw refuseWith("that connector is another person's own: only its owner classifies its tools", "forbidden", 403);
    if (!waiting(cur.tenant.servers[index])) throw refuseWith("this connector is not waiting for its tools to be classified", "conflict", 409);
    const pending = connectorPending.get(name);
    if (pending === null) throw refuseWith("nothing was waiting for this connector's tools to be classified", "conflict", 409);
    if (pending.by !== caller.email && !can(cur.tenant, caller.email, CAPABILITY.write)) throw refuseWith("only the person who added this connector, or one who may change settings, classifies its tools", "forbidden", 403);
    const guard = (now, verdict) => {
      const at = (now.tenant.servers ?? []).findIndex((server) => server.name === name);
      if (at !== index || !waiting(now.tenant.servers[at]) || connectorPending.get(name) === null) throw new ChangeError("this connector changed while you were looking at it; reload to see the latest", { code: "conflict", status: 409 });
      // Nothing but this one field: every path the change touched is under `servers[index].readTools`.
      if (!verdict.paths.every((path) => path[0] === "servers" && path[1] === index && path[2] === "readTools")) throw new ChangeError("a classification changes the connector's read tools and nothing else", { code: "forbidden", status: 403 });
    };
    const result = await change(caller, { ops: [{ op: "set", path: ["servers", index, "readTools"], value: readTools }], expectedRevision: body.expectedRevision }, { internal: { action, guard } });
    connectorPending.remove(name);
    return result;
  }

  /**
   * The file's half of ending a person's access (`docs/administer/multi-user.md`, "Ending a person's access"), asked by the head once it has locked the person out
   * (`api/server/routes/tenantPeople.js`): the address leaves every role's members and the inbox senders that deliver to it, in one change made as the
   * caller, with a subject that says what it is, so History names who did it and when. Needs `users.manage`; never the owner, never the caller
   * themselves, and nobody who holds more than the caller does (`mayManagePerson` in the head, the same rule). A person the file no longer lists is
   * `{ unchanged: true }`, so asking again after a failure is harmless. Their voices, connectors and browser profiles are not touched: those
   * records stay for the owner to reassign. An inbox sender that delivers to them goes too; the last one stays, without their address and delivering to the owner (refused when no `access.ownerUserId` is recorded).
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ email?: unknown }} body
   */
  async function endAccess(caller, body = {}) {
    const action = "access.end";
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.users, action);
    const email = normalizeEmail(body.email);
    if (!/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(email)) throw new ChangeError("send the address as `email`", { code: "invalid", status: 400 });
    const refuseWith = (message) => {
      audit.record({ actor: caller, action, target: email.slice(0, 80), outcome: "denied", detail: {} });
      return new ChangeError(message, { code: "forbidden", status: 403 });
    };
    const plan = (now) => {
      // Judged against the file as it is under the lock, not as it was a moment ago.
      const refusal = endRefusal(now.tenant, caller.email, email);
      if (refusal !== null) throw refuseWith(refusal);
      const ops = [];
      const without = (members, path) => {
        const kept = (members ?? []).filter((member) => normalizeEmail(member) !== email);
        if (kept.length !== (members ?? []).length) ops.push({ op: "set", path, value: kept });
      };
      (now.tenant.roles ?? []).forEach((role, index) => without(role.members, ["roles", index, "members"]));
      without(now.tenant.access?.member?.members, ["access", "member", "members"]);
      const senders = now.tenant.inbox?.senders ?? [];
      const keptSenders = senders.filter((sender) => normalizeEmail(sender.email) !== email);
      if (keptSenders.length !== senders.length) {
        // The features that post an inbox message need at least one sender (`routineNotify`, `watch`): the last one stays as a route that no longer names the person.
        if (keptSenders.length > 0) ops.push({ op: "set", path: ["inbox", "senders"], value: keptSenders });
        else {
          // The last sender stays, but no longer names the person or delivers into their account: it delivers to the owner.
          const ownerId = now.tenant.access?.ownerUserId;
          if (!ownerId) throw new ChangeError("this person's inbox sender is the only one and no owner id is recorded to hand it to: add another inbox sender to the tenant file first", { code: "last_sender", status: 409 });
          senders.forEach((sender, index) => {
            ops.push({ op: "unset", path: ["inbox", "senders", index, "email"] });
            ops.push({ op: "set", path: ["inbox", "senders", index, "userId"], value: ownerId });
          });
        }
      }
      return ops;
    };
      return change(caller, {}, { internal: { action, plan, kind: "access", subject: accessEndedSubject(languageOf(cur.tenant), email) } });
  }

  /**
   * A guest invited, extended or ended (`docs/administer/multi-user.md`, "Guests"), told to History by the head once the head has done it (`api/server/routes/tenantGuests.js`). A guest is an
   * account of the head's, not a line of the tenant file, so there is no change to commit: the event is one audit entry, made as the caller, which History shows with the other
   * actions (who, when, which address, how long). Needs `sharing.guests` or `users.manage` to invite, `users.manage` to extend or to end a guest that is not one's own, and nothing
   * more than the head's word to end one's own (`by: "inviter"`). Records names, days and
   * a date, never a link or a password. The head acted first and this only tells: a failure here leaves the guest as the head made it.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ action?: unknown, email?: unknown, days?: unknown, scope?: unknown, expiresAt?: unknown, by?: unknown }} body
   */
  async function recordGuestEvent(caller, body = {}) {
    const cur = await current();
    // Who may tell which: inviting is for the person who invites (or who manages people); extending, and ending a guest that is not one's own, are the person who manages
    // people's alone; a person ends their own guest whatever their role holds now (the head's route lets the inviter end it, and a role may have lost `sharing.guests` since).
    if (body.action === "invite") needAny(caller, cur.tenant, ["sharing.guests", CAPABILITY.users], "guest.event");
    else if (body.action === "end" && body.by === "inviter") {
      if (!caller?.email) need(caller, cur.tenant, CAPABILITY.users, "guest.event");
    } else need(caller, cur.tenant, CAPABILITY.users, "guest.event");
    const action = ["invite", "extend", "end"].includes(body.action) ? `guest.${body.action}` : null;
    const email = normalizeEmail(body.email);
    if (action === null || !/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(email)) throw new ChangeError("send `action` (invite, extend or end) and the guest's `email`", { code: "invalid", status: 400 });
    const detail = {};
    if (Number.isInteger(body.days) && body.days > 0 && body.days <= 3650) detail.days = body.days;
    if (Array.isArray(body.scope)) detail.scope = body.scope.filter((kind) => kind === "chats" || kind === "artifacts");
    if (typeof body.expiresAt === "string" && !Number.isNaN(Date.parse(body.expiresAt))) detail.expiresAt = new Date(body.expiresAt).toISOString();
    if (body.by === "expiry" || body.by === "inviter" || body.by === "administrator" || body.by === "departure") detail.by = body.by;
    audit.record({ actor: caller, action, target: email.slice(0, 80), outcome: "ok", detail });
    return { recorded: true };
  }

  /**
   * A person's address changed (at the provider, or because they asked): every place the file keys them by address moves to the new one in one change, so they
   * keep their role and what is theirs (`docs/administer/multi-user.md`, "A person's address changes"). Asked by the head (`POST /api/tenant/people/change-address`), which
   * then gives the person's head account the new address. One change under the settings lock, of kind `access`, made as the caller with a subject that says what it is:
   * `access.owner`, every role's members, the voices and servers the address owns, the inbox senders that deliver to it (push routing), the model grants and the
   * secrets that name it, and the browser profiles this service made for it. Needs `users.manage` (not `settings.write`: the change touches voices and servers only to
   * follow the address); the owner's address only by an administrator; anyone else's only by someone who holds as much as they do. Refused for an address the file
   * already names for another person, and for an address the file does not name at all. Asked again once the file has moved, it changes nothing (`{ unchanged: true }`),
   * which is how the head finishes its own half after a failure.
   *
   * Answers the change (`unchanged`, `job`) and `userIds`: the head accounts the file ties to the person (`inbox.senders[].userId`, and `access.ownerUserId` for the
   * owner), which the head checks before it renames an account on a repeat. With `dryRun: true` it judges the change as it would and writes nothing, answering
   * `{ dryRun: true, unchanged, userIds }`: the head renames the account first (the roles the apply syncs are looked up by address, so the account must already have
   * the new one when the job runs) and asks for the change only when this said yes.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ email?: unknown, newEmail?: unknown, dryRun?: unknown, vouched?: unknown }} body
   */
  async function changeAddress(caller, body = {}) {
    const action = "access.change_address";
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.users, action);
    const from = normalizeEmail(body.email);
    const to = normalizeEmail(body.newEmail);
    // The schema's own rule, so an address the file would refuse is refused here, before the head renames an account to it.
    if (!isTenantEmail(from) || !isTenantEmail(to)) throw new ChangeError("send the person's address as `email` and the new one as `newEmail`", { code: "invalid", status: 400 });
    if (from === to) throw new ChangeError("that is the address they already have", { code: "same_address", status: 422 });
    // A refusal of the real change is audited by `change`, with its code; a dry run does not go through it, so it is audited below.
    const refuseWith = (message, code, status) => new ChangeError(message, { code, status });
    const idsOf = (config, email) => [...new Set([...(config.inbox?.senders ?? []).filter((sender) => normalizeEmail(sender.email) === email).map((sender) => sender.userId), ...(normalizeEmail(config.access?.owner) === email && config.access?.ownerUserId ? [config.access.ownerUserId] : [])].filter(Boolean).map(String))];
    let userIds = [];
    let moves = false;
    const plan = (now) => {
      // Judged against the file as it is under the lock, not as it was a moment ago.
      if (slotsOf(now.config, from).length === 0) {
        if (isNamed(now.config, to)) {
          userIds = idsOf(now.config, to);
          return [];
        }
        throw refuseWith("the file names no one with that address", "not_listed", 409);
      }
      if (isNamed(now.config, to)) throw refuseWith("that address already belongs to someone else on this installation", "taken", 409);
      // The account the installation's own syncs sign in with is known to them by its address, kept in a login file on the host (with email sign-in it is the first administrator's):
      // neither moves away from it nor onto it.
      const syncEmail = normalizeEmail(readLogin(loginFileOf(credentialRootFor(now.tenant, installClientsDir(env))))?.email);
      if (syncEmail === to) throw refuseWith("that is the address of the account the installation's own syncs sign in with", "taken", 409);
      if (syncEmail === from) throw refuseWith("this is the account the installation's own syncs sign in with, and its address is kept in a login file on the host: the operator changes it there, with the account's own sign-in", "sync_account", 409);
      const mine = accessOf(now.tenant, caller.email);
      if (mine.kind !== "admin") {
        if (from === ownerEmail(now.tenant)) throw refuseWith("only an administrator changes the owner's address", "forbidden", 403);
        const theirs = accessOf(now.tenant, from);
        if (theirs.kind === "admin" || [...theirs.grants].some((capability) => !mine.grants.has(capability))) throw refuseWith("this person holds more than you do: only someone who holds as much changes their address", "forbidden", 403);
      }
      // What is a person's own (voices, servers, keys) moves to whatever account takes the address, so it takes more than `users.manage` unless the head vouches for the move:
      // the account at the old address exists and is renamed, or the file ties the account that holds the new one to the person, or an earlier attempt renamed it. Without that
      // (a person with no account yet, an account the administrator confirmed by hand) the caller must hold `settings.write` and `secrets.write`, or be an administrator. It fails
      // closed: a request that does not say it is vouched is not.
      if (body.vouched !== true && mine.kind !== "admin") {
        const held = holdingsOf(now.config, from);
        const owns = held.voices.length + held.servers.length + held.secrets.length > 0;
        if (owns && !(can(now.tenant, caller.email, CAPABILITY.write) && can(now.tenant, caller.email, CAPABILITY.secrets))) {
          throw refuseWith("this person owns agents, connectors or keys, and moving them to an address no account of theirs holds takes settings.write and secrets.write, or an administrator", "forbidden", 403);
        }
      }
      userIds = idsOf(now.config, from);
      moves = true;
      return moveOps(now.config, from, to);
    };
    // The records of the browser profiles this service made are the broker's too (`browser-profiles.json`): they move with the file, once it is known to be valid and
    // before it is committed, and are given back only when the commit did not happen.
    let records = null;
    const guard = (_cur, verdict) => {
      // This change is trusted (the caller holds `users.manage`, not the capability of each path it touches, and a voice or a key of another person is not theirs to edit),
      // which is only sound because it does one thing: it replaces the address in the slots that held it, and every one of those items stays its owner's. Nothing else
      // may change, so a path outside the slots is refused rather than trusted.
      const allowed = new Set(moveOps(_cur.config, from, to).map((op) => pathToString(op.path)));
      const stray = verdict.paths.filter((path) => !allowed.has(pathToString(path)));
      if (stray.length > 0) throw new ChangeError("changing an address changes the places that name it and nothing else", { code: "forbidden", status: 403 });
      if (moves) {
        records = browsers.reassignOwner(from, to);
      }
    };
    if (body.dryRun === true) {
      try {
        const ops = plan(cur);
        return { dryRun: true, unchanged: ops.length === 0, userIds };
      } catch (err) {
        if (err instanceof ChangeError) audit.record({ actor: caller, action, target: from.slice(0, 80), outcome: err.code === "forbidden" ? "denied" : "refused", detail: { code: err.code, dryRun: true, from, to } });
        throw err;
      }
    }
    const subject = addressChangedSubject(languageOf(cur.tenant), from, to);
    let committed = false;
    let result;
    // Their key goes by the new address before the change is checked: the check reads their credentials as the new owner's.
    const keys = renameAddress(cur.tenant.id, from, to, { env });
    try {
      result = await change(caller, {}, { internal: { action, plan, guard, kind: "access", subject, onCommitted: () => { committed = true; } } });
    } catch (err) {
      // Given back only when our commit did not happen: a failure after it leaves the file on the new address, and the records must stay with it.
      if (committed) keys.finish();
      else {
        records?.undo();
        keys.undo();
      }
      throw err;
    }
    keys.finish();
    return { ...result, userIds };
  }

  /** An SVG file of the tenant directory as `{ type, bytes }`, or null when it is not there, is not a plain drawing, is over 128 KB or resolves outside the directory. */
  async function tenantLogo(rel) {
    try {
      const file = resolve(tenantDir, rel);
      if (!file.startsWith(`${resolve(tenantDir)}${sep}`)) return null;
      const real = await realpath(file);
      if (!real.startsWith(`${await realpath(tenantDir)}${sep}`)) return null;
      const bytes = await readFile(real);
      return bytes.length > 0 && bytes.length <= 128 * 1024 && svgProblem(bytes.toString("utf8")) === null ? { type: "image/svg+xml", bytes } : null;
    } catch {
      return null;
    }
  }

  /**
   * The logo of a connector of the tenant, by its name: the SVG the tenant gave the server (`servers[].logo`), else the official mark of the service it is, recognised by what it is (the catalog entry
   * it exactly is, else the known service at its address, else its hosted kind: `connector-catalog/marks.mjs`), else the icon its server declares when it has one
   * (a handshake with the saved key, sent to that connector's own address only), else its host's favicon, else nothing (the page draws a letter mark). For
   * whoever may see the connector: a holder of `settings.read`, or a person its roles let use it. The same answer, nothing, for a connector that does not
   * exist, is not theirs, and for one that has no logo; an installation's own service has none either unless it is a hosted kind (WhatsApp, Telegram, a
   * Google account), which wears the mark of its kind. `{ type, bytes }`; the caller serves it as an inert picture.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {string} name
   */
  async function connectorLogo(caller, name) {
    const cur = await current();
    const email = caller?.email ?? null;
    if (cur.tenant === null || !email) return null;
    const server = (cur.tenant.servers ?? []).find((s) => s.name === name);
    if (!server) return null;
    // A personal connector's picture is its owner's: an administrator is shown its name and owner, and a letter mark.
    if (isPersonal(server) && ownerOf(server) !== normalizeEmail(email)) return null;
    const install = isInstallServer(server);
    // An installation's own service wears a mark only when it is a service's: its hosted kind, a browser mount (Chrome), or a local process of a known service's package.
    const ownMark = install ? ((connectorCatalog.logoOfKind?.(server.hosted?.kind) ?? connectorCatalog.logoOf?.(server)) ?? null) : null;
    const own = typeof server.logo === "string" ? await tenantLogo(server.logo) : null;
    if (install && ownMark === null && own === null) return null;
    if (!can(cur.tenant, email, CAPABILITY.read) && !canReachServer(cur.tenant, caller, name)) return null;
    // A mark the tenant gave the server wins over every one the product recognises.
    if (own !== null) return own;
    if (install) return ownMark;
    const shipped = connectorCatalog.logoOf?.(server) ?? null;
    if (shipped) return shipped;
    const url = server.transport.url;
    if (typeof url !== "string") return null;
    const auth = server.auth ?? { kind: "none" };
    // A connector each person signs in to cannot be asked for its handshake from here: its host's favicon is all there is.
    const key = auth.kind === "header" ? credentials.readValue(cur.tenant, auth.ref) : undefined;
    const askable = auth.kind === "none" || (auth.kind === "header" && key !== null);
    const probe = askable
      ? async () => {
          const answer = await connectorTest({ url, icons: true, ...(key ? { key, header: auth.header, scheme: auth.scheme } : {}) });
          return answer.ok ? answer : null;
        }
      : undefined;
    return logos.connector({ key: `${name}|${url}`, url, ...(probe ? { probe } : {}) });
  }

  /**
   * One tiny completion to a provider, with its key, and the models it lists. Two ways to ask: for a provider already saved, with
   * `provider` (its id) and optionally `model` (one it lists): the stored key is read here and sent to the provider's own address only
   * (a hosted kind's fixed host, or the saved address, judged again by the connector policy), never returned, logged or audited; or before
   * it is saved, with `kind`, `model`, `baseURL` and the `key` typed, which is used for this call and not kept. Whatever the outcome the
   * answer is `{ ok, ... }` of `createModelTest`; a saved provider's last outcome is kept for the Models area (`state().modelTests`).
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ provider?: unknown, model?: unknown, kind?: unknown, baseURL?: unknown, key?: unknown }} body
   */
  async function testModel(caller, body = {}) {
    const action = "model.test";
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.write, action);
    const invalid = (message) => new ChangeError(message, { code: "invalid", status: 422 });
    let input;
    let bedrock = null;
    let providerId = null;
    if (body.provider !== undefined) {
      if (typeof body.provider !== "string") throw invalid("send the provider's id as `provider`");
      const provider = (cur.tenant.models?.providers ?? []).find((entry) => entry.id === body.provider);
      if (!provider) throw new ChangeError("there is no provider with that id", { code: "not_found", status: 404 });
      const model = body.model === undefined ? provider.models[0].id : body.model;
      if (typeof model !== "string" || !provider.models.some((entry) => entry.id === model)) throw invalid("that provider does not list that model; save it in the list first, or try it with the key typed");
      providerId = provider.id;
      const ref = credentialOf(provider);
      const key = TESTABLE_KINDS.includes(provider.kind) && ref !== null ? credentials.readValue(cur.tenant, ref) : undefined;
      input = { kind: provider.kind, baseURL: provider.baseURL, model, key: key ?? undefined };
      // No key to read: the credentials are the broker's short-lived ones under the services' home, or the instance role. With no `model` named, every model the provider lists is tried.
      if (provider.kind === "bedrock") {
        const svcHome = env.VERA_SVC_HOME ?? join(dirname(env.HOME ?? homedir()), "home");
        bedrock = { provider: { ...provider, credential: ref }, modelIds: body.model === undefined ? provider.models.map((entry) => entry.id) : [model], dir: bedrockCredentialsDir(svcHome, cur.tenant.id) };
      }
    } else {
      if (typeof body.kind !== "string") throw invalid("send the provider's kind as `kind`, or its id as `provider`");
      if (body.baseURL !== undefined && (typeof body.baseURL !== "string" || body.baseURL.length > 2048)) throw invalid("the address is text");
      if (body.key !== undefined && typeof body.key !== "string") throw invalid("the key is text");
      input = { kind: body.kind, baseURL: body.baseURL, model: body.model, key: body.key };
    }
    let host = null;
    try {
      host = input.baseURL ? new URL(input.baseURL).host.slice(0, 253) : null;
    } catch {
      host = null;
    }
    const { blocked, ...answer } = bedrock ? await bedrockTest(bedrock) : await modelTest(input);
    if (providerId !== null && answer.code !== "not_testable") testLog.record(providerId, answer);
    audit.record({ actor: caller, action, target: providerId ?? host ?? String(input.kind).slice(0, 40), outcome: answer.ok ? "ok" : blocked ? "refused" : "failed", detail: { kind: String(input.kind).slice(0, 40), ...(answer.status === undefined ? {} : { status: answer.status }) } });
    return answer;
  }

  // ---- the model catalog --------------------------------------------------------------------------

  /** The models of one plan service from the subscription proxy's `/v1/models` (read only, with the proxy's client key). */
  async function listPlan(tenant, service) {
    try {
      const apiKey = readApiKey(credentialRootFor(tenant, installClientsDir(env)));
      const listed = await listProxyModels({ port: subscriptionProxyPort(env), apiKey, ...(proxyFetch ? { fetch: proxyFetch } : {}) });
      return { ok: true, models: listed.filter((model) => model.service === service).map(({ id, label }) => (label ? { id, label } : { id })) };
    } catch (err) {
      return { ok: false, code: typeof err?.code === "string" ? err.code : "failed" };
    }
  }

  /** The list of one provider: its own list endpoint with the key from the vault, or the plan's list for a subscription provider. */
  async function listProvider(tenant, provider) {
    if (provider.kind === "subscription") return listPlan(tenant, provider.service);
    const ref = credentialOf(provider);
    return modelLister({ kind: provider.kind, baseURL: provider.baseURL, key: (ref === null ? null : credentials.readValue(tenant, ref)) ?? undefined });
  }
  const modelLister = createModelLister({ ...(resolveHost ? { resolveHost } : {}), ...(modelTransport ? { transport: modelTransport } : {}) });
  const catalog = createCatalog({
    file: join(scratchDir, "model-catalog.json"),
    tenantNow: async () => (await current()).tenant,
    listProvider,
    log: (line) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...line })}\n`),
  });

  const countOf = (result, field) => result.providers.reduce((sum, provider) => sum + provider[field].length, 0);

  /**
   * Reads the model list of every provider that has one (or of `body.provider`) now, and records what is new or gone. Needs
   * `settings.write`. The answer is the outcome per provider and the catalog as it now stands.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ provider?: unknown }} body
   */
  async function refreshModels(caller, body = {}) {
    const action = "models.refresh";
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.write, action);
    if (body.provider !== undefined && typeof body.provider !== "string") throw new ChangeError("send the provider's id as `provider`", { code: "invalid", status: 422 });
    const result = await catalog.refresh({ only: body.provider });
    audit.record({ actor: caller, action, target: body.provider ?? "all", outcome: result.providers.every((provider) => provider.ok || provider.code === "not_listable") ? "ok" : "failed", detail: { providers: result.providers.length, added: countOf(result, "added"), gone: countOf(result, "gone") } });
    return { ...result, catalog: catalog.view((await current()).tenant) };
  }

  /**
   * The models a plan offers, read from the subscription proxy before any `subscription` provider exists. Needs `settings.write`;
   * read only: no audit entry, nothing recorded in the catalog.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ service?: unknown }} body
   */
  async function listPlanModels(caller, body = {}) {
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.write, "models.plan");
    const service = body.service;
    if (service !== "claude" && service !== "codex") throw new ChangeError("send `service` as \"claude\" or \"codex\"", { code: "invalid", status: 422 });
    const listed = await listPlan(cur.tenant, service);
    return listed.ok ? { service, ok: true, models: listed.models } : { service, ok: false, code: listed.code, models: [] };
  }

  /**
   * What an administrator does with the models of the catalog nobody enabled: `hide`, `show` or `seen` (clears "new"). Enabling a model
   * is not here: it is a change to the provider's `models` in the tenant file, through `change`.
   * @param {{email: string, name?: string, userId?: string}} caller
   * @param {{ action?: unknown, provider?: unknown, models?: unknown }} body
   */
  async function catalogAction(caller, body = {}) {
    const action = "models.catalog";
    const cur = await current();
    need(caller, cur.tenant, CAPABILITY.write, action);
    const result = await catalog.act(body);
    audit.record({ actor: caller, action, target: String(body.provider).slice(0, 64), outcome: "ok", detail: { action: String(body.action).slice(0, 12), models: result.changed } });
    return { ...result, catalog: catalog.view((await current()).tenant) };
  }

  /** Starts the daily read of every provider's list (`catalog.start`); a run that found something new or gone, or failed, is one entry of the audit trail. Returns the stop. */
  function scheduleModelRefresh(options = {}) {
    return catalog.start({
      ...options,
      onRefresh: (result) =>
        audit.record({
          actor: null,
          action: "models.refresh",
          target: "schedule",
          outcome: result.providers.every((provider) => provider.ok || provider.code === "not_listable") ? "ok" : "failed",
          detail: { providers: result.providers.length, added: countOf(result, "added"), gone: countOf(result, "gone") },
        }),
    });
  }

  /** Runs `fn` under the lock every change holds, so nothing writes the tenant file or its history meanwhile. */
  const exclusive = (fn) => lock.run(fn);

  return { exclusive, ownChanges, clientUploads, googleNameTaken, signIn, face, initiative, initiativeProbes, initiativeToolReads, agentConnectors, agentCall, state, schema, textFile, imageFile, tools, history, diff, audit: auditLog, jobs: jobList, job, change, undo, importText, retry, browsers, connections, machineConnectors, secrets, storage, connectorLogo, connectorCatalogView, connectorCatalogLogo, discoverConnector, proposeTools, classifyConnector, endAccess, changeAddress, recordGuestEvent, recordConnectorCheck, markToolsSeen, acceptTools, keepCheck: (name, body) => connectorChecks.record(name, body), codeSetup, testConnector, testModel, refreshModels, listPlanModels, catalogAction, scheduleModelRefresh, stopModelRefresh: () => catalog.stop(), scheduleBrowserAccounts: (options) => browsers.start(options), stopBrowserAccounts: () => browsers.stop() };
}
