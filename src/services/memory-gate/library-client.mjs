// The memory gate's client of the skills service's maintenance API (`../skills/maintenance-http.mjs`): what the cleanup reads of a person's always-on text and skills, the proposal it opens
// to change a rule, and the edits a person's answer makes. It holds the skills service's bearer and nobody's identity: the person is the one of the bank (`personKeyOf(bank)`), which
// the head named, never a value of a request.
//
// Every method takes the archive's bank. A bank that is not a person's (the group archive's) has no library: `texts` answers nothing for it and the team's skills are read by `teamSkills`.
// An answer that is not 2xx is an error with the skills service's `status`, `code` and `message`, so a caller tells a refusal (400, the lint) from a vanished skill (404).

const TIMEOUT_MS = 20_000;
// The reads carry a whole library (about 3,500 passages on a large one), so they get longer than a write does.
const READ_TIMEOUT_MS = 60_000;

/**
 * @param {object} options
 * @param {string} options.url - the skills service's origin, e.g. `http://127.0.0.1:8330`.
 * @param {() => string} options.token - the service's bearer (`SKILLS_API_KEY`).
 * @param {(bank: string) => string|null} options.personKeyOf - the library key of a person's bank, null for the group's (or any bank that is no person's).
 * @param {typeof fetch} [options.fetch]
 */
export function createLibraryClient({ url, token, personKeyOf, fetch: fetcher = fetch }) {
  const origin = String(url).replace(/\/+$/, "");
  async function request(method, path, body, timeoutMs = TIMEOUT_MS) {
    let res;
    try {
      res = await fetcher(`${origin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token()}`, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw Object.assign(new Error(`the skills service did not answer: ${err.name}: ${err.message}`), { status: 503 });
    }
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* no body */
    }
    if (!res.ok) {
      const problems = Array.isArray(json?.problems) ? json.problems.map((p) => p.message).filter(Boolean) : [];
      throw Object.assign(new Error([json?.message ?? `the skills service answered ${res.status}`, ...problems].join(": ")), { status: res.status, code: json?.code ?? null });
    }
    return json;
  }
  const keyOf = (bank) => {
    const key = personKeyOf(bank);
    if (!key) throw Object.assign(new Error("this archive has no library"), { status: 404 });
    return encodeURIComponent(key);
  };
  return {
    /** Whether `bank` is a person's, so has a library of its own. */
    hasLibrary: (bank) => personKeyOf(bank) !== null,
    /** The person's always-on text and library skills (`{ rules: [{ target, text, updatedAt }], skills: [{ scope, name, description, body, updatedAt }] }`). */
    texts: (bank) => request("GET", `/v1/maintenance/people/${keyOf(bank)}/texts`, undefined, READ_TIMEOUT_MS),
    /** The team's skills, in full. */
    teamSkills: async () => (await request("GET", "/v1/maintenance/team/skills", undefined, READ_TIMEOUT_MS)).skills,
    /** Opens a proposal to change the person's always-on text, as the cleanup; `{ id, state }`. `ref` makes the call idempotent. */
    propose: (bank, { target, before, after, why, evidence, ref }) => request("POST", `/v1/maintenance/people/${keyOf(bank)}/proposals`, { target, before, after, why, evidence, ref }),
    /** One proposal, with its state (`open`, `approved`, `refused`). */
    proposal: async (bank, id) => (await request("GET", `/v1/maintenance/people/${keyOf(bank)}/proposals/${encodeURIComponent(id)}`)).proposal,
    /** The person's answer to a proposal: `approve` (the rule changes) or `refuse`. */
    decide: (bank, id, decision, why) => request("POST", `/v1/maintenance/people/${keyOf(bank)}/proposals/${encodeURIComponent(id)}`, { decision, why }),
    /** One exact replacement in one of the person's library skills; `{ commit }`. With `dryRun` the skills service checks it (its lint) and writes nothing. */
    editSkill: (bank, name, { oldText, newText, why, dryRun }) => request("POST", `/v1/maintenance/people/${keyOf(bank)}/skills/${encodeURIComponent(name)}/edit`, { oldText, newText, why, dryRun }),
    /** One exact replacement in a team skill's body, as the administrator `by`; `{ commit }`. */
    editTeamSkill: (name, { oldText, newText, why, by, dryRun }) => request("POST", `/v1/maintenance/team/skills/${encodeURIComponent(name)}/edit`, { oldText, newText, why, by, dryRun }),
  };
}
