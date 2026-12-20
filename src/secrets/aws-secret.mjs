// The value of a secret of type `aws`: an AWS access key that is never given out, only exchanged for short-lived STS credentials (`src/services/secrets-broker/sts.mjs`). It is sealed text, JSON or
// `name=value` lines, and holds the long key and what is not secret about how to use it:
//
//   accessKeyId, secretAccessKey   the IAM user's key (required)
//   roleArn                        with it the broker calls AssumeRole; without it GetSessionToken
//   region                         the STS endpoint's region (us-east-1 when not said)
//   durationSeconds                the longest the credentials live, 900 to 3600 (900 when not said)
//   sessionPolicy                  an inline session policy (JSON) that narrows what AssumeRole gives; it needs a role, since GetSessionToken takes none
//
// Pure: no I/O. A problem is a sentence about the field, never the value.
export const STS_MIN_SECONDS = 900;
export const STS_MAX_SECONDS = 3600;
export const DEFAULT_REGION = "us-east-1";
/** The longest inline session policy STS accepts, in characters. */
export const MAX_SESSION_POLICY = 2048;

const ACCESS_KEY_ID = /^[A-Za-z0-9]{16,128}$/;
const SECRET_ACCESS_KEY = /^[A-Za-z0-9/+=]{16,128}$/;
const ROLE_ARN = /^arn:aws[a-z-]*:iam::[0-9]{12}:role\/[A-Za-z0-9+=,.@_/-]{1,512}$/;
/** An AWS region such as `eu-west-1` (not `eu`, which is Vertex's multi-region). */
export const AWS_REGION = /^[a-z]{2}(?:-[a-z0-9]+){1,3}-[0-9]$/;
/** The names a field goes by, compared in lower case with everything but letters removed: `aws_access_key_id`, `AccessKeyId` and `accessKeyId` are one. */
const FIELDS = {
  accessKeyId: ["accesskeyid", "awsaccesskeyid"],
  secretAccessKey: ["secretaccesskey", "awssecretaccesskey"],
  roleArn: ["rolearn", "awsrolearn"],
  region: ["region", "awsregion", "awsdefaultregion"],
  durationSeconds: ["durationseconds", "duration", "awsdurationseconds"],
  sessionPolicy: ["sessionpolicy", "policy"],
};

const normal = (name) => String(name).toLowerCase().replace(/[^a-z]/g, "");

/** The fields of a value as `{ name: text }`, from a JSON object or `name=value` lines (`#` comments, blank lines, `[section]` headers and one pair of quotes skipped). */
function fieldsOf(text) {
  const source = String(text).trim();
  if (source.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(source);
    } catch {
      throw new Error("the value looks like JSON but does not parse");
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the value is a JSON object");
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key, value !== null && typeof value === "object" ? JSON.stringify(value) : String(value)]));
  }
  const fields = {};
  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";") || /^\[[^\]]*\]$/.test(line)) continue;
    const at = line.indexOf("=");
    if (at <= 0) throw new Error("each line of the value is name=value");
    let value = line.slice(at + 1).trim();
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) value = value.slice(1, -1);
    fields[line.slice(0, at).trim()] = value;
  }
  return fields;
}

/**
 * The value of an `aws` secret as `{ accessKeyId, secretAccessKey, roleArn|null, region, durationSeconds, sessionPolicy|null }`. Throws an Error whose message names the field that is wrong and never holds the value.
 * @param {string} text
 */
export function parseAwsSecret(text) {
  const raw = fieldsOf(text);
  const known = new Set(Object.values(FIELDS).flat());
  for (const name of Object.keys(raw)) if (!known.has(normal(name))) throw new Error(`the field "${String(name).slice(0, 40)}" is not one of an aws value: ${Object.keys(FIELDS).join(", ")}`);
  const pick = (field) => {
    const found = Object.entries(raw).filter(([name]) => FIELDS[field].includes(normal(name))).map(([, value]) => value.trim());
    if (found.length > 1) throw new Error(`${field} is given twice`);
    return found[0] === undefined || found[0] === "" ? null : found[0];
  };
  const accessKeyId = pick("accessKeyId");
  const secretAccessKey = pick("secretAccessKey");
  if (accessKeyId === null || !ACCESS_KEY_ID.test(accessKeyId)) throw new Error("accessKeyId is the IAM access key id (letters and digits)");
  if (secretAccessKey === null || !SECRET_ACCESS_KEY.test(secretAccessKey)) throw new Error("secretAccessKey is the IAM secret access key");
  const roleArn = pick("roleArn");
  if (roleArn !== null && !ROLE_ARN.test(roleArn)) throw new Error("roleArn is the ARN of an IAM role: arn:aws:iam::<12 digits>:role/<name>");
  const region = pick("region") ?? DEFAULT_REGION;
  if (!AWS_REGION.test(region)) throw new Error("region is an AWS region such as eu-west-1");
  const duration = pick("durationSeconds");
  const durationSeconds = duration === null ? STS_MIN_SECONDS : Number(duration);
  if (!Number.isInteger(durationSeconds) || durationSeconds < STS_MIN_SECONDS || durationSeconds > STS_MAX_SECONDS) throw new Error(`durationSeconds is a whole number of seconds from ${STS_MIN_SECONDS} to ${STS_MAX_SECONDS}`);
  let sessionPolicy = pick("sessionPolicy");
  if (sessionPolicy !== null) {
    if (roleArn === null) throw new Error("a session policy needs a roleArn: GetSessionToken takes none");
    try {
      sessionPolicy = JSON.stringify(JSON.parse(sessionPolicy));
    } catch {
      throw new Error("sessionPolicy is a JSON policy document");
    }
    if (sessionPolicy.length > MAX_SESSION_POLICY) throw new Error(`sessionPolicy is at most ${MAX_SESSION_POLICY} characters`);
  }
  return { accessKeyId, secretAccessKey, roleArn, region, durationSeconds, sessionPolicy };
}

/** The sentence about what is wrong with `text` as an aws value, or null when it is one. */
export function awsSecretProblem(text) {
  try {
    parseAwsSecret(text);
    return null;
  } catch (err) {
    return err.message;
  }
}
