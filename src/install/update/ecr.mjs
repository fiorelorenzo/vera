// The login to an Amazon ECR registry, asked for at each pull. An ECR token lasts 12 hours, so the one an installation was given is dead by the next update; the host's
// EC2 instance role is what does not end. The role's credentials are read from the metadata service (`src/providers/aws-credentials.mjs`) and sign one call,
// `GetAuthorizationToken`, whose answer is the user and password `docker login` and the registry's API take. No AWS SDK and no `aws` CLI.
import { awsCredentialSource } from "../../providers/aws-credentials.mjs";
import { signV4 } from "../../services/secrets-broker/sts.mjs";

const ECR_HOST = /^\d{12}\.dkr\.ecr(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/;

/** The AWS region of an ECR registry prefix (`<account>.dkr.ecr.<region>.amazonaws.com[/path]`), or null when it is not one. */
export const ecrRegion = (registry) => ECR_HOST.exec(String(registry ?? "").split("/")[0])?.[1] ?? null;

/**
 * @param {{ registry: string, fetch?: typeof fetch, now?: () => number, credentials?: () => Promise<{ accessKeyId: string, secretAccessKey: string, sessionToken: string }> }} options
 * @returns {Promise<{ user: string, token: string }>}
 */
export async function ecrLogin({ registry, fetch: fetchImpl = fetch, now = Date.now, credentials = awsCredentialSource({ credential: null, fetchImpl, now }) }) {
  const region = ecrRegion(registry);
  const host = `api.ecr.${region}.amazonaws.com${region.startsWith("cn-") ? ".cn" : ""}`;
  const body = "{}";
  const { headers } = signV4({
    method: "POST",
    host,
    headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": "AmazonEC2ContainerRegistry_V20150921.GetAuthorizationToken" },
    body,
    region,
    service: "ecr",
    ...(await credentials()),
    date: new Date(now()),
  });
  delete headers.host; // fetch sets it from the address, and refuses to be given it
  const res = await fetchImpl(`https://${host}/`, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15_000) });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`ECR in ${region} gave no token (${res.status} ${String(answer.__type ?? "").split("#").pop()}): does the instance role allow ecr:GetAuthorizationToken?`);
  const decoded = Buffer.from(answer.authorizationData?.[0]?.authorizationToken ?? "", "base64").toString();
  const colon = decoded.indexOf(":");
  if (colon < 1) throw new Error(`ECR in ${region} answered no token`);
  return { user: decoded.slice(0, colon), token: decoded.slice(colon + 1) };
}
