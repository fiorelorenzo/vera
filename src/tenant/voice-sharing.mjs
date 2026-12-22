// Who may see a voice's agent in the head. The agents belong to the account `sync-agents.mjs` signs in as, and
// the head refuses an agent to anyone it is not shared with, so on a multi-user installation each voice is shared, as a
// viewer, with exactly the head roles whose people may talk to it, and taken back from every other role this file
// manages. A viewer reads the whole agent (its prompt, its tools), so a role that does not hold a voice must not see it:
// sharing every voice with every role was tried on 2026-10-20 and let a member read the client voices' prompts.
//
// A voice with an owner (`voices[].owner`) is shared with no role at all, the ADMIN role included: it is shared, as a viewer,
// with its owner's own head user, and with nobody else.
//
// The head roles are the ones `sync-roles.mjs` keeps: `USER` for everyone in no declared role (`access.member`), the
// declared role's own name for its members, and `ADMIN` for the administrators (who hold every voice).
import { ALL, voiceOwner } from "./capabilities.mjs";

const VIEWER = "agent_viewer";
const holds = (voices, voiceId) => !Array.isArray(voices) || voices.length === 0 || voices.includes(ALL) || voices.includes(voiceId);

/**
 * The body of `PUT /api/permissions/agent/<_id>` for `voiceId`: `{ updated, removed, public: false }`. Role principals, and for a voice with an
 * owner that person's head user (`ownerUserId`, found by the caller from the owner's email) as the only viewer; `staleUsers` are the other
 * user principals the agent still carries, taken back.
 * @param {import("./tenant.mjs").Tenant} tenant
 * @param {string} voiceId
 * @param {{ ownerUserId?: string | null, staleUsers?: string[] }} [owned]
 */
export function voiceSharing(tenant, voiceId, { ownerUserId = null, staleUsers = [] } = {}) {
  const declared = (tenant.roles ?? []).filter((role) => !role.admin);
  const managed = ["USER", "ADMIN", ...declared.map((role) => role.name)];
  const allowed = new Set();
  // A voice's browser helper (`browser-helpers.mjs`) is held by whoever holds the voice.
  const held = tenant.voices?.find((voice) => voice.id === voiceId)?.helperOf ?? voiceId;
  if (voiceOwner(tenant, voiceId) === null) {
    allowed.add("ADMIN");
    if (holds(tenant.access.member?.voices, held)) allowed.add("USER");
    for (const role of declared) if (holds(role.voices, held)) allowed.add(role.name);
  }
  return {
    updated: [
      ...[...allowed].map((id) => ({ type: "role", id, accessRoleId: VIEWER })),
      ...(ownerUserId ? [{ type: "user", id: ownerUserId, accessRoleId: VIEWER }] : []),
    ],
    removed: [
      ...managed.filter((id) => !allowed.has(id)).map((id) => ({ type: "role", id })),
      ...staleUsers.filter((id) => id !== ownerUserId).map((id) => ({ type: "user", id })),
    ],
    public: false,
  };
}
