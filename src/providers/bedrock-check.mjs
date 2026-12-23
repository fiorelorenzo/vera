// "Does this Bedrock model answer?": one Converse call of one token per model, through the same client every service uses (`provider-client.mjs`), with the same credential chain, run by
// `veractl doctor` and by the model test of the Settings area. The client's error is a sentence with AWS's body in it, so what AWS answered (status, error type, message) is read off the
// `fetch` it is given; the message only chooses the failure and is never repeated, and the sentences here are ours. The caller identity is STS `GetCallerIdentity`, signed with the same
// `signV4` and the same credentials on the region's own STS endpoint (so an EU installation asks an EU one); it needs no IAM permission, and when it cannot be asked (a network with no STS
// endpoint) the models are still checked and the identity is said to be unknown.
import { signV4 } from "../services/secrets-broker/sts.mjs";
import { awsCredentialSource } from "./aws-credentials.mjs";
import { bedrockEndpoint } from "./bedrock-invoke.mjs";
import { createProviderClient } from "./provider-client.mjs";

export const BEDROCK_CHECK_TIMEOUT_MS = 15_000;

/** The failures that are Bedrock's, the network's or the moment's, not the configuration's. */
export const PASSING_FAILURES = ["rate_limited", "server", "timeout", "unreachable"];

/** The geography an inference profile's prefix (`eu.`, `us.`, `apac.`) is served from. */
const PROFILE_REGIONS = { eu: /^eu-/, us: /^us-(?!gov-)/, apac: /^ap-/ };

const outsideGeography = (modelId, region) => {
  const geography = /^(eu|us|apac)\./.exec(modelId)?.[1];
  return geography !== undefined && !PROFILE_REGIONS[geography].test(region) ? geography : null;
};

/** The code and our sentence for a call that did not work. `seen` is what `fetch` saw: AWS's answer, or the error it threw; absent when no request was made. */
function diagnose(seen, { modelId, region, timeoutMs, error }) {
  const timedOut = () => ({ code: "timeout", reason: `Bedrock in ${region} did not answer within ${Math.round(timeoutMs / 1000)} seconds` });
  if (seen === undefined) return /timed out|aborted/i.test(error) ? timedOut() : { code: "no_credential", reason: error };
  if (seen.error !== undefined) {
    if (seen.error.name === "AbortError" || seen.error.name === "TimeoutError") return timedOut();
    if ((seen.error.cause?.code ?? seen.error.code) === "ENOTFOUND") return { code: "wrong_region", reason: `"${region}" has no Bedrock endpoint: its name does not resolve. Set the provider's region to one that offers Bedrock` };
    return { code: "unreachable", reason: `Bedrock in ${region} could not be reached` };
  }
  const { status, type, message } = seen;
  const geography = outsideGeography(modelId, region);
  const wrongGeography = { code: "wrong_region", reason: `"${modelId}" is a ${geography?.toUpperCase()} inference profile and the provider's region is ${region}: change the region or the model id` };
  if (/ExpiredToken/.test(type) || /security token .*expired/i.test(message)) return { code: "expired", reason: "AWS says the credentials have expired: check that the secrets broker (or the instance role) is renewing them, and the host's clock" };
  if (status === 401 || /UnrecognizedClient|InvalidSignature|IncompleteSignature|MissingAuthenticationToken/.test(type)) return { code: "bad_credential", reason: `Bedrock in ${region} does not accept the credentials: a wrong or deleted key, or a region this account has not enabled` };
  if (/AccessDenied/.test(type) || status === 403) {
    return /access to the model/i.test(message)
      ? { code: "access_denied", reason: `The account has no access to "${modelId}" in ${region}: enable the model in the Bedrock console (Model access)` }
      : { code: "access_denied", reason: `The identity may not invoke "${modelId}" in ${region}: allow bedrock:InvokeModel on it in the identity's IAM policy` };
  }
  if (status === 429) return { code: "rate_limited", reason: `Bedrock in ${region} says there are too many requests` };
  // 408 is `ModelTimeoutException` and 424 `ModelErrorException`: the model's own trouble.
  if (status >= 500 || status === 408 || status === 424) return { code: "server", reason: `Bedrock in ${region} had an error of its own (it replied ${status})` };
  if (/on-demand throughput/i.test(message)) return { code: "needs_profile", reason: `"${modelId}" is only served through an inference profile: use the profile's id (such as eu.${modelId}) or its ARN` };
  if (/not (supported|available) in (this|the|your) region/i.test(message)) return { code: "wrong_region", reason: `"${modelId}" is not offered in ${region}: change the region or the model` };
  if (/model identifier is invalid|could not resolve the foundation model/i.test(message) || /ResourceNotFound/.test(type)) {
    return geography ? wrongGeography : { code: "unknown_model", reason: `Bedrock in ${region} does not know "${modelId}": check the spelling of the id, and that the model is offered in ${region}` };
  }
  return { code: "refused", reason: `Bedrock in ${region} refused the request (${status}${type ? ` ${type}` : ""})` };
}

