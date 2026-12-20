// What a host service needs to call Bedrock beyond the Converse mapping of `provider-client.mjs`: the signed request both share, and InvokeModel for an Anthropic model, which takes the
// Anthropic Messages body as it is. Hindsight speaks Messages (its `anthropic` provider), so the memory gate's model relay (`src/services/memory-gate/model-relay.mjs`) hands each call
// to `createBedrockMessages`, which signs it with the short-lived credentials the secrets broker keeps (or the host's instance role), never the long key (`aws-credentials.mjs`).
//
// InvokeModel is the leg for an Anthropic model because the body is already the one Hindsight sends: nothing is translated, so structured output (`output_config`), prompt-cache markers and
// every block type pass as they are, and the answer is a Messages answer. What Bedrock adds is a body field in place of three Anthropic headers: `anthropic_version` is
// `bedrock-2023-05-31` and the model is in the URL, not the body. A model of another family has its own body (Converse maps them: `provider-client.mjs`), and Hindsight cannot use one.
import { AWS_REGION } from "../secrets/aws-secret.mjs";
import { encode, signV4 } from "../services/secrets-broker/sts.mjs";
import { AwsCredentialsError, awsCredentialSource } from "./aws-credentials.mjs";

const ANTHROPIC_VERSION = "bedrock-2023-05-31";
const DEFAULT_TIMEOUT_MS = 300_000;
const ERROR_DETAIL_MAX = 300;

/** Whether a Bedrock model id is an Anthropic model (`anthropic.claude-...`, or a geographic profile of one, `eu.anthropic.claude-...`): the ones InvokeModel takes a Messages body for. */
export const isAnthropicBedrockModel = (id) => /^(?:[a-z]{2,6}\.)?anthropic\./.test(String(id));

/** `{ region, host }` of the provider's bedrock-runtime endpoint; throws the sentence a bad region deserves. */
export function bedrockEndpoint(provider) {
  const region = provider.region;
  if (!AWS_REGION.test(region ?? "")) throw new Error(`"${region}" is not an AWS region such as eu-west-1`);
  return { region, host: `bedrock-runtime.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}` };
}

/**
 * One signed bedrock-runtime request. A model id has `:` and, for an inference profile ARN, `/` in it: the wire path holds it percent-encoded once and the canonical path of the signature
 * twice, as AWS signs every service but S3. `headers` are signed with the rest; the body is signed as the exact text sent.
 *
 * @param {{ region: string, host: string }} endpoint
 * @param {{ modelId: string, operation: "converse" | "invoke", rawBody: string, key: { accessKeyId: string, secretAccessKey: string, sessionToken?: string }, headers?: Record<string, string> }} request
 */
export function signedBedrockRequest({ region, host }, { modelId, operation, rawBody, key, headers = {} }) {
  const signed = signV4({
    method: "POST",
    host,
    path: `/model/${encode(encode(modelId))}/${operation}`,
    headers: { "content-type": "application/json", ...headers },
    body: rawBody,
    region,
    service: "bedrock",
    accessKeyId: key.accessKeyId,
    secretAccessKey: key.secretAccessKey,
    sessionToken: key.sessionToken,
    date: new Date(),
  });
  return { url: `https://${host}/model/${encode(modelId)}/${operation}`, headers: signed.headers, rawBody };
}

/** What Anthropic's SDK reads of an error: the top-level `type`, and `error.type` and `error.message`. */
const errorBody = (type, message) => ({ type: "error", error: { type, message } });

const ERROR_TYPES = { 400: "invalid_request_error", 401: "authentication_error", 403: "permission_error", 404: "not_found_error", 413: "request_too_large", 429: "rate_limit_error", 503: "overloaded_error" };

