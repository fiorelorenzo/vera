// A tenant with several users, for the multi-user tests: the homebase fixture with an owner,
// two people in a role that holds `settings.write` (what a run answers to, since `dispatch.use` is retired) and `browser.use` (Alice and Bob), one (Dan) in a role that holds
// `browser.use` alone, and one person (Carol) in no role, who holds what the built-in `member` role holds: nothing. The browser mounts each name an owner. Not a test: the helper the dispatch and escalation tests share.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { signIdentity, IDENTITY_HEADER } from "../secrets/identity.mjs";
import { testIdentity } from "../secrets/identity.fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const KEYS = testIdentity("homebase");
/** What the head of this tenant signs with, and what points a spawned service at its keys. */
export const KEY = KEYS.head;
export const IDENTITY_ENV = KEYS.env;
export const USERS = {
  owner: { uid: "u-owner", email: "owner@example.com" },
  alice: { uid: "u-alice", email: "alice@example.com" },
  bob: { uid: "u-bob", email: "bob@example.com" },
  carol: { uid: "u-carol", email: "carol@example.com" },
  dan: { uid: "u-dan", email: "dan@example.com" },
  erin: { uid: "u-erin", email: "erin@example.com" },
};

/** The loopback ports the fixture's two browser voices (`personal`, `studio`) are published on, for a test that has no browser container to answer: ports nothing of a box serves, so a profile listing finds both down
 * and never asks a live installation's browser. A test that starts a fake browser front on a port of its own passes it as `browserPorts`. */
export const BROWSER_PORTS = { personal: 59391, studio: 59394 };

/** The master secret the browser containers' bearers are derived from, written where the fixture tenant's `containerBrowser.secretFile` names it under `clientsDir` (the tenant is `homebase`). A process that lists or hands over a screen needs it. */
export function writeBrowserSecret(clientsDir) {
  mkdirSync(join(clientsDir, "homebase"), { recursive: true });
  writeFileSync(join(clientsDir, "homebase", "browser-master.secret"), `${BROWSER_MASTER}\n`, { mode: 0o600 });
}

export const BROWSER_MASTER = "m".repeat(48);

/**
 * Writes `tenant.yaml` under `dir`, the homebase fixture with a team's access and the two browser mounts' owners.
 */
export function writeTenant(dir, { browserPorts = BROWSER_PORTS } = {}) {
  let text = readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8");
  // The two browser mounts of the fixture (identities `personal` and `studio`) belong to Alice and Bob.
  const owned = text.replace("identity: personal\n    owner: sam@example.com\n", `identity: personal\n    owner: ${USERS.alice.email}\n`).replace("identity: studio\n    owner: sam@example.com\n", `identity: studio\n    owner: ${USERS.bob.email}\n`);
  if (!owned.includes(`owner: ${USERS.alice.email}`) || !owned.includes(`owner: ${USERS.bob.email}`)) throw new Error("the fixture's browser mounts were not found");
  // The fixture's one inbox sender is the owner's, and its `access:` (an owner only) becomes a team's.
  text = owned
    .replace('userId: "000000000000000000000001"', `userId: "${USERS.owner.uid}"`)
    .replace("access:\n  owner: sam@example.com\n", `access:
  owner: ${USERS.owner.email}
  ownerUserId: ${USERS.owner.uid}
  member:
    grants: []
`);
  if (text === owned || !text.includes(USERS.owner.uid)) throw new Error("the fixture's access block was not found");
  text = `${text}
roles:
  - name: team
    capabilities: {}
    members: [${USERS.alice.email}, ${USERS.bob.email}]
    grants: [settings.write, browser.use]
  - name: browsers
    capabilities: {}
    members: [${USERS.dan.email}]
    grants: [browser.use]
  - name: runners
    capabilities: {}
    members: [${USERS.erin.email}]
    grants: [settings.write]
`;
  text = text.replaceAll("9391", String(browserPorts.personal)).replaceAll("9394", String(browserPorts.studio));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "tenant.yaml"), text);
}

/** The header a head would send for `who`, signed for the service named `aud`. */
export const identityHeader = (who, aud, { key = KEY } = {}) => ({ [IDENTITY_HEADER]: signIdentity({ uid: who.uid, email: who.email, aud }, key) });

/**
 * Points this process at a tenant of its own under `dir` and writes the owner's inbox sender token (`token`), for the tests of the
 * chat poster: a message is posted with its recipient's own sender token, which is read from the tenant.
 */
export function useInboxTenant(dir, token = "test-token") {
  const tenantDir = join(dir, "tenant");
  writeTenant(tenantDir);
  mkdirSync(join(dir, "clients", "homebase"), { recursive: true });
  writeFileSync(join(dir, "clients", "homebase", "librechat-inbox.token"), `${token}\n`);
  process.env.VERA_TENANT_DIR = tenantDir;
  process.env.VERA_CLIENTS_DIR = join(dir, "clients");
}
