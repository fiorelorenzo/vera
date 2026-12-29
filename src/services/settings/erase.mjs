// The Settings service's part of erasing a person (`../../erasure`, the route in `http.mjs`): what only it manages, in this order.
//
//   1. accounts: their WhatsApp and Telegram are signed out, their Google accounts revoked at Google (unless another connection signs in as the same
//      Google account) and their tokens removed, their own Claude and ChatGPT plans removed from the proxy (one others use passes to the owner). These
//      are read from the tenant file, so they come before it changes.
//   2. browsers: every profile of theirs, stopped and removed with its logins.
//   3. the tenant file, once 1 and 2 held: their entries leave it, with their voices, connectors and keys and the credentials nothing else uses.
//   4. the configuration's history is kept as it is: every administrator's undo and record of changes. It is reported kept, and an undo of an older
//      change is refused where it would put their access back (`erased-entries.mjs`).
//   5. records, once 3 held: every field of the audit trail, the jobs and the secrets broker's records that is exactly their address or id names them
//      by an opaque id. Text is searched in one place, what a job's steps printed, which the product wrote: for their whole address and id.
//   6. their key, last, once everything above held: what it sealed (in a backup, a copy, anywhere) cannot be opened without it.
//
// It also answers for the services the tenant has switched off, which nobody can ask: whether what they held of this person is still on disk.
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { countTree, fieldReplacer, opaqueAddress, redactText, redactTree } from "../../erasure/forget.mjs";
import { ERASURE_SERVICES, erasureTargets, storesOf } from "../../erasure/registry.mjs";
import { asFiled, failed, kept, outcome } from "../../erasure/route.mjs";
import { countPersonKeys, destroyPersonKeys, personKeyIds } from "../../secrets/holder-keys.mjs";
import { secretFilePath } from "../../secrets/secret-files.mjs";
import { writeFileAtomic } from "../../secrets/vault.mjs";
import { slotsOf } from "../../tenant/address-slots.mjs";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { sandboxEgressDirName } from "../workspace/sandbox-shape.mjs";
import { hostedOf } from "../../tenant/hosted-servers.mjs";
import { eraseConfigOps } from "./erase-config.mjs";
import { adoptHolderKeys } from "./secret-census.mjs";
import { accessEndedSubject, addressChangedSubject } from "./text.mjs";

/** Who the changes of an erasure are made as: nobody, so no record of them names a person. */
const ERASER = Object.freeze({ email: "erasure@vera.invalid", name: "Vera" });
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

const words = (error) => String(error?.message ?? error).slice(0, 200);

function entriesOf(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

/** Every token file under `dir`: `{ account: "<the Google address it is for>.json", token }`. */
function tokenFiles(dir) {
  return entriesOf(dir).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return tokenFiles(path);
    try {
      const token = JSON.parse(readFileSync(path, "utf8"))?.refresh_token;
      return typeof token === "string" && token !== "" ? [{ account: basename(path).toLowerCase(), token, path }] : [];
    } catch {
      return [];
    }
  });
}

/** The address a token file is named by: the team Google server URL-encodes it (`a%2Bb@example.com.json`). */
function addressOfFile(name) {
  const stem = name.replace(/\.json$/, "");
  try {
    return decodeURIComponent(stem).toLowerCase();
  } catch {
    return stem;
  }
}

/** Whether a file says any of `needles`. */
function says(path, needles) {
  let text;
  try {
    text = readFileSync(path, "utf8").toLowerCase();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "EISDIR") return false;
    throw error;
  }
  return needles.some((needle) => text.includes(needle));
}
const filesIn = (dir) => entriesOf(dir).map((entry) => join(dir, entry.name));

