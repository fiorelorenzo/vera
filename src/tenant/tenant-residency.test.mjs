// `models.residency: eu`: what the loader refuses on an installation that promises its prompts stay in the EU, what it lets through, and what the doctor lists.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ANTHROPIC, BEDROCK, CHATGPT_PLAN, CLAUDE_PLAN, COMPAT, GOOGLE, OPENAI, VERTEX, serviceTenant } from "./tenant-service-models.fixture.mjs";
import { checkResidency } from "../cli/lib/doctor.mjs";

const BEDROCK_REF = "bedrock/eu.anthropic.claude-sonnet-4-5-20250929-v1:0";
const eu = (options) => serviceTenant({ residency: "eu", ...options });
const withModels = (provider, ids) => ({ ...provider, models: ids.map((id) => ({ id, label: id })) });
const ATTESTED = { ...COMPAT, residencyAttestation: "Mistral La Plateforme, EU endpoint, DPA of 2026-11-02" };

test("a Bedrock-only EU tenant, with the research model unset, loads and its services run on the EU profiles", () => {
  const tenant = eu({ providers: [BEDROCK], model: BEDROCK_REF, skills: BEDROCK_REF });
  assert.equal(tenant.models.residency, "eu");
  assert.equal(tenant.models.services.skills.model, BEDROCK_REF);
  assert.equal(tenant.models.services.research, undefined, "web research stays unavailable: no EU provider can search");
});

test("a tenant that declares no residency is not checked: a global profile, a US region and a direct vendor key all still load", () => {
  const providers = [withModels({ ...BEDROCK, region: "us-east-1" }, ["global.anthropic.claude-sonnet-5"]), OPENAI];
  assert.equal(serviceTenant({ providers, model: "bedrock/global.anthropic.claude-sonnet-5" }).models.residency, undefined);
});

test("a residency the file does not know is refused", () => {
  assert.throws(() => eu({ residency: "us", providers: [BEDROCK], model: BEDROCK_REF }), /residency/);
});

