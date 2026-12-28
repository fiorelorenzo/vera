// The role sync's planning logic. renderPermissions/planRole are pure; buildPlan is
// exercised against a small in-process stand-in for the fork's admin API whose routes and
// response shapes mirror `api/server/routes/admin/roles.js`, `grants.js` and `users.js`
// (checked against the fork, branch `product`, 2026-09-22), so the URL paths and payload
// shapes sync-roles.mjs depends on are pinned by the same test that pins its behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify } from "yaml";
import { renderPermissions, planRole, planMember, planAdmin, buildPlan } from "./sync-roles.mjs";
import { loadTenant } from "../tenant/tenant.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const role = (over) => ({ name: "sales", capabilities: {}, system: [], members: [], admin: false, ...over });
// The tenant the pure functions read: where agents are made, and the member role's sections.
const tenantOf = ({ agents = "central", member = {}, kind = "anthropic" } = {}) => ({
  access: { agents, member },
  models: { providers: [{ id: "claude", kind, label: "Claude", models: [{ id: "m", label: "M" }] }], routing: { chat: "claude/m", memoryAgent: "claude/m" } },
  roles: [],
});
const T = tenantOf();

// --- renderPermissions ---------------------------------------------------------------------

test("a declared bit is true and every other bit of every other type is false", () => {
  const perms = renderPermissions(role({ capabilities: { AGENTS: ["USE"], MEMORIES: ["USE", "READ"] }, sections: [] }), T);
  assert.equal(perms.AGENTS.USE, true);
  assert.equal(perms.AGENTS.CREATE, false, "an undeclared CREATE of a declared type stays false: minimal capabilities");
  assert.equal(perms.MEMORIES.USE, true);
  assert.equal(perms.MEMORIES.READ, true);
  assert.equal(perms.MEMORIES.UPDATE, false);
  // The types the role does not name at all: all-false, NOT the zod schema defaults, which
  // are mostly true (agentPermissionsSchema USE/CREATE default true, the fork's
  // packages/data-provider/src/permissions.ts:187-192).
  assert.deepEqual(perms.PROMPTS, { USE: false, CREATE: false, SHARE: false, SHARE_PUBLIC: false });
  assert.deepEqual(perms.SCHEDULES, { USE: false, CREATE: false });
  assert.equal(Object.keys(perms).length, 17, "every permission type the fork knows is stated");
});

// --- planRole -------------------------------------------------------------------------------

test("a new role plans create, a full permissions patch, and its declared grants", () => {
  const steps = planRole(role({ system: ["access:admin", "read:users"] }), null, T);
  assert.deepEqual(steps.map((s) => s.action), ["create-role", "patch-permissions", "grant", "grant"]);
  assert.deepEqual(steps.filter((s) => s.action === "grant").map((s) => s.capability).sort(), ["access:admin", "read:users"]);
});

test("a converged role plans nothing", () => {
  const r = role({ system: ["access:admin"] });
  const existing = { permissions: renderPermissions(r, T), grants: ["access:admin"] };
  assert.deepEqual(planRole(r, existing, T), []);
});

test("a permissions patch is decided bit by bit, not by key order", () => {
  const r = role({ capabilities: { AGENTS: ["USE"] } });
  const shifted = renderPermissions(r, T);
  // Same values, different key insertion order: no write should be planned.
  const reordered = { SCHEDULES: shifted.SCHEDULES, ...shifted };
  assert.ok(!planRole(r, { permissions: reordered, grants: [] }, T).some((s) => s.action === "patch-permissions"));
  // One bit off: a patch is planned.
  const drifted = structuredClone(shifted);
  drifted.AGENTS.CREATE = true;
  assert.ok(planRole(r, { permissions: drifted, grants: [] }, T).some((s) => s.action === "patch-permissions"));
});

test("a base capability held upstream but undeclared is revoked; a derived one is not", () => {
  const r = role({ system: ["access:admin"] });
  const steps = planRole(r, { permissions: renderPermissions(r, T), grants: ["access:admin", "manage:users", "manage:configs:endpoints"] }, T);
  const revoked = steps.filter((s) => s.action === "revoke").map((s) => s.capability);
  assert.deepEqual(revoked, ["manage:users"], "manage:configs:endpoints is outside the schema's vocabulary: reported, never revoked");
});

