// Test helpers: turn a loaded fixture tenant (`tenant.homebase.fixture.yaml`: one anthropic provider "claude") into
// a tenant on another provider, in memory. The loader is not run again, so a helper only has to leave the tenant the way
// the loader would have: every model reference names a provider and a model it lists, and every credential a provider
// uses is declared.

export const BEDROCK_MODEL_IDS = ["eu.anthropic.claude-sonnet-5", "eu.anthropic.claude-haiku-4-5", "eu.anthropic.claude-opus-5"];

/** Points every model reference of `tenant` (routing, services, every voice) at `ref`; the cheaper services (translation, titles) at `titlesRef` when given. */
export function pointModelsAt(tenant, ref, titlesRef = ref) {
  tenant.models.routing = { chat: ref, memoryAgent: titlesRef };
  tenant.models.services = { translation: { model: titlesRef }, titles: { model: titlesRef } };
  for (const voice of tenant.voices) voice.model = ref;
}

/** The fixture's models, behind a direct Anthropic key (`claude` stays the provider id, so every reference still holds). */
export function useAnthropic(tenant) {
  tenant.models.providers = [{ ...tenant.models.providers[0], kind: "anthropic" }];
  tenant.credentials = { ...tenant.credentials, ANTHROPIC_API_KEY: "anthropic.key" };
  return tenant;
}

/** The fixture's models, through Vertex in `region` (`claude` stays the provider id). */
export function useVertex(tenant, region = "eu") {
  tenant.models.providers = [{ ...tenant.models.providers[0], kind: "vertex", region }];
  tenant.credentials = { ...tenant.credentials, GOOGLE_SERVICE_KEY_FILE: "gcp.json" };
  return tenant;
}

/** Acme's closed EU model list behind Bedrock in `eu-west-1`, with `extras` (`guardrail`, `inferenceProfileArn`) on the provider. */
export function useBedrock(tenant, extras = {}) {
  tenant.models.providers = [{ id: "bedrock", kind: "bedrock", label: "AWS Bedrock", region: "eu-west-1", models: BEDROCK_MODEL_IDS.map((id) => ({ id, label: id })), ...extras }];
  pointModelsAt(tenant, `bedrock/${BEDROCK_MODEL_IDS[0]}`, `bedrock/${BEDROCK_MODEL_IDS[1]}`);
  return tenant;
}
