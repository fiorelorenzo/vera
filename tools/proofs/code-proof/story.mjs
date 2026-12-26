// The road of a delegated card, walked inside the installation (the services image with the installation's root, the machine's directory and the
// engine's socket mounted, on the dind's network). `tools/proofs/code-proof.mjs` sets the installation up and runs this:
//
//   node tools/proofs/code-proof/story.mjs <phase> <config.json>
//
//   trim      the tenant without the services the proof does not use, Vera Code still off, committed
//   off       an installation with Vera Code off has no trace of it
//   enable    Vera Code turned on in the tenant file, with the credentials it names, committed
//   connect   the workspace's app connected, as docs/develop/servers/code.md says
//   story     the road: delegate, pair a machine, run, deliver, ask, kill, stop, park, spread over two machines
//   board     the cards of the service's state, as one line of JSON (to compare a restore with)
//
// Each thing shown is printed as `PASS <card>: <what>`; a wait that runs out stops the story with what it saw last.
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseDocument } from "yaml";
import { layoutFor } from "../../../src/install/install.mjs";
import { loadTenant } from "../../../src/tenant/tenant.mjs";
import { signIn, until, log } from "../head-client.mjs";
import { CREDENTIALS, INSTALLATION, enableCode, trimForCode } from "./tenant.mjs";

const [phase, configFile] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configFile, "utf8"));
const L = layoutFor(config.root, config.tenant);
const HEAD_URL = "http://127.0.0.1:3080";
const ORIGIN = `https://${config.domain}`;
const DOUBLES = `http://${config.ip}:8000`;
const MACHINE = config.machineHome;
const CODE_STATE = join(L.svcHome, ".local", "state", "vera", config.tenant, "code");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const passed = [];
function check(card, what, ok, seen) {
  if (!ok) throw new Error(`${card}: ${what}${seen === undefined ? "" : `; saw ${JSON.stringify(seen).slice(0, 1500)}`}`);
  passed.push(`${card}: ${what}`);
  log(`PASS ${card}: ${what}`);
}

const docker = async (args, options = {}) => (await promisify(execFile)("docker", args, { maxBuffer: 32 * 1024 * 1024, ...options })).stdout.trim();
const json = async (url, init) => {
  const res = await fetch(url, init);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
};
const double = async (path, body) => {
  const { status, body: answer } = await json(`${DOUBLES}${path}`, body === undefined ? undefined : { method: "POST", body: JSON.stringify(body) });
  if (status !== 200) throw new Error(`the double answered ${status} to ${path}: ${JSON.stringify(answer).slice(0, 500)}`);
  return answer;
};
const linear = () => double("/linear");
const github = () => double("/github");
const modelCalls = () => double("/model");

const board = () => JSON.parse(readFileSync(join(CODE_STATE, "board.json"), "utf8"));
const cardOf = (identifier) => Object.values(board().cards).find((card) => card.identifier === identifier);
const codeStatus = async () => (await json("http://127.0.0.1:8329/status")).body;

