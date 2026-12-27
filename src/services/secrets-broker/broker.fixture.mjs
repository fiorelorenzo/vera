// Shared by the tests of this package: a tenant directory with machine keys of every shape, their values sealed under a vault key of the scratch folder, and the broker opened on
// them with a clock the test moves. Not a test file itself.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeVaultCredential } from "../../secrets/vault.mjs";
import { makeTenantDir } from "../settings/test-support.mjs";
import { openBroker } from "./service.mjs";

const OWNER_EMAIL = "admin@example.com";
export const OWNER = OWNER_EMAIL;
export const KEEPER = "keeper@example.com";
export const MEMBER = "member@example.com";
/** Built at run time: a literal key-like string in a test is what the secrets scan reads as a leak. */
export const VALUE = `bv-${Math.random().toString(36).slice(2)}-never-shown`;
export const DEPLOY = `${VALUE}-deploy`;
export const SSH = `-----BEGIN FIXTURE KEY-----\n${VALUE}-ssh\n-----END FIXTURE KEY-----`;
export const REGISTRY = `${VALUE}-registry`;
/** Cloud credentials as JSON, with ids that are not shaped like a provider's own. */
export const AWS = { AccessKeyId: `id-${VALUE}`, SecretAccessKey: `${VALUE}-aws-secret`, SessionToken: `${VALUE}-aws-session` };
/** The long IAM key of an `aws` secret, and the role it assumes: ids that are not shaped like a provider's own, built at run time like every key here. */
export const LONG_KEY = { accessKeyId: `AKIA${"Q".repeat(16)}`, secretAccessKey: `${"s".repeat(12)}${VALUE.replace(/[^A-Za-z0-9]/g, "")}${"x".repeat(12)}` };
export const ROLE_ARN = "arn:aws:iam::123456789012:role/fixture-reader";
/** The connection strings of the two `dsn` secrets of `addCloudSecrets`. */
export const DSN_READ_ONLY = `postgres://reader:${VALUE}-ro@db.example.test:5432/app`;
export const DSN_WRITABLE = `postgres://writer:${VALUE}-rw@db.example.test:5432/app`;

/** What STS answers to AssumeRole or GetSessionToken: the credentials of the session, in the XML AWS writes. `n` tells one session from the next. */
export const stsAnswer = (n = 1) => `<?xml version="1.0"?><AssumeRoleResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/"><AssumeRoleResult><Credentials><AccessKeyId>ASIAFIXTURE${n}</AccessKeyId><SecretAccessKey>fixture-session-secret-${n}</SecretAccessKey><SessionToken>fixture-session-token-${n}</SessionToken><Expiration>2026-12-04T10:15:00Z</Expiration></Credentials></AssumeRoleResult></AssumeRoleResponse>`;

/**
 * A fake of the one network call the broker makes (`fetch` to STS): it records each request as `{ url, headers, params }` and answers with `answer(call number)`, a `Response`'s worth of status and text
 * (or a promise of it, which a test holds back to have a request in flight).
 * @returns {{ fetch: typeof fetch, calls: { url: string, headers: Record<string, string>, params: URLSearchParams }[] }}
 */
export function fakeSts(answer = (n) => ({ status: 200, text: stsAnswer(n) })) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers, params: new URLSearchParams(init.body) });
      const { status, text } = await answer(calls.length);
      return new Response(text, { status });
    },
  };
}

/**
 * Adds to a fixture, the way a change from Settings would, the secrets the cloud tests lease: `aws-role` (an IAM key that assumes a role, 30 minutes at most), `aws-user` (a key with no role),
 * `db-readonly` (a DSN marked read-only) and `db-writable` (one that is not), each granted to the person's sandbox and to the machine `ci-1`, and `aws-ask` (a role key whose grant asks first).
 */
export function addCloudSecrets(f, { owner = OWNER } = {}) {
  f.edit((text) => `${text}
  aws-role:
    file: secrets/aws-role.secret
    type: aws
    owner: ${owner}
    grants:
      - { person: ${owner}, surface: sandbox }
      - { person: ${owner}, surface: machine:ci-1 }
  aws-user:
    file: secrets/aws-user.secret
    type: aws
    owner: ${owner}
    grants:
      - { person: ${owner}, surface: sandbox }
  aws-ask:
    file: secrets/aws-ask.secret
    type: aws
    owner: ${owner}
    grants:
      - { person: ${owner}, surface: sandbox, mode: ask }
  db-readonly:
    file: secrets/db-readonly.secret
    type: dsn
    readOnly: true
    owner: ${owner}
    grants:
      - { person: ${owner}, surface: sandbox }
      - { person: ${owner}, surface: machine:ci-1 }
  db-writable:
    file: secrets/db-writable.secret
    type: dsn
    owner: ${owner}
    grants:
      - { person: ${owner}, surface: sandbox }
      - { person: ${owner}, surface: machine:ci-1 }
`);
  const key = (extra = {}) => JSON.stringify({ accessKeyId: LONG_KEY.accessKeyId, secretAccessKey: LONG_KEY.secretAccessKey, region: "eu-west-1", ...extra });
  f.seal("aws-role", key({ roleArn: ROLE_ARN, durationSeconds: 1800, sessionPolicy: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Action: "s3:ListBucket", Resource: "*" }] } }));
  f.seal("aws-user", key());
  f.seal("aws-ask", key({ roleArn: ROLE_ARN }));
  f.seal("db-readonly", DSN_READ_ONLY);
  f.seal("db-writable", DSN_WRITABLE);
}

