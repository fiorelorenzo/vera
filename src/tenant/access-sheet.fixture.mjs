// The tenants the committed answer sheets are of (`access-sheet.test.mjs`): the fixture files of the repository, and a generated one that reaches what no file does,
// every grant alone on a role, lists left out and lists left empty (the loader refuses an empty `voices` or `connectors`; the rule reads one as every one).
// Each email is its role's.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CAPABILITIES, SECTIONS } from "./capabilities.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "../..");

/** `<sheet name>`: the tenant file it is of. */
export const FIXTURE_FILES = Object.freeze({
  example: join(HERE, "tenant.example.yaml"),
  acme: join(HERE, "tenant.acme.fixture.yaml"),
  homebase: join(HERE, "tenant.homebase.fixture.yaml"),
  "shipped-example": join(REPO, "examples/tenants/example/tenant.yaml"),
  oidc: join(REPO, "tools/oidc/tenant.oidc.yaml"),
});

const at = (name) => `${name}@example.com`;
const role = (name, fields = {}) => ({ name, members: [at(name)], capabilities: {}, system: [], ...fields });
/** A role that holds one thing and nothing by leaving a list out. */
const bare = (name, fields) => role(name, { grants: [], voices: ["alpha"], connectors: ["tracker"], sections: [], models: [], ...fields });
const local = (name, fields = {}) => ({ name, transport: { kind: "streamable-http", url: "http://127.0.0.1:9/mcp" }, ...fields });

/** The generated tenant. `access` is laid over its access block, for the installation-wide switches. */
export function generatedTenant(access = {}) {
  return {
    id: "generated",
    features: { memory: true },
    access: {
      owner: at("owner"),
      ownerUserId: "u-owner",
      agents: "personal",
      ownAccounts: "by-permission",
      member: { grants: ["sharing"], voices: ["alpha"], connectors: ["tracker", "dispatch"], sections: ["files", "artifacts"], models: ["keyed/mini"], voicePicker: false },
      ...access,
    },
    roles: [
      role("boss", { admin: true, voicePicker: true, grants: [], voices: ["*"], connectors: ["*"], models: [] }),
      ...CAPABILITIES.map((capability) => bare(`only-${capability}`, { grants: [capability] })),
      ...SECTIONS.map((section) => bare(`section-${section}`, { sections: [section] })),
      role("unset"),
      role("empty", { grants: [], voices: [], connectors: [], sections: [], models: [] }),
      // The owner is listed here too: an administrator whatever it says, who still follows its picker switch.
      role("rich", {
        members: [at("rich"), at("owner")],
        grants: ["browser.use", "settings.write"],
        voices: ["alpha", "beta"],
        connectors: ["tracker", "notes", "websearch"],
        sections: ["agents", "skills", "memory"],
        models: ["keyed/small", "keyed/big"],
        voicePicker: true,
        capabilities: { AGENTS: ["USE", "CREATE"], MEMORIES: ["USE"] },
        system: ["access:admin", "read:users"],
      }),
    ],
    voices: [{ id: "alpha" }, { id: "beta" }, { id: "private", owner: at("rich") }],
    servers: [
      local("tracker"),
      local("notes"),
      local("mine", { owner: at("rich") }),
      local("dispatch"),
      local("escalation"),
      local("skills"),
      local("artifacts"),
      local("watch"),
      local("pages"),
      local("workspace"),
      local("websearch"),
      local("hindsight", { memory: "personal", identity: "generated" }),
    ],
    models: {
      providers: [
        {
          id: "keyed",
          kind: "anthropic",
          models: [{ id: "mini" }, { id: "small" }, { id: "big" }, { id: "granted" }],
          grants: [
            { who: at("unset"), models: ["big"] },
            { who: "role:empty", models: ["*"] },
            { who: "role:member", models: ["granted"] },
          ],
        },
        { id: "plan", kind: "subscription", models: [{ id: "big" }] },
      ],
    },
    secrets: {
      own: { class: "personal", owner: at("rich"), grants: [{ mode: "ask" }] },
      "for-members": { class: "shared", roles: ["member"], grants: [{ surface: "sandbox" }] },
      "for-two": { class: "shared", roles: ["rich", "unset"], grants: [{ role: "rich", mode: "ask" }, { person: at("unset"), surface: "machine:laptop" }] },
      "for-admins": { class: "shared", roles: ["admin", "boss"], grants: [{}] },
    },
    inbox: { senders: [] },
  };
}

/** `<sheet name>`: the tenant object it is of. The second is an installation from before the account permissions, with agents central. */
export const GENERATED = Object.freeze({
  generated: () => generatedTenant(),
  "generated-before": () => generatedTenant({ agents: "central", ownAccounts: undefined, member: {} }),
});
