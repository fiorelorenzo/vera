#!/usr/bin/env node
// Applies `tenant.roles` to a running LibreChat.
//
// Why this is a push and not a render. The issue text assumed `render-librechat.mjs` could
// write "the interface and permission blocks LibreChat reads from librechat.yaml". Verified
// against the fork (branch `product`, read 2026-09-22), that mechanism does not exist:
//   - `configSchema.strict()` rejects every unknown top-level key
//     (`api/server/services/Config/loadCustomConfig.js:119`), so a `roles:` section in the
//     yaml would fail the whole config load; and there is no `roleDefinitions` anywhere in
//     the fork (grepped api/, packages/, client/ - the old upstream feature is gone).
//   - The only yaml that reaches permissions is `interface:`, and it seeds exactly the two
//     system roles USER and ADMIN (`packages/api/src/app/permissions.ts:132`). A custom role
//     has no yaml representation at all.
// So `tenant.yaml` is the source of truth and this script converges the instance onto it,
// over the same admin HTTP API the panel uses:
//   - role document:  POST /api/admin/roles, PATCH /api/admin/roles/:name/permissions
//                     (`api/server/routes/admin/roles.js:39,43`)
//   - capabilities:   POST /api/admin/grants,
//                     DELETE /api/admin/grants/role/:name/:capability
//                     (`api/server/routes/admin/grants.js:34-36`)
//   - members:        GET /api/admin/users/search,
//                     POST/DELETE /api/admin/roles/:name/members[/:userId]
//                     (`api/server/routes/admin/users.js:45`, `roles.js:44-46`)
// The syncing account must be an admin: `assignGrantHandler` refuses to let a caller assign
// a capability they do not themselves hold (`packages/api/src/admin/grants.ts:393-397`).
//
// Convergence policy, per object:
//   - roles: created and patched, never deleted (a role dropped from the file stays in the
//     instance with a warning; silently deleting an object real people hang off is not a
//     config sync's job).
//   - permissions: the full 17-type map is written, declared bits true, everything else
//     false. A custom role document is created with `permissions: {}`
//     (`packages/api/src/admin/roles.ts:242-277`) while the READ path resolves an absent
//     type to its zod schema default, which is mostly true (`agentPermissionsSchema`,
//     `packages/data-provider/src/permissions.ts:187-192`: USE/CREATE default true). Writing
//     only the named type would leave "sales" with file search, memory, schedules and the
//     rest enabled by default. All-false-everywhere-else is what makes "minimal
//     capabilities" true. "Declared" is the bits a role names plus the bits its held
//     sections need (`sections.mjs`); `access.agents: central` forces
//     AGENTS.CREATE and MARKETPLACE.USE false. The head's USER document (the
//     built-in member role) gets only the bits the member's sections touch, so the
//     defaults it was seeded with stay as they are; a tenant that names no sections plans
//     nothing for it.
//   - system capabilities: the declared list is asserted exactly for custom roles - each
//     declared capability the role does not hold is POSTed, each BASE capability it holds
//     undeclared is revoked. Implications (MANAGE_X -> READ_X) need no stored rows: the
//     check itself ORs `reverseImplications` into its query
//     (`packages/data-schemas/src/methods/systemGrant.ts:230-234`). Anything outside the
//     25-name base set (the fork's derived `manage:configs:<section>` scopes) is outside
//     this schema's vocabulary: reported, never touched. The ADMIN principal's grants are
//     never touched at all - the startup seed gives it everything (`seedSystemGrants`,
//     `packages/data-schemas/src/methods/systemGrant.ts:516-546`).
//   - members: LibreChat's `user.role` is a single string, so an account takes exactly one
//     role there: of a person listed in several, the administrators' first, else the first of the
//     file (`rostersOf`). Their other roles, `USER` among them where `access.member.members` names
//     them, are kept in `user.extraRoles` through `/api/admin/extra-roles` (the fork's
//     `tenant/extraRoles.ts`), and taken from whoever holds one the file no longer gives. Adding
//     to a role moves them out of the previous one upstream (POST
//     /members sets `role: name`, `packages/api/src/admin/roles.ts:553`). An email dropped from
//     EVERY role's roster is demoted to USER - the offboarding direction this file exists to
//     make expressible - while an email that moved between two declared roles is simply
//     assigned to its new one (never demoted first; that would race the move). The syncing
//     account's own email is refused in any non-admin roster up front, so a typo cannot
//     lock the operator out of ADMIN mid-run.
//
// Usage:
//   node sync-roles.mjs                    dry run: print every intended change, write nothing
//   node sync-roles.mjs --write            apply (idempotent: a converged instance plans zero)
// Env (same conventions as sync-agents.mjs):
//   VERA_TENANT_DIR   tenant directory holding tenant.yaml (or VERA_TENANT, an id under the tenants root)
//   LIBRECHAT_URL          base URL (default http://127.0.0.1:3080)
//   LIBRECHAT_CREDS        file with `email:`/`pass:` lines for an ADMIN account (default:
//                          `librechat-login` in the tenant's credentials directory)
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadTenant, PERMISSION_CAPABILITIES, SYSTEM_CAPABILITIES } from "../tenant/tenant.mjs";
import { librechatLoginFile, tenantDir } from "../tenant/tenant-dir.mjs";
import { headSession, headSessionFile } from "../tenant/head-session.mjs";
import { agentMode, normalizeEmail, ownerEmail, rosteredEmails, rostersOf } from "../tenant/capabilities.mjs";
import { sectionPermissions, adminPermissions } from "../tenant/sections.mjs";