// --- sections and where agents are made -------------------------------------

test("chats are always on: a role that names no bit and no section still holds AGENTS.USE and MCP_SERVERS.USE, and nothing else of the head's but the web it already reached", () => {
  const perms = renderPermissions(role({ sections: [] }), T);
  assert.equal(perms.AGENTS.USE, true, "every voice is an agent: without USE a person cannot open a conversation");
  assert.equal(perms.MCP_SERVERS.USE, true, "a voice's tools are MCP tools: without USE the head loads none and the chat fails");
  assert.equal(perms.WEB_SEARCH.USE, true, "a role that lists no connectors reaches every one, the web included");
  const always = new Set(["AGENTS.USE", "MCP_SERVERS.USE", "WEB_SEARCH.USE"]);
  for (const [type, bits] of Object.entries(perms)) {
    for (const [bit, held] of Object.entries(bits)) if (!always.has(`${type}.${bit}`)) assert.equal(held, false, `${type}.${bit}`);
  }
});

test("a held section turns on the bits it needs and a missing one leaves them off; unset sections hold every section", () => {
  const some = renderPermissions(role({ sections: ["skills", "connections"] }), T);
  assert.deepEqual(some.SKILLS, { USE: true, CREATE: false, SHARE: false, SHARE_PUBLIC: false });
  assert.deepEqual(some.MCP_SERVERS, { USE: true, CREATE: false, SHARE: false, SHARE_PUBLIC: false, CONFIGURE_OBO: false }, "a person never creates or shares a connector from the panel");
  assert.deepEqual(some.SCHEDULES, { USE: false, CREATE: false });
  const all = renderPermissions(role(), T);
  assert.deepEqual(all.SCHEDULES, { USE: true, CREATE: true });
  assert.equal(all.SKILLS.USE && all.MCP_SERVERS.USE, true);
});

test("SKILLS.CREATE follows the skills.create capability, not the section", () => {
  const several = { ...tenantOf(), access: { agents: "central", member: {} } };
  const without = renderPermissions(role({ sections: ["skills"] }), several);
  assert.equal(without.SKILLS.USE, true, "the page opens with the section");
  assert.equal(without.SKILLS.CREATE, false, "a person without the capability cannot create one");
  assert.equal(renderPermissions(role({ sections: ["skills"], grants: ["skills.create"] }), several).SKILLS.CREATE, true);
  assert.equal(renderPermissions(role({ sections: [], grants: ["skills.create"] }), several).SKILLS.CREATE, false, "no section, no page, no creating");
  assert.equal(renderPermissions(role({ sections: ["skills"] }), T).SKILLS.CREATE, false, "the section alone never creates");
  assert.equal(planMember(several, { permissions: { SKILLS: { USE: true, CREATE: true } } })[0]?.permissions.SKILLS.CREATE, false, "the built-in member role is converged too");
});

test("SHARED_LINKS follows the sharing capability: a role without it cannot make a link, one with it can, and nobody gets a public one", () => {
  const without = renderPermissions(role({}), T);
  assert.deepEqual(without.SHARED_LINKS, { CREATE: false, SHARE: false, SHARE_PUBLIC: false });
  const held = renderPermissions(role({ grants: ["sharing"] }), T);
  assert.deepEqual(held.SHARED_LINKS, { CREATE: true, SHARE: true, SHARE_PUBLIC: false }, "the capability turns the link and who may open it on, never the public bit");
  assert.deepEqual(held.PEOPLE_PICKER, { VIEW_USERS: true, VIEW_GROUPS: false, VIEW_ROLES: true }, "choosing people and roles needs the picker, groups never");
  assert.deepEqual(without.PEOPLE_PICKER, { VIEW_USERS: false, VIEW_GROUPS: false, VIEW_ROLES: false });
  assert.equal(renderPermissions(role({ capabilities: { SHARED_LINKS: ["CREATE"] } }), T).SHARED_LINKS.CREATE, true, "a raw bit named by hand still holds");
  const several = tenantOf({ member: { grants: ["sharing"] } });
  assert.deepEqual(planMember(several, { permissions: { SHARED_LINKS: { CREATE: false, SHARE: false, SHARE_PUBLIC: false } } })[0]?.permissions.SHARED_LINKS, { CREATE: true, SHARE: true, SHARE_PUBLIC: false }, "the built-in member role follows it too");
  assert.deepEqual(planAdmin(null, T), []);
  const [step] = planAdmin({ permissions: { SHARED_LINKS: { CREATE: false, SHARE: false, SHARE_PUBLIC: false } } }, T);
  assert.deepEqual([step.role, step.permissions], ["ADMIN", { SHARED_LINKS: { CREATE: true, SHARE: true, SHARE_PUBLIC: false } }], "an administrator holds every capability");
  assert.deepEqual(planAdmin({ permissions: { SHARED_LINKS: { CREATE: true, SHARE: true, SHARE_PUBLIC: false } } }, T), [], "a converged ADMIN document plans nothing");
});

