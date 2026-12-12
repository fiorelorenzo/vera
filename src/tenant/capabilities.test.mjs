import { test } from "node:test";
import assert from "node:assert/strict";
import { ALL, CAPABILITIES, SECTIONS, accessOf, agentMode, can, canPickVoice, canSee, canUseConnector, canUseRepo, canUseVoice, grantsOf, normalizeEmail, ownerEmail, roleOf, sectionsOf } from "./capabilities.mjs";

// A tenant-shaped object: the module reads `access`, `roles` and nothing else, so it needs no schema.
const team = (overrides = {}) => ({
  access: { owner: "Owner@Example.com", member: { grants: [], voices: [ALL], connectors: [ALL] }, ...overrides.access },
  roles: [
    { name: "ops", admin: true, members: ["boss@example.com"], grants: [] },
    { name: "sales", members: ["Sam@Example.com"], grants: ["dispatch.use"], voices: ["support"], connectors: ["crm"] },
  ],
  ...overrides.rest,
});

test("the vocabulary is closed and an unknown capability is a bug, not a no", () => {
  assert.deepEqual([...CAPABILITIES], ["settings.read", "settings.write", "credentials.write", "users.manage", "dispatch.use", "browser.use", "skills.create", "connectors.add_supported", "connectors.add_custom", "browsers.add", "repositories.add", "secrets.write"]);
  assert.throws(() => can(team(), "x@example.com", "settings.reed"), /unknown capability/);
});

test("the owner and the members of the admin role hold everything; a declared role holds its grants; the rest are members with none", () => {
  const tenant = team();
  assert.equal(roleOf(tenant, "owner@example.com").kind, "admin");
  assert.equal(roleOf(tenant, " OWNER@example.com ").kind, "admin", "emails compare case-insensitively");
  assert.equal(roleOf(tenant, "boss@example.com").kind, "admin");
  assert.deepEqual(grantsOf(tenant, "boss@example.com"), [...CAPABILITIES]);
  assert.deepEqual(grantsOf(tenant, "sam@example.com"), ["dispatch.use", "repositories.add"]);
  assert.equal(roleOf(tenant, "sam@example.com").name, "sales");
  assert.deepEqual(grantsOf(tenant, "nobody@example.com"), []);
  assert.deepEqual(grantsOf(tenant, undefined), []);
});

test("a member cannot reach Settings or dispatch; an admin can", () => {
  const tenant = team();
  for (const capability of CAPABILITIES) {
    assert.equal(can(tenant, "member@example.com", capability), false, `member ${capability}`);
    assert.equal(can(tenant, "owner@example.com", capability), true, `owner ${capability}`);
  }
  assert.equal(can(tenant, { email: "sam@example.com", userId: "u2" }, "dispatch.use"), true, "an identity object works as well as an email");
  assert.equal(can(tenant, "sam@example.com", "settings.read"), false);
});

test("skills.create is off for a member and a role until it is granted, and on for an administrator (LOR-708)", () => {
  const tenant = team({ rest: { roles: [{ name: "ops", admin: true, members: ["boss@example.com"], grants: [] }, { name: "writers", members: ["wren@example.com"], grants: ["skills.create"] }] } });
  assert.equal(can(tenant, "nobody@example.com", "skills.create"), false);
  assert.equal(can(tenant, "wren@example.com", "skills.create"), true);
  assert.equal(can(tenant, "boss@example.com", "skills.create"), true);
  assert.equal(can(tenant, "owner@example.com", "skills.create"), true);
});

// LOR-770: the roles of an installation as they were before the three additions were capabilities of their own. Nobody may lose what they could do.
test("an installation's roles from before the additions keep every addition they could make, and gain nothing else", () => {
  const before = {
    access: { owner: "owner@example.com", member: { grants: ["browser.use", "dispatch.use"], voices: [ALL], connectors: [ALL] } },
    roles: [
      { name: "admins", admin: true, members: ["boss@example.com"], grants: [] },
      { name: "editors", members: ["ed@example.com"], grants: ["settings.read", "settings.write", "credentials.write"] },
      { name: "browsing", members: ["bea@example.com"], grants: ["settings.read", "browser.use"] },
      { name: "readers", members: ["rae@example.com"], grants: ["settings.read", "users.manage", "dispatch.use", "skills.create"] },
    ],
  };
  const additions = (who) => grantsOf(before, who).filter((capability) => ["connectors.add_supported", "connectors.add_custom", "browsers.add"].includes(capability));
  assert.deepEqual(additions("owner@example.com"), ["connectors.add_supported", "connectors.add_custom", "browsers.add"]);
  assert.deepEqual(additions("boss@example.com"), ["connectors.add_supported", "connectors.add_custom", "browsers.add"]);
  assert.deepEqual(additions("ed@example.com"), ["connectors.add_supported", "connectors.add_custom", "browsers.add"], "settings.write held every addition");
  assert.deepEqual(additions("bea@example.com"), ["browsers.add"], "browser.use held making a profile, and only that");
  assert.deepEqual(additions("anyone@example.com"), ["browsers.add"], "so does the built-in member role here, through its browser.use");
  assert.deepEqual(additions("rae@example.com"), []);
  // The grants themselves are not widened: what a role listed is all it holds besides the additions.
  assert.deepEqual(grantsOf(before, "ed@example.com").filter((c) => !c.includes(".add")), ["settings.read", "settings.write", "credentials.write"]);
  assert.deepEqual(grantsOf(before, "bea@example.com").filter((c) => !c.includes(".add")), ["settings.read", "browser.use"]);
});