const BASE = process.env.LIBRECHAT_URL ?? "http://127.0.0.1:3080";
const WRITE = process.argv.includes("--write");

const BASE_CAPS = new Set(SYSTEM_CAPABILITIES);

/**
 * The full permissions map to PATCH for one declared role: the bits it names (`capabilities`) or one of its held sections needs
 * (`sections.mjs`: chats are always on, so AGENTS.USE is always held) true, everything else false (see the convergence policy
 * above). With `access.agents: central` AGENTS.CREATE and MARKETPLACE.USE are false whatever the role names: nobody builds an
 * agent or browses the marketplace in the head. Pure; exported for tests.
 */
export function renderPermissions(role, tenant) {
  const derived = sectionPermissions(tenant, role);
  const central = agentMode(tenant) !== "personal";
  const permissions = {};
  for (const [type, bits] of Object.entries(PERMISSION_CAPABILITIES)) {
    const granted = new Set(role.capabilities?.[type] ?? []);
    for (const [bit, held] of Object.entries(derived[type] ?? {})) if (held) granted.add(bit);
    permissions[type] = Object.fromEntries(bits.map((bit) => [bit, granted.has(bit)]));
  }
  if (central) {
    permissions.AGENTS.CREATE = false;
    permissions.MARKETPLACE.USE = false;
  }
  return permissions;
}

// A stored role document can hold extra types a future fork adds; those are left alone, so
// the diff walks the EXPECTED map only. An absent bit counts as a mismatch (undefined !==
// false) because the whole point of the full-map write is that every bit is stated.
function permissionsMatch(existing, expected) {
  for (const [type, bits] of Object.entries(expected)) {
    const have = existing?.[type] ?? {};
    for (const [bit, want] of Object.entries(bits)) if (have[bit] !== want) return false;
  }
  return true;
}

/**
 * The steps to converge one custom role's document and grants, given what the instance
 * holds (`existing` is `{ permissions, grants } | null`; null = role not created yet).
 * Pure; exported for tests.
 */