test("SHARE_PUBLIC takes the installation's switch, `sharing` and `sharing.public` together", () => {
  const on = { ...T, sharing: { publicLinks: true } };
  const bit = (grants, tenant) => renderPermissions(role({ grants }), tenant).SHARED_LINKS.SHARE_PUBLIC;
  assert.equal(bit(["sharing", "sharing.public"], on), true);
  assert.equal(bit(["sharing", "sharing.public"], T), false);
  assert.equal(bit(["sharing"], on), false);
  assert.equal(bit(["sharing.public"], on), false);
  const [step] = planAdmin({ permissions: {} }, on);
  assert.equal(step.permissions.SHARED_LINKS.SHARE_PUBLIC, true);
});

test("the model's own web search follows the websearch connector: a role that lists connectors without it has the bit off, the member role too", () => {
  const several = { ...tenantOf(), access: { agents: "central", member: { connectors: ["hindsight"] } } };
  assert.equal(renderPermissions(role({ connectors: ["hindsight", "websearch"] }), several).WEB_SEARCH.USE, true);
  assert.equal(renderPermissions(role({ connectors: ["websearch"] }), several).WEB_SEARCH.USE, true);
  assert.equal(renderPermissions(role({ connectors: ["hindsight"] }), several).WEB_SEARCH.USE, false, "no web connector, no web search of the model's own either");
  assert.equal(renderPermissions(role({ connectors: ["*"] }), several).WEB_SEARCH.USE, true);
  assert.equal(renderPermissions(role({}), several).WEB_SEARCH.USE, true, "no list at all: every connector");
  const [step] = planMember(several, { permissions: { WEB_SEARCH: { USE: true } } });
  assert.deepEqual(step.permissions.WEB_SEARCH, { USE: false }, "the built-in member role is converged on it too");
});

test("the head's own memory bits follow the memory section", () => {
  assert.equal(renderPermissions(role({ sections: ["memory"] }), T).MEMORIES.READ, true);
  assert.equal(renderPermissions(role({ sections: [] }), T).MEMORIES.READ, false);
});

test("central closes the builder and the marketplace whatever a role names; personal gives the builder to the roles that hold the section", () => {
  const named = role({ capabilities: { AGENTS: ["USE", "CREATE"], MARKETPLACE: ["USE"] } });
  const central = renderPermissions(named, T);
  assert.equal(central.AGENTS.CREATE, false);
  assert.equal(central.MARKETPLACE.USE, false);
  const personal = tenantOf({ agents: "personal" });
  assert.equal(renderPermissions(role({ sections: ["agents"] }), personal).AGENTS.CREATE, true);
  assert.equal(renderPermissions(role({ sections: ["skills"] }), personal).AGENTS.CREATE, false, "a role without the section has no builder");
  assert.equal(renderPermissions(role(), personal).AGENTS.CREATE, true, "unset sections: every section, the builder included");
  assert.equal(renderPermissions(role({ sections: ["agents"] }), T).AGENTS.CREATE, false, "central: the section alone opens nothing");
});