/** `fetch` that keeps in `seen` what bedrock-runtime answered; the metadata service's requests pass untouched. */
const watching = (send, seen) => async (url, init) => {
  if (!String(url).startsWith("https://bedrock-runtime.")) return send(url, init);
  seen.started = performance.now();
  try {
    const response = await send(url, init);
    seen.ms = Math.round(performance.now() - seen.started);
    let message = "";
    let type = response.headers.get("x-amzn-errortype") ?? "";
    if (!response.ok) {
      const body = await response.clone().json().catch(() => null);
      message = String(body?.message ?? body?.Message ?? "");
      type ||= String(body?.__type ?? "");
    }
    seen.answer = { status: response.status, type: /[A-Za-z]+(?=$|:)/.exec(type.split("#").pop())?.[0] ?? "", message };
    return response;
  } catch (error) {
    seen.answer = { error };
    throw error;
  }
};

const xmlTag = (xml, name) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)?.[1];

/** `{ arn, account }` of the credentials, or `{ reason }`. */
async function callerIdentity({ provider, region, send, aws, timeoutMs }) {
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const key = await awsCredentialSource({ credential: provider.credential ?? null, fetchImpl: send, ...aws })({ signal });
    const host = `sts.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
    const body = "Action=GetCallerIdentity&Version=2011-06-15";
    const { headers } = signV4({ method: "POST", host, headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, body, region, service: "sts", accessKeyId: key.accessKeyId, secretAccessKey: key.secretAccessKey, sessionToken: key.sessionToken, date: new Date() });
    const response = await send(`https://${host}/`, { method: "POST", headers, body, redirect: "error", signal });
    const xml = await response.text();
    const arn = response.ok ? xmlTag(xml, "Arn") : undefined;
    if (!arn) return { reason: `STS in ${region} did not say who the caller is (${response.status})` };
    return { arn, account: xmlTag(xml, "Account") };
  } catch {
    return { reason: `STS in ${region} could not be asked who the caller is` };
  }
}

/**
 * Calls every model once, side by side, and asks who is calling. With an `inferenceProfileArn` every model id is sent as that one profile, so it is called once and the row lists them all.
 *
 * @param {object} options
 * @param {{ id: string, kind: "bedrock", region: string, credential: string | null, inferenceProfileArn?: string, guardrail?: object }} options.provider - the registry provider with `credential` resolved to the NAME of its entry, or null (the instance role).
 * @param {string[]} options.modelIds
 * @param {typeof fetch} [options.fetchImpl]
 * @param {{ dir?: string, now?: () => number, cache?: Map<string, object>, imdsUrl?: string }} [options.aws] - the credentials' sources (`createProviderClient`).
 * @param {number} [options.timeoutMs] - of each call, credentials included.
 * @returns {Promise<{ region: string, identity: { arn: string, account?: string } | { reason: string }, models: Array<{ model: string, ok: boolean, latencyMs?: number, code?: string, reason?: string }> }>} never rejects for what AWS or the credentials do.
 */
export async function checkBedrockModels({ provider, modelIds, fetchImpl, aws = {}, timeoutMs = BEDROCK_CHECK_TIMEOUT_MS }) {
  const region = String(provider.region);
  const send = (...args) => (fetchImpl ?? globalThis.fetch)(...args);
  const models = provider.inferenceProfileArn && modelIds.length ? [modelIds.join(", ")] : modelIds;
  try {
    bedrockEndpoint(provider);
  } catch (err) {
    return { region, identity: { reason: "not asked: the region is not valid" }, models: models.map((model) => ({ model, ok: false, code: "wrong_region", reason: err.message })) };
  }

  async function one(model) {
    const seen = {};
    const client = createProviderClient({ provider, readCredential: () => "", fetchImpl: watching(send, seen), aws });
    const latency = () => (seen.ms === undefined ? {} : { latencyMs: seen.ms });
    try {
      await client.call({ model, messages: [{ role: "user", content: "ping" }], maxTokens: 1, timeoutMs });
      return { model, ok: true, ...latency() };
    } catch (err) {
      const error = String(err?.message ?? err).replace(/^provider "[^"]*" \(bedrock\):? */, "");
      return { model, ok: false, ...latency(), ...diagnose(seen.answer, { modelId: provider.inferenceProfileArn ?? model, region, timeoutMs, error }) };
    }
  }

  const [identity, ...results] = await Promise.all([callerIdentity({ provider, region, send, aws, timeoutMs }), ...models.map(one)]);
  return { region, identity, models: results };
}