export function planRole(role, existing, tenant) {
  const steps = [];
  if (!existing) steps.push({ action: "create-role", role: role.name });
  const permissions = renderPermissions(role, tenant);
  if (!existing || !permissionsMatch(existing.permissions, permissions)) {
    steps.push({ action: "patch-permissions", role: role.name, permissions });
  }
  const declared = new Set(role.system ?? []);
  const held = new Set(existing?.grants ?? []);
  for (const cap of [...declared].sort()) if (!held.has(cap)) steps.push({ action: "grant", role: role.name, capability: cap });
  for (const cap of [...held].sort()) {
    if (declared.has(cap) || !BASE_CAPS.has(cap)) continue;
    steps.push({ action: "revoke", role: role.name, capability: cap });
  }
  return steps;
}

/**
 * The step that converges the head's USER document (everyone in no declared role, `access.member`) on the bits its sections need.
 * Only those bits are written: every other bit of the document stays as the head's own seeding left it, and on a tenant that
 * names no sections nothing changes (the defaults say every section, which is what the seeded document already holds). The
 * The rendered `interface` writes none of these bits (`render-librechat.mjs`, held by a test against `sectionPermissions`), so a head
 * start leaves the document as this step wrote it. Pure; exported for tests.
 */
export function planMember(tenant, existing) {
  // No USER document: the head has not seeded its roles yet (a first start does), so there is nothing to converge.
  if (!existing) return [];
  const permissions = sectionPermissions(tenant, tenant.access?.member ?? {});
  return permissionsMatch(existing.permissions, permissions) ? [] : [{ action: "patch-permissions", role: "USER", permissions }];
}

/**
 * The step that converges the head's ADMIN document on the bits that follow a capability (`adminPermissions`). The document is seeded from `interface`
 * at the head's first start and is otherwise left to the head, so only those bits are written. Pure; exported for tests.
 */
export function planAdmin(existing, tenant) {
  if (!existing) return [];
  const permissions = adminPermissions(tenant);
  return permissionsMatch(existing.permissions, permissions) ? [] : [{ action: "patch-permissions", role: "ADMIN", permissions }];
}

// --- API plumbing -------------------------------------------------------------------------

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

export async function api(base, token, path, method = "GET", body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      // LibreChat's uaParser answers `Illegal request` to anything that does not look like a
      // desktop client (the same guard sync-agents.mjs documents).
      "user-agent": UA,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status === 204) return null;
  const payload = await res.text();
  return payload === "" ? null : JSON.parse(payload);
}

export async function readGrants(base, token, name) {
  const page = await api(base, token, `/api/admin/grants/role/${encodeURIComponent(name)}`);
  return (page?.grants ?? []).map((g) => g.capability);
}

/** GET /api/admin/roles/:name - the full document. The LIST route only returns
 *  name+description (`packages/data-schemas/src/methods/role.ts:141-144`), which is not
 *  enough to diff permissions, so the detail route is what converges. 404 = not created. */
export async function readRole(base, token, name) {
  try {
    const { role } = await api(base, token, `/api/admin/roles/${encodeURIComponent(name)}`);
    return { permissions: role?.permissions ?? {}, grants: await readGrants(base, token, name) };
  } catch (err) {
    if (!String(err.message).includes("-> 404")) throw err;
    return null;
  }
}

/** Members of one role, paginated: [{ userId, email }] (emails lower-cased). */
export async function readMembers(base, token, name) {
  const out = [];
  for (let offset = 0; ; offset += 200) {
    const page = await api(base, token, `/api/admin/roles/${encodeURIComponent(name)}/members?limit=200&offset=${offset}`);
    const members = page?.members ?? [];
    out.push(...members.map((m) => ({ userId: m.userId, email: (m.email ?? "").toLowerCase(), extra: m.extra === true })));
    if (members.length === 0 || out.length >= (page?.total ?? 0)) break;
  }
  // Whose one role this is: who holds it beside another is kept by the extra roles' own steps.
  return out.filter((member) => !member.extra).map(({ userId, email }) => ({ userId, email }));
}

/** `GET /api/admin/users/search` is a prefix-anchored regex on name/email/username
 *  (`packages/api/src/admin/users.ts:128-145`), so only an exact-email hit counts. */
