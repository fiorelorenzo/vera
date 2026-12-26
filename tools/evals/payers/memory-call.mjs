// What Hindsight does when a person's archive needs a model, run inside the payer scenarios' containers: the memory relay, its payer and
// the ledger wired as `src/services/memory-gate/server.mjs` wires them, and the two requests Hindsight's extension makes: whose archive this
// is and what to call, then the call. Prints one JSON line. `node memory-call.mjs <userId>`, with the relay's bearer to the head in
// `PAYERS_GATE_KEY`.
import { request } from "node:http";
import { loadTenant } from "../../../src/tenant/tenant.mjs";
import { createJobLedger } from "../../../src/providers/job-ledger.mjs";
import { createPersonJobs } from "../../../src/providers/person-jobs.mjs";
import { createServiceSubscription } from "../../../src/providers/service-subscription.mjs";
import { credentialReader } from "../../../src/secrets/credential-reader.mjs";
import { credentialOf } from "../../../src/providers/model-providers.mjs";
import { startModelRelay } from "../../../src/services/memory-gate/model-relay.mjs";
import { createHeadPeople, createMemoryPayer } from "../../../src/services/memory-gate/payer.mjs";

const IN = "/run/vera";
const userId = process.argv[2];
const gate = process.env.PAYERS_GATE_KEY;
process.env.VERA_CLIENTS_DIR = `${IN}/clients`;
// Where the run's identity keys are: the memory gate's own signs the jobs, the shared secret derives a plan account's prefix.
process.env.VERA_CONFIG_HOME = `${IN}/config`;
process.env.VERA_IDENTITY_KEY_FILE = `${IN}/identity.key`;
process.env.VERA_SUBSCRIPTION_PROXY_PORT = "4411";
// The run's tenant has no memory server, since no chat of it remembers: the archive these calls name is one of the person's.
const tenant = () => {
  const loaded = loadTenant(`${IN}/tenant`);
  return { ...loaded, servers: [...loaded.servers, { name: "memory", memory: "personal", identity: "vera" }] };
};

const ledger = createJobLedger({ token: () => gate });
const payer = createMemoryPayer({
  tenant,
  jobs: createPersonJobs({ tenant, aud: "memory", bearer: () => gate, ledger }),
  people: createHeadPeople({ token: () => gate }),
});
const subscription = createServiceSubscription({ tenant: tenant(), serviceId: "memory", clientsDir: () => `${IN}/clients` });
const key = "payers-hindsight-key";
const socket = `/tmp/relay-${process.pid}.sock`;
const relay = await startModelRelay({
  path: socket,
  plan: "claude",
  key,
  proxyUrl: subscription.url,
  apiKey: () => subscription.apiKey(),
  accounts: () => subscription.accounts("claude"),
  payer,
  readKey: (provider) => credentialReader(tenant())(credentialOf(provider)),
  record: ({ model, usage, accountId, userId: of, provider }) => ledger.record({ job: "memory", userId: of, providerId: provider.id, providerKind: provider.kind, model, accountId, usage }),
});

const post = (path, headers, body) => new Promise((resolve, reject) => {
  const out = JSON.stringify(body);
  const req = request({ socketPath: socket, method: "POST", path, headers: { "content-type": "application/json", "content-length": Buffer.byteLength(out), "x-api-key": key, ...headers } }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(out);
});

const bank = `vera-${userId}`;
const asked = JSON.parse((await post("/v1/payer", {}, { bank })).body);
let call = null;
if (asked.payer === "person") {
  const path = asked.format === "anthropic" ? "/v1/messages" : "/v1/chat/completions";
  call = await post(path, { "x-vera-bank": bank }, { model: asked.model, max_tokens: 64, messages: [{ role: "user", content: "[payers:memory] note what matters" }] });
}
// The relay writes the ledger row after the answer has gone out.
await new Promise((resolve) => setTimeout(resolve, 500));
console.log(JSON.stringify({ ...asked, status: call?.status ?? null }));
await relay.close();
