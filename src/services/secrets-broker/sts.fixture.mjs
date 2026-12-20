// A stand-in for STS, for the tests that exchange an `aws` key (`createStsMinter`, the broker's refresher, the host-side Bedrock client).
import { signV4 } from "./sts.mjs";

/**
 * A stand-in for STS that does what AWS does to a request: it recomputes the Signature Version 4 signature from what it received and the secret key it knows for that access key id, and refuses the call
 * when the two differ. It answers with the XML of `GetSessionToken`/`AssumeRole`, whose credentials are the numbered ones below, ending `lifetime` seconds after the request's own `x-amz-date`.
 */
export function stubSts(keys, { lifetime = 900 } = {}) {
  const calls = [];
  /** The credentials it has issued, by access key id, for a stand-in of the service they are then used against. */
  const issued = new Map();
  const fetch = async (url, init) => {
    const host = new URL(url).host;
    const headers = Object.fromEntries(Object.entries(init.headers).map(([name, value]) => [name.toLowerCase(), value]));
    const credential = /Credential=([A-Z0-9]+)\/(\d{8})\/([a-z0-9-]+)\/([a-z]+)\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=([0-9a-f]{64})$/.exec(headers.authorization ?? "");
    const call = { url: String(url), host, method: init.method, body: init.body, signed: credential?.[5], headers };
    calls.push(call);
    const secretAccessKey = credential && keys.get(credential[1]);
    if (!credential || !secretAccessKey) return new Response("<ErrorResponse><Error><Code>InvalidClientTokenId</Code></Error></ErrorResponse>", { status: 403 });
    const date = new Date(headers["x-amz-date"].replace(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/, "$1-$2-$3T$4:$5:$6Z"));
    const again = signV4({ method: init.method, host, headers: { "content-type": headers["content-type"] }, body: init.body, region: credential[3], service: credential[4], accessKeyId: credential[1], secretAccessKey, date });
    if (again.headers.authorization !== headers.authorization) return new Response("<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code></Error></ErrorResponse>", { status: 403 });
    const serial = calls.length;
    issued.set(`ASIASTUB${serial}`, { secretAccessKey: `stub-secret-${serial}`, sessionToken: `stub-token-${serial}` });
    const expiration = new Date(date.getTime() + lifetime * 1000).toISOString();
    return new Response(`<GetSessionTokenResponse><GetSessionTokenResult><Credentials><AccessKeyId>ASIASTUB${serial}</AccessKeyId><SecretAccessKey>stub-secret-${serial}</SecretAccessKey><SessionToken>stub-token-${serial}</SessionToken><Expiration>${expiration}</Expiration></Credentials></GetSessionTokenResult></GetSessionTokenResponse>`, { status: 200 });
  };
  return { fetch, calls, issued };
}

