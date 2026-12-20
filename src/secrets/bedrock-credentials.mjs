// What the head is given to call Bedrock when the tenant's `bedrock` provider names a credential (`models.providers[].credential`, an `aws` secret: `aws-secret.mjs`).
//
// The head reads `BEDROCK_AWS_ACCESS_KEY_ID` and `BEDROCK_AWS_SECRET_ACCESS_KEY` from its environment, once and for ever, which would put the long IAM key in a
// process that runs third-party MCP servers. It also reads `BEDROCK_AWS_PROFILE`, and the AWS SDK it calls Bedrock with resolves a profile's `credential_process` again
// each time the credentials near their end. So the head is given a profile whose `credential_process` only prints a file, and the secrets broker keeps that file filled with
// short-lived STS credentials it mints from the long key (`src/services/secrets-broker/bedrock-credentials.mjs`). The long key stays in the broker, and what the head holds ends
// within `durationSeconds` of the key (at most an hour). Pure: no I/O but the two small writers below, which the broker calls.
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The profile the head's `BEDROCK_AWS_PROFILE` names; the only one in the config file it is given. */
export const BEDROCK_PROFILE = "vera-bedrock";
/** Where the head sees the directory the broker writes (read-only). */
export const BEDROCK_MOUNT = "/run/vera/bedrock";
export const BEDROCK_CONFIG_FILE = "config";
export const BEDROCK_CREDENTIALS_FILE = "credentials.json";
/** The head's `AWS_CONFIG_FILE`: the profile above and nothing else, so the SDK's default profile (the instance role) is untouched. */
export const BEDROCK_CONFIG_PATH = `${BEDROCK_MOUNT}/${BEDROCK_CONFIG_FILE}`;

/** The variables an installation must never put in the head's environment for Bedrock: the long key's own names, and the ones a stray profile would redirect the S3 and other clients with. */
export const FORBIDDEN_HEAD_AWS = Object.freeze(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE", "BEDROCK_AWS_ACCESS_KEY_ID", "BEDROCK_AWS_SECRET_ACCESS_KEY", "BEDROCK_AWS_SESSION_TOKEN", "BEDROCK_AWS_BEARER_TOKEN"]);

/** What a bedrock provider's credential is called: Settings' own prefix for a provider's key, or `BEDROCK_`. No name the installation or a service reads (`ANTHROPIC_API_KEY`, `DISPATCH_API_KEY`, ...) fits it. */
export const BEDROCK_CREDENTIAL_NAME = /^(?:BEDROCK|CONN)_[A-Z0-9_]+$/;

/** The credential name of the tenant's bedrock provider, or `null` when it has none (the instance role is the credential) or there is no bedrock provider. */
export function bedrockCredentialRef(tenant) {
  return tenant.models?.providers?.find((provider) => provider.kind === "bedrock")?.credential ?? null;
}

/** The directory of the broker's own state the head is given read-only: `<services' home>/.local/state/vera/<tenant>/broker/bedrock`. */
export const bedrockCredentialsDir = (svcHome, tenantId) => join(svcHome, ".local", "state", "vera", tenantId, "broker", "bedrock");

/** The AWS config file the head reads: one profile whose `credential_process` prints the broker's file. */
export const bedrockConfigText = () => `[profile ${BEDROCK_PROFILE}]\ncredential_process = cat ${BEDROCK_MOUNT}/${BEDROCK_CREDENTIALS_FILE}\n`;

/** Writes `text` to `<dir>/<name>` (0600) by a rename, so the head never reads half of it. */
function writeWhole(dir, name, text) {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, join(dir, name));
}

/** The profile file; the same text every time. */
export const writeBedrockConfig = (dir) => writeWhole(dir, BEDROCK_CONFIG_FILE, bedrockConfigText());
/** The credentials file: the JSON of a `credential_process` (`{ Version, AccessKeyId, SecretAccessKey, SessionToken, Expiration }`). */
export const writeBedrockCredentials = (dir, json) => writeWhole(dir, BEDROCK_CREDENTIALS_FILE, `${json}\n`);
/** Takes the credentials away (the tenant no longer names a credential): the head's next call fails rather than use what is left. */
export const removeBedrockCredentials = (dir) => rmSync(join(dir, BEDROCK_CREDENTIALS_FILE), { force: true });
