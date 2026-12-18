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
export function makeBroker({ owner = OWNER } = {}) {
  const t = makeTenantDir();
  const file = join(t.dir, "tenant.yaml");
  writeFileSync(file, `${readFileSync(file, "utf8").replace("owner: sam@example.com", `owner: ${owner}`)}${secretsYaml(owner)}`);
  const env = { ...process.env, VERA_CLIENTS_DIR: t.clients, VERA_VAULT_KEY_FILE: join(t.scratch, "vault.key") };
  const seal = (name, value) => writeVaultCredential(join(t.clients, "homebase", "secrets", `${name}.secret`), value, { aad: `homebase/secrets/${name}`, env });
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
  const open = () => openBroker({ tenantDir: t.dir, stateDir, env, now });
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