test("the USER document is converged only on the bits the member's sections touch, and nothing when it already holds them", () => {
  const seeded = { permissions: { AGENTS: { USE: true, CREATE: false }, SKILLS: { USE: true, CREATE: false }, SCHEDULES: { USE: true, CREATE: true }, MCP_SERVERS: { USE: true }, MEMORIES: { USE: true, CREATE: true, UPDATE: true, READ: true }, WEB_SEARCH: { USE: true }, SHARED_LINKS: { CREATE: false, SHARE: false, SHARE_PUBLIC: false }, PEOPLE_PICKER: { VIEW_USERS: false, VIEW_GROUPS: false, VIEW_ROLES: false } } };
  assert.deepEqual(planMember(T, seeded), [], "a tenant that names no sections changes nothing on a seeded head");
  assert.deepEqual(planMember(T, null), [], "no USER document yet: nothing to converge");
  const narrow = tenantOf({ member: { sections: ["skills"] } });
  const [step] = planMember(narrow, seeded);
  assert.equal(step.action, "patch-permissions");
  assert.equal(step.role, "USER");
  assert.deepEqual(step.permissions.SCHEDULES, { USE: false, CREATE: false });
  assert.deepEqual(step.permissions.MCP_SERVERS, { USE: true }, "the connections section hides the panel, never the voices' tools");
  assert.deepEqual(step.permissions.SKILLS, { USE: true, CREATE: false }, "the member role holds no skills.create");
  assert.deepEqual(step.permissions.AGENTS, { USE: true, CREATE: false });
  assert.deepEqual(Object.keys(step.permissions).sort(), ["AGENTS", "MCP_SERVERS", "MEMORIES", "PEOPLE_PICKER", "SCHEDULES", "SHARED_LINKS", "SKILLS", "WEB_SEARCH"], "no other type of the document is written");
  assert.equal(step.permissions.MEMORIES.READ, false, "a member with no memory section has no memory of the head's own");
  const personal = tenantOf({ agents: "personal", member: { sections: ["agents"] } });
  assert.equal(planMember(personal, seeded)[0].permissions.AGENTS.CREATE, true);
});

test("where Hindsight is the memory the head's own memory bits are off for everyone, as a start of the head leaves them, whatever ran last", () => {
  const hindsight = { ...T, features: { ...T.features, memory: true } };
  // What the head writes at each start with `memory.disabled: true` (`packages/api/src/app/permissions.ts`).
  const started = { USE: false, CREATE: false, UPDATE: false, READ: false };
  const user = { permissions: { ...planMember(hindsight, { permissions: {} })[0].permissions, MEMORIES: started } };
  assert.deepEqual(planMember(hindsight, user), [], "a sync after a start gives nothing back");
  assert.deepEqual({ ...renderPermissions(role({ sections: ["memory"] }), hindsight).MEMORIES }, { ...started, OPT_OUT: false }, "nor to a role that sees the memory page, which is Vera's own");
  assert.equal(planMember({ ...T, features: { ...T.features, memory: false } }, user)[0].permissions.MEMORIES.READ, true, "with no Hindsight the head's own memory follows the section");
});

// --- buildPlan against a stand-in admin API --------------------------------------------------

/** A tenant built from the acme fixture with `roles` swapped in (fixture + roles must
 *  still pass the real schema, which is part of what these tests prove). */