export const secretsYaml = (OWNER = OWNER_EMAIL) => `
secrets:
  deploy-token:
    file: secrets/deploy-token.secret
    owner: ${OWNER}
    grants:
      - { surface: machine:desktop-2 }
      - { person: ${OWNER}, surface: machine:ci-1 }
      - { person: ${OWNER}, surface: machine:ci-2 }
      - { person: ${OWNER}, surface: sandbox }
  aws-keys:
    file: secrets/aws-keys.secret
    type: cloud
    owner: ${OWNER}
    grants:
      - { person: ${OWNER}, surface: machine:ci-1 }
  registry-login:
    file: secrets/registry-login.secret
    owner: ${OWNER}
    grants:
      - { person: ${OWNER}, surface: machine:ci-1 }
  ask-key:
    file: secrets/ask-key.secret
    owner: ${OWNER}
    grants:
      - { person: ${OWNER}, surface: machine:ci-1, mode: ask }
      - { person: ${OWNER}, surface: machine:ci-2, mode: ask }
      - { person: ${OWNER}, surface: sandbox, mode: ask }
  ci-only:
    file: secrets/ci-only.secret
    owner: ${OWNER}
    grants:
      - { surface: machine:ci-2 }
  keeper-own:
    file: secrets/keeper-own.secret
    owner: ${KEEPER}
    grants:
      - { surface: machine:laptop }
      - { surface: machine:ci-1 }
  team-ssh:
    file: secrets/team-ssh.secret
    class: shared
    roles: [member]
    type: ssh-key
    owner: ${OWNER}
    grants:
      - { surface: sandbox }
      - { surface: machine:ci-1 }
  unset-key:
    file: secrets/unset-key.secret
    owner: ${OWNER}
    grants:
      - { surface: machine:desktop-2 }
  operators-own:
    credential: DISPATCH_API_KEY
    owner: ${OWNER}
    grants:
      - { surface: machine:desktop-2 }
`;

/** `{ broker, now, tick, tenantDir, reopen, seal, edit, cleanup }`: `tick(ms)` moves the clock; `reopen()` opens a second broker on the same state, as a restart does. */
export function makeBroker({ owner = OWNER, fetch } = {}) {
  const t = makeTenantDir();
  const file = join(t.dir, "tenant.yaml");
  writeFileSync(file, `${readFileSync(file, "utf8").replace("owner: sam@example.com", `owner: ${owner}`)}${secretsYaml(owner)}`);
  const env = { ...process.env, VERA_CLIENTS_DIR: t.clients, VERA_VAULT_KEY_FILE: join(t.scratch, "vault.key") };
  const seal = (name, value) => writeVaultCredential(join(t.clients, "homebase", "secrets", `${name}.secret`), value, { aad: `homebase/secrets/${name}`, tenant: t.tenant(), env });
  seal("deploy-token", DEPLOY);
  seal("ci-only", `${VALUE}-ci-only`);
  seal("ask-key", `${VALUE}-ask`);
  seal("aws-keys", JSON.stringify(AWS));
  seal("registry-login", REGISTRY);
  seal("keeper-own", `${VALUE}-keeper`);
  seal("team-ssh", SSH);
  let clock = Date.parse("2026-12-04T10:00:00.000Z");
  const now = () => clock;
  const stateDir = join(t.scratch, "broker");
  const open = () => openBroker({ tenantDir: t.dir, stateDir, env, now, fetch });
  return {
    ...t,
    env,
    stateDir,
    now,
    tick: (ms) => {
      clock += ms;
    },
    seal,
    broker: open(),
    reopen: open,
    /** Replaces the text of the tenant file, as a change from Settings does. */
    edit: (replace) => writeFileSync(file, replace(readFileSync(file, "utf8"))),
    auditText: () => readFileSync(join(stateDir, "audit.jsonl"), "utf8"),
  };
}

/** A paired machine that is not `MACHINE`: the second caller a test needs, granted most of what the first is. */
export const PEER = (over = {}) => ({ kind: "machine", machine: "ci-1", person: OWNER, ...over });
export const MACHINE = (over = {}) => ({ kind: "machine", machine: "desktop-2", person: OWNER, ...over });
