// The key the head presents to the code service for what it does in a paired machine's name (`runner-api.mjs`): `code-service.key` under the
// tenant's credential root, made by `render` (`secrets/service-key.mjs`) and written into the head's `secrets.env`. No run and no machine holds it.
import { ensureServiceKey, readServiceKey } from "../../secrets/service-key.mjs";

export const CODE_KEY_FILE = "code-service.key";
export const CODE_KEY_ENV = "CODE_SERVICE_KEY";

/** The key under `root`, or null when the file is absent or holds none. */
export const readCodeKey = (root) => readServiceKey(root, CODE_KEY_FILE);
export const ensureCodeKey = (root) => ensureServiceKey(root, CODE_KEY_FILE);
