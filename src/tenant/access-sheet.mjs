#!/usr/bin/env node
// The answer sheet of a tenant: everything that depends on a role, as the code answers it today, in a text that can be compared byte for byte. The sheets of the
// fixture tenants are committed (`access-sheets/`, held by `access-sheet.test.mjs`); a change of how roles are resolved has to reproduce them. On a real tenant:
//
//   node src/tenant/access-sheet.mjs <tenant folder> [address ...]
//
// run before and after the change, and compared. The addresses given are answered besides the ones the file names.
//
// It holds, for the file: what the head is told (`accessForHead`), the head's role documents and system grants `sync-roles` plans, which head roles see
// each voice, and who Settings, the browser profiles and the doctor list as people. For each address: `access-answers.mjs`, then the head role `sync-roles`
// puts them in, the models their role opens on each API key and the role grants of a plan account they meet, the keys of `secrets:` they see and are lent,
// whether the limits, the spend alerts and the memory digest take them for an administrator, what a test of the sign-in says they are listed as, the roles
// their export names, whose access they may end, and the roles they may put a new person in without handing out more than they hold.
//
// It does not hold what no file decides: records and their owners, the head's ACL entries and groups, guests or sessions. Nor the head's own reading of the
// rule, which the parity spec compares with `access-answers.mjs`.
import { fileURLToPath } from "node:url";
import { listedBy } from "../cli/lib/doctor-people.mjs";
import { buildPlan } from "../render/sync-roles.mjs";
import { grantApplies, keyModelsFor } from "../providers/model-access.mjs";
import { adminRecipients } from "../providers/usage-windows.mjs";
import { grantMode, machineSurface, typedSecrets, visible } from "../secrets/secret-schema.mjs";
import { peopleToTell } from "../services/memory-gate/digest.mjs";
import { peopleOfTenant } from "../services/settings/accounts.mjs";
import { peopleOf } from "../services/settings/browsers.mjs";
import { settingsExporters } from "../services/settings/export.mjs";
import { isAdministrator } from "../services/settings/member-limits.mjs";
import { endRefusal, grantedBeyond } from "../services/settings/roster-rules.mjs";
import { listedAs } from "../services/settings/sign-in.mjs";
import { answersOf, peopleOfFile } from "./access-answers.mjs";
import { accessForHead } from "./access-export.mjs";
import { can, normalizeEmail, rolesOf } from "./capabilities.mjs";
import { loadTenant } from "./tenant.mjs";
import { voiceSharing } from "./voice-sharing.mjs";

/** An instance's address that is never dialled: the plan is read against `instanceOf`. */
const INSTANCE = "http://head.invalid";

/** A head in memory, as `buildPlan` reads one: every account exists and every role document is empty, so the plan says all of what the file would write. */
function instanceOf(accounts) {
  const answer = (body) => new Response(JSON.stringify(body));
  return async (url) => {
    const { pathname, searchParams } = new URL(url);
    const members = /^\/api\/admin\/roles\/([^/]+)\/members$/.exec(pathname);
    if (members) {
      const held = accounts.filter((account) => account.role === decodeURIComponent(members[1]));
      return answer({ members: held.map(({ id, email }) => ({ userId: id, email })), total: held.length });
    }
    if (pathname === "/api/admin/users/search") return answer({ users: accounts.filter((account) => account.email === searchParams.get("q")).map(({ id, email }) => ({ id, email })) });
    if (pathname.startsWith("/api/admin/grants/")) return answer({ grants: [] });
    return answer({ role: { permissions: {} } });
  };
}

const bitsOf = (permissions, held) => Object.entries(permissions).flatMap(([type, bits]) => Object.entries(bits).flatMap(([bit, on]) => (on === held ? [`${type}.${bit}`] : [])));

/**
 * What `sync-roles` would do to a head where every address has an account and nobody holds a role: the role documents (a custom role's is the whole map, so its
 * bits that are on; `USER` and `ADMIN` are patched in part, so on and off), its system grants, the head role each address ends in (the steps applied in order), and
 * what a second run would still move, which is nothing unless two rosters fight over one person.
 */
async function headRoles(tenant, people) {
  const accounts = people.filter(Boolean).map((email, index) => ({ id: `u${index}`, email, role: null }));
  const real = globalThis.fetch;
  globalThis.fetch = instanceOf(accounts);
  try {
    const { steps } = await buildPlan(tenant, INSTANCE, "token");
    const documents = {};
    const move = (step) => {
      accounts.find((account) => account.id === step.userId).role = step.action === "assign-member" ? step.role : null;
    };
    for (const step of steps) {
      if (step.action === "patch-permissions") documents[step.role] = { ...documents[step.role], on: bitsOf(step.permissions, true), ...(step.role === "USER" || step.role === "ADMIN" ? { off: bitsOf(step.permissions, false) } : {}) };
      else if (step.action === "grant") (documents[step.role].system ??= []).push(step.capability);
      else if (step.action === "assign-member" || step.action === "remove-member") move(step);
    }
    const again = (await buildPlan(tenant, INSTANCE, "token")).steps.filter((step) => step.action.endsWith("-member"));
    return { documents, replanned: again.map((step) => `${step.action} ${step.email} ${step.role}`), of: new Map(accounts.map((account) => [account.email, account.role])) };
  } finally {
    globalThis.fetch = real;
  }
}

/** The role names a grant of a plan account may name, the built-in ones included. */
const grantRoles = (tenant) => [...new Set([...(tenant.roles ?? []).map((role) => role.name), "member", "admin"])];

