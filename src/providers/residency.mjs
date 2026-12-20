// EU residency (`models.residency: eu`): what a provider must be for a tenant that promises its model traffic stays in the EU.
// Pure: no I/O. The schema calls `residencyIssues` per provider, the doctor lists `attestedProviders`.
//
// What Vera can prove from the file: a Bedrock id is an `eu.` inference profile and the region an EU AWS region, a Vertex location is `eu`
// or a European one. What it cannot prove (an `openai-compatible` endpoint, later Azure) it takes from the operator's written
// attestation (`providers[].residencyAttestation`). A direct vendor API or a plan offers no EU pinning here and is refused.

export const RESIDENCY_VALUES = ["eu"];

/** AWS regions in the EU (the partition's `eu-*` names; `eu` alone is not one). */
export const EU_AWS_REGION = /^eu-(central|west|north|south)-\d+$/;
/** Google Cloud locations in the EU: the `eu` multi-region or a `europe-*` location. */
export const EU_VERTEX_LOCATION = /^(eu|europe-[a-z]+\d+)$/;

/** Kinds that take the operator's attestation: the ones whose residency lives in the endpoint, not in a field Vera reads. */
export const ATTESTABLE_KINDS = ["openai-compatible"];

const DIRECT_KINDS = ["anthropic", "openai", "google"];

/**
 * The reasons `provider` cannot sit on an EU installation, each a sentence naming the provider and the way out; `[]` when it can.
 * @returns {{ path: (string | number)[], message: string }[]} paths are relative to the provider.
 */
export function residencyIssues(provider) {
  const label = `provider "${provider.id}" (${provider.kind})`;
  const out = [];
  const bad = (path, message) => out.push({ path, message });
  if (DIRECT_KINDS.includes(provider.kind)) {
    bad(["kind"], `${label} sends prompts to a vendor API that offers no EU residency here, so models.residency: eu refuses it; use bedrock with eu. inference profiles, or vertex in an EU location`);
  } else if (provider.kind === "subscription") {
    bad(["kind"], `${label} spends a person's plan, which runs wherever the vendor runs it, so models.residency: eu refuses it`);
  } else if (provider.kind === "bedrock") {
    if (!EU_AWS_REGION.test(provider.region ?? "")) bad(["region"], `${label} has region "${provider.region}", which is not an EU AWS region (eu-west-1, eu-central-1, eu-north-1, ...); models.residency: eu refuses it`);
    for (const [index, model] of provider.models.entries()) {
      if (model.id.startsWith("global.")) bad(["models", index, "id"], `${label} lists "${model.id}", a global inference profile that may run in any region; models.residency: eu needs an eu. profile`);
      else if (!model.id.startsWith("eu.")) bad(["models", index, "id"], `${label} lists "${model.id}", which is not an eu. inference profile; models.residency: eu refuses it, because a us. or apac. profile leaves the EU and a bare model id is only pinned by the account's own policy`);
    }
    if (provider.inferenceProfileArn !== undefined) {
      const region = /^arn:aws[a-z-]*:bedrock:([a-z0-9-]+):/.exec(provider.inferenceProfileArn)?.[1];
      if (region === undefined || !EU_AWS_REGION.test(region)) bad(["inferenceProfileArn"], `${label} has an inferenceProfileArn outside an EU AWS region; models.residency: eu refuses it`);
    }
  } else if (provider.kind === "vertex") {
    if (!EU_VERTEX_LOCATION.test(provider.region ?? "")) bad(["region"], `${label} has location "${provider.region}", which is not "eu" or a europe-* location; models.residency: eu refuses it`);
  } else if (ATTESTABLE_KINDS.includes(provider.kind)) {
    if (!provider.residencyAttestation) bad(["residencyAttestation"], `${label} is an endpoint Vera cannot tell the location of; models.residency: eu loads it only with a residencyAttestation, the operator's written statement of where it runs and on what terms`);
  }
  return out;
}

/** The providers of `tenant` whose residency rests on the operator's word: `[{ id, kind, attestation }]`. */
export const attestedProviders = (tenant) => tenant.models.providers.filter((provider) => provider.residencyAttestation).map((provider) => ({ id: provider.id, kind: provider.kind, attestation: provider.residencyAttestation }));
