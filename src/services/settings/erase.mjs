// The Settings service's part of erasing a person (`../../erasure`, the route in `http.mjs`): what only it manages, in this order.
//
//   1. accounts: their WhatsApp and Telegram are signed out, their Google accounts revoked at Google and their tokens removed, their Claude and
//      ChatGPT plans removed from the proxy. These are read from the tenant file, so they come before it changes.
//   2. browsers: every profile of theirs, stopped and removed with its logins.
//   3. the tenant file, once 1 and 2 held: their address leaves it, with their voices, connectors and keys and the credentials nothing else uses.
//   4. records, once 3 held: the history of the tenant file, the audit trail, the jobs and the secrets broker's records name them by an opaque id.
//
// It also answers for the services the tenant has switched off, which nobody can ask: whether what they held of this person is still on disk.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { forgetInHistory, replacerOf, scrubTree } from "../../erasure/forget.mjs";
import { ERASURE_SERVICES, erasureTargets, storesOf } from "../../erasure/registry.mjs";
import { failed, outcome } from "../../erasure/route.mjs";
import { secretFilePath } from "../../secrets/secret-files.mjs";
import { normalizeEmail } from "../../tenant/capabilities.mjs";
import { hostedOf } from "../../tenant/hosted-servers.mjs";
import { eraseConfigOps } from "./erase-config.mjs";

/** Who the changes of an erasure are made as: nobody, so no record of them names a person. */
const ERASER = Object.freeze({ email: "erasure@vera.invalid", name: "Vera" });
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";

const words = (error) => String(error?.message ?? error).slice(0, 200);

