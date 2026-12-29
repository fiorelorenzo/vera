// The doctor's `team-accounts` row (LOR-2099): accounts that are only in a team (the head's `PERSON` role), in no role of the installation.
//
// It counts them, warns where they cannot do what they are there for (without Settings they cannot add the API key their chats run on), and asks each server that keeps a
// person's records with an identity of somebody outside the installation: every one of them is closed to such an account, and one that answers is a failure.
import { join } from "node:path";
import { listHeadAccounts } from "../../install/oidc-accounts.mjs";
import { IDENTITY_HEADER, signIdentity } from "../../secrets/identity.mjs";
import { readSigningKey, signingKeyFile } from "../../secrets/identity-key.mjs";
import { identityServers } from "../../tenant/access-export.mjs";
import { clientsDir as installClientsDir } from "../../tenant/install.mjs";
import { probeHealthcheck } from "./mcp-probe.mjs";
import { serverProbeHeaders } from "./probe-headers.mjs";

const NAME = "team-accounts";
/** `dispatch` is no service of this release: what it answers is its own affair. */
const NOT_OURS = new Set(["dispatch"]);
/** Nobody's id and address: the probe reads nothing whatever a server answers. */
const NOBODY = { uid: "0".repeat(24), email: "doctor@outside.invalid" };

/**
 * The names of the servers that answered an identity of somebody outside. A server is asked where the doctor can ask it (header auth, a healthcheck, HTTP), and not where it
 * does not answer the owner either: that is its own row's to say.
 */
async function answering(tenant, { clientsDir, probe, headers, timeoutMs }) {
  const held = readSigningKey(signingKeyFile(tenant.id, "head"));
  if (!held) return { open: [], asked: 0 };
  const audiences = identityServers(tenant);
  const open = [];
  let asked = 0;
  for (const server of tenant.servers ?? []) {
    const aud = audiences[server.name];
    if (!aud || NOT_OURS.has(aud) || server.auth?.kind !== "header" || !server.healthcheck || server.transport?.kind !== "streamable-http") continue;
    const prepared = headers({ server, tenant, clientsDir });
    if (prepared.error) continue;
    const call = (headers) => probe({ url: server.transport.url, headers, healthcheck: server.healthcheck, timeoutMs });
    if (!(await call(prepared.headers)).pass) continue;
    asked += 1;
    const outside = signIdentity({ ...NOBODY, aud, outside: true }, { ...held, tenant: tenant.id }, { ttlSec: 30 });
    if ((await call({ ...prepared.headers, [IDENTITY_HEADER]: outside })).pass) open.push(server.name);
  }
  return { open, asked };
}

/**
 * @param {object} tenant a loaded tenant
 * @param {{ clientsDir?: string, base?: string, fetchImpl?: typeof fetch, accounts?: Array<{ role: string }>, probe?: typeof probeHealthcheck, headers?: typeof serverProbeHeaders, timeoutMs?: number }} [deps] `accounts`: the head's accounts, when the caller has them
 * @returns {Promise<{ name: string, status: "pass"|"warn"|"fail"|"skipped", reason?: string }>}
 */
export async function checkTeamAccounts(tenant, { clientsDir = installClientsDir(), base = "http://127.0.0.1:3080", fetchImpl = fetch, accounts, probe = probeHealthcheck, headers = serverProbeHeaders, timeoutMs = 10_000 } = {}) {
  let list = accounts;
  if (list === undefined) {
    try {
      list = await listHeadAccounts({ credentialDir: join(clientsDir, tenant.id), base, fetchImpl });
    } catch (err) {
      return { name: NAME, status: "skipped", reason: `the head's accounts could not be read (${err.message})` };
    }
  }
  const count = list.filter((account) => account.role === "PERSON").length;
  if (count === 0) return { name: NAME, status: "pass", reason: "no account is only in a team" };
  const said = `${count} account${count === 1 ? " is" : "s are"} only in a team`;
  const { open, asked } = await answering(tenant, { clientsDir, probe, headers, timeoutMs });
  if (open.length > 0) return { name: NAME, status: "fail", reason: `${said}, and ${open.join(", ")} answer${open.length === 1 ? "s" : ""} an identity of somebody outside the installation, which no server that keeps records may: update it to this release` };
  if (!tenant.features?.settings) return { name: NAME, status: "warn", reason: `${said} and cannot chat: they add the API key their chats run on in Settings, which this installation does not run (features.settings)` };
  return { name: NAME, status: "pass", reason: `${said}${asked > 0 ? `; ${asked} server${asked === 1 ? "" : "s"} that keep${asked === 1 ? "s" : ""} records refused them` : ""}` };
}