function tenantWith(roles) {
  const base = parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.acme.fixture.yaml"), "utf8"));
  base.roles = roles;
  const dir = mkdtempSync(join(tmpdir(), "sync-roles-test-"));
  writeFileSync(join(dir, "tenant.yaml"), stringify(base));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The fork's routes as pinned in sync-roles.mjs's header comment. */
function stubLibreChat(state) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://stub");
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const p = url.pathname;
    const seg = p.split("/").filter(Boolean); // ["api","admin","roles",<name>,"members"]
    if (req.method === "GET" && p === "/api/admin/users/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      // Prefix-anchored, like the fork's packages/api/src/admin/users.ts:135.
      const users = [...state.users.entries()].filter(([, email]) => email.toLowerCase().startsWith(q)).map(([id, email]) => ({ id, email }));
      return send(200, { users, total: users.length });
    }
    if (req.method === "GET" && seg[2] === "grants" && seg[3] === "role") {
      const name = decodeURIComponent(seg[4]);
      return send(200, { grants: (state.grants[name] ?? []).map((capability) => ({ capability })) });
    }
    if (req.method === "GET" && seg[2] === "roles" && seg[4] === "members") {
      const name = decodeURIComponent(seg[3]);
      // Like the fork: a role that does not exist yet has no member list to read.
      if (!state.roles[name] && !["ADMIN", "USER"].includes(name)) return send(404, { error: "Role not found" });
      const members = (state.members[name] ?? []).map((id) => ({ userId: id, email: state.users.get(id) ?? "" }));
      return send(200, { members, total: members.length });
    }
    if (req.method === "GET" && seg[2] === "roles" && seg.length === 4) {
      const name = decodeURIComponent(seg[3]);
      const roleDoc = state.roles[name];
      if (!roleDoc) return send(404, { error: "Role not found" });
      return send(200, { role: { name, permissions: roleDoc.permissions ?? {} } });
    }
    send(404, { error: `stub: unhandled ${req.method} ${p}` });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

const A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbbbbbbbbbb";
const C = "cccccccccccccccccccccccc";
const D = "dddddddddddddddddddddddd";

test("buildPlan reads the instance and emits create/patch/grant/assign in one pass", async () => {
  const { server, base } = await stubLibreChat({
    roles: {}, grants: {}, members: {},
    users: new Map([[A, "ana@acme.example.com"], [B, "bruno@acme.example.com"]]),
  });
  try {
    const tenant = tenantWith([
      { name: "sales", capabilities: { AGENTS: ["USE"] }, system: ["access:admin", "read:usage"], members: ["ana@acme.example.com"] },
    ]);
    const { steps, warnings } = await buildPlan(tenant, base, "token");
    assert.deepEqual(steps.map((s) => s.action), ["create-role", "patch-permissions", "grant", "grant", "assign-member"]);
    const assign = steps.find((s) => s.action === "assign-member");
    assert.equal(assign.userId, A);
    assert.equal(assign.role, "sales");
    assert.deepEqual(warnings, []);
  } finally {
    server.close();
  }
});

test("a member with no account is a warning; a member moving roles is only assigned, never demoted first", async () => {
  const { server, base } = await stubLibreChat({
    roles: { cs: { permissions: {} }, ops: { permissions: {} } },
    grants: {},
    members: { cs: [B] },
    users: new Map([[B, "bruno@acme.example.com"]]),
  });
  try {
    // bruno moves cs -> ops. The upstream POST to ops is what moves him; demoting him from
    // cs first would race the move. ghost never signed in: warning, no step.
    const tenant = tenantWith([
      { name: "cs", capabilities: {}, system: [], members: [] },
      { name: "ops", capabilities: {}, system: [], members: ["bruno@acme.example.com", "ghost@acme.example.com"] },
    ]);
    const { steps, warnings } = await buildPlan(tenant, base, "token");
    assert.ok(steps.some((s) => s.action === "assign-member" && s.role === "ops" && s.email === "bruno@acme.example.com"));
    assert.ok(!steps.some((s) => s.action === "remove-member"), "bruno is declared in ops: not demoted");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /ghost@acme.example.com has no account yet/);
  } finally {
    server.close();
  }
});

for (const [role, what] of [["PERSON", "a person account"], ["GUEST", "a guest account"]]) {
  test(`a listed address that has ${what} is given no role: only an invitation changes what it is`, async () => {
    const { server, base } = await stubLibreChat({
      roles: { ops: { permissions: {} }, [role]: { permissions: {} } },
      grants: {},
      members: { [role]: [B] },
      users: new Map([[B, "bruno@acme.example.com"]]),
    });
    try {
      const tenant = tenantWith([{ name: "ops", capabilities: {}, system: [], members: ["bruno@acme.example.com"] }]);
      const { steps, warnings } = await buildPlan(tenant, base, "token");
      assert.ok(!steps.some((step) => step.action.endsWith("-member")));
      assert.match(warnings.join("\n"), new RegExp(`bruno@acme.example.com has ${what}`));
    } finally {
      server.close();
    }
  });
}

