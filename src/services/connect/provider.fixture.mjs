// A provider's authorization server as far as a sign-in needs one: the consent page answers at once with a code, the token endpoint holds the app's secret,
// the return address and PKCE to what was asked, and a refresh token works once. For the connect service's tests.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

export const CLIENT_ID = "veras-app";
export const CLIENT_SECRET = `app-secret-${"0".repeat(24)}`;

const random = (label) => `${label}-${randomBytes(12).toString("hex")}`;

export async function fakeProvider() {
  const codes = new Map();
  const refreshTokens = new Set();
  const seen = { authorizations: [], grants: [], revoked: [], issued: [] };
  /** Set to an OAuth error code and the token endpoint answers it, once. */
  const next = { refuse: null };

  const issue = () => {
    const tokens = { access_token: random("access"), refresh_token: random("refresh"), expires_in: 3600, token_type: "bearer", scope: "read write", bot_secret: random("extra") };
    refreshTokens.add(tokens.refresh_token);
    seen.issued.push(tokens.access_token, tokens.refresh_token);
    return tokens;
  };

  function token(form) {
    seen.grants.push(form);
    if (form.client_id !== CLIENT_ID || form.client_secret !== CLIENT_SECRET) return [401, { error: "invalid_client" }];
    if (next.refuse) {
      const error = next.refuse;
      next.refuse = null;
      return [400, { error, error_description: "said by the provider" }];
    }
    if (form.grant_type === "refresh_token") return refreshTokens.delete(form.refresh_token) ? [200, issue()] : [400, { error: "invalid_grant" }];
    const code = codes.get(form.code);
    codes.delete(form.code);
    const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
    if (!code || code.redirectUri !== form.redirect_uri || code.challenge !== challenge) return [400, { error: "invalid_grant" }];
    return [200, issue()];
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://provider");
    let body = "";
    for await (const chunk of req) body += chunk;
    if (url.pathname === "/authorize") {
      const query = Object.fromEntries(url.searchParams);
      seen.authorizations.push(query);
      const code = random("code");
      codes.set(code, { redirectUri: query.redirect_uri, challenge: query.code_challenge });
      seen.issued.push(code);
      res.writeHead(302, { location: `${query.redirect_uri}?code=${code}&state=${encodeURIComponent(query.state)}` });
      return res.end();
    }
    const form = Object.fromEntries(new URLSearchParams(body));
    if (url.pathname === "/revoke") {
      seen.revoked.push(form.token);
      res.writeHead(200);
      return res.end();
    }
    const [status, answer] = token(form);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, seen, next, close: () => server.close() };
}
