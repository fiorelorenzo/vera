// How a person's assignments ask for approval (LOR-1120): the person's own choice, kept here, bounded by their role.
//
// The choice is omp's own (`packages/core/approval.mjs`): the approval mode, the shell commands that always ask or never ask, the folders that always ask. It is stored per
// person, keyed by the user id of the signed identity (never a field of a request), in `<state>/settings/approval-preferences.json`, and holds only what the person set: a field they did
// not set is the installation's default (`dispatch.approval`), which an operator can change without touching anybody's file. What their role leaves of it is read from the tenant file at the
// moment it is asked, so lowering a role's cap applies to the next assignment without anyone saving anything:
//
//   GET  /v1/approvals   the caller's own settings, what they set, what the default is, what their role allows and what an assignment of theirs is started with (`effective`)
//   PUT  /v1/approvals   a change to the caller's own: any of `mode`, `ask`, `allow`, `restrictedFolders`, each a value or `null` (back to the default)
//
// The dispatch service asks the same GET, as the person a run is for (`packages/dispatch-mcp/approval-route.mjs`), and starts the run with `effective`: nothing else tells it what to ask.
// Needs `dispatch.use`: a person who cannot give an assignment has nothing to approve. A person reads and sets their own and nobody else's, an administrator included.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { APPROVAL_MODES, checkAgainstCap, defaultApproval, effectiveApproval, parseApproval } from "@assistant/core/approval.mjs";
import { ChangeError } from "./changes.mjs";

const CAPABILITY = "dispatch.use";
const fail = (message, code, status) => new ChangeError(message, { code, status });

class Mutex {
  #tail = Promise.resolve();
  run(fn) {
    const result = this.#tail.then(fn, fn);
    this.#tail = result.catch(() => {});
    return result;
  }
}

/**
 * @param {{
 *   audit: { record: Function },
 *   can: (tenant: object|null, email: string|null, capability: string) => boolean,
 *   tenantNow: () => Promise<object|null>,
 *   file: string,
 * }} options `file` is the store, written by temp file and rename, 0600.
 */
export function createApprovals({ audit, can, tenantNow, file }) {
  const lock = new Mutex();

  /** `{ [userId]: { mode?, ask?, allow?, restrictedFolders? } }`; a missing or unreadable file is nobody's choice. */
  function readAll() {
    if (!existsSync(file)) return {};
    try {
      const data = JSON.parse(readFileSync(file, "utf8"));
      return data !== null && typeof data === "object" && !Array.isArray(data) ? data : {};
    } catch {
      return {};
    }
  }

  function writeAll(all) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }

  /** What the caller saved, re-read through the parser so a hand-edited file never feeds the run something the screen could not have saved. */
  const storedOf = (all, userId) => {
    if (!Object.hasOwn(all, userId)) return {};
    const parsed = parseApproval(all[userId]);
    return parsed.value ?? {};
  };

  async function tenantOrThrow(caller, action) {
    const tenant = await tenantNow();
    if (tenant === null) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: "the configuration does not load" } });
      throw fail("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `assistant config undo`", "broken", 409);
    }
    if (!caller?.email || !can(tenant, caller.email, CAPABILITY)) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { capability: CAPABILITY } });
      throw fail(`this account does not hold ${CAPABILITY}`, "forbidden", 403);
    }
    if (!caller.userId) throw fail("This request does not say whose it is.", "invalid", 400);
    return tenant;
  }

  /** The answer for one person: everything a screen and a run need, from one reading of the tenant file and the store. */
  function answerFor(tenant, caller, stored) {
    const { effective, chosen, cap, limited } = effectiveApproval(tenant, caller.email, stored);
    const set = Object.fromEntries(["mode", "ask", "allow", "restrictedFolders"].map((key) => [key, stored[key] !== undefined && stored[key] !== null]));
    return { settings: chosen, set, defaults: defaultApproval(tenant), cap, limited, effective, modes: APPROVAL_MODES };
  }

  /** The caller's own settings. */
  async function read(caller) {
    const tenant = await tenantOrThrow(caller, "approvals.read");
    return answerFor(tenant, caller, storedOf(readAll(), caller.userId));
  }

  /**
   * Changes the caller's own settings: `{ mode?, ask?, allow?, restrictedFolders? }`, each a value, or `null` for the installation's default. What the role does not allow is refused
   * with the reason (422), not cut: a person is told, and the screen says why.
   */
  async function write(caller, body) {
    const action = "approvals.set";
    const tenant = await tenantOrThrow(caller, action);
    const parsed = parseApproval(body);
    if (parsed.problem) throw fail(parsed.problem, "invalid", 422);
    const refusal = checkAgainstCap(parsed.value, effectiveApproval(tenant, caller.email).cap);
    if (refusal !== null) {
      audit.record({ actor: caller, action, outcome: "denied", detail: { reason: refusal } });
      throw fail(refusal, "capped", 422);
    }
    return lock.run(() => {
      const all = readAll();
      const next = { ...storedOf(all, caller.userId) };
      for (const [key, value] of Object.entries(parsed.value)) {
        if (value === null) delete next[key];
        else next[key] = value;
      }
      if (Object.keys(next).length === 0) delete all[caller.userId];
      else all[caller.userId] = next;
      writeAll(all);
      audit.record({ actor: caller, action, outcome: "ok", detail: { fields: Object.keys(parsed.value), mode: next.mode ?? null } });
      return answerFor(tenant, caller, next);
    });
  }

  return { read, write };
}
