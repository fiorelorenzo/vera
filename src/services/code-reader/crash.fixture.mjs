// A code reader in a process of its own, which the test kills in the middle of a fetch: node crash.fixture.mjs <root> <git host> <token>.
import { createProcessRuntime } from "../../shared/runtime/runtime.mjs";
import { createCopies } from "./copies.mjs";
import { createGit } from "./git.mjs";

const [root, remote, token] = process.argv.slice(2);
const git = createGit({ runtime: createProcessRuntime(), protocols: "http" });
const copies = createCopies({ root, git });
const grant = async () => ({ token, fullName: "acme/app", repositoryId: 11, branch: "main" });
await copies.refresh({ repositoryId: 11, remote, branch: "main", link: `${"a".repeat(24)}/l1`, grant });
