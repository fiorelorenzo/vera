// Whether an artifact a run names as proof exists: the artifacts directory, mounted read-only into the code service.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SLUG } from "../artifacts/store.mjs";

export const artifactExists = (dir) => async (id) => SLUG.test(id) && existsSync(join(dir, id, "manifest.json"));