test("an addition can be granted alone, and holds nothing else", () => {
  const tenant = team({ rest: { roles: [{ name: "adders", members: ["ann@example.com"], grants: ["connectors.add_supported"] }, { name: "custom", members: ["cy@example.com"], grants: ["connectors.add_custom"] }] } });
  assert.deepEqual(grantsOf(tenant, "ann@example.com"), ["connectors.add_supported"]);
  assert.deepEqual(grantsOf(tenant, "cy@example.com"), ["connectors.add_custom"]);
  assert.equal(can(tenant, "ann@example.com", "settings.write"), false);
});

// LOR-940
test("dispatch.use holds repositories.add, and nothing else does", () => {
  const tenant = team({ rest: { roles: [{ name: "sales", members: ["sam@example.com"], grants: ["dispatch.use"] }, { name: "adders", members: ["ann@example.com"], grants: ["repositories.add"] }, { name: "ed", members: ["ed@example.com"], grants: ["settings.write"] }] } });
  assert.equal(can(tenant, "sam@example.com", "repositories.add"), true, "sales holds dispatch.use");
  assert.equal(can(tenant, "ann@example.com", "repositories.add"), true);
  assert.equal(can(tenant, "ann@example.com", "dispatch.use"), false, "the addition alone starts no run");
  assert.equal(can(tenant, "ed@example.com", "repositories.add"), false, "settings.write shares repositories, it does not add one's own");
  assert.equal(can(tenant, "nobody@example.com", "repositories.add"), false);
  assert.equal(can(tenant, "owner@example.com", "repositories.add"), true);
});

test("a personal repository is offered to its owners alone, an administrator included; a leaving folder to nobody", () => {
  const tenant = team();
  tenant.dispatch = {
    repos: [
      { url: "https://github.com/acme/mine", owners: ["sam@example.com"] },
      { url: "https://github.com/acme/team", roles: ["sales"] },
      { url: "https://github.com/acme/open" },
    ],
  };
  assert.equal(canUseRepo(tenant, "SAM@example.com", "mine"), true);
  assert.equal(canUseRepo(tenant, "owner@example.com", "mine"), false, "the owner of the installation is not offered it");
  assert.equal(canUseRepo(tenant, "boss@example.com", "mine"), false, "nor is an administrator");
  assert.equal(canUseRepo(tenant, "nobody@example.com", "mine"), false);
  assert.equal(canUseRepo(tenant, null, "mine"), true, "the host itself is");
  assert.equal(canUseRepo(tenant, "boss@example.com", "team"), true);
  assert.equal(canUseRepo(tenant, "nobody@example.com", "team"), false);
  assert.equal(canUseRepo(tenant, "nobody@example.com", "open"), true);
  assert.equal(canUseRepo(tenant, "nobody@example.com", "hand-placed"), true, "a folder with no entry is everyone's, as before");
  const leaving = new Set(["mine", "open", "hand-placed"]);
  for (const who of ["sam@example.com", "owner@example.com", "nobody@example.com", null]) {
    for (const name of leaving) assert.equal(canUseRepo(tenant, who, name, { leaving }), false, `${who} ${name}`);
  }
  assert.equal(canUseRepo(tenant, "boss@example.com", "team", { leaving }), true);
});

test("the built-in member role takes its grants from access.member", () => {
  const tenant = team({ access: { member: { grants: ["browser.use"], voices: ["chat"], connectors: ["crm"] } } });
  assert.equal(can(tenant, "anyone@example.com", "browser.use"), true);
  assert.equal(can(tenant, "anyone@example.com", "dispatch.use"), false);
  assert.deepEqual(accessOf(tenant, "anyone@example.com").voices, ["chat"]);
});

