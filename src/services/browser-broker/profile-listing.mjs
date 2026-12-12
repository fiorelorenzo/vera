// What a voice is told about the browser profiles of the person it speaks to (LOR-776): which profile is signed in to which site, and what it is
// for, so the model opens the one that fits a site without a line of it in a prompt. Pure: the caller hands over what it read (the tenant, the
// profile registry, the records Settings keeps), and the answer is a function of those, so it is current at every call and never rendered ahead of time.
//
// Whose: the profiles `mayUseProfile` lets the signed-in caller use (`profile-access.mjs`, the one rule the panel and the handoff already apply). A
// profile of another person is not in the answer at all, not even by name, because the model can repeat anything it is told.
//
// What each line carries, and what it never carries:
//   - the profile's name and the server its browser tools are mounted as (`browser`, `browser-<x>`), because that name is part of every browser tool's
//     own name and is how the model picks one;
//   - the sign-ins detected from the browser (service, and the account where a tab showed it; `src/services/settings/browser-signins.mjs`) and then what the
//     profile's own list names (`accountList`);
//   - its purpose: the mount's `limit` (a line the tenant file's author wrote to be read) or, for a profile made in Settings, the one line its maker typed.
//     The registry's `purpose` of any other profile is the operator's notes (credential paths, account numbers) and is never read here.
// A profile no browser mount drives has no tools to call, so it is left out.
import { accountList } from "../settings/browser-accounts.mjs";
import { allProfiles, mayUseProfile } from "./profile-access.mjs";
import { profileOfMount } from "./profile-mount.mjs";

const MAX_ACCOUNTS = 12;
const MAX_PURPOSE = 300;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]+/g;
const oneLine = (text) => String(text ?? "").replace(CONTROL, " ").trim().slice(0, MAX_PURPOSE);

/**
 * @param {object} input
 * @param {object} input.tenant
 * @param {{ email?: string, isOwner?: boolean }} input.caller the signed identity of the person
 * @param {Array<{ name: string, port: number, label: object }>} input.mounts `profilesOf`'s
 * @param {Array<{ name: string, cdpUrl: string, services?: string[], purpose?: string }>} input.registry the harness's own list
 * @param {object} input.records `readProfileRecords`'s
 * @param {boolean} [input.machine] the tenant's `browserPanel.machineProfiles`
 * @returns {Array<{ profile: string, server: string, accounts: string[], purpose: string }>}
 */
export function profilesFor({ tenant, caller, mounts, registry, records, machine = false }) {
  const byName = new Map(registry.map((r) => [r.name, r]));
  const servers = new Map((tenant.servers ?? []).map((s) => [s.name, s]));
  const out = [];
  for (const p of allProfiles({ mounts, registry, records, machine })) {
    if (p.mount === null || !mayUseProfile(tenant, caller, p)) continue;
    const server = servers.get(p.mount);
    // The registry's own name for it (found by port); a registry that cannot be read leaves the mount's own identity, which is the name the registry gives it.
    const key = p.handoffName ?? profileOfMount(server ?? { name: p.mount });
    const info = byName.get(key);
    const record = Object.hasOwn(records, key) ? records[key] : null;
    // A made profile's own line is the maker's words; the registry's purpose of a profile Settings did not make is not.
    const made = record?.createdBy ? oneLine(info?.purpose) : "";
    out.push({
      profile: key,
      server: p.mount,
      accounts: accountList(info?.services, record).map((a) => a.label).slice(0, MAX_ACCOUNTS),
      purpose: oneLine(server?.limit) || made,
    });
  }
  return out;
}

/** The text a voice reads: one line per profile, `<profile> (tools of server <server>): <accounts>. For: <purpose>`. */
export function renderProfiles(profiles) {
  if (profiles.length === 0) return "This person has no browser profile you can use.";
  const lines = profiles.map(({ profile, server, accounts, purpose }) => {
    const signedIn = accounts.length > 0 ? `signed in to ${accounts.join(", ")}` : "signed in to nothing known";
    return `- ${profile} (${server}): ${signedIn}.${purpose ? ` For: ${purpose}` : ""}`;
  });
  return `Browser profiles of the person you speak to, with what each is signed in to (a profile is the browser tools of the server in brackets):\n${lines.join("\n")}`;
}
