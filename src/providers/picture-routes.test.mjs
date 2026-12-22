import { test } from "node:test";
import assert from "node:assert/strict";
import { pictureRoutes } from "./picture-routes.mjs";
import { agentToolKeys } from "./model-providers.mjs";

const provider = (id, kind, extra = {}) => ({ id, kind, label: id, models: [{ id: "m" }], ...extra });
const tenantWith = (providers, residency) => ({ models: { providers, ...(residency ? { residency } : {}) }, voices: [] });

test("a picture goes to the person's ChatGPT plan first, then an OpenAI key, Azure, Vertex and a Gemini key", () => {
  const routes = pictureRoutes(
    tenantWith([
      provider("gemini", "google"),
      provider("vx", "vertex", { region: "europe-west1" }),
      provider("azure", "openai-compatible", { baseURL: "https://acme.openai.azure.example.com/openai/v1", credential: "AZURE_KEY", pictureModel: "pictures-eu" }),
      provider("chat", "openai-compatible", { baseURL: "https://llm.example.com/v1", credential: "OTHER_KEY" }),
      provider("key", "openai"),
      provider("claude-plan", "subscription", { service: "claude" }),
      provider("codex-plan", "subscription", { service: "codex" }),
    ]),
  );
  assert.deepEqual(routes.map((route) => [route.providerId, route.model]), [
    ["codex-plan", "gpt-image-2"],
    ["key", "gpt-image-2"],
    ["azure", "pictures-eu"],
    ["vx", "gemini-3.1-flash-image"],
    ["gemini", "gemini-3.1-flash-image"],
  ]);
  assert.equal(routes[2].keyEnv, "AZURE_KEY");
});

test("an EU installation makes pictures on Vertex's EU endpoint first, then its attested endpoint", () => {
  const routes = pictureRoutes(
    tenantWith([provider("azure", "openai-compatible", { baseURL: "https://acme.example.com/v1", credential: "AZURE_KEY", pictureModel: "pictures-eu" }), provider("vx", "vertex", { region: "europe-west1" })], "eu"),
  );
  assert.deepEqual(routes.map((route) => route.providerId), ["vx", "azure"]);
  assert.equal(routes[0].location, "eu");
});

test("only a voice with pictures holds the picture tool", () => {
  assert.deepEqual(agentToolKeys({ asks: false, pictures: false }, ["a_mcp_x"]), ["a_mcp_x"]);
  assert.deepEqual(agentToolKeys({ asks: true, pictures: true }, []), ["ask_user_question", "generate_picture"]);
});

test("a key with grants carries who may spend it on the picture model, the role model lists included", () => {
  const tenant = tenantWith([provider("key", "openai", { grants: [{ who: "ada@example.com", models: ["*"] }, { who: "role:finance", models: ["gpt-5"] }] })]);
  tenant.roles = [{ name: "design", models: ["key/gpt-image-2"] }];
  assert.deepEqual(pictureRoutes(tenant)[0].grants, ["ada@example.com", "role:design"]);
  assert.equal(pictureRoutes(tenantWith([provider("key", "openai")]))[0].grants, undefined);
});