let session;
async function head(method, path, body) {
  session ??= await signIn(L);
  return json(`${HEAD_URL}${path}`, { method, headers: { ...session.headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
}

/** The tracker is written by the service's next pass, a moment after what made it write: what it must show is waited for. */
const tracked = (what, read) => until(what, read, { timeoutMs: 30_000, everyMs: 500 }).catch(() => false);

const activities = async (sessionId) => (await linear()).activities.filter((activity) => activity.sessionId === sessionId);
const commentsOn = async (issueId) => (await linear()).comments.filter((comment) => comment.issueId === issueId).map((comment) => comment.body);
const bodies = async (sessionId) => (await activities(sessionId)).map((activity) => `${activity.content.type}: ${activity.content.body}`);

/** The open question of the person whose words match, as the head lists it. */
async function question(pattern, timeoutMs = 120_000) {
  return until(`a question matching ${pattern} in the head`, async () => {
    const { body } = await head("GET", "/api/tenant/asks");
    return (body.asks ?? []).find((ask) => pattern.test(ask.question) && (ask.status ?? "pending") === "pending");
  }, { timeoutMs, everyMs: 1000 });
}
async function answer(ask, value) {
  const res = await head("POST", `/api/tenant/asks/${ask.id}/answer`, { action: "accept", content: { answer: value }, idempotencyKey: randomUUID() });
  if (res.status !== 200) throw new Error(`the head refused the answer: ${res.status} ${JSON.stringify(res.body)}`);
}

/** The containers a run has now. */
const runContainers = async () => (await docker(["ps", "--quiet", "--filter", "label=vera.run"])).split("\n").filter(Boolean);
const modelSaid = (card, step) => until(`the model asked ${step} of ${card}`, async () => (await modelCalls()).find((call) => call.card === card && call.said === step), { timeoutMs: 240_000, everyMs: 500 });

/** The token the card's run holds, read where the runner wrote it, on the machine. */
function runToken(identifier) {
  const runs = join(MACHINE, ".local", "share", "vera", "code", "runs");
  const found = readdirSync(runs).find((name) => cardOf(identifier)?.id && name.endsWith(cardOf(identifier).id));
  return /vr_[a-f0-9]{64}/.exec(readFileSync(join(runs, found, "home", ".omp", "agent", "models.yml"), "utf8"))?.[0];
}
async function tokenRefused(card, token) {
  const res = await json(`${ORIGIN}/api/machines/remote/models/anthropic/v1/messages`, { method: "POST", headers: { "content-type": "application/json", "x-api-key": token }, body: JSON.stringify({ model: config.modelId, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }) });
  check(card, "a run token used after its run is refused", res.status === 401 && res.body.code === "RUN_TOKEN_INVALID", res);
}

// ===== the machines ===================================================================================================================

/** The two machines: each has its home, its client and its runner. `small` takes no card that needs a browser. */
const BOX = { name: "proof-box", home: MACHINE, client: "proof-machine", runner: "proof-runner", flags: "--capacity 1", says: /runs a Vera code runner for up to 1/ };
const SMALL = { name: "proof-small", home: config.secondHome, client: "proof-machine-small", runner: "proof-runner-small", flags: "--capacity 1 --without-browser", says: /up to 1 card\(s\) at once, none that needs a browser/ };

const machineArgs = ({ home }) => ["--network", "host", "--user", "1000:1000", "--group-add", config.dockerGid, "-v", "/var/run/docker.sock:/var/run/docker.sock", "-v", `${home}:${home}`, "-e", `HOME=${home}`];
const onMachine = (machine, command, options) => docker(["exec", machine.client, "sh", "-c", command], options);
const vera = (machine) => `${machine.home}/.local/bin/vera`;

async function pairMachine(spec) {
  await docker(["run", "-d", "--name", spec.client, ...machineArgs(spec), config.servicesImage, "sleep", "infinity"]);
  const ticket = await head("POST", "/api/machines/tickets", { name: spec.name, receives: { memory: false, skills: true, rules: false, connectors: false } });
  check("LOR-1666", `the person gets a pairing ticket from the head for ${spec.name}`, ticket.status === 201, ticket);
  const connect = spawn("docker", ["exec", spec.client, "sh", "-c", `sh -c "$(curl -fsSL ${ORIGIN}/connect.sh)" -- ${ticket.body.ticket}`], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  connect.stdout.on("data", (chunk) => (said += chunk));
  connect.stderr.on("data", (chunk) => (said += chunk));
  const done = new Promise((resolve) => connect.on("close", resolve));
  const request = await until("the machine's pairing request", async () => (await head("GET", "/api/machines/requests")).body.requests?.[0], { timeoutMs: 120_000, everyMs: 1000 });
  await head("POST", `/api/machines/requests/${request.id ?? request.requestId}/approve`, {});
  const code = await done;
  check("LOR-1666", `\`connect.sh\` from the head pairs ${spec.name} once the person approves it`, code === 0, said);
  const { body } = await head("GET", "/api/machines");
  const machine = (body.machines ?? body).find((each) => each.name === spec.name);
  const refused = await onMachine(spec, `${vera(spec)} code enable ${spec.flags} 2>&1; true`);
  check("LOR-1666", "`vera code enable` refuses while the person has not switched the runner on", /Switch "Code runner" on/.test(refused), refused);
  const switched = await head("PATCH", `/api/machines/${machine.id}/services`, { services: { code: true, models: true } });
  check("LOR-1666", "the person switches Code runner on for the machine", switched.status === 200, switched);
  const enabled = await onMachine(spec, `${vera(spec)} code enable ${spec.flags} 2>&1`);
  check("LOR-1666", "`vera code enable` accepts it", spec.says.test(enabled), enabled);
  return machine;
}

/** The runner a machine would run as a user service: `vera code run`, in a container so that it can be killed and started again. */
const startRunner = (machine) => docker(["run", "-d", "--name", machine.runner, ...machineArgs(machine), config.servicesImage, "node", `${machine.home}/.local/share/vera/vera.mjs`, "code", "run"]);

async function online(card) {
  const runner = await until("the runner online with its capacity", async () => (await codeStatus()).runners.find((r) => r.online && r.capacity === 1), { timeoutMs: 120_000 });
  check(card, "the runner shows online with its capacity, engine and free memory", runner.canRun === true && runner.engine === "docker" && runner.freeMemoryMb > 0, runner);
}

// ===== the cards =====================================================================================================================

const delegate = (title, scenario, extra = {}) => double("/delegate", { title, description: `Rehearsal card. [[proof:${scenario}]]`, ...extra });

/** Waits until the card is done on the board, answering nothing. */
const finished = (identifier, timeoutMs = 420_000) => until(`${identifier} done`, async () => cardOf(identifier)?.state === "done", { timeoutMs });
const productionQuestion = (identifier) => question(new RegExp(`(Release|production).*${identifier}|${identifier}.*(Release|production)`, "is"), 420_000);

const merged = async (identifier) => (await github()).contents[`cards/${identifier}.txt`];

/** Delegation before any runner exists (LOR-1664). Answers the card, which the runner works later. */
async function receive() {
  await double("/card", { title: "The greeting loses its last letter", description: "An open card already there." });
  const first = await delegate("Greet the visitor", "happy");
  const C = first.identifier;
  check("LOR-1664", `the webhook is answered 200 through the proxy in ${first.sent.ms} ms`, first.sent.status === 200 && first.sent.ms < 5000, first.sent);
  const started = Date.now();
  await until("the first thought", async () => (await activities(first.session)).length, { timeoutMs: 10_000, everyMs: 250 });
  check("LOR-1664", `the first thought is in the session ${Math.round((Date.now() - started + first.sent.ms) / 100) / 10} s after the delegation, with no runner online`, (await activities(first.session))[0].content.type === "thought", await bodies(first.session));
  const again = await double("/replay", { delivery: first.delivery });
  await sleep(5000);
  check("LOR-1664", "the same delivery again is answered as a repeat and starts nothing", again.status === 200 && JSON.parse(again.body).repeat === true && (await activities(first.session)).length === 1 && Object.values(board().cards).length === 1, { again, activities: await bodies(first.session) });
  const stranger = await delegate("Delete everything", "happy", { by: config.stranger });
  await until("the refusal", async () => (await activities(stranger.session)).length, { timeoutMs: 15_000, everyMs: 500 });
  check("LOR-1664", "a delegation by somebody not on the list is refused in its session and queues nothing", (await activities(stranger.session))[0].content.type === "response" && !cardOf(stranger.identifier), await bodies(stranger.session));
  return first;
}

/** The whole road once: claim, clone, change, checks, pull request, delivery by policy, cost, findings. */
async function road(first) {
  const C = first.identifier;
  await online("LOR-1666");
  await modelSaid(C, "work");
  const containers = await runContainers();
  const token = runToken(C);
  check("LOR-1667", "the card runs in a run container on the pinned omp", containers.length >= 1, containers);
  const limits = JSON.parse(await docker(["inspect", "--format", "{{json .HostConfig}}", containers[0]]));
  check("LOR-1667", "the run container drops every capability, has a read-only root and a memory limit", limits.ReadonlyRootfs && limits.CapDrop.includes("ALL") && limits.Memory > 0, { ro: limits.ReadonlyRootfs, caps: limits.CapDrop, memory: limits.Memory });

  const feature = await question(/File this feature/);
  check("LOR-1564", "a feature the run found becomes a question with the drafted card in the head", feature.question.includes("Offer the greeting in two languages") && Boolean(feature.requestedSchema?.properties?.title), feature);
  await answer(feature, "File it");

  const production = await productionQuestion(C);
  const mid = await github();
  const sha = mid.refs["refs/heads/main"];
  check("LOR-1667", "the card's change reaches a pushed branch from a run in a container", mid.pushes.some((line) => line.startsWith(`refs/heads/vera/${C.toLowerCase()} `) && line.endsWith(" app")), mid.pushes);
  check("LOR-1667", "the pull request is merged and main carries the change", mid.pulls.some((pr) => pr.head.ref === `vera/${C.toLowerCase()}` && pr.merged) && (await merged(C)) === "hello", mid.pulls);
  check("LOR-1667", "preview follows the project's policy: its branch is moved to the merged commit", mid.refs["refs/heads/preview"] === sha, mid.refs);
  check("LOR-1667", "production waits for a yes", !Object.keys(mid.refs).some((ref) => ref.startsWith("refs/tags/")), mid.refs);
  await answer(production, "Yes");
  // The double fails the workflow the release's tag starts.
  const revert = await question(/failed its check/);
  const failed = await github();
  check("LOR-1757", "a release whose workflow fails is told as such, with its revert open and not merged", /the workflow \.github\/workflows\/release\.yml ended with failure/.test(revert.question) && failed.pulls.some((pr) => pr.head.ref.startsWith("revert-") && !pr.merged) && failed.refs["refs/heads/main"] === sha, { question: revert.question, pulls: failed.pulls });
  await answer(revert, "No");
  await finished(C);
  const after = await github();
  check("LOR-1667", "after the yes the merged commit is tagged", after.refs[`refs/tags/release-${sha.slice(0, 7)}`] === sha, after.refs);
  check("LOR-1667", "the runs' App was given a read token and a push token of the one repository and no other permission", after.minted.every((m) => m.repositories.join() === "app" && ["contents:read", "contents:write,pull_requests:write", "metadata:read"].includes(Object.entries(m.permissions).map((e) => e.join(":")).join())), after.minted);

  const told = ["Merged ", "Moved the branch preview", `release-${sha.slice(0, 7)}`];
  await tracked("the comments of the delivery and the findings", async () => {
    const found = await commentsOn(first.issue);
    return told.every((word) => found.some((c) => c.includes(word))) && found.filter((c) => /found beside this card/i.test(c)).length === 3;
  });
  const said = await bodies(first.session);
  check("LOR-1667", "the session closes with the run's handoff", said.some((line) => line.startsWith("response: Added cards/")), said);
  const comments = await commentsOn(first.issue);
  check("LOR-1667", "the card is told the merge, the preview and the release, each once", told.every((word) => comments.filter((c) => c.includes(word)).length === 1), comments);

  const state = await linear();
  const titles = state.issues.map((issue) => issue.title);
  check("LOR-1563", "a high bug the run saw is filed on its own, related to the source card", titles.filter((t) => t === "The readme names a script that does not exist").length === 1 && state.relations.some((r) => r.issueId === first.issue), { titles, relations: state.relations });
  check("LOR-1563", "a near duplicate gets a comment on the open card and no second card", titles.filter((t) => t === "The greeting loses its last letter").length === 1 && state.comments.some((c) => c.issueId === state.issues[0].id), state.comments.map((c) => c.body.slice(0, 80)));
  check("LOR-1563", "what became of each finding is told on the source card", comments.filter((c) => /found beside this card/i.test(c)).length === 3, comments);
  check("LOR-1564", "a proposal answered 'File it' from the head creates the card and closes the question", titles.filter((t) => t === "Offer the greeting in two languages").length === 1 && !(await head("GET", "/api/tenant/asks")).body.asks.some((a) => /File this feature/.test(a.question) && (a.status ?? "pending") === "pending"), titles);
  const filed = await head("GET", "/api/tenant/code/filed");
  check("LOR-1564", "the card filed without asking is a ticket card of the chat, with its link", filed.status === 200 && filed.body.filed.length === 1 && filed.body.filed[0].url.startsWith("https://linear.app/"), filed);
  const run = await head("GET", `/api/tenant/code/runs/${C}`);
  check("LOR-1667", "the head draws the run as done", run.status === 200 && run.body.state === "done", run);

  const ledger = await spend();
  check("LOR-1670", `the run's calls are in the spend ledger (${ledger.rows} rows, ${ledger.cost} token credits)`, ledger.rows >= 2 && ledger.cost > 0, ledger);
  await tokenRefused("LOR-1670", token);
  check("LOR-1667", "the clone of a delivered card is removed from the machine", !readdirSync(join(MACHINE, ".local", "share", "vera", "code", "checkouts")).some((name) => name.endsWith(first.issue)), undefined);
}

/** The spend ledger's rows of Vera Code, read from the database. */
async function spend() {
  const env = Object.fromEntries(readFileSync(join(L.state, "compose.env"), "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  const uri = env.VERA_DB_URI.replace("127.0.0.1:27018", "127.0.0.1:27017");
  const out = execFileSync("docker", ["exec", "-e", "URI", "vera-mongo", "sh", "-c", `mongosh --quiet "$URI" --eval 'const r = db.transactions.find({ context: "code" }).toArray(); JSON.stringify({ rows: r.length, cost: -r.reduce((s, t) => s + (t.tokenValue || 0), 0), models: [...new Set(r.map((t) => t.model))] })'`], { env: { ...process.env, URI: uri }, encoding: "utf8" });
  return JSON.parse(out.trim().split("\n").pop());
}

/** A question asked by the run, the runner stopped meanwhile, the answer through the head (LOR-1669). */
async function ask() {
  const card = await delegate("Choose the greeting", "ask");
  const C = card.identifier;
  const asked = await question(new RegExp(`${C}: Which greeting should the card add\\?`), 420_000);
  const elicited = await tracked("the question in the card's session", async () => (await bodies(card.session)).some((line) => line.startsWith("elicitation: ")));
  check("LOR-1669", "the run's question reaches the head and the card's session", elicited, await bodies(card.session));
  await until("the run stopped, waiting", async () => cardOf(C)?.state === "awaiting-owner" && (await runContainers()).length === 0, { timeoutMs: 90_000 });
  check("LOR-1669", "the asking run's process is stopped and holds no slot", true);
  await docker(["stop", "-t", "30", "proof-runner"]);
  await docker(["start", "proof-runner"]);
  await sleep(5000);
  const before = (await modelCalls()).filter((call) => call.card === C).length;
  await answer(asked, "ciao");
  const production = await productionQuestion(C);
  const resumed = (await modelCalls()).filter((call) => call.card === C).slice(before)[0];
  check("LOR-1669", "the same session goes on with the answer, after a restart of the runner", Boolean(resumed?.results.ask) && resumed.users >= 2, resumed);
  check("LOR-1669", "the answer is what the merged change carries", (await merged(C)) === "ciao", await merged(C));
  const refs = Object.keys((await github()).refs).filter((ref) => ref.startsWith("refs/tags/"));
  await answer(production, "No");
  await finished(C);
  const after = Object.keys((await github()).refs).filter((ref) => ref.startsWith("refs/tags/"));
  const declined = await tracked("the refusal on the card", async () => (await commentsOn(card.issue)).some((c) => c.includes("Not released to production")));
  check("LOR-1667", "production answered no releases nothing and says so on the card", after.length === refs.length && declined, { after, comments: await commentsOn(card.issue) });
}

/** The runner killed half way and restarted (LOR-1667). */
async function killed() {
  const card = await delegate("Survive a dead runner", "kill");
  const C = card.identifier;
  await modelSaid(C, "sleep");
  const { epoch } = cardOf(C);
  await docker(["kill", "--signal", "KILL", "proof-runner"]);
  const orphans = await runContainers();
  log(`killed: ${orphans.length} run container(s) left running`);
  await docker(["start", "proof-runner"]);
  await until("the orphaned container removed", async () => !(await runContainers()).some((id) => orphans.includes(id)), { timeoutMs: 60_000 });
  check("LOR-1667", `started again, the runner leaves no container of the run that was killed (${orphans.length} was running)`, true);
  await until("the card claimed again", async () => cardOf(C)?.epoch > epoch, { timeoutMs: 200_000 });
  const production = await productionQuestion(C);
  const calls = (await modelCalls()).filter((call) => call.card === C);
  check("LOR-1667", "the run finishes in the same session and is not given its brief twice", calls.filter((call) => Object.keys(call.results).length === 0 && call.users === 1).length === 1 && calls.some((call) => call.results.work && call.users >= 2), calls.map((c) => ({ said: c.said, users: c.users, results: Object.keys(c.results) })));
  check("LOR-1667", "the work done before the kill is delivered once", (await merged(C)) === "once", await merged(C));
  await answer(production, "No");
  await finished(C);
}

/** Stopped on purpose: the runner gives the card back, and the head's stop ends a run (LOR-1666). */
async function stopped() {
  const card = await delegate("Never finish", "stop");
  const C = card.identifier;
  await modelSaid(C, "sleep");
  await docker(["stop", "-t", "60", "proof-runner"]);
  check("LOR-1666", "a runner that is stopped gives its card back and leaves no container", cardOf(C)?.state === "queued" && !cardOf(C).claim && (await runContainers()).length === 0, { card: cardOf(C), containers: await runContainers() });
  await sleep(3000);
  check("LOR-1666", "a runner that was stopped is no longer reported, so nothing misses it", (await codeStatus()).runners.length === 0, (await codeStatus()).runners);
  await docker(["start", "proof-runner"]);
  await modelSaid(C, "again");
  const token = runToken(C);
  const run = await head("GET", `/api/tenant/code/runs/${C}`);
  check("LOR-1667", "the head draws the run as running, with a stop", run.body.state === "running" && run.body.canStop === true, run);
  const stop = await head("POST", `/api/tenant/code/runs/${C}/stop`, { run: run.body.run });
  check("LOR-1667", "a stop from the head is taken", stop.status === 200 && stop.body.state === "done", stop);
  const at = Date.now();
  await until("the stopped run's container gone", async () => (await runContainers()).length === 0, { timeoutMs: 90_000, everyMs: 1000 });
  check("LOR-1667", `the run's container is gone ${Math.round((Date.now() - at) / 1000)} s after the stop`, true);
  const toldWho = await tracked("who stopped it in the card's session", async () => (await bodies(card.session)).some((line) => line.startsWith("response: ") && line.includes(config.owner)));
  check("LOR-1667", "the card's session is told who stopped it", toldWho, await bodies(card.session));
  await tokenRefused("LOR-1670", token);
  check("LOR-1667", "nothing of a stopped card is merged", (await merged(C)) === undefined, await merged(C));
}

/** A usage limit parks the run until the reset (LOR-1670). */
async function parked() {
  const card = await delegate("Wait for the limit to reset", "limit");
  const C = card.identifier;
  const held = await until("the card parked", async () => {
    const found = cardOf(C);
    return found?.state === "queued" && found.notBefore > Date.now() ? found : null;
  }, { timeoutMs: 240_000 });
  const run = await head("GET", `/api/tenant/code/runs/${C}`);
  check("LOR-1670", `a reached limit parks the run until the reset (${Math.round((held.notBefore - Date.now()) / 1000)} s away)`, run.body.state === "queued" && run.body.heldFor === "a usage limit", run);
  const production = await productionQuestion(C);
  const work = (await modelCalls()).find((call) => call.card === C && call.said === "work");
  check("LOR-1670", "the run is taken up again after the reset and finishes", work.at >= held.notBefore && (await merged(C)) === "after the reset", { calledAt: work.at, notBefore: held.notBefore });
  await answer(production, "No");
  await finished(C);
}

/** Two machines of different ability: which takes what, both at once, and one lost half way (LOR-1758). */
async function spread() {
  const boxId = (await codeStatus()).runners.find((r) => r.online).id;
  await pairMachine(SMALL);
  await startRunner(SMALL);
  const small = await until("the second runner online", async () => (await codeStatus()).runners.find((r) => r.id !== boxId && r.online), { timeoutMs: 120_000 });
  check("LOR-1758", "a second machine is a runner beside the first, and says what it is", small.name === SMALL.name && small.browser === false && small.memoryMb > 0 && ["amd64", "arm64"].includes(small.arch), small);

  await docker(["stop", "-t", "60", BOX.runner]);
  const page = await delegate("Draw the page", "hold", { team: "WEB" });
  const P = page.identifier;
  const why = await until("why the card waits, on the card", async () => (await bodies(page.session)).find((line) => line.includes("needs a browser")), { timeoutMs: 180_000, everyMs: 2000 });
  check("LOR-1758", "a card that needs a browser is not given to the machine that takes none, and says so", why.includes(SMALL.name) && cardOf(P).state === "queued", { why, card: cardOf(P) });
  const fix = await delegate("Fix the greeting", "takeover");
  const F = fix.identifier;
  await modelSaid(F, "sleep");
  check("LOR-1758", "which takes another card meanwhile", cardOf(F).claim?.runner === small.id && cardOf(P).state === "queued", { fix: cardOf(F), page: cardOf(P) });

  await onMachine(BOX, `${vera(BOX)} code enable --capacity 2 2>&1`);
  await docker(["start", BOX.runner]);
  await modelSaid(P, "sleep");
  const both = [cardOf(P).claim?.runner, cardOf(F).claim?.runner];
  check("LOR-1758", "the browser card goes to the machine that takes one: two cards run at once on two machines", both[0] === boxId && both[1] === small.id && (await runContainers()).length >= 2, { both, containers: await runContainers() });

  const { epoch, session: first } = cardOf(F);
  await docker(["kill", "--signal", "KILL", SMALL.runner]);
  await until("the lost machine's card taken over", async () => cardOf(F)?.claim?.runner === boxId && cardOf(F).epoch > epoch, { timeoutMs: 240_000 });
  check("LOR-1758", "a machine killed half way leaves its card to the other, past its lease, in a session of its own", cardOf(F).session !== first && cardOf(P).claim?.runner === boxId, cardOf(F));
  const production = await productionQuestion(F);
  const look = (await modelCalls()).find((call) => call.card === F && call.results.look);
  check("LOR-1758", "which goes on from the pushed branch: its clone has the lost run's commit", look.results.look.includes("once") && (await merged(F)) === "once", { look, merged: await merged(F) });
  await answer(production, "No");
  await finished(F);

  const run = await head("GET", `/api/tenant/code/runs/${P}`);
  await head("POST", `/api/tenant/code/runs/${P}/stop`, { run: run.body.run });
  await until("the second machine's run container left", async () => (await runContainers()).length === 1, { timeoutMs: 90_000, everyMs: 1000 });
  await docker(["start", SMALL.runner]);
  await until("the lost machine back, what it left removed", async () => (await runContainers()).length === 0, { timeoutMs: 90_000, everyMs: 1000 });
  await docker(["stop", "-t", "60", SMALL.runner]);
  await onMachine(BOX, `${vera(BOX)} code enable --capacity 1 2>&1`);
}

/** A red check, then a review with two comments, each bring the card back until its pull request merges (LOR-1755). */
async function rounds() {
  // The card is read as it is delegated, so its branch is named before any run.
  const card = await delegate("Come back until it merges", "rounds");
  const C = card.identifier;
  await double("/github/rounds", { branch: `vera/${C.toLowerCase()}` });
  const merge = await question(/A review asked for changes on .* Merge it/s, 420_000);
  const calls = (await modelCalls()).filter((call) => call.card === C);
  const told = calls.map((call) => call.told).filter(Boolean).join("\n");
  check("LOR-1755", "a failed check brings the card back with the check's name and its log", told.includes("`lint` failed") && told.includes("cards are one line short"), told);
  check("LOR-1755", "a review brings it back once with both comments and their files, and nothing of the stranger's", told.includes("Add a second line.") && told.includes("And keep the check passing.") && told.includes("check.sh, line 1") && !told.includes("delete the repository"), told);
  check("LOR-1755", "each round goes on in the same session, on the same branch", calls.some((call) => call.results.work && call.results.review) && (await github()).pulls.filter((pr) => pr.head.ref === `vera/${C.toLowerCase()}`).length === 1, calls.map((call) => ({ said: call.said, results: Object.keys(call.results) })));
  const said = await tracked("the rounds in the session", async () => {
    const lines = await bodies(card.session);
    return ["Round 1 of 3", "Round 2 of 3"].every((round) => lines.some((line) => line.includes(round)));
  });
  check("LOR-1755", "the card's session says which round it is and why", said, await bodies(card.session));
  await answer(merge, "Yes");
  const production = await productionQuestion(C);
  check("LOR-1755", "the pull request is merged with the work of the three runs", (await merged(C)) === "one\ntwo\nthree", await merged(C));
  await answer(production, "No");
  await finished(C);
}

/** A card moved to the rework state while it is worked starts over (LOR-1756). */
async function reworked() {
  const card = await delegate("Start this one over", "rework");
  const C = card.identifier;
  await modelSaid(C, "sleep");
  const moved = await double("/move", { issueId: card.issue, state: "Rework" });
  check("LOR-1756", "the move to the rework state is taken", moved.status === 200, moved);
  const production = await productionQuestion(C);
  const branch = `vera/${C.toLowerCase()}`;
  const pulls = async () => (await github()).pulls.filter((pr) => pr.head.ref.startsWith(branch));
  const closed = await tracked("the earlier pull request closed and told of the new one", async () => {
    const [first, second] = await pulls();
    return first.state === "closed" && !first.merged && second && first.comments.some((line) => line.includes(second.html_url));
  });
  const [first, second] = await pulls();
  check("LOR-1756", "it ends on a second branch and a second pull request, the first closed with a link to it", closed && second.head.ref === `${branch}-r2`, [first, second]);
  check("LOR-1756", "nothing of the first attempt is merged", (await merged(C)) === "again", await merged(C));
  await answer(production, "No");
  await finished(C);
}

// ===== the phases ====================================================================================================================

function edit(change, message) {
  const file = join(L.tenantDir, "tenant.yaml");
  const doc = parseDocument(readFileSync(file, "utf8"));
  change(doc);
  writeFileSync(file, String(doc));
  const git = (...args) => execFileSync("git", ["-c", "user.name=code-proof", "-c", "user.email=proof@example.test", "-C", L.tenantsRoot, ...args], { encoding: "utf8" });
  git("add", "-A", L.tenantDir);
  if (git("diff", "--cached", "--name-only").trim() !== "") git("commit", "-q", "-m", message);
  const tenant = loadTenant(L.tenantDir);
  log(`tenant: features on: ${Object.entries(tenant.features).filter(([, on]) => on).map(([k]) => k).join(", ")}`);
}

async function main() {
  if (phase === "trim") return edit(trimForCode, "proof: the services the proof does not use, off");
  if (phase === "off") {
    const containers = await docker(["ps", "--all", "--format", "{{.Names}}"]);
    check("LOR-1663", "with the flag off the installation has no code container", !containers.split("\n").includes("vera-code"), containers);
    const env = readFileSync(join(L.state, "compose.env"), "utf8");
    check("LOR-1663", "with the flag off compose.env carries nothing of it", !/VERA_CODE_PORT|VERA_RUNNER_IMAGE|VERA_INPUTS_CODE|[=,]code(,|$)/m.test(env), env.split("\n").filter((l) => /CODE|RUNNER|PROFILES/.test(l)));
    return check("LOR-1663", "with the flag off the services have no code state", !readdirSync(join(L.svcHome, ".local", "state", "vera", config.tenant)).includes("code"), undefined);
  }
  if (phase === "enable") {
    mkdirSync(L.credentialDir, { recursive: true });
    for (const file of Object.values(CREDENTIALS)) copyFileSync(join(config.secretsDir, file), join(L.credentialDir, file));
    return edit((doc) => enableCode(doc, { repo: config.repo, image: config.runnerImage, model: `anthropic/${config.modelId}` }), "proof: Vera Code on");
  }
  if (phase === "connect") {
    const health = await docker(["inspect", "--format", "{{.State.Health.Status}}", "vera-code"]);
    check("LOR-1663", "with the flag on the code service is up and healthy", health === "healthy", health);
    const app = ["exec", "vera-code", "node", "src/services/code/linear-app.mjs", "connect", INSTALLATION];
    const state = new URL(/https:\S+/.exec(await docker(app))[0]).searchParams.get("state");
    const connected = await docker([...app, `http://localhost/vera/linear?code=proof-code&state=${state}`]);
    check("LOR-1664", "the app connects with the address the browser is sent back to", /Connected: Vera in acme/.test(connected), connected);
    return;
  }
  if (phase === "story") {
    const first = await receive();
    await pairMachine(BOX);
    await startRunner(BOX);
    await road(first);
    await ask();
    await killed();
    await stopped();
    await parked();
    await spread();
    await rounds();
    await reworked();
    const status = await codeStatus();
    check("LOR-1664", "no tracker write was refused", board().failures.length === 0 && status.trackers.every((t) => t.ok), { failures: board().failures, status });
    log(`story: ${passed.length} things shown`);
    return;
  }
  if (phase === "board") {
    const { cards, findings } = board();
    return log(`board: ${JSON.stringify({ cards: Object.fromEntries(Object.entries(cards).map(([k, c]) => [k, c.state])), findings: Object.keys(findings ?? {}).length })}`);
  }
  throw new Error(`no phase ${phase}`);
}

main().catch(async (error) => {
  log(`FAIL ${error.message}`);
  if (phase === "story") {
    const logs = async (name) => {
      const { stdout, stderr } = await promisify(execFile)("docker", ["logs", "--tail", "60", name], { maxBuffer: 16 * 1024 * 1024 });
      return `${stdout}${stderr}`;
    };
    for (const [name, read] of [["board", async () => board()], ["model", modelCalls], ["runner", () => logs("proof-runner")], ["code", () => logs("vera-code")]]) {
      const value = await read().catch((e) => `not read: ${e.message}`);
      log(`--- ${name}\n${(typeof value === "string" ? value : JSON.stringify(value)).slice(-6000)}`);
    }
  }
  process.exit(1);
});