/** Every `refresh_token` in the JSON files under `dir`. */
function refreshTokens(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return entries.flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return refreshTokens(path);
    try {
      const token = JSON.parse(readFileSync(path, "utf8"))?.refresh_token;
      return typeof token === "string" && token !== "" ? [token] : [];
    } catch {
      return [];
    }
  });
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
const filesIn = (dir) => {
  try {
    return readdirSync(dir).map((name) => join(dir, name));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
};

/** What a switched-off service left of a person, by service: true when its files still hold something of theirs. */
const LEFT_BEHIND = {
  escalation: ({ svcState }, { userId }) => filesIn(join(svcState, "agent-escalation", "gates")).some((file) => says(file, [userId])),
  code: ({ svcState, tenantId }, { userId, email }) => says(join(svcState, "vera", tenantId, "code", "board.json"), [userId, email]),
  workspace: ({ workspaceDir }, { userId }) => Boolean(workspaceDir) && existsSync(join(workspaceDir, "people", `u-${userId}`)),
  artifacts: ({ artifactsDir }, { userId }) => Boolean(artifactsDir) && filesIn(artifactsDir).some((dir) => says(join(dir, "artifact.json"), [userId])),
  pages: ({ svcState, tenantId }, { userId }) => says(join(svcState, "vera", tenantId, "pages", "pages.json"), [userId]),
  watch: ({ svcState, tenantId }, { userId }) => says(join(svcState, "vera", tenantId, "watch", "watch.json"), [userId]),
  // Which repositories are theirs is the database's to say, so any repository there counts.
  projects: ({ svcState, tenantId }) => filesIn(join(svcState, "vera", tenantId, "projects", "repos")).length > 0,
  skills: ({ skillsDir }, { userId }) => Boolean(skillsDir) && existsSync(join(skillsDir, "people", userId)),
  // The archive itself is in Hindsight's volume; the gate's state says the memory was ever on.
  "memory-gate": ({ svcState, tenantId }) => existsSync(join(svcState, "vera", tenantId, "memory-cleanup")),
};

/**
 * @param {{
 *   settings: { change: Function, exclusive: Function, browsers: { erasePerson: Function } },
 *   accounts: { erasePerson: Function },
 *   linkedAccounts: { remove: Function },
 *   store: { init: Function },
 *   audit: { redact: Function, record: Function },
 *   broker?: { forget: Function } | null,
 *   tenantNow: () => Promise<object | null>,
 *   configNow: () => Promise<object>,
 *   context: () => { svcState: string, tenantId: string, workspaceDir?: string, artifactsDir?: string, skillsDir?: string },
 *   stateDir: string, dataDir: string, clientsDir: string,
 *   fileOfCredential: (tenant: object, ref: string) => string | null,
 *   fetchFn?: typeof fetch, git?: string,
 * }} deps `stateDir` is the service's own `settings/` directory
 */
export function createSettingsEraser({ settings, accounts, linkedAccounts, store, audit, broker = null, tenantNow, configNow, context, stateDir, dataDir, clientsDir, fileOfCredential, fetchFn = fetch, git }) {
  /** Signs out and removes every account of theirs: the number there were. */
  async function eraseAccounts(tenant, person) {
    const theirs = (kind) => hostedOf(tenant, kind).filter((server) => normalizeEmail(server.owner) === person.email);
    let count = 0;
    for (const server of [...theirs("openwa"), ...theirs("telegram")]) {
      await linkedAccounts.remove({ email: person.email, userId: person.userId }, server.name);
      count += 1;
    }
    for (const server of theirs("google-workspace")) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(server.name)) throw new Error(`an account cannot be named ${server.name}`);
      const home = join(dataDir, "gws-accounts", server.name);
      for (const token of refreshTokens(home)) {
        const answer = await fetchFn(REVOKE_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }), signal: AbortSignal.timeout(20_000) });
        // 400 is Google's answer for a token that no longer stands, which is what was asked.
        if (!answer.ok && answer.status !== 400) throw new Error(`Google answered ${answer.status} to the revocation`);
      }
      if (existsSync(home)) count += 1;
      rmSync(home, { recursive: true, force: true });
    }
    const plans = await accounts.erasePerson(person);
    return count + plans.removed + plans.ungranted;
  }

  /** Their address and what is theirs leave the tenant file, as one change; then the files nothing names any more. */
  async function eraseConfiguration(person) {
    const before = await tenantNow();
    let planned = null;
    const plan = (cur) => {
      planned = eraseConfigOps(cur.config, person.email);
      return planned.ops;
    };
    const current = eraseConfigOps(await configNow(), person.email);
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
    return { connectors: done.connectors, roster: done.roster };
  }

  /** Every kept record names them by the opaque id: how many places changed, and whether the history is left to the operator. */
  async function eraseRecords(person) {
    const replace = replacerOf(person);
    return settings.exclusive(async () => {
      const { root, prefix } = await store.init();
      // What a remote holds is out of reach, and a rewrite here would only break the operator's next push.
      const kept = await hasRemote(root);
      const rewritten = kept ? { rewritten: 0, map: new Map() } : await forgetInHistory({ dir: root, replace, within: prefix, git });
      // A job and an audit entry name a change by its commit, which the rewrite renamed.
      const renamed = (text) => [...rewritten.map].reduce((out, [old, next]) => out.replaceAll(old, next), replace(text));
      // The audit chain first: sealed again, it then has nothing left for the sweep of the other records to touch.
      let count = rewritten.rewritten + audit.redact(renamed) + scrubTree(stateDir, renamed);
      if (broker) {
        const forgotten = await broker.forget({ person: person.email, userId: person.userId, opaque: person.opaque });
        count += forgotten.records + forgotten.entries;
      }
      return { count, kept };
    });
  }

  const hasRemote = (root) =>
    new Promise((resolve, reject) => execFile(git ?? "git", ["-c", "safe.directory=*", "remote"], { cwd: root }, (error, stdout) => (error ? reject(error) : resolve(String(stdout).trim() !== ""))));

  function eraseOff(tenant, person) {
    const { services } = erasureTargets(tenant);
    const results = {};
    for (const service of ERASURE_SERVICES) {
      if (service === "settings" || services[service]) continue;
      let detail = null;
      try {
        if (LEFT_BEHIND[service](context(), person)) detail = "off";
      } catch (error) {
        detail = `cannot check what a switched-off part holds: ${words(error)}`;
      }
      for (const id of storesOf(service)) if (detail) results[id] = failed(detail);
    }
    return results;
  }

  return async function eraseSettingsPerson(person) {
    const tenant = await tenantNow();
    if (tenant === null) return Object.fromEntries(storesOf("settings").map((id) => [id, failed("the configuration does not load")]));
    const results = eraseOff(tenant, person);
    let ready = true;
    try {
      results["linked-accounts"] = outcome(await eraseAccounts(tenant, person));
    } catch (error) {
      results["linked-accounts"] = failed(words(error));
      ready = false;
    }
    try {
      results.browsers = outcome(await settings.browsers.erasePerson(person.email));
    } catch (error) {
      results.browsers = failed(words(error));
      ready = false;
    }
    const waiting = "waits for the accounts and browsers, which are found through the configuration";
    if (!ready) return { ...results, connectors: failed(waiting), roster: failed(waiting), records: failed(waiting) };
    try {
      const done = await eraseConfiguration(person);
      results.connectors = outcome(done.connectors);
      results.roster = outcome(done.roster);
    } catch (error) {
      return { ...results, connectors: failed(words(error)), roster: failed(words(error)), records: failed("waits for the configuration") };
    }
    try {
      const done = await eraseRecords(person);
      results.records = done.kept ? { state: "kept", detail: "remote" } : outcome(done.count);
      audit.record({ actor: ERASER, action: "access.erase", target: person.opaque, outcome: "ok", detail: {} });
    } catch (error) {
      results.records = failed(words(error));
    }
    return results;
  };
}