test("voices and connectors are lists of ids, and the admin gets every one", () => {
  const tenant = team();
  assert.equal(canUseVoice(tenant, "sam@example.com", "support"), true);
  assert.equal(canUseVoice(tenant, "sam@example.com", "chat"), false);
  assert.equal(canUseConnector(tenant, "sam@example.com", "crm"), true);
  assert.equal(canUseConnector(tenant, "sam@example.com", "dispatch"), false);
  assert.equal(canUseVoice(tenant, "owner@example.com", "chat"), true);
  assert.equal(canUseConnector(tenant, "nobody@example.com", "dispatch"), true, "the built-in member role defaults to every connector");
});

test("the voice picker is a switch of the role that lists the person, off unless it says so; the member role's covers everyone in no role (LOR-761)", () => {
  const tenant = team({ access: { member: { voicePicker: false } }, rest: { roles: [{ name: "ops", admin: true, members: ["boss@example.com", "owner@example.com"], voicePicker: true }, { name: "sales", members: ["Sam@Example.com"], voicePicker: true }, { name: "support", members: ["lia@example.com"] }] } });
  assert.equal(canPickVoice(tenant, "owner@example.com"), true, "the owner, listed in the administrator role, follows its switch");
  assert.equal(canPickVoice(tenant, "boss@example.com"), true);
  assert.equal(canPickVoice(tenant, "SAM@example.com"), true);
  assert.equal(canPickVoice(tenant, "lia@example.com"), false);
  assert.equal(canPickVoice(tenant, "nobody@example.com"), false);
  assert.equal(canPickVoice(tenant, undefined), false);
  assert.equal(accessOf(tenant, "sam@example.com").voicePicker, true);
  const open = team({ access: { member: { voicePicker: true } } });
  assert.equal(canPickVoice(open, "nobody@example.com"), true);
  assert.equal(canPickVoice(open, "sam@example.com"), false, "a declared role that says nothing is off, whatever the member role says");
  assert.equal(canPickVoice({}, "x@example.com"), false);
});

test("a tenant with no access block holds nothing, and emails normalise", () => {
  assert.equal(can({}, "x@example.com", "dispatch.use"), false);
  assert.equal(can({}, undefined, "browser.use"), false);
  assert.equal(ownerEmail({}), null);
  assert.equal(normalizeEmail(" A@B.co "), "a@b.co");
});

test("dispatch.use and browser.use are role-based whatever the sign-in: only the owner and a role that grants them hold them", () => {
  for (const kind of ["email-only", "google-sso"]) {
    const tenant = { ...team(), auth: { kind } };
    assert.equal(can(tenant, "owner@example.com", "dispatch.use"), true, kind);
    assert.equal(can(tenant, "colleague@example.com", "dispatch.use"), false, kind);
    assert.equal(can(tenant, "sam@example.com", "dispatch.use"), true, kind);
    assert.equal(can(tenant, undefined, "browser.use"), false, kind);
  }
});

// --- sections (LOR-696) and where agents are made (LOR-695) ------------------------------------------------------

const sectioned = (agents = "central") =>
  team({
    access: { agents, member: { grants: [], voices: [ALL], connectors: [ALL], sections: ["skills", "files"] } },
    rest: {
      roles: [
        { name: "ops", admin: true, members: ["boss@example.com"], grants: [] },
        { name: "sales", members: ["Sam@Example.com"], grants: [], sections: ["agents", "schedules", "connections"] },
        { name: "support", members: ["lia@example.com"], grants: [] },
        { name: "narrow", members: ["nina@example.com"], grants: [], sections: [] },
      ],
    },
  });

test("the section vocabulary is closed, in the rail's order, and an unknown section is a bug", () => {
  assert.deepEqual([...SECTIONS], ["agents", "skills", "schedules", "files", "connections", "artifacts", "memory", "approvals"]);
  assert.throws(() => canSee(sectioned(), "sam@example.com", "billing"), /unknown section/);
});

test("an installation that names no sections shows every person every section, which is what it showed before the list existed", () => {
  const plain = team();
  for (const who of ["owner@example.com", "boss@example.com", "sam@example.com", "nobody@example.com", undefined]) {
    assert.deepEqual([...sectionsOf(plain, who)], SECTIONS.filter((s) => s !== "agents"), `${who}: everything but the builder, which central closes`);
  }
  assert.deepEqual([...sectionsOf({ ...plain, access: { ...plain.access, agents: "personal" } }, "nobody@example.com")], [...SECTIONS]);
  assert.deepEqual([...sectionsOf({}, "x@example.com")], SECTIONS.filter((s) => s !== "agents"), "a tenant with no access block at all");
});

