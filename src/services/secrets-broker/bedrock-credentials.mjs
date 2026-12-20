// Keeps the head's Bedrock credentials fresh. When the tenant's `bedrock` provider names a credential (an `aws` secret), this exchanges its long key with STS (`sts.mjs`, the same minter a lease uses)
// and writes the short-lived result where the head's AWS profile reads it (`src/secrets/bedrock-credentials.mjs`), again before the head's SDK would need it. The long key is in this process only for the
// time of a call; the head sees credentials that end by their own clock. Without a credential on the provider it does nothing (the instance role is the credential), and a credential that was taken away
// takes the file away too.
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { parseAwsSecret } from "../../secrets/aws-secret.mjs";
import { bedrockCredentialRef, removeBedrockCredentials, writeBedrockConfig, writeBedrockCredentials } from "../../secrets/bedrock-credentials.mjs";

/** The head's SDK asks for new credentials when less than five minutes are left, so the file is made again when this much of their length is gone, which leaves it more than that for any duration STS gives. */
const RENEW_AT = 1 / 3;
export const SESSION_NAME = "vera-head-bedrock";

/**
 * @param {{ current: () => Promise<{ tenant: object | null }>, read: (tenant: object, entry: { credential: string }) => string | null, mint: ReturnType<typeof import("./sts.mjs").createStsMinter>, dir: string, now?: () => number, log?: (event: object) => void }} deps
 *   `current` is the tenant as it is now, `read` opens a credential's value (`reader.mjs`), `dir` is where the head's profile and credentials go.
 */
export function createBedrockRefresher({ current, read, mint, dir, now = Date.now, log = () => {} }) {
  // The directory is the broker's to make, whatever the render could do: the head mounts it as a bind source, and one that compose had to make would be root's and unwritable here.
  mkdirSync(dir, { recursive: true });
  // What the file in `dir` was made from and when it ends, in memory only: a restart mints once more, which also drops credentials of a key that was replaced meanwhile.
  let made = null;
  let failing = false;

  /** One pass: makes the file when there is none, when the key or its role changed, or when its time is mostly gone. Returns what it did. */
  async function tick() {
    const { tenant } = await current();
    // A tenant file that does not load says nothing about the credential: the file stays until its own clock ends it.
    if (tenant === null) return { did: "kept" };
    const ref = bedrockCredentialRef(tenant);
    if (ref === null) {
      removeBedrockCredentials(dir);
      made = null;
      return { did: "none" };
    }
    let secret;
    try {
      const value = read(tenant, { credential: ref });
      if (value === null) throw new Error("the credential has no value yet");
      secret = parseAwsSecret(value);
    } catch (error) {
      return fail("the credential cannot be used", error);
    }
    const stamp = createHash("sha256").update(`${secret.accessKeyId}\0${secret.roleArn}\0${secret.durationSeconds}\0${secret.sessionPolicy}`).digest("hex");
    if (made !== null && made.stamp === stamp && made.endsAt - now() > secret.durationSeconds * 1000 * (1 - RENEW_AT)) return { did: "kept", expiration: new Date(made.endsAt).toISOString() };
    let minted;
    try {
      minted = await mint(secret, { durationSeconds: secret.durationSeconds, sessionName: SESSION_NAME });
    } catch (error) {
      return fail("AWS did not make credentials", error);
    }
    writeBedrockConfig(dir);
    writeBedrockCredentials(dir, minted.value);
    made = { stamp, endsAt: Date.parse(minted.expiration) };
    if (failing) log({ level: "info", msg: "the head's Bedrock credentials are being made again" });
    failing = false;
    log({ level: "info", msg: "made the head's Bedrock credentials", mode: minted.mode, expiration: minted.expiration, credential: ref });
    return { did: "made", expiration: minted.expiration };
  }

  // A failure keeps what is in the file: it is still good until its own clock says so. It is said once, and again when it stops.
  function fail(what, error) {
    if (!failing) log({ level: "warn", msg: `${what}: the head keeps the credentials it has until they end`, error: String(error?.message ?? error).slice(0, 200) });
    failing = true;
    return { did: "failed" };
  }

  return { tick };
}
