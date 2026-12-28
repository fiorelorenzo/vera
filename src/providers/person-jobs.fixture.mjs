// Test helper: the Settings service's two job routes as a double, and the person jobs of one service over it, so a test of the learner's,
// the notes' or web search's caller drives the real session (`person-jobs.mjs`) and asserts whose account a model call named.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SIGNERS, signIdentity, verifyIdentity } from "../secrets/identity.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";
import { readServiceIdentityKey, readServiceSigner } from "../secrets/identity-service.mjs";
import { credentialRootFor } from "../render/render-env.mjs";
import { ensureProxyKeys } from "./subscription-proxy.mjs";
import { createPersonJobs } from "./person-jobs.mjs";

/** The keys of the tenant every `serviceTenant` is. */
export const KEYS = testIdentity("homebase");
export const verifier = () => readServiceIdentityKey("homebase");
export const SERVICE_KEY = "s".repeat(40);
export const ADA = { userId: "a".repeat(24), email: "ada@example.com" };
export const GRACE = { userId: "b".repeat(24), email: "grace@example.com" };

/** The identity header the head signs for `person`'s call to the service `aud`. */
export const identityHeaders = (person, aud, extra = {}, options = {}) => ({ "x-vera-identity": signIdentity({ uid: person.userId, email: person.email, aud, ...extra }, KEYS.head, options) });

const json = (status, body) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) });

/**
 * @param {object} options
 * @param {object} options.tenant - a loaded tenant; `features.settings` is turned on.
 * @param {string} options.aud
 * @param {Record<string, object>} options.people - by email, what Settings answers for them: `{ ref, accounts?: [{ id, prefix }], reason?, resetsAt?, waiting?, unavailable?, ownKey? }` (`ownKey` is the answer about their own key; none without it).
 * @param {typeof fetch} options.model - what answers every other request (the providers and the proxy).
 * @param {(name: string) => string} [options.readCredential]
 * @param {readonly object[]} [options.vendors] - the vendors a person account may keep a key of, in place of the product's.
 * @returns {{ jobs: object, asked: Array<{ path: string, email: string, query: object }>, rows: object[], done: () => void }}
 *   `rows` are what the ledger was given.
 */
export function personJobsDouble({ tenant, aud, people, model, readCredential = (name) => `key-of-${name}`, vendors }) {
  tenant.features.settings = true;
  const clients = mkdtempSync(join(tmpdir(), "person-jobs-"));
  const env = { HOME: clients, VERA_CLIENTS_DIR: clients };
  mkdirSync(credentialRootFor(tenant, clients), { recursive: true });
  const { apiKey } = ensureProxyKeys(credentialRootFor(tenant, clients));
  const asked = [];
  const rows = [];
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (!pathname.startsWith("/v1/accounts/")) return model(url, init);
    if (init.headers.authorization !== `Bearer ${SERVICE_KEY}`) return json(401, {});
    const checked = verifyIdentity(init.headers["x-vera-identity"], verifier(), { aud: aud === "websearch" ? ["websearch", "code-read", "planning"] : aud, signers: aud in SIGNERS ? ["head", aud] : ["head"], outsiders: true });
    if (!checked.ok) return json(401, {});
    const { email = checked.identity.address } = checked.identity;
    asked.push({ path: pathname, email, version: init.headers["x-vera-identity"].split(".")[0], query: Object.fromEntries(searchParams) });
    const person = people[email] ?? { reason: "no_model" };
    if (pathname === "/v1/accounts/own-key") return json(200, person.ownKey ?? { provider: searchParams.get("provider"), own: false });
    if (pathname === "/v1/accounts/model") return json(200, person.ref ? { job: searchParams.get("job"), ref: person.ref, source: "automatic" } : { job: searchParams.get("job"), ref: null, reason: person.reason, resetsAt: person.resetsAt });
    return json(200, { accounts: person.accounts ?? [], waiting: person.waiting, unavailable: person.unavailable });
  };
  const ledger = { record: async (row) => void rows.push(row) };
  const jobs = createPersonJobs({ tenant: () => tenant, aud, ledger, bearer: () => SERVICE_KEY, verifier, signer: () => (aud in SIGNERS ? readServiceSigner("homebase", aud) : null), readCredentialFor: () => readCredential, fetch, env, ...(vendors && { vendors }) });
  return { jobs, asked, rows, apiKey, fetch, env, done: () => rmSync(clients, { recursive: true, force: true }) };
}