/** What a switched-off service left of a person, by service: true when its files still hold something of theirs. */
const LEFT_BEHIND = {
  escalation: ({ svcState }, { userId }) => filesIn(join(svcState, "agent-escalation", "gates")).some((file) => says(file, [userId])),
  code: ({ svcState, tenantId }, { userId, addresses }) => says(join(svcState, "vera", tenantId, "code", "board.json"), [userId, ...addresses]),
  workspace: ({ workspaceDir, svcState, tenantId }, { userId }) =>
    Boolean(workspaceDir && ["people", "desktops", "drafts"].some((dir) => existsSync(join(workspaceDir, dir, `u-${userId}`)))) || entriesOf(join(svcState, "vera", tenantId, "sandbox-egress", "logs")).some((entry) => entry.name.startsWith(`${sandboxEgressDirName(userId)}.`)),
  artifacts: ({ artifactsDir }, { userId }) => Boolean(artifactsDir) && filesIn(artifactsDir).some((dir) => says(join(dir, "artifact.json"), [userId])),
  pages: ({ svcState, tenantId }, { userId }) => says(join(svcState, "vera", tenantId, "pages", "pages.json"), [userId]),
  watch: ({ svcState, tenantId }, { userId }) => says(join(svcState, "vera", tenantId, "watch", "watch.json"), [userId]),
  // Which repositories are theirs is the database's to say, so any repository there counts.
  projects: ({ svcState, tenantId }) => ["repos", "removed/repos"].some((dir) => filesIn(join(svcState, "vera", tenantId, "projects", dir)).length > 0),
  skills: ({ skillsDir, svcSkillsDir }, { userId }) => [skillsDir, svcSkillsDir].some((dir) => Boolean(dir) && existsSync(join(dir, "people", userId))),
  // What these two hold of a person is in memory: a service that is off holds nothing.
  "code-reader": () => false,
  websearch: () => false,
  // The archive itself is in Hindsight's volume; the gate's state says the memory was ever on.
  "memory-gate": ({ svcState, tenantId }) => existsSync(join(svcState, "vera", tenantId, "memory-cleanup")),
};

/** Where a job keeps what its steps printed, and why it failed: text the product wrote, which may name anybody the installation has. */
const PRINTED = { keys: ["output", "message"] };

/** The subjects Settings composed with an address of theirs inside (a job keeps its subject as its summary), each as it reads without it. */
function sentencesOf({ addresses, opaque }) {
  const gone = opaqueAddress(opaque);
  const sentences = {};
  // Either language: the installation's may have changed since.
  for (const lang of ["en", "it"]) {
    for (const address of addresses) {
      sentences[accessEndedSubject(lang, address)] = accessEndedSubject(lang, gone);
      for (const other of addresses) if (other !== address) sentences[addressChangedSubject(lang, address, other)] = addressChangedSubject(lang, gone, gone);
    }
  }
  return sentences;
}

/**
 * @param {{
 *   settings: { change: Function, exclusive: Function, browsers: { erasePerson: Function, countPerson: Function } },
 *   accounts: { erasePerson: Function, countPerson: Function },
 *   linkedAccounts: { remove: Function },
 *   store: { init: Function },
 *   audit: { redact: Function, record: Function },
 *   erasedEntries: { add: Function },
 *   broker?: { forget: Function } | null,
 *   repositories?: ReturnType<import("./repositories.mjs").createRepositories> | null,
 *   plans?: Pick<ReturnType<import("../planning/store.mjs").createPlanStore>, "erasePerson" | "find"> | null,
 *   tenantNow: () => Promise<object | null>,
 *   configNow: () => Promise<object>,
 *   context: () => { svcState: string, tenantId: string, workspaceDir?: string, artifactsDir?: string, skillsDir?: string, svcSkillsDir?: string },
 *   stateDir: string, dataDir: string, clientsDir: string,
 *   fileOfCredential: (tenant: object, ref: string) => string | null,
 *   fetchFn?: typeof fetch,
 *   env?: NodeJS.ProcessEnv,
 * }} deps `stateDir` is the service's own `settings/` directory
 * @returns {{ erase: (person: object) => Promise<object>, remaining: (person: object) => Promise<Record<string, number>> }}
 */
