// Who pays for a model call made on one memory archive (docs/develop/servers/hindsight.md, "Who pays for memory work"). A person's own archive runs on the model the
// resolver gives THAT person for the `memory` job, on their own account or key (`person-jobs.mjs`); every other archive (the group's, a bank of another shape)
// is the installation's and runs as before. Which bank is whose comes from the bank's name and the head's users, never from the text of a memory.
//
// Two callers: the relay, for Hindsight's own calls (`model-relay.mjs`), and the gate's cleanup (`cleanup-runner.mjs`), for the merge, conflict and theme steps.
// Nothing here ever falls back on another account: a person with nothing usable, and a head or Settings that cannot be asked, are a `JobWaitingError`. A person's own
// key that the provider refused is one too: the work is kept until the key is replaced or answers again, since Hindsight drops for good what a refusal reaches it.
import { createHash } from "node:crypto";
import { JobWaitingError } from "../../providers/person-jobs.mjs";
import { ownerEmail } from "../../tenant/capabilities.mjs";
import { personalServer, personKeyOfBank } from "../../tenant/memory-bank.mjs";

const HEAD_URL = "http://127.0.0.1:3080";
const TIMEOUT_MS = 10_000;
/** How long a person's address is remembered, and a settled answer: long enough for one operation's calls, short enough that a plan given or a window filled is seen. */
const PERSON_TTL_MS = 5 * 60_000;
const ANSWER_TTL_MS = 30_000;
/** How long a refused key is left alone before one small call asks the provider about it again: credit may have been added to the same key. */
const REFUSED_TTL_MS = 10 * 60_000;
const digestOf = (key) => createHash("sha256").update(key).digest("base64");
const HEAD_ID = /^[0-9a-f]{24}$/;

const WAITS = /vera-memory-waits\{([^}]*)\}/;

/**
 * What to tell whoever waits on an answer that Hindsight failed because the archive's work is waiting (`vera_memory_payer.py`, `WAITS`): a sentence with the
 * reason, or null for any other text. A request someone waits on is refused, not queued, so it says that nothing was done.
 *
 * @param {unknown} text
 * @returns {string | null}
 */
export function waitingWords(text) {
  const reason = WAITS.exec(String(text ?? ""))?.[1];
  return reason === undefined ? null : `Nothing was done, because ${reason}. Ask again once that changes.`;
}

/** The dialect a provider speaks, which Hindsight is told to speak for that call: Anthropic Messages, or OpenAI Chat Completions. */
export const formatOf = (provider) => (provider.kind === "subscription" ? (provider.service === "claude" ? "anthropic" : "openai") : provider.kind === "anthropic" || provider.kind === "bedrock" ? "anthropic" : "openai");

/**
 * The head's answer to "who is this person": `{ userId, email }`, `{ userId, address, outside: true }` for a person account (paid by a key of their own),
 * or null for an account that is gone or a guest's. Asked with the gate's own key, the one the head already holds (`MEMORY_GATE_KEY`). Anything but
 * that answer (a head restarting, one of the release before this route) waits, and so does a person account a head of before names no further.
 *
 * @param {{ token: () => string, url?: string, fetch?: typeof fetch }} deps
 * @returns {(who: { id: string } | { email: string }) => Promise<{ userId: string, email: string } | null>}
 */