test("the owner and the admin role see every section; a declared role its own list; everyone else the member role's", () => {
  const tenant = sectioned("personal");
  assert.deepEqual([...sectionsOf(tenant, "owner@example.com")], [...SECTIONS]);
  assert.deepEqual([...sectionsOf(tenant, "boss@example.com")], [...SECTIONS]);
  assert.deepEqual([...sectionsOf(tenant, "sam@example.com")], ["agents", "schedules", "connections"], "in the rail's order, not the file's");
  assert.deepEqual([...sectionsOf(tenant, "lia@example.com")], [...SECTIONS], "a declared role with no list sees every section");
  assert.deepEqual([...sectionsOf(tenant, "nina@example.com")], [], "an empty list is chats only");
  assert.deepEqual([...sectionsOf(tenant, "anyone@example.com")], ["skills", "files"]);
  assert.equal(canSee(tenant, "anyone@example.com", "memory"), false);
  assert.equal(canSee(tenant, "anyone@example.com", "files"), true);
  assert.equal(canSee(tenant, undefined, "skills"), true, "an unknown person is a member");
});

test("central: nobody has the builder, the owner and the administrators included; personal gives it to the roles that hold the section", () => {
  const central = sectioned("central");
  assert.equal(agentMode(central), "central");
  for (const who of ["owner@example.com", "boss@example.com", "sam@example.com", "lia@example.com"]) assert.equal(canSee(central, who, "agents"), false, who);
  const personal = sectioned("personal");
  assert.equal(agentMode(personal), "personal");
  assert.equal(canSee(personal, "owner@example.com", "agents"), true);
  assert.equal(canSee(personal, "sam@example.com", "agents"), true);
  assert.equal(canSee(personal, "anyone@example.com", "agents"), false, "the member role lists no agents");
  assert.equal(agentMode({ access: { agents: "whatever" } }), "central", "anything but personal is central");
});

test("the installation's own services follow their capability or section, never a role's connectors list", () => {
  const servers = [
    { name: "dispatch" },
    { name: "watch" },
    { name: "skills" },
    { name: "artifacts" },
    { name: "crm" },
  ];
  const tenant = team({ rest: { servers } });
  // sales lists only crm: it still reaches dispatch by its dispatch.use, and watch because nothing governs it
  for (const name of ["dispatch", "watch", "skills", "artifacts", "crm"]) assert.equal(canUseConnector(tenant, "sam@example.com", name), true, `sam ${name}`);
  // a member lists everything and holds no dispatch.use: dispatch is refused, the rest is reached
  assert.equal(canUseConnector(tenant, "nobody@example.com", "dispatch"), false);
  assert.equal(canUseConnector(tenant, "nobody@example.com", "watch"), true);
  // a section the role leaves out closes its service
  const narrowed = team({ rest: { servers, roles: [{ name: "sales", members: ["sam@example.com"], grants: ["dispatch.use"], voices: [ALL], connectors: ["crm"], sections: ["files"] }] } });
  assert.equal(canUseConnector(narrowed, "sam@example.com", "skills"), false);
  assert.equal(canUseConnector(narrowed, "sam@example.com", "artifacts"), false);
  assert.equal(canUseConnector(narrowed, "sam@example.com", "dispatch"), true);
  // a connector stays governed by the role's list
  assert.equal(canUseConnector(narrowed, "sam@example.com", "crm"), true);
  assert.equal(canUseConnector(tenant, "nobody@example.com", "crm"), true, "the member role lists every connector");
});

// LOR-1122: a voice and its connectors that belong to one person are that person's alone, administrators included.
test("a voice and a server with an owner are held by that person only, whatever role anyone holds", () => {
  const tenant = team({ rest: { voices: [{ id: "chat" }, { id: "mine", owner: "Boss@Example.com" }], servers: [{ name: "crm" }, { name: "boss-notes", owner: "boss@example.com" }] } });
  tenant.roles[0].members.push("second@example.com");
  assert.equal(canUseVoice(tenant, "boss@example.com", "mine"), true);
  assert.equal(canUseConnector(tenant, "boss@example.com", "boss-notes"), true);
  for (const other of ["second@example.com", "owner@example.com", "sam@example.com", "nobody@example.com", undefined]) {
    assert.equal(canUseVoice(tenant, other, "mine"), false, `${other} voice`);
    assert.equal(canUseConnector(tenant, other, "boss-notes"), false, `${other} connector`);
  }
  assert.equal(canUseVoice(tenant, "second@example.com", "chat"), true, "a shared voice stays everyone's");
  assert.equal(canUseConnector(tenant, "second@example.com", "crm"), true);
  assert.equal(canUseVoice(tenant, "boss@example.com", "mine"), true, "the owner keeps it even where a role's list leaves it out");
});