export async function findUserByEmail(base, token, email) {
  const page = await api(base, token, `/api/admin/users/search?q=${encodeURIComponent(email)}&limit=50`);
  const hits = (page?.users ?? []).filter((u) => (u.email ?? "").toLowerCase() === email.toLowerCase());
  if (hits.length === 0) return null;
  if (hits.length > 1) throw new Error(`${email}: ${hits.length} users share this email`);
  return hits[0];
}

/**
 * The accounts of the head that are in no role of the installation, `address -> what it is`: a person's own (`PERSON`) and a guest's (`GUEST`). Read once and only
 * when something is about to be given to an address: the file gives such an account nothing (the head refuses to), and only a new invitation changes what it is.
 * Empty on a head without those roles.
 */
function outsiderAccounts(base, token) {
  let read = null;
  const of = (role, what) => readMembers(base, token, role).then(
    (members) => members.map((member) => [member.email, what]),
    (err) => {
      if (!String(err.message).includes("-> 404")) throw err;
      return [];
    },
  );
  return () => (read ??= Promise.all([of("PERSON", "a person account"), of("GUEST", "a guest account")]).then((found) => new Map(found.flat())));
}

const outsiderWarning = (email, what) => `${email} has ${what}, which is in no role of the installation; the file gives it none`;

/**
 * The head roles `email` holds beside the one their account takes: every other declared role that lists them, and `USER` where
 * `access.member.members` names them too. None for a person in no declared role, whose one role is `USER`.
 */
export function extraHeadRoles(tenant, email) {
  const listed = rostersOf(tenant, email);
  if (listed.length === 0) return [];
  const names = listed.slice(1).map((role) => (role.admin ? "ADMIN" : role.name));
  if ((tenant.access?.member?.members ?? []).some((each) => normalizeEmail(each) === email)) names.push("USER");
  return names;
}

/** The accounts holding an extra role, `[{ userId, email, extraRoles }]`, or null on a head that keeps none (it answers 404). */
async function readExtraRoles(base, token) {
  try {
    return (await api(base, token, "/api/admin/extra-roles"))?.users ?? [];
  } catch (err) {
    if (!String(err.message).includes("-> 404")) throw err;
    return null;
  }
}

/**
 * The steps that give each account the extra roles the file gives it, after the steps that move members: the head drops an
 * account's extra roles when its one role changes, so a moved account is given them again. The head lets nobody change their
 * own, the syncing account included.
 */
async function planExtraRoles(tenant, base, token, moves, warnings, selfEmail, outsiders) {
  const wanted = new Map();
  for (const email of new Set(rosteredEmails(tenant))) {
    const names = extraHeadRoles(tenant, email);
    if (names.length > 0) wanted.set(email, names);
  }
  const holders = await readExtraRoles(base, token);
  if (holders === null) {
    if (wanted.size > 0) throw new Error(`this head keeps one role for each account, and the file gives ${[...wanted.keys()].join(", ")} more than one: update the head first`);
    return [];
  }
  const moved = new Set(moves.filter((step) => step.action.endsWith("-member")).map((step) => step.email));
  const held = new Map(holders.map((holder) => [normalizeEmail(holder.email), holder]));
  const steps = [];
  for (const email of new Set([...wanted.keys(), ...held.keys()])) {
    const names = wanted.get(email) ?? [];
    const holder = held.get(email);
    const now = holder?.extraRoles ?? [];
    if (!moved.has(email) && !holder?.stale && now.length === names.length && names.every((name) => now.includes(name))) continue;
    if (selfEmail !== null && email === normalizeEmail(selfEmail)) {
      warnings.push(`leaving ${email}'s other roles as they are: it is the syncing account, and nobody changes their own`);
      continue;
    }
    if (holder === undefined && (await outsiders()).has(email)) continue;
    const userId = holder?.userId ?? (await findUserByEmail(base, token, email))?.id;
    if (userId === undefined) {
      warnings.push(`${email} has no account yet; their other roles are given once they sign in`);
      continue;
    }
    steps.push({ action: "set-extra-roles", email, userId, roles: names });
  }
  return steps;
}

