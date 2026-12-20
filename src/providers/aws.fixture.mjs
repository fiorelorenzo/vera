// A stand-in for the two AWS endpoints the host-side Bedrock client reaches, as one `fetch`: the instance metadata service (IMDSv2) and bedrock-runtime. Nothing leaves the process and every key is invented by the
// test. Each endpoint does what AWS does to a request before it answers: bedrock-runtime recomputes the Signature Version 4 signature from what it received (the canonical path is the received path percent-encoded once more,
// as AWS does for every service but S3) and the secret key it knows for the access key id, checks the signed headers and the date, and refuses the call with a 403 when anything differs.
import { encode, signV4 } from "../services/secrets-broker/sts.mjs";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/**
 * @param {object} [options]
 * @param {{ name: string, accessKeyId: string, secretAccessKey: string, sessionToken: string, expiresInMs?: number } | null} [options.role] - the instance role the metadata service holds, whose credentials bedrock-runtime also accepts (they are the same a broker file would carry); none answers 404.
 * @param {(request: { modelId: string, body: any }) => object | Response} [options.converse] - the model's answer to a Converse call; by default a text reply.
 * @param {(request: { modelId: string, body: any, headers: Record<string, string> }) => object | Response} [options.invoke] - the model's answer to an InvokeModel call (an Anthropic model's own body, which is a Messages answer); by default a text reply.
 */
export function stubAws({
  role = null,
  converse = () => ({ output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 1 } }),
  invoke = ({ modelId }) => ({ id: "msg_stub", type: "message", role: "assistant", model: modelId, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 3, output_tokens: 1 } }),
} = {}) {
  const calls = { bedrock: [], imds: [] };

  function imds(url, init) {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    calls.imds.push({ method: init.method ?? "GET", path: url.pathname, headers });
    if (url.pathname === "/latest/api/token") return init.method === "PUT" && headers["x-aws-ec2-metadata-token-ttl-seconds"] ? new Response("imds-token", { status: 200 }) : new Response("", { status: 400 });
    if (headers["x-aws-ec2-metadata-token"] !== "imds-token") return new Response("", { status: 401 });
    if (role === null) return new Response("", { status: 404 });
    if (url.pathname === "/latest/meta-data/iam/security-credentials/") return new Response(`${role.name}\n`, { status: 200 });
    if (url.pathname === `/latest/meta-data/iam/security-credentials/${role.name}`) {
      return json({ Code: "Success", AccessKeyId: role.accessKeyId, SecretAccessKey: role.secretAccessKey, Token: role.sessionToken, Expiration: new Date(Date.now() + (role.expiresInMs ?? 6 * 3_600_000)).toISOString() });
    }
    return new Response("", { status: 404 });
  }

  async function bedrock(url, init) {
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
    const refuse = (code, status = 403) => json({ message: code }, status);
    const auth = /^AWS4-HMAC-SHA256 Credential=([A-Za-z0-9]+)\/(\d{8})\/([a-z0-9-]+)\/([a-z]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(headers.authorization ?? "");
    if (!auth) return refuse("MissingAuthenticationToken");
    const [, accessKeyId, , region, service, signedHeaders] = auth;
    const secretAccessKey = role?.accessKeyId === accessKeyId ? role.secretAccessKey : undefined;
    const sessionToken = role?.accessKeyId === accessKeyId ? role.sessionToken : undefined;
    if (secretAccessKey === undefined) return refuse("UnrecognizedClientException");
    if ((sessionToken ?? "") !== (headers["x-amz-security-token"] ?? "")) return refuse("InvalidSignatureException");
    // What a call signs: the content type, the host, the date and the session token, and a guardrail's headers when the provider has one (InvokeModel carries it as `x-amzn-bedrock-*` headers).
    const guardrail = Object.fromEntries(Object.entries(headers).filter(([name]) => name.startsWith("x-amzn-bedrock-")));
    const expectedSigned = ["content-type", "host", "x-amz-date", ...Object.keys(guardrail), ...(sessionToken ? ["x-amz-security-token"] : [])].sort().join(";");
    if (signedHeaders !== expectedSigned || service !== "bedrock" || region !== url.host.split(".")[1]) return refuse("InvalidSignatureException");
    const date = headers["x-amz-date"];
    const at = Date.parse(date.replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 5 * 60_000) return refuse("RequestExpired");
    const canonicalPath = url.pathname.split("/").map(encode).join("/");
    const again = signV4({ method: init.method, host: url.host, path: canonicalPath, headers: { "content-type": headers["content-type"], ...guardrail }, body: init.body, region, service, accessKeyId, secretAccessKey, sessionToken, date: new Date(at) });
    if (again.headers.authorization !== headers.authorization) return refuse("InvalidSignatureException");
    const path = /^\/model\/([^/]+)\/(converse|invoke)$/.exec(url.pathname);
    if (!path) return json({ message: "UnknownOperationException" }, 404);
    const modelId = decodeURIComponent(path[1]);
    const operation = path[2];
    const body = JSON.parse(init.body);
    calls.bedrock.push({ url: String(url), operation, modelId, body, headers });
    const answer = operation === "converse" ? converse({ modelId, body }) : invoke({ modelId, body, headers });
    return answer instanceof Response ? answer : json(answer);
  }

  const fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.host === "169.254.169.254") return imds(parsed, init);
    if (parsed.host.startsWith("bedrock-runtime.")) return bedrock(parsed, init);
    throw new Error(`the AWS stand-in has no host ${parsed.host}`);
  };
  return { fetch, calls };
}