const REFUSED = [
  ["a global Bedrock profile", [withModels(BEDROCK, ["global.anthropic.claude-sonnet-5"])], "bedrock/global.anthropic.claude-sonnet-5", /"global\.anthropic\.claude-sonnet-5", a global inference profile that may run in any region/],
  ["a us. Bedrock profile", [withModels(BEDROCK, ["us.anthropic.claude-sonnet-5"])], "bedrock/us.anthropic.claude-sonnet-5", /not an eu\. inference profile/],
  ["a bare Bedrock model id", [withModels(BEDROCK, ["anthropic.claude-sonnet-5"])], "bedrock/anthropic.claude-sonnet-5", /not an eu\. inference profile/],
  ["a US AWS region", [{ ...BEDROCK, region: "us-east-1" }], BEDROCK_REF, /region "us-east-1", which is not an EU AWS region/],
  ["the region \"eu\" on Bedrock (not an AWS region)", [{ ...BEDROCK, region: "eu" }], BEDROCK_REF, /region "eu", which is not an EU AWS region/],
  ["an inference profile ARN outside the EU", [{ ...BEDROCK, inferenceProfileArn: "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc" }], BEDROCK_REF, /inferenceProfileArn outside an EU AWS region/],
  ["Vertex in a US location", [{ ...VERTEX, region: "us-east5" }], "vertex/claude-haiku-4-5", /location "us-east5", which is not "eu" or a europe-\* location/],
  ["Vertex in the global location", [{ ...VERTEX, region: "global" }], "vertex/claude-haiku-4-5", /location "global"/],
  ["a direct Anthropic provider", [ANTHROPIC], "anthropic/claude-sonnet-5", /provider "anthropic" \(anthropic\) sends prompts to a vendor API that offers no EU residency/],
  ["a direct OpenAI provider", [OPENAI], "openai/gpt-5", /provider "openai" \(openai\) sends prompts to a vendor API/],
  ["a direct Google provider", [GOOGLE], "google/gemini-2.5-pro", /provider "google" \(google\) sends prompts to a vendor API/],
  ["a Claude plan", [CLAUDE_PLAN], "claude-plan/claude-sonnet-4-6", /spends a person's plan/],
  ["a ChatGPT plan", [CHATGPT_PLAN], "chatgpt-plan/gpt-5-codex", /spends a person's plan/],
  ["an openai-compatible endpoint with no attestation", [COMPAT], "local/qwen-3", /loads it only with a residencyAttestation/],
];
for (const [name, providers, model, message] of REFUSED) {
  test(`models.residency: eu refuses ${name}`, () => {
    assert.throws(() => eu({ providers, model }), message);
  });
}

test("a service model (translation, skills, research) on a provider that leaves the EU is refused even when the chat runs on Bedrock", () => {
  const base = { providers: [BEDROCK, OPENAI], model: BEDROCK_REF };
  for (const service of ["translation", "skills", "research"]) {
    assert.throws(() => eu({ ...base, [service]: "openai/gpt-5" }), /provider "openai" \(openai\) sends prompts to a vendor API/, service);
  }
  assert.throws(() => eu({ providers: [BEDROCK, CLAUDE_PLAN], model: BEDROCK_REF, research: "claude-plan/claude-sonnet-4-6" }), /spends a person's plan/, "research on a plan is refused: web research stays unavailable");
  assert.throws(() => eu({ providers: [BEDROCK], model: BEDROCK_REF, research: BEDROCK_REF }), /services\.research needs a model on a provider with a native search tool/, "Bedrock cannot search");
  assert.doesNotThrow(() => serviceTenant({ ...base, translation: "openai/gpt-5" }), "without the declaration the same file loads");
});

test("an openai-compatible endpoint loads under residency only with the operator's written attestation, and a service may run on it", () => {
  const tenant = eu({ providers: [BEDROCK, ATTESTED], model: BEDROCK_REF, translation: "local/qwen-3" });
  assert.equal(tenant.models.providers[1].residencyAttestation, ATTESTED.residencyAttestation);
  assert.equal(tenant.models.services.translation.model, "local/qwen-3");
  assert.throws(() => eu({ providers: [BEDROCK, { ...ATTESTED, residencyAttestation: "" }], model: BEDROCK_REF }), /residencyAttestation/, "an empty statement is no statement");
});

test("an attestation on a kind whose residency the file can read is refused: it would pass for a check that was never made", () => {
  assert.throws(() => eu({ providers: [{ ...BEDROCK, residencyAttestation: "trust me" }], model: BEDROCK_REF }), /does not take a residencyAttestation/);
});

test("Vertex in `eu` and in a europe-* location, and Bedrock in each EU region, load", () => {
  for (const region of ["eu", "europe-west4"]) assert.equal(eu({ providers: [{ ...VERTEX, region }], model: "vertex/claude-haiku-4-5" }).models.providers[0].region, region);
  for (const region of ["eu-west-1", "eu-central-1", "eu-north-1", "eu-south-2"]) assert.equal(eu({ providers: [{ ...BEDROCK, region }], model: BEDROCK_REF }).models.providers[0].region, region);
});

test("the doctor row: skipped with no residency, a pass naming nothing when no endpoint is attested, and a list of what is attested otherwise", () => {
  assert.deepEqual(checkResidency(serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5" })), { name: "residency", status: "skipped", reason: "models.residency is not set" });
  const bedrockOnly = checkResidency(eu({ providers: [BEDROCK], model: BEDROCK_REF }));
  assert.equal(bedrockOnly.status, "pass");
  assert.match(bedrockOnly.reason, /nothing rests on an attestation/);
  const attested = checkResidency(eu({ providers: [BEDROCK, ATTESTED], model: BEDROCK_REF }));
  assert.equal(attested.status, "pass");
  assert.match(attested.reason, /local \(openai-compatible\) "Mistral La Plateforme, EU endpoint, DPA of 2026-11-02"/);
  assert.deepEqual(attested.attested, [{ id: "local", kind: "openai-compatible", attestation: ATTESTED.residencyAttestation }]);
});