export function createHeadPeople({ token, url = HEAD_URL, fetch: fetchImpl = globalThis.fetch }) {
  return async (who) => {
    let outside = false;
    try {
      const response = await fetchImpl(`${url}/api/tenant/memory-payer/person?${new URLSearchParams(who)}`, { headers: { authorization: `Bearer ${token()}` }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
      const answer = response.ok ? await response.json() : undefined;
      if (answer?.person !== undefined && answer.outside !== true) return answer.person;
      if (answer?.outside === true) {
        if (answer.account) return { ...answer.account, outside: true };
        outside = true;
      }
    } catch {
      // A head that does not answer and one that answers an error are the same: whose archive this is cannot be told.
    }
    throw new JobWaitingError(outside ? "own_key_needed" : "head_unavailable");
  };
}

/**
 * @param {object} deps
 * @param {() => import("../../tenant/tenant.mjs").Tenant} deps.tenant - the tenant file as it is now.
 * @param {ReturnType<typeof import("../../providers/person-jobs.mjs").createPersonJobs>} deps.jobs - the person jobs of the `memory` audience.
 * @param {ReturnType<typeof createHeadPeople>} deps.people
 * @param {(call: { provider: object, model: string, key: string }) => Promise<string | null>} [deps.tryKey] - one small call with a key (`createKeyTry`): the code of its refusal, or null.
 * @param {ReturnType<typeof import("./key-notice.mjs").createKeyNotice>} [deps.notice] - tells a person their key was refused.
 * @param {() => number} [deps.now]
 */
export function createMemoryPayer({ tenant: tenantNow, jobs, people, tryKey = async () => null, notice = { refused: async () => {}, works: () => {} }, now = Date.now }) {
  const known = new Map();
  const answers = new Map();
  /** `<user id>|<provider id>` to the key refused: `{ digest, reason, until }`. */
  const refusals = new Map();
  const slot = ({ userId, provider }) => `${userId}|${provider.id}`;

  /** `value` remembered under `key` for `ttl`; a failure is not remembered. */
  async function remember(cache, key, ttl, make) {
    const hit = cache.get(key);
    if (hit && hit.until > now()) return hit.value;
    const value = await make();
    cache.set(key, { value, until: now() + ttl });
    return value;
  }

  /** Whose archive `bank` is: how to ask the head for them, or null for the installation's. */
  function ownerOf(bank) {
    const tenant = tenantNow();
    if (bank === personalServer(tenant)?.identity) {
      const email = ownerEmail(tenant);
      // The owner's bank is one person's even where the file does not name their head id.
      return email ? { email } : null;
    }
    const key = personKeyOfBank(tenant, bank);
    return key !== null && HEAD_ID.test(key) ? { id: key } : null;
  }

  /** The person of `bank`, or null for an archive that is not one person's. Throws `JobWaitingError` where it is one's and they cannot be named. */
  async function personOfBank(bank) {
    const owner = ownerOf(bank);
    if (owner === null) return null;
    const person = await remember(known, bank, PERSON_TTL_MS, () => people(owner));
    // The owner is found by address: an account in a team only that holds it is somebody else's, and their key does not process the owner's memories.
    if (person === null || (person.outside === true && owner.email !== undefined)) throw new JobWaitingError("no_person");
    return person;
  }

  /** `settled` as it is, or the wait for a key of theirs that was refused and still is. */
  async function unlessRefused(settled) {
    const entry = settled.ownKey ? refusals.get(slot(settled)) : undefined;
    if (!entry) return settled;
    const key = await settled.ownKey();
    if (entry.digest === digestOf(key)) {
      if (now() < entry.until) throw new JobWaitingError(`own_key_${entry.reason}`);
      // Held again before asking, so calls arriving together ask the provider once.
      entry.until = now() + REFUSED_TTL_MS;
      const code = await tryKey({ provider: settled.provider, model: settled.modelId, key });
      if (code === "auth" || code === "no_credit") {
        entry.reason = code;
        throw new JobWaitingError(`own_key_${code}`);
      }
    }
    refusals.delete(slot(settled));
    notice.works(settled);
    return settled;
  }

  /** The provider refused `key`, this person's own (`reason`: `auth` or `no_credit`): their work waits from now on, and they are told. */
  async function refused(settled, key, reason) {
    refusals.set(slot(settled), { digest: digestOf(key), reason, until: now() + REFUSED_TTL_MS });
    await notice.refused({ userId: settled.userId, provider: settled.provider, reason });
  }

  /**
   * What a model call on `bank` runs on: `{ installation: true }`, or the person's `settle` answer (`person-jobs.mjs`). `background` is work nobody waits for,
   * held while the plan is nearly used up.
   */
  async function settle(bank, { background }) {
    const settled = await remember(answers, `${background ? "b" : "f"}:${bank}`, ANSWER_TTL_MS, async () => {
      const person = await personOfBank(bank);
      if (person === null) return { installation: true };
      return jobs.settle({ job: "memory", person, background });
    });
    return unlessRefused(settled);
  }

  /** The cleanup's session on a person's archive (`jobs.open`, each call written in their ledger), or null where the archive is the installation's. */
  async function session(bank) {
    const person = await personOfBank(bank);
    return person === null ? null : jobs.open({ job: "memory", person, background: true });
  }

  return { settle, session, refused };
}
