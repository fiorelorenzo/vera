// LOR-1126: the compose installation's render makes directories under the administrator's home and its sibling (the services' home, the sockets' root,
// the data and push directories). A test that renders must never make them in the real home of whoever runs it: importing this file, first,
// points HOME at a scratch installation root (`<root>/admin`, the shape `composeProfileLines` derives the others from) and forgets the one the
// environment names.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const SCRATCH_ROOT = mkdtempSync(join(tmpdir(), "cli-test-root-"));
mkdirSync(join(SCRATCH_ROOT, "admin"), { recursive: true });
process.env.HOME = join(SCRATCH_ROOT, "admin");
for (const key of ["ASSISTANT_ROOT", "ASSISTANT_SVC_HOME", "ASSISTANT_DATA", "ASSISTANT_PUSH_STATE"]) delete process.env[key];