// --- plan --------------------------------------------------------------------------------

/**
 * The whole plan, computed from read state only, so a dry run and a write run plan the same
 * thing. Returns `{ steps, warnings }`.
 */
export async function buildPlan(tenant, base, token, selfEmail = null) {
  const steps = [];
  const warnings = [];
  const declaredAnywhere = new Set(tenant.roles.flatMap((r) => r.members.map((e) => e.toLowerCase())));

  const outsiders = outsiderAccounts(base, token);

  for (const role of tenant.roles) {
    // An `admin: true` role is the ADMIN system document: its grants are seeded with
    // everything at startup, so the only thing to converge is who sits in it.
    const target = role.admin ? "ADMIN" : role.name;

    // A role this run is about to create has no members yet, and the fork answers 404 for its member list.
    let exists = true;
    if (!role.admin) {
      const existing = await readRole(base, token, role.name);
      exists = existing !== null;
      steps.push(...planRole(role, existing, tenant));
      for (const cap of existing?.grants ?? []) {
        if (!BASE_CAPS.has(cap)) warnings.push(`role "${role.name}" holds "${cap}", outside this schema's vocabulary; left alone`);
      }
    }

    // Only the people whose one head role this is: listed here and in a role that comes first, they are moved there, never back and forth.
    const declared = [...new Set(role.members.map((e) => e.toLowerCase()))].filter((email) => rostersOf(tenant, email)[0] === role).sort();
    const current = exists ? await readMembers(base, token, target) : [];
    for (const email of declared) {
      if (current.some((m) => m.email === email)) continue;
      const outsider = (await outsiders()).get(email);
      if (outsider !== undefined) {
        warnings.push(outsiderWarning(email, outsider));
        continue;
      }
      const user = await findUserByEmail(base, token, email);
      if (!user) {
        warnings.push(`role "${role.name}": member ${email} has no account yet; nothing to assign until they sign in`);
        continue;
      }
      steps.push({ action: "assign-member", role: target, email, userId: user.id });
    }
    for (const m of current) {
      if (!m.email || declaredAnywhere.has(m.email)) continue;
      // Never demote the syncing account itself out of a role it currently holds: the
      // moment the Bearer token's user stops being an admin, every remaining admin call
      // 403s (`requireAdminAccess` on every admin router) and the plan lands half-applied.
      // The operator's own roster line is deleted by hand, not by this.
      // The owner is an administrator whatever a roster says (`capabilities.mjs`): under company sign-in they are made one in the head by `veractl auth bind-owner`
      // and are on no roster of their own, so a sync that took them out of ADMIN would leave the installation with no administrator in the head.
      if (m.email === ownerEmail(tenant)) {
        warnings.push(`leaving ${m.email} in ${target}: the installation's owner is an administrator whatever a roster says`);
        continue;
      }
      if (selfEmail !== null && m.email === selfEmail.toLowerCase()) {
        warnings.push(`leaving ${m.email} in ${target}: the syncing account itself; demoting it mid-run would break this sync's remaining calls`);
        continue;
      }
      steps.push({ action: "remove-member", role: target, email: m.email, userId: m.userId });
    }
  }
  steps.push(...planMember(tenant, await readRole(base, token, "USER")));
  steps.push(...planAdmin(await readRole(base, token, "ADMIN"), tenant));
  steps.push(...(await planExtraRoles(tenant, base, token, steps, warnings, selfEmail, outsiders)));
  return { steps, warnings };
}

export function describeStep(step) {
  switch (step.action) {
    case "create-role": return `create role ${step.role}`;
    case "patch-permissions": return `set ${step.role}'s permissions (${Object.values(step.permissions).flatMap((bits) => Object.values(bits)).filter(Boolean).length} bits on)`;
    case "grant": return `grant ${step.capability} -> role ${step.role}`;
    case "revoke": return `revoke ${step.capability} from role ${step.role}`;
    case "assign-member": return `assign ${step.email} to ${step.role}`;
    case "remove-member": return `remove ${step.email} from ${step.role} (back to USER)`;
    case "set-extra-roles": return step.roles.length > 0 ? `give ${step.email} ${step.roles.join(", ")} beside their role` : `take ${step.email}'s other roles`;
    default: return step.action;
  }
}