test("the owner is never taken out of a role by a roster that does not list them: under company sign-in they are on none", async () => {
  const tenant = { ...tenantWith([{ name: "sales", capabilities: {}, system: [], members: [] }]), access: { owner: "Carla@acme.example.com", agents: "central", member: {} } };
  const { server, base } = await stubLibreChat({
    roles: { sales: { permissions: renderPermissions(tenant.roles[0], tenant) } },
    grants: { sales: [] },
    members: { sales: [C, D] },
    users: new Map([[C, "carla@acme.example.com"], [D, "dina@acme.example.com"]]),
  });
  try {
    const { steps, warnings } = await buildPlan(tenant, base, "token");
    assert.deepEqual(steps.map((s) => `${s.action}:${s.email}`), ["remove-member:dina@acme.example.com"], "only the person no roster names");
    assert.match(warnings[0], /leaving carla@acme\.example\.com in sales: the installation's owner is an administrator whatever a roster says/);
  } finally {
    server.close();
  }
});

test("an undeclared member of a declared role is removed; the syncing account is never removed", async () => {
  const tenant = tenantWith([{ name: "sales", capabilities: {}, system: [], members: [] }]);
  const { server, base } = await stubLibreChat({
    roles: { sales: { permissions: renderPermissions(tenant.roles[0], tenant) } },
    grants: { sales: [] },
    members: { sales: [C, D] },
    users: new Map([[C, "carla@acme.example.com"], [D, "dina@acme.example.com"]]),
  });
  try {
    const { steps, warnings } = await buildPlan(tenant, base, "token", "dina@acme.example.com");
    assert.deepEqual(steps.map((s) => `${s.action}:${s.email}`), ["remove-member:carla@acme.example.com"]);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /the syncing account itself/);
  } finally {
    server.close();
  }
});

test("buildPlan converges the USER document on the member's sections and leaves a default tenant's seeded one alone", async () => {
  const seeded = { AGENTS: { USE: true, CREATE: false }, SKILLS: { USE: true, CREATE: false }, SCHEDULES: { USE: true, CREATE: true }, MCP_SERVERS: { USE: true }, WEB_SEARCH: { USE: true }, MEMORIES: { USE: true, CREATE: true, UPDATE: true, READ: true }, SHARED_LINKS: { CREATE: false, SHARE: false, SHARE_PUBLIC: false }, PEOPLE_PICKER: { VIEW_USERS: false, VIEW_GROUPS: false, VIEW_ROLES: false } };
  const plain = tenantWith([]);
  const quiet = await stubLibreChat({ roles: { USER: { permissions: seeded } }, grants: {}, members: {}, users: new Map() });
  try {
    assert.deepEqual((await buildPlan(plain, quiet.base, "token")).steps, []);
  } finally {
    quiet.server.close();
  }
  const narrow = tenantWith([]);
  narrow.access.member.sections = ["files"];
  const loud = await stubLibreChat({ roles: { USER: { permissions: seeded } }, grants: {}, members: {}, users: new Map() });
  try {
    const { steps } = await buildPlan(narrow, loud.base, "token");
    assert.deepEqual(steps.map((s) => `${s.action}:${s.role}`), ["patch-permissions:USER"]);
    assert.deepEqual(steps[0].permissions.SKILLS, { USE: false, CREATE: false });
  } finally {
    loud.server.close();
  }
});

test("an admin: true role assigns its members to ADMIN and touches no grants there", async () => {
  const { server, base } = await stubLibreChat({
    roles: {},
    grants: { ADMIN: ["access:admin", "manage:users"] },
    members: { ADMIN: [A] },
    users: new Map([[A, "ana@acme.example.com"], [B, "bruno@acme.example.com"]]),
  });
  try {
    const tenant = tenantWith([{ name: "owners", admin: true, capabilities: {}, system: [], members: ["bruno@acme.example.com"] }]);
    const { steps } = await buildPlan(tenant, base, "token");
    assert.deepEqual(steps.map((s) => `${s.action}:${s.role}`).sort(), ["assign-member:ADMIN", "remove-member:ADMIN"]);
    assert.ok(!steps.some((s) => s.action === "grant" || s.action === "revoke" || s.action === "patch-permissions"), "ADMIN's own grants and permissions are never rewritten");
  } finally {
    server.close();
  }
});