/** The API keys (a plan's grants are in the account, not in the file): `"*"`, the model ids opened, or null. */
function keysOf(tenant, email) {
  const providers = (tenant.models?.providers ?? []).filter((provider) => provider.kind !== "subscription");
  return Object.fromEntries(
    providers.map((provider) => {
      const opened = keyModelsFor(tenant, email, provider);
      return [provider.id, opened === null ? null : opened.all ? "*" : [...opened.ids].sort()];
    }),
  );
}

/** The entries of `secrets:` the person sees, and how each is lent on every surface and run a grant of the file names. */
function secretsOf(tenant, email) {
  const entries = [...typedSecrets(tenant.secrets)].sort(([a], [b]) => a.localeCompare(b));
  const grants = entries.flatMap(([, entry]) => entry.grants);
  const surfaces = [...new Set(["sandbox", machineSurface("any"), ...grants.map((grant) => grant.surface).filter(Boolean)])].sort();
  const runs = [undefined, ...new Set(grants.map((grant) => grant.run).filter(Boolean))];
  const { names, kind } = rolesOf(tenant, email);
  const holder = { email: normalizeEmail(email), roles: names, admin: kind === "admin" };
  const lent = [];
  for (const [name, entry] of entries) {
    for (const surface of surfaces) {
      for (const run of runs) {
        const mode = grantMode(entry, { person: holder.email, roles: holder.roles, surface, run });
        if (mode !== null) lent.push(`${name} ${surface}${run ? ` run=${run}` : ""} ${mode}`);
      }
    }
  }
  return { seen: entries.filter(([, entry]) => visible(entry, holder)).map(([name]) => name), lent };
}

/** The role names the person's export lists for them. */
async function exportedRoles(tenant, email) {
  let roles = [];
  const exporters = settingsExporters({ accounts: null, browsers: null, tenantNow: async () => tenant, dataDir: "" });
  await exporters.roster({ addresses: [email] }, { json: async (_name, value) => (roles = value.roles) });
  return roles;
}

/** The roles `actor` may put a new person in: the ones that hand that person nothing the actor does not hold. */
function rolesToGive(tenant, actor) {
  return (tenant.roles ?? []).flatMap((role, index) => {
    const after = { ...tenant, roles: tenant.roles.map((each, at) => (at === index ? { ...each, members: [...each.members, "newcomer@example.invalid"] } : each)) };
    return grantedBeyond(tenant, after, (capability) => can(tenant, actor, capability)).length === 0 ? [role.name] : [];
  });
}

/** The sheet of a loaded tenant, for the addresses the file names and `extra`. */
export async function accessSheet(tenant, extra = []) {
  const people = [...new Set([...extra.map(normalizeEmail).filter(Boolean), ...peopleOfFile(tenant)])];
  const head = await headRoles(tenant, people);
  // The alerts and the digest name people by head id: here every address is one device of its own, and nothing else names anybody, so the answer is the role's alone.
  const bare = { ...tenant, inbox: { senders: [] }, access: { ...tenant.access, ownerUserId: undefined } };
  const devices = people.filter(Boolean).map((email) => ({ userId: email, email }));
  const spend = new Set(adminRecipients(bare, devices));
  const digest = new Set(peopleToTell(bare, devices).flatMap((person) => (person.admin ? [person.userId] : [])));
  return {
    exported: accessForHead(tenant),
    documents: head.documents,
    replanned: head.replanned,
    voices: Object.fromEntries((tenant.voices ?? []).map((voice) => [voice.id, voiceSharing(tenant, voice.id).updated.map((entry) => entry.id)])),
    lists: { accounts: peopleOfTenant(tenant), browsers: peopleOf(tenant), doctor: [...listedBy(tenant)].sort() },
    people: Object.fromEntries(await Promise.all(
      people.map(async (email) => [
        email,
        {
          ...answersOf(tenant, email),
          headRole: head.of.get(email) ?? null,
          keys: keysOf(tenant, email),
          planGrants: grantRoles(tenant).filter((name) => grantApplies(tenant, email, `role:${name}`)),
          secrets: secretsOf(tenant, email),
          administrator: {
            limits: isAdministrator(tenant, email),
            spend: spend.has(email),
            digest: digest.has(email),
          },
          signIn: listedAs(tenant, email),
          exportRoles: await exportedRoles(tenant, email),
          mayEnd: people.filter((other) => other !== "" && endRefusal(tenant, email, other) === null),
          mayGive: rolesToGive(tenant, email),
        },
      ]),
    )),
  };
}

/** One line for each role document, voice and person, so a difference reads as whose answer moved. */
export function renderSheet(sheet) {
  const block = (entries) => (entries.length === 0 ? "{}" : `{\n${entries.map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(",\n")}\n  }`);
  return `{\n  "exported": ${JSON.stringify(sheet.exported)},\n  "documents": ${block(Object.entries(sheet.documents))},\n  "replanned": ${JSON.stringify(sheet.replanned)},\n  "voices": ${block(Object.entries(sheet.voices))},\n  "lists": ${block(Object.entries(sheet.lists))},\n  "people": ${block(Object.entries(sheet.people))}\n}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dir, ...addresses] = process.argv.slice(2);
  if (!dir) {
    console.error("usage: node src/tenant/access-sheet.mjs <tenant folder> [address ...]");
    process.exit(2);
  }
  process.stdout.write(renderSheet(await accessSheet(loadTenant(dir), addresses)));
}
