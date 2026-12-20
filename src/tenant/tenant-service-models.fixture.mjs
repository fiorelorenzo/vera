// Test helper: the homebase fixture re-pointed at the providers a test names, loaded through the real loader, so a service
// test (translation, the websearch tool) runs against a tenant the schema accepted.
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant } from "./tenant.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

export const ANTHROPIC = { id: "anthropic", kind: "anthropic", label: "Anthropic", models: [{ id: "claude-haiku-4-5", label: "Haiku" }, { id: "claude-sonnet-5", label: "Sonnet" }] };
export const OPENAI = { id: "openai", kind: "openai", label: "OpenAI", models: [{ id: "gpt-5-mini", label: "GPT-5 mini" }, { id: "gpt-5", label: "GPT-5" }] };
export const GOOGLE = { id: "google", kind: "google", label: "Google", models: [{ id: "gemini-2.5-flash", label: "Flash" }, { id: "gemini-2.5-pro", label: "Pro" }] };
export const COMPAT = { id: "local", kind: "openai-compatible", label: "Local", credential: "LOCAL_LLM_KEY", baseURL: "https://llm.example.test/v1", models: [{ id: "qwen-3", label: "Qwen 3" }] };
// On the host's instance role (no credential); an EU inference profile, the region a real AWS region (the schema's own fixture uses `eu`, which a signed call refuses).
export const BEDROCK = { id: "bedrock", kind: "bedrock", label: "Bedrock", region: "eu-west-1", models: [{ id: "eu.anthropic.claude-haiku-4-5-20251001-v1:0", label: "Haiku" }, { id: "eu.anthropic.claude-sonnet-4-5-20250929-v1:0", label: "Sonnet" }] };
export const VERTEX = { id: "vertex", kind: "vertex", label: "Vertex", region: "eu", models: [{ id: "claude-haiku-4-5", label: "Haiku" }] };
export const CLAUDE_PLAN = { id: "claude-plan", kind: "subscription", service: "claude", label: "Claude plan", models: [{ id: "claude-sonnet-4-6", label: "Sonnet 4.6" }, { id: "claude-haiku-4-5", label: "Haiku 4.5" }] };
export const CHATGPT_PLAN = { id: "chatgpt-plan", kind: "subscription", service: "codex", label: "ChatGPT plan", models: [{ id: "gpt-5-codex", label: "GPT-5 Codex" }] };

const CREDENTIALS = { ANTHROPIC_API_KEY: "anthropic.key", OPENAI_API_KEY: "openai.key", GOOGLE_KEY: "google.key", LOCAL_LLM_KEY: "local.key", GOOGLE_SERVICE_KEY_FILE: "vertex.json" };

/**
 * @param {object} options
 * @param {object[]} options.providers - the registry; every provider's credential is declared.
 * @param {string} options.model - the reference every voice and the chat route use, and the default of the translation and title services.
 * @param {string | false} [options.translation] - `models.services.translation.model` (default `model`; `false` sets none).
 * @param {string} [options.research] - `models.services.research.model` (default none).
 * @param {object} [options.researchLimits] - `models.services.research.limits` (default none).
 * @param {string} [options.skills] - `models.services.skills.model` (default none).
 * @param {string} [options.residency] - `models.residency` (default none).
 * @param {object} [options.extra] - top-level blocks of the tenant file merged as written (a test of what the schema refuses).
 */
export function serviceTenant({ providers, model, translation, research, researchLimits, skills, residency, extra }) {
  const doc = parseYaml(readFileSync(join(HERE, "tenant.homebase.fixture.yaml"), "utf8"));
  Object.assign(doc.credentials, CREDENTIALS);
  // A `subscription` provider is served by the subscription proxy, which the tenant loader requires the flag for.
  if (providers.some((provider) => provider.kind === "subscription")) doc.features = { ...doc.features, subscriptionProxy: true };
  doc.models = {
    ...doc.models,
    ...(residency ? { residency } : {}),
    providers,
    routing: { chat: model, memoryAgent: model },
    titles: { ...doc.models.titles },
    services: {
      titles: { model },
      ...(translation === false ? {} : { translation: { model: translation ?? model } }),
      ...(research ? { research: { model: research, ...(researchLimits ? { limits: researchLimits } : {}) } } : {}),
      ...(skills ? { skills: { model: skills } } : {}),
    },
  };
  for (const voice of doc.voices) voice.model = model;
  Object.assign(doc, extra);
  const dir = mkdtempSync(join(tmpdir(), "service-models-test-"));
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(doc));
  try {
    return loadTenant(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
