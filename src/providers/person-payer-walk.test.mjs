// A person account never spends the installation's money, the services' half: every file under `src/` that calls a model or builds what does, with the
// number of such calls, so a new file or one more call in a known one fails here until it is judged. The head's half is
// `apps/librechat/api/server/services/__tests__/personPayer.walk.spec.js`. What decides for a person account is `person-jobs.mjs` (their own key or a
// wait, `person-jobs.test.mjs`) and the memory gate's payer (`model-relay-payer.test.mjs`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("..", import.meta.url));
const MARKS = [
  /\b(providerClientFor|createProviderClient|createPersonJobs|createBedrockInvoker|invokeBedrock)\(/g,
  /\/(chat\/completions|v1\/messages|v1\/responses)\b/g,
  /:generateContent|\/embed(dings)?[`"'?]|\/query[`"'?]|\/audio\/|images\/generations/g,
  /new (OpenAI|Anthropic|GoogleGenAI|BedrockRuntimeClient|\w*Embeddings)\(/g,
];
const NOT_PRODUCT = /\.(test|fixture)\.|fixtures?\.mjs$|test-support/;

const OPERATOR = "an operator's check of the installation's own setup: nobody's request reaches it";
const PERSON_JOBS = "builds the person jobs, which decide: a person account's own key or a wait";
const KNOWN = {
  "install/doctor-sockets.mjs": [2, OPERATOR],
  "install/model-check.mjs": [1, OPERATOR],
  "providers/bedrock-check.mjs": [1, OPERATOR],
  "providers/person-jobs.mjs": [2, "decides for a person account"],
  "providers/provider-client.mjs": [5, "the client itself, given its key by the caller"],
  "providers/provider-gateway.mjs": [2, "the client itself, given its key by the caller"],
  "services/memory-gate/conflicts-dry-run.mjs": [1, OPERATOR],
  "services/memory-gate/memory-model.mjs": [1, "the installation's archives alone: a person's goes through the payer, which makes a person account's wait"],
  "services/memory-gate/model-relay.mjs": [16, "the payer settles a person's bank first, and a person account's waits; the try of a held account is on what that call was paid with"],
  "services/memory-gate/server.mjs": [1, PERSON_JOBS],
  "services/projects/server.mjs": [1, PERSON_JOBS],
  "services/settings/model-test.mjs": [1, "an administrator's test of the installation's provider: no route of it takes a person account"],
  "services/settings/own-keys.mjs": [1, "tries the key the person brings, with that key"],
  "services/skills/server.mjs": [1, PERSON_JOBS],
  "services/websearch/server.mjs": [1, PERSON_JOBS],
};

function callers(dir = "", found = {}) {
  for (const entry of readdirSync(`${SRC}${dir}`, { withFileTypes: true })) {
    const file = `${dir}${entry.name}`;
    if (entry.isDirectory()) {
      if (entry.name !== "node_modules") callers(`${file}/`, found);
    } else if (/\.(mjs|js|py)$/.test(entry.name) && !NOT_PRODUCT.test(entry.name)) {
      const code = readFileSync(`${SRC}${file}`, "utf8").replace(/\/\*[\s\S]*?\*\/|^\s*(\/\/|#).*$/gm, "");
      const calls = MARKS.reduce((sum, mark) => sum + (code.match(mark)?.length ?? 0), 0);
      if (calls > 0) found[file] = calls;
    }
  }
  return found;
}

test("every place in the services that calls a model is known, call by call", () => {
  assert.deepEqual(callers(), Object.fromEntries(Object.entries(KNOWN).map(([file, [calls]]) => [file, calls])));
});
