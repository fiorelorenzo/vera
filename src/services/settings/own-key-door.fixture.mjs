// The Settings service over HTTP for the head's spec of a person account's own key (`apps/librechat/api/server/routes/__tests__/personOwnKey.spec.js`):
// the real identity check (`access.mjs`), the real routes and the real store of keys. Only the one call that tries a key at the vendor is stood in for.
// It checks with the head's own public key, prints its port and stops when its input closes.
import { createPrivateKey, createPublicKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { keyIdOf } from "../../secrets/identity.mjs";
import { parse } from "yaml";
import { loadAccess } from "./access.mjs";
import { createServer } from "./http.mjs";
import { createOwnKeys } from "./own-keys.mjs";

const publicKey = createPublicKey(createPrivateKey(readFileSync(process.env.VERA_IDENTITY_SIGNING_KEY_FILE)));
const verifier = { tenant: process.env.VERA_TENANT_ID, keys: new Map([[keyIdOf(publicKey), { signer: "head", publicKey }]]), shared: null };
const tenantFile = fileURLToPath(new URL("../../../examples/tenants/example/tenant.yaml", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "own-key-door-"));
const { identify } = await loadAccess({ tenantFile, identityKey: () => verifier });
const ownKeys = createOwnKeys({
  audit: { record: () => {} },
  env: { VERA_VAULT_KEY_FILE: join(dir, "vault.key") },
  tenantNow: async () => ({ ...parse(readFileSync(tenantFile, "utf8")), id: process.env.VERA_TENANT_ID }),
  credentialRoot: () => dir,
  tryKey: async () => null,
});
const server = createServer({ settings: {}, accounts: { keys: ownKeys }, bearer: () => process.env.TENANT_SETTINGS_API_KEY, identify });
server.listen(0, "127.0.0.1", () => process.stdout.write(`${server.address().port}\n`));
process.stdin.on("close", () => {
  rmSync(dir, { recursive: true, force: true });
  process.exit(0);
});
process.stdin.resume();