async function applyStep(base, token, step) {
  switch (step.action) {
    case "create-role":
      await api(base, token, "/api/admin/roles", "POST", { name: step.role, permissions: {} });
      return;
    case "patch-permissions":
      await api(base, token, `/api/admin/roles/${encodeURIComponent(step.role)}/permissions`, "PATCH", { permissions: step.permissions });
      return;
    case "grant":
      await api(base, token, "/api/admin/grants", "POST", { principalType: "role", principalId: step.role, capability: step.capability });
      return;
    case "revoke":
      await api(base, token, `/api/admin/grants/role/${encodeURIComponent(step.role)}/${encodeURIComponent(step.capability)}`, "DELETE");
      return;
    case "assign-member":
      await api(base, token, `/api/admin/roles/${encodeURIComponent(step.role)}/members`, "POST", { userId: step.userId });
      return;
    case "remove-member":
      await api(base, token, `/api/admin/roles/${encodeURIComponent(step.role)}/members/${step.userId}`, "DELETE");
      return;
    case "set-extra-roles":
      await api(base, token, `/api/admin/extra-roles/${step.userId}`, "PUT", { roles: step.roles });
      return;
    default:
      throw new Error(`unknown step ${step.action}`);
  }
}

/** Reads the `email:`/`pass:` admin account file the same way sync-agents.mjs does. */
export function readCreds(path) {
  const creds = readFileSync(path, "utf8");
  const email = creds.match(/^email:\s*(.+)$/m)?.[1]?.trim();
  const password = creds.match(/^pass:\s*(.+)$/m)?.[1]?.trim();
  if (!email || !password) throw new Error(`no credentials in ${path}`);
  return { email, password };
}

export async function main({ dir = tenantDir(), base = BASE, credsPath, write = WRITE, log = console.log } = {}) {
  const tenant = loadTenant(dir);
  credsPath ??= librechatLoginFile(tenant.id);
  if (!existsSync(credsPath)) throw new Error(`no admin credentials at ${credsPath} (LIBRECHAT_CREDS)`);
  const { email: selfEmail, password } = readCreds(credsPath);

  // Lockout guard, before any call: `addRoleMemberHandler` happily moves the LAST admin out
  // of ADMIN (its last-admin protection only refuses demoting when the target is not ADMIN
  // and the count would hit zero - `packages/api/src/admin/roles.ts:544-550`), and a
  // mid-run 403 would leave the plan half-applied. If the syncing account itself appears in
  // a non-admin roster, this run would be moving the operator; refuse to plan at all.
  const own = rostersOf(tenant, selfEmail)[0];
  if (own !== undefined && !own.admin) {
    throw new Error(`the syncing account ${selfEmail} is a member of non-admin role "${own.name}"; this run would move it out of ADMIN and break its own remaining calls, remove it from that roster first`);
  }

  const { token } = await headSession({ base, email: selfEmail, password, file: headSessionFile(credsPath), log });
  const { steps, warnings } = await buildPlan(tenant, base, token, selfEmail);
  for (const w of warnings) log(`warning: ${w}`);
  if (steps.length === 0) {
    log("converged: the instance already holds every declared role, capability and member");
    return { steps, warnings };
  }
  for (const s of steps) log(`${write ? "applying" : "would apply"}: ${describeStep(s)}`);
  if (!write) {
    log(`dry run: ${steps.length} changes. Re-run with --write.`);
    return { steps, warnings };
  }
  for (const s of steps) await applyStep(base, token, s);
  log(`applied ${steps.length} changes across ${tenant.roles.length} roles`);
  return { steps, warnings };
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