/**
 * The Messages call of Hindsight, answered by Bedrock.
 *
 * @param {object} deps
 * @param {{ id: string, region: string, credential: string | null, inferenceProfileArn?: string, guardrail?: { id: string, version: string, trace?: boolean } }} deps.provider - a registry `bedrock` provider with `credential` already resolved to the NAME of its entry (or `null`: the instance role).
 * @param {string} deps.modelId - the memory model's id on that provider. Fixed here: the relay serves the memory role's model and the caller cannot name another.
 * @param {typeof fetch} [deps.fetchImpl]
 * @param {{ dir?: string, now?: () => number, cache?: Map<string, object>, imdsUrl?: string }} [deps.aws] - the credentials' sources (`createProviderClient`): the broker's directory for a provider with a credential.
 * @param {number} [deps.timeoutMs]
 * @returns {(request: { body: object, headers?: Record<string, string | string[] | undefined> }) => Promise<{ status: number, json: object, retryAfter?: string }>} resolves with the answer in Anthropic's shape, an error included; never rejects for a failure of Bedrock or of the credentials.
 */
export function createBedrockMessages({ provider, modelId, fetchImpl, aws: awsOptions, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const awsSource = awsCredentialSource({ credential: provider.credential ?? null, fetchImpl, ...(awsOptions ?? {}) });
  const doFetch = (...args) => (fetchImpl ?? globalThis.fetch)(...args);
  // The head sends an application inference profile in the model's place (so the tenant's spend has its own line in Cost Explorer); the memory model does the same.
  const target = provider.inferenceProfileArn ?? modelId;

  return async function messages({ body, headers = {} }) {
    // The model is in the URL and a whole message is asked for (the relay refuses `stream`): neither is a body field here.
    const rest = { ...body };
    delete rest.model;
    delete rest.stream;
    const started = Date.now();
    let endpoint;
    try {
      endpoint = bedrockEndpoint(provider);
    } catch (err) {
      return { status: 500, json: errorBody("api_error", `memory model relay: ${err.message}`) };
    }
    let key;
    try {
      key = await awsSource({ signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      if (err instanceof AwsCredentialsError) return { status: 503, json: errorBody("overloaded_error", `memory model relay: ${err.message}`) };
      throw err;
    }
    const betas = String(headers["anthropic-beta"] ?? "").split(",").map((beta) => beta.trim()).filter(Boolean);
    const rawBody = JSON.stringify({ ...rest, ...(betas.length && !rest.anthropic_beta ? { anthropic_beta: betas } : {}), anthropic_version: ANTHROPIC_VERSION });
    // A guardrail is applied on every call of the provider, as on Converse; InvokeModel takes it as headers, which are signed like the rest.
    const guardrail = provider.guardrail
      ? { "x-amzn-bedrock-guardrailidentifier": provider.guardrail.id, "x-amzn-bedrock-guardrailversion": provider.guardrail.version, "x-amzn-bedrock-trace": provider.guardrail.trace ? "ENABLED" : "DISABLED" }
      : {};
    const request = signedBedrockRequest(endpoint, { modelId: target, operation: "invoke", rawBody, key, headers: guardrail });
    const secrets = [key.secretAccessKey, key.sessionToken];
    let response;
    let text;
    try {
      response = await doFetch(request.url, { method: "POST", headers: request.headers, body: rawBody, redirect: "error", signal: AbortSignal.timeout(Math.max(1, timeoutMs - (Date.now() - started))) });
      text = await response.text();
    } catch (err) {
      const timedOut = err?.name === "TimeoutError" || err?.name === "AbortError";
      return { status: timedOut ? 504 : 502, json: errorBody("api_error", timedOut ? "memory model relay: Bedrock did not answer in time" : "memory model relay: Bedrock could not be reached") };
    }
    const retryAfter = response.headers.get("retry-after") ?? undefined;
    if (response.ok) {
      try {
        const json = JSON.parse(text);
        if (json && typeof json === "object" && json.type === "message") return { status: 200, json };
      } catch {
        // falls through to the error below
      }
      return { status: 502, json: errorBody("api_error", "memory model relay: Bedrock answered a body that is not a message") };
    }
    let detail = "";
    try {
      detail = String(JSON.parse(text)?.message ?? "");
    } catch {
      detail = text;
    }
    for (const secret of secrets) detail = detail.replaceAll(secret, "[key]");
    const type = ERROR_TYPES[response.status] ?? "api_error";
    return { status: response.status, json: errorBody(type, `Bedrock answered ${response.status}${detail ? `: ${detail.slice(0, ERROR_DETAIL_MAX)}` : ""}`), ...(retryAfter ? { retryAfter } : {}) };
  };
}
