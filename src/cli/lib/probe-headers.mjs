import { resolveCredentialPath } from "../../render/render-env.mjs";
import { credentialAad, readCredential } from "../../secrets/vault.mjs";
import { identityServers } from "../../tenant/access-export.mjs";
import { IDENTITY_HEADER } from "../../secrets/identity.mjs";
import { operatorIdentity } from "./doctor-access.mjs";
import { lendingVoice } from "../../tenant/own-voice.mjs";

/**
 * The headers doctor calls a header-auth server with: its credential (read through the vault, as the render does, so a key typed in the head is the value and not the envelope) and, for a server that keeps a
 * person's records (watch, pages, projects, workspace, artifacts), the identity of the owner, the operator of this host, which the key it holds signs. The workspace keeps each voice to its own folder and refuses a call that
 * names none, so its call goes through the chat voice, else the first voice that mounts it; the projects service asks the same.
 *
 * @returns {{ headers: Record<string, string> } | { error: string }}
 */
export function serverProbeHeaders({ server, tenant, clientsDir }) {
  const path = resolveCredentialPath(clientsDir, tenant, tenant.credentials[server.auth.ref]);
  let value;
  try {
    value = readCredential(path, { aad: credentialAad(tenant.id, server.auth.ref), tenant }).trim();
  } catch (err) {
    return { error: `credential file unreadable (${err.code ?? err.message})` };
  }
  const audience = identityServers(tenant)[server.name];
  // The workspace, projects and planning services answer a tool call only through a voice: the first agent where it mounts the server.
  const mounting = (tenant.voices ?? []).filter((v) => v.servers?.includes(server.name));
  const voice = ["workspace", "projects", "planning"].includes(audience) ? (mounting.find((v) => v.id === lendingVoice(tenant)?.id) ?? mounting[0] ?? tenant.voices?.[0])?.id : undefined;
  const person = audience ? operatorIdentity(tenant, audience, { voice }) : null;
  return { headers: { [server.auth.header]: `${server.auth.scheme} ${value}`, ...(person ? { [IDENTITY_HEADER]: person } : {}) } };
}