export function createSettingsEraser({ settings, accounts, linkedAccounts, store, audit, erasedEntries, broker = null, repositories = null, plans = null, tenantNow, configNow, context, stateDir, dataDir, clientsDir, fileOfCredential, fetchFn = fetch, env = process.env }) {
  /** Account id to the token directories its erasure removed, so they can be looked for again. */
  const removedHomes = new Map();

  /**
   * Where the team Google server writes token files (not under the OAuth 2.1 sign-in the compose install runs, which it keeps encrypted and by
   * token), each is named by its Google account. Theirs are those named by an address of theirs; one of another account names nobody here.
   */
  function teamTokens({ email, addresses }) {
    const mine = new Set([...addresses, email].filter(Boolean).map(normalizeEmail));
    const all = tokenFiles(join(dataDir, "gws"));
    const theirs = all.filter((file) => mine.has(addressOfFile(file.account)));
    return { theirs, others: all.filter((file) => !theirs.includes(file)) };
  }

  async function revokeAtGoogle(token) {
    const answer = await fetchFn(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(20_000) });
    // 400 is Google's answer for a token that no longer stands, which is what was asked.
    if (!answer.ok && answer.status !== 400) throw new Error(`Google answered ${answer.status} to the revocation`);
  }

  /**
   * Who had access that stays at Google because another connection uses the account, by opaque id: written before their file goes, so a run cut
   * off and taken up again still says so. Gone once the erasure is over (`done`).
   */
  const sharedFile = join(stateDir, "erasure-kept.json");
  function sharedGrants() {
    try {
      return JSON.parse(readFileSync(sharedFile, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return [];
    }
  }
  const keepShared = (opaque, keep = true) => {
    const others = sharedGrants().filter((each) => each !== opaque);
    if (keep || others.length) writeFileAtomic(sharedFile, JSON.stringify(keep ? [...others, opaque] : others));
    else rmSync(sharedFile, { force: true });
  };

  /** Signs out and removes every account of theirs: `{ count, sharedGrant, unrevoked }`. */
  async function eraseAccounts(tenant, person) {
    const theirs = (kind) => hostedOf(tenant, kind).filter((server) => person.addresses.includes(normalizeEmail(server.owner)));
    let count = 0;
    let sharedGrant = false;
    for (const server of [...theirs("openwa"), ...theirs("telegram")]) {
      await linkedAccounts.remove({ email: normalizeEmail(server.owner), userId: person.userId }, server.name);
      count += 1;
    }
    // Their GitHub sign-in, and their name on the links they made, which pause.
    let unrevoked = false;
    if (repositories) {
      const github = await repositories.forgetPerson(person.userId, { erase: true, opaque: person.opaque });
      count += (github.had ? 1 : 0) + github.links;
      unrevoked = !github.revoked;
    }
    const homes = removedHomes.get(person.userId) ?? new Set();
    removedHomes.set(person.userId, homes);
    const gone = new Set(theirs("google-workspace").map((server) => server.name));
    const team = teamTokens(person);
    // The Google accounts somebody else's connection still signs in as: revoking one of those would sign them out too.
    const others = new Set([
      ...entriesOf(join(dataDir, "gws-accounts")).filter((entry) => entry.isDirectory() && !gone.has(entry.name)).flatMap((entry) => tokenFiles(join(dataDir, "gws-accounts", entry.name))),
      ...team.others,
    ].map((file) => file.account));
    for (const { account, token, path } of team.theirs) {
      if (others.has(account)) {
        sharedGrant = true;
        keepShared(person.opaque);
      } else await revokeAtGoogle(token);
      rmSync(path, { force: true });
      count += 1;
    }
    for (const name of gone) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error(`an account cannot be named ${name}`);
      const home = join(dataDir, "gws-accounts", name);
      homes.add(home);
      for (const { account, token } of tokenFiles(home)) {
        if (others.has(account)) {
          sharedGrant = true;
          keepShared(person.opaque);
          continue;
        }
        await revokeAtGoogle(token);
      }
      if (existsSync(home)) count += 1;
      rmSync(home, { recursive: true, force: true });
    }
    const plans = await accounts.erasePerson(person);
    return { count: count + plans.removed + plans.passedOn + plans.ungranted, sharedGrant: sharedGrant || sharedGrants().includes(person.opaque), unrevoked };
  }

  /** Their entries leave the tenant file, as one change; then the files nothing names any more. */
  async function eraseConfiguration(person) {
    const before = await tenantNow();
    let planned = null;
    const plan = (cur) => {
      planned = eraseConfigOps(cur.config, person.addresses);
      return planned.ops;
    };
    const current = eraseConfigOps(await configNow(), person.addresses);
    if (current.ops.length === 0) return { connectors: 0, roster: 0 };
    const files = current.voiceFiles.filter((path) => path.startsWith("prompts/") || path.startsWith("brand/")).map((path) => ({ path, remove: true }));
    await settings.change(ERASER, { files }, { internal: { action: "access.erase", plan, kind: "access", subject: "A person was erased" } });
    const done = planned ?? current;
    const after = await tenantNow();
    const stillUsed = new Set(Object.keys(after?.credentials ?? {}).map((ref) => fileOfCredential(after, ref)));
    for (const ref of done.refs) {
      const file = fileOfCredential(before, ref);
      if (file && !stillUsed.has(file)) rmSync(file, { force: true });
    }
    for (const [, secret] of done.secretEntries) {
      const file = secretFilePath(before, secret, clientsDir);
      if (file) rmSync(file, { force: true });
    }
    // The pictures `render` drew for their voices.
    const { root, prefix } = await store.init();
    const drawn = join(root, prefix, "build", "avatars");
    for (const entry of entriesOf(drawn)) if (done.goneVoices.some((id) => entry.name.startsWith(`${id}.`))) rmSync(join(drawn, entry.name), { force: true });
    return { connectors: done.connectors, roster: done.roster };
  }

  /** Every kept record names them by the opaque id: how many places changed. */
  async function eraseRecords(person) {
    const replace = fieldReplacer({ ...person, sentences: sentencesOf(person) });
    return settings.exclusive(async () => {
      // The audit chain first: sealed again, the sweep of the other records finds nothing left in it to change.
      let count = audit.redact(replace) + redactTree(stateDir, replace) + redactText(join(stateDir, "jobs"), person, PRINTED);
      if (broker) {
        const forgotten = await broker.forget({ addresses: person.addresses, userId: person.userId, opaque: person.opaque });
        count += forgotten.records + forgotten.entries;
      }
      return count;
    });
  }

  function eraseOff(tenant, person) {
    const { services } = erasureTargets(tenant);
    const results = {};
    for (const service of ERASURE_SERVICES) {
      if (service === "settings" || services[service]) continue;
      // Plans are in the head's database, which this service reaches: they are erased from here (`erasePlansWhenOff`), not looked for on disk.
      if (service === "planning") continue;
      let detail = null;
      try {
        if (LEFT_BEHIND[service](context(), person)) detail = "off";
      } catch (error) {
        detail = `off_unchecked: ${words(error)}`;
      }
      for (const id of storesOf(service)) if (detail) results[id] = failed(detail);
    }
    return results;
  }

  /** With planning off nothing runs their plans, so they go from here: `{ plans }`, or nothing where planning erases them itself. */
  async function erasePlansWhenOff(tenant, person) {
    if (!plans || erasureTargets(tenant).services.planning) return {};
    try {
      return { plans: outcome(await plans.erasePerson(person.userId)) };
    } catch (error) {
      return { plans: failed(words(error)) };
    }
  }

  /** Whether the file or a browser record still names an address that is somebody else's too, which nothing here may match. */
  async function namedBySharedAddress(person) {
    return !person.addresses.includes(person.email) && slotsOf(await configNow(), person.email).length > 0;
  }

  async function erase(person) {
    // What the file keys to an address it names stays the installation's (`asFiled`); the records below are matched by all of theirs.
    const filed = asFiled(person);
    // First: from here no change may add somebody by an address of theirs.
    erasedEntries.hold(filed);
    const tenant = await tenantNow();
    if (tenant === null) return Object.fromEntries(storesOf("settings").map((id) => [id, failed("no_config")]));
    const results = eraseOff(tenant, person);
    let ready = true;
    try {
      const done = await eraseAccounts(tenant, filed);
      // Access that stays at the provider is not "done": another connection here uses the same account.
      results["linked-accounts"] = done.unrevoked ? kept("not_revoked", done.count) : done.sharedGrant ? kept("shared_provider", done.count) : outcome(done.count);
    } catch (error) {
      results["linked-accounts"] = failed(words(error));
      ready = false;
    }
    try {
      results.browsers = outcome(await settings.browsers.erasePerson(filed.addresses));
    } catch (error) {
      results.browsers = failed(words(error));
      ready = false;
    }
    results["config-history"] = kept("history");
    // After the accounts, whose sign-outs are what takes long: a run cut off there has not erased them yet, and counts them when taken up again.
    Object.assign(results, await erasePlansWhenOff(tenant, person));
    const waiting = "waits_accounts";
    const later = ["connectors", "roster", "records", "sealing-keys"];
    if (!ready) return { ...results, ...Object.fromEntries(later.map((id) => [id, failed(waiting)])) };
    try {
      const done = await eraseConfiguration(filed);
      // Who sent which Google client file (`client-uploads.mjs`), unless the address is still somebody else's.
      if (!(await namedBySharedAddress(person))) settings.clientUploads?.forgetAddresses(person.addresses);
      results.connectors = outcome(done.connectors);
      results.roster = outcome(done.roster);
    } catch (error) {
      return { ...results, ...Object.fromEntries(later.map((id) => [id, failed(id === "records" || id === "sealing-keys" ? "waits_config" : words(error))])) };
    }
    try {
      // Before the records: from here an undo of an older change may not put their entries back.
      await settings.exclusive(async () => erasedEntries.add(filed, await store.head()));
      results.records = outcome(await eraseRecords(person));
      audit.record({ actor: ERASER, action: "access.erase", target: person.opaque, outcome: "ok", detail: { history: "kept" } });
    } catch (error) {
      results.records = failed(words(error));
    }
    // Last, and only once nothing of theirs is left to open with it: a run taken up again still reads what it has to.
    if (["linked-accounts", "browsers", "connectors", "roster", "records"].some((id) => results[id].state === "failed")) results["sealing-keys"] = failed("waits_config");
    else {
      try {
        results["sealing-keys"] = outcome((await destroyKey(filed)).holders.length);
      } catch (error) {
        results["sealing-keys"] = failed(words(error));
      }
    }
    // Said wherever the file may still key something to an address of theirs that nothing here matched.
    const why = person.named ? "listed_address" : (await namedBySharedAddress(person)) ? "shared_address" : null;
    if (why) for (const id of ["linked-accounts", "browsers", "connectors", "roster"]) if (results[id].state !== "failed") results[id] = kept(why, results[id].count);
    return results;
  }

  /**
   * Destroys their key, after moving off it whatever is no longer theirs alone: a connector they shared is still sealed with it until the next start. One that
   * cannot be moved keeps the key, so nothing somebody else uses is lost with it.
   */
  async function destroyKey(person) {
    const tenant = await tenantNow();
    const tenantId = context().tenantId;
    const theirs = new Set(personKeyIds(tenantId, person, { env }));
    if (theirs.size > 0) {
      const stuck = adoptHolderKeys({ tenant, env, settingsDir: stateDir }).failed.filter((failure) => theirs.has(failure.kid));
      if (stuck.length) throw new Error(`still sealed with their key and not theirs alone: ${stuck.map((failure) => failure.id).join(", ")}`);
    }
    return destroyPersonKeys(tenantId, person, { env });
  }

  /** What is still there of them, asked of each place again. */
  async function remaining(person) {
    const filed = asFiled(person);
    const config = await configNow();
    const left = eraseConfigOps(config, filed.addresses);
    const homes = [...(removedHomes.get(person.userId) ?? [])].filter((home) => existsSync(home)).length;
    // The broker counts by forgetting again; one that cannot (its own chain does not verify) has not been verified, and that is something left.
    const broken = broker ? await broker.forget({ addresses: person.addresses, userId: person.userId, opaque: person.opaque }).catch(() => ({ records: 0, entries: 1 })) : { records: 0, entries: 0 };
    return {
      // Plans are erased from here only where planning is off (`eraseOff`), and are then asked about here too.
      ...(plans ? { plans: (await plans.find({ by: person.userId }, { all: true })).length } : {}),
      "linked-accounts": homes + teamTokens(filed).theirs.length + (await accounts.countPerson(filed)) + (repositories ? await repositories.countPerson(person.userId) : 0),
      browsers: await settings.browsers.countPerson(filed.addresses),
      connectors: left.ops.length,
      roster: left.ops.length,
      records: countTree(stateDir, { ...person, sentences: sentencesOf(person) }) + redactText(join(stateDir, "jobs"), person, { ...PRINTED, write: false }) + broken.records + broken.entries,
      "sealing-keys": countPersonKeys(context().tenantId, filed, { env }),
    };
  }

  /** The erasure is over, cancelled, or their address was given back: it may be named again. */
  const release = (person) => erasedEntries.release(person.opaque);

  /** It is over: what was kept to say so across a cut-off run goes. */
  async function done(person) {
    await repositories?.settle(person.userId);
    if (sharedGrants().includes(person.opaque)) keepShared(person.opaque, false);
    release(person);
  }

  return { erase, remaining, release, done };
}
