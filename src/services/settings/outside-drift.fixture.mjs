// The Settings service over HTTP, on the invented `homebase` tenant with one invented connector, `calendar`, for the head's spec of a
// tool that says something else than was accepted (`apps/librechat/api/server/routes/__tests__/outsideServe.spec.js`): the real
// judge of each tool's level, the real file of what was accepted and the real route an administrator accepts by. It checks the
// identities with the head's own key, prints its port and stops when its input closes.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { IDENTITY_HEADER, keyIdOf, verifyIdentity } from "../../secrets/identity.mjs";
import { createServer } from "./http.mjs";
import { makeSettings } from "./test-support.mjs";

const publicKey = createPublicKey(createPrivateKey(readFileSync(process.env.VERA_IDENTITY_SIGNING_KEY_FILE)));
const verifier = { tenant: process.env.VERA_TENANT_ID, keys: new Map([[keyIdOf(publicKey), { signer: "head", publicKey }]]), shared: null };

const s = await makeSettings({
  tenantText: (text) => {
    const file = parse(text);
    file.servers.push({ name: "calendar", transport: { kind: "streamable-http", url: "https://calendar.example.com/mcp" }, auth: { kind: "none" }, identity: "sam", chatMenu: false, timeout: 60000, gateUnclassified: true, readTools: ["list_events", "search_events"], outside: "read" });
    return stringify(file);
  },
});
const server = createServer({
  settings: s.settings,
  bearer: () => process.env.TENANT_SETTINGS_API_KEY,
  identify: (headers, aud) => {
    const checked = verifyIdentity(headers[IDENTITY_HEADER], verifier, { aud });
    return checked.ok ? { ok: true, caller: checked.identity } : { ok: false, status: 401, reason: checked.reason };
  },
});
server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`));
process.stdin.resume().on("end", () => {
  server.closeAllConnections();
  server.close();
  s.cleanup();
});
