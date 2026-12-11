// LOR-641: the credential files of a fresh install. A credential is a file under the tenant's
// credential directory (`docs/tenants.md`); the tenant names it, this makes it. Every value is
// generated here from `node:crypto` or is one the person typed, is written 0600 inside a 0700
// directory, is never overwritten (a second run of the installer keeps the first run's secrets:
// rotating one is a deliberate act), and is never returned, logged or printed.
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { deriveToken } from "@assistant/harness-container/token.mjs";

/** The text of a credential file for a recipe that makes its own value. `rng(n)` returns `n` random bytes. */
export function generate(recipe, rng = randomBytes) {
  switch (recipe) {
    case "hex32": return rng(32).toString("hex");
    case "hex16": return rng(16).toString("hex");
    default: throw new Error(`install: "${recipe}" is not a recipe that makes its own value`);
  }
}

/**
 * A P-256 pair for Web Push (RFC 8292): the public half as the base64url of the uncompressed point (what a
 * browser subscribes with), the private half as the JWK `web-push.mjs` reads from `librechat-vapid.json`.
 *
 * @param {string} subject - `mailto:` the push service may contact.
 */
export function vapidKeyPair(subject) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
  return { publicKey: point.toString("base64url"), subject, privateKeyJwk: privateKey.export({ format: "jwk" }) };
}

/** Writes `text` to `path` mode 0600 through a temporary file renamed over it, so a reader never sees half a secret. */
export function writeSecretFile(path, text) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${path.split("/").pop()}.tmp`);
  writeFileSync(tmp, `${text}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

/** What stands in for a credential the person chose to provide later. A value, not an absence, so the head renders. */
export const UNSET_VALUE = "unset-add-it-in-settings";

/**
 * Creates every credential file of `plan` that does not exist yet.
 *
 * @param {object} args
 * @param {string} args.dir - the credential directory of the tenant (created 0700).
 * @param {{ ref: string, file: string, recipe: string, profile?: string }[]} args.plan - `credentialPlan(tenant)`.
 * @param {Record<string, string>} [args.given] - values the person provided, by credential ref (`recipe: given`).
 * @param {{ id: string, masterFile: string }} [args.browser] - the tenant id and master file, for `derived-browser-token`.
 * @param {string} [args.vapid] - the public key `vapid-public` writes (the pair itself goes to `librechat-vapid.json`).
 * @param {(n: number) => Buffer} [args.rng]
 * @returns {{ created: string[], kept: string[], unset: string[] }} credential refs, never values.
 */
export function ensureCredentials({ dir, plan, given = {}, browser, vapid, rng = randomBytes }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const created = [];
  const kept = [];
  const unset = [];
  for (const { ref, file, recipe, profile } of plan) {
    const path = join(dir, file);
    // A credential the person left for later is a marker, not a value: it is replaced when a later run is given one, and still reported while it is not.
    // A browser bearer is a function of the master and the voice, so a file that is not that function (the master was replaced by a restored one, or the bearer was made from the master
    // of an earlier run) is the one thing here that is made again: the browser container derives its own from the master, and a bearer that differs is a browser that refuses the head.
    if (recipe === "derived-browser-token" && existsSync(path)) {
      if (!browser) throw new Error("install: a browser token needs the tenant id and the master file");
      const derived = deriveToken(readMaster(dir, browser.masterFile), { tenantId: browser.id, profile: profile ?? "chat" });
      if (readFileSync(path, "utf8").trim() === derived) kept.push(ref);
      else {
        writeSecretFile(path, derived);
        created.push(ref);
      }
      continue;
    }
    const placeholder = recipe === "given" && existsSync(path) && readFileSync(path, "utf8").trim() === UNSET_VALUE;
    if (existsSync(path) && !(placeholder && given[ref])) {
      kept.push(ref);
      if (placeholder) unset.push(ref);
      continue;
    }
    let value;
    if (recipe === "given") {
      value = given[ref];
      if (!value) { value = UNSET_VALUE; unset.push(ref); }
    } else if (recipe === "vapid-public") {
      if (!vapid) throw new Error("install: the push public key needs the generated pair");
      value = vapid;
    } else if (recipe === "derived-browser-token") {
      if (!browser) throw new Error("install: a browser token needs the tenant id and the master file");
      value = deriveToken(readMaster(dir, browser.masterFile), { tenantId: browser.id, profile: profile ?? "chat" });
    } else {
      value = generate(recipe, rng);
    }
    writeSecretFile(path, value);
    created.push(ref);
  }
  return { created, kept, unset };
}

function readMaster(dir, masterFile) {
  const path = join(dir, masterFile);
  if (!existsSync(path)) writeSecretFile(path, randomBytes(32).toString("hex"));
  return readFileSync(path, "utf8").trim();
}
