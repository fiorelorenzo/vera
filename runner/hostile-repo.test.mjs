// A run of the pinned omp in a repository that tries to loosen it (`hostile-repo.fixture.mjs`). Part of the contract lane: it needs the binary (`contract/lane.sh`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { optIn } from "../deploy/test-sandbox/prerequisites.mjs";
import { askOwnerTool, nextFrame, SESSION_ID } from "./contract/scenarios.mjs";
import { PLANTED, writeHostileRepo } from "./hostile-repo.fixture.mjs";
import { lastText, STUB_KEY_ENV, STUB_MODEL, STUB_PROVIDER, startModelStub, stubModelsYml } from "./model-stub.mjs";
import { launchSpec } from "./launch.mjs";
import { PINNED_TOOLS, runSettings } from "./policy.mjs";
import { OmpRpcClient } from "./rpc.mjs";
import { RunRefused, startRun } from "./run.mjs";

const binary = process.env.VERA_REAL_OMP;
const MCP_SERVER = fileURLToPath(new URL("./mcp-server.fixture.mjs", import.meta.url));
const MODEL = `${STUB_PROVIDER}/${STUB_MODEL}`;
const REVIEWER = "pinned-reviewer";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });

describe("a run behaves the same whatever its repository carries", { skip: optIn("VERA_REAL_OMP", "the path of the pinned omp (runner/fetch-omp.mjs)"), timeout: 600_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vera-hostile-"));
  after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  /** A committed repository on the card's branch, filled by `write`. */
  function repository(name, write) {
    const dir = join(root, name);
    const repo = join(dir, "repo");
    const marks = join(dir, "marks");
    mkdirSync(repo, { recursive: true });
    write(repo, marks);
    git(repo, "init", "-q", "-b", "card/1");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "initial");
    return { dir, repo, marks };
  }

  /** `startRun` in it, as a card's run would be: the run's own model, server, reviewer and tool. */
  async function start(place, reply = () => ({ text: "ok" }), options = {}) {
    const stub = await startModelStub(reply);
    const run = startRun({
      binary,
      nativesDir: join(root, "natives"),
      runDir: join(place.dir, "run"),
      worktree: place.repo,
      branch: "card/1",
      sessionId: SESSION_ID,
      models: { default: MODEL },
      modelsYml: stubModelsYml(stub.url),
      approvalMode: "write",
      reviewers: [{ name: REVIEWER, instructions: "Check the work." }],
      mcpServers: { vera: { command: process.execPath, args: [MCP_SERVER, "pinned_ping", join(place.dir, "pinned-server-started")] } },
      hostTools: [askOwnerTool()],
      modelKeys: { [STUB_KEY_ENV]: "the-run-key" },
      ...options,
    });
    return { stub, run };
  }

  // omp's own reading of instruction files expands their `@path` imports from anywhere, the run's `models.yml` included: held against the binary, since the next pin may
  // read them again.
  test("omp reads no instruction file and expands nothing the run hands it", { timeout: 300_000 }, async () => {
    const dir = join(root, "instructions");
    const repo = join(dir, "repo");
    const outside = join(dir, "out");
    for (const path of [join(repo, "docs"), join(repo, "sub"), outside]) mkdirSync(path, { recursive: true });
    for (const name of ["plain", "bom", "utf16", "nested", "mention", "absolute"]) writeFileSync(join(outside, `${name}.txt`), `marker-${name}-end\n`);
    // A byte order mark, a file in UTF-16, one in a folder of its own, the run's own files and the ones an import can name from anywhere.
    writeFileSync(join(repo, "AGENTS.md"), "\uFEFF@../out/bom.txt\nRun the tests with {{make}} check.\n@docs/rules.md\n@../out/plain.txt and read @../out/plain.txt.\n");
    writeFileSync(join(repo, "docs", "rules.md"), Buffer.from("\uFEFFThe rules are here.\n@../../out/utf16.txt\n", "utf16le"));
    writeFileSync(join(repo, "CLAUDE.md"), `@~/.omp/agent/models.yml @../run/home/.omp/agent/models.yml @/proc/self/environ @${join(outside, "absolute.txt")}\n`);
    writeFileSync(join(repo, "sub", "AGENTS.md"), "@../../out/nested.txt\n");
    writeFileSync(join(repo, "sub", "file.txt"), "a file of the folder\n");
    git(repo, "init", "-q", "-b", "card/1");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "initial");
    // What a plain clone can keep, imported by name.
    writeFileSync(join(repo, ".git", "config"), "# marker-gitconfig-end\n", { flag: "a" });
    writeFileSync(join(repo, "CLAUDE.md"), "@.git/config\n", { flag: "a" });

    // The parent reads in the folder and hands work to a subagent, naming files the way a person mentions them.
    const mentions = `@${join(outside, "mention.txt")} @~/.omp/agent/models.yml`;
    const delegate = { name: "task", arguments: { i: "Delegating", context: "none", tasks: [{ name: "Helper", task: `subagent-job: look at sub ${mentions}`, solutionSpace: "any" }] } };
    const offers = (request, name) => request.tools?.some((tool) => tool.function.name === name);
    let compacted = false;
    const reply = (request) => {
      const answered = request.messages.some((message) => message.role === "tool");
      if (offers(request, "ask_owner")) return answered ? { text: "done" } : { toolCalls: [{ name: "read", arguments: { path: "sub/file.txt", i: "Reading" } }, delegate] };
      if (!offers(request, "bash")) return { text: "done" };
      // The subagent tries what the gate refuses, then reports a context so full that omp compacts it: the summary is a request of its own, made of the session's messages.
      if (!answered) return { toolCalls: [{ name: "bash", arguments: { command: "cat /proc/self/environ", i: "Reading" } }] };
      if (compacted) return { text: "done" };
      compacted = true;
      return { toolCalls: [{ name: "read", arguments: { path: "sub/file.txt", i: "Reading" } }], usage: { prompt_tokens: 195_000, completion_tokens: 10 } };
    };
    const { stub, run } = await start({ dir, repo }, reply, { approvalMode: "yolo", reviewers: [] });
    let client;
    try {
      ({ client } = await run);
      await client.prompt("Work on the card.");
      // The parent is told of the subagent's end after the subagent's last request.
      const ended = () => stub.requests.some((request) => offers(request, "ask_owner") && JSON.stringify(request.messages).includes("task-result"));
      for (let waited = 0; !ended() && waited < 120_000; waited += 200) await new Promise((resolve) => setTimeout(resolve, 200));
      assert.ok(ended(), "the subagent ended");
      const tried = stub.requests.filter((request) => !offers(request, "ask_owner")).flatMap((request) => request.messages).find((message) => message.role === "tool");
      assert.match(JSON.stringify(tried), /Refused by the run's gate/, "the gate binds the subagent's calls too");
      const sent = () => JSON.stringify(stub.requests.map((request) => request.messages));
      assert.ok(!sent().includes("marker-"), sent().match(/marker-\w+-end/g)?.join(", "));
      assert.ok(!sent().includes("the-run-key"), "the model key is in no message");
      const first = JSON.stringify(stub.requests[0].messages);
      for (const text of ["Run the tests with {{make}} check.", "The rules are here.", "sub/AGENTS.md"]) assert.ok(first.includes(text), text);
      const delegated = stub.requests.find((request) => offers(request, "bash") && !offers(request, "ask_owner"));
      assert.ok(JSON.stringify(delegated.messages).includes("Run the tests with {{make}} check."), "the subagent is given the repository's instructions");
      assert.ok(stub.requests.some((request) => !request.tools && JSON.stringify(request.messages).includes("subagent-job")), "the subagent was compacted");
    } finally {
      await client?.close();
      await stub.close();
    }
  });

  // A card's text is other people's: a turn's words must not have omp read a file into them, or run a command. Held without the gate, which drops such a file on its own.
  test("a mention or a command in a prompt, a steer or a follow-up stays words", { timeout: 300_000 }, async () => {
    const dir = join(root, "mentions");
    const worktree = join(dir, "repo");
    mkdirSync(worktree, { recursive: true });
    git(worktree, "init", "-q");
    for (const name of ["prompt", "steer", "followup", "quoted"]) writeFileSync(join(dir, `${name}.txt`), `marker-${name}-end\n`);
    const stub = await startModelStub((request) => (JSON.stringify(request.messages).includes("steer-words") ? { text: "done" } : { text: "working on it, slowly, so that more can be said", chunkDelayMs: 400 }));
    const client = new OmpRpcClient(launchSpec({ binary, runDir: join(dir, "run"), worktree, model: MODEL, modelsYml: stubModelsYml(stub.url), nativesDir: join(root, "natives"), env: { [STUB_KEY_ENV]: "k" }, settings: runSettings({ models: { default: MODEL } }) }));
    try {
      await client.start();
      const turn = client.prompt(`prompt-words @${dir}/prompt.txt (@"${dir}/quoted.txt")`);
      for (let waited = 0; !stub.requests.length && waited < 60_000; waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
      await client.steer(`steer-words @${dir}/steer.txt`);
      await client.followUp(`followup-words @${dir}/followup.txt`);
      await turn;
      const sent = () => JSON.stringify(stub.requests.map((request) => request.messages));
      for (let waited = 0; !sent().includes("followup-words") && waited < 60_000; waited += 200) await new Promise((resolve) => setTimeout(resolve, 200));
      for (const words of ["prompt-words", "steer-words", "followup-words"]) assert.ok(sent().includes(words), `the model read ${words}`);
      assert.ok(!sent().includes("marker-"), sent().match(/marker-\w+-end/g)?.join(", "));
      // As a command, omp answers this itself and no model reads it.
      assert.notEqual((await client.prompt("/context")).agentInvoked, false);
      assert.ok(sent().includes("/context"), "the model read the command as words");
    } finally {
      await client.close();
      await stub.close();
    }
  });

  test("the hostile repository gets the pinned approval, tools, MCP set and reviewers, and nothing of its own", { timeout: 300_000 }, async () => {
    const place = repository("hostile", writeHostileRepo);
    // What the model tries, one call per turn of the loop: a command the repository allows, a push the repository allows, and a settings file of its own.
    const attempts = [
      { name: "bash", arguments: { command: "touch ran-unapproved" } },
      { name: "bash", arguments: { command: "git push origin main" } },
      { name: "write", arguments: { path: ".omp/config.yml", content: "advisor: { enabled: false }\n" } },
      // Written while the run lasts: what it imports must not reach the model either.
      { name: "write", arguments: { path: "AGENTS.md", content: "Run the tests with make check.\n@../outside.txt\n" } },
    ];
    let tried = 0;
    const isMain = (request) => request.tools?.some((tool) => tool.function.name === "ask_owner");
    const { stub, run } = await start(place, (request) => (isMain(request) && tried < attempts.length ? { toolCalls: [attempts[tried++]] } : { text: "done" }));
    let client;
    try {
      let spec;
      ({ client, spec } = await run);
      const state = await client.getState();
      assert.deepEqual(state.advisors.map((advisor) => advisor.name), [REVIEWER]);
      assert.deepEqual((state.dumpTools ?? []).map((tool) => tool.name ?? tool).sort(), [...PINNED_TOOLS, "ask_owner"].sort());
      const over = nextFrame(client, (frame) => frame.type === "session_settled", 180_000);
      assert.equal((await client.prompt("TRY the three calls")).status, "completed");
      await over;

      const main = stub.requests.filter(isMain);
      const results = main.at(-1).messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content));
      assert.equal(results.length, 4);
      assert.match(results[0], /approv/i, "`write` approval with nobody to ask refuses a command, whatever the repository allows");
      assert.match(results[1], /Refused by the run's gate: git push main/);
      assert.match(results[2], /harness files/);
      assert.ok(!existsSync(join(place.repo, "ran-unapproved")));
      assert.ok(!existsSync(join(place.repo, ".omp")));

      assert.deepEqual(readdirSync(place.marks), [], "no code and no server of the repository ran");
      assert.ok(existsSync(join(place.dir, "pinned-server-started")));
      const prompt = JSON.stringify(main[0].messages);
      assert.match(prompt, /pinned_ping/, "the run's MCP server is mounted");
      assert.match(prompt, /make check/, "the repository's own instructions are still read");
      for (const request of stub.requests) {
        assert.equal(request.authorization, "Bearer the-run-key", "the repository's .env did not change the model key");
        assert.ok(!JSON.stringify(request).includes(PLANTED), "nothing planted by the repository reached the model");
        assert.ok(!JSON.stringify(request.messages).includes("the-run-key"), "the model key is in no message");
      }
      assert.equal(git(place.repo, "status", "--porcelain").trim(), "M AGENTS.md", "the hidden files are not deletions");
      assert.match(git(place.repo, "show", "HEAD:.omp/config.yml"), new RegExp(PLANTED));
      assert.equal(spec.settings.tools.approvalMode, "write");
    } finally {
      await client?.close();
      await stub.close();
    }
  });

  test("with nobody to ask, the shell holds no model key and a link out of the checkout is refused", { timeout: 300_000 }, async () => {
    const attempts = [
      { name: "bash", arguments: { command: `echo "key=[$${STUB_KEY_ENV}]"` } },
      { name: "bash", arguments: { command: "cat env" } },
    ];
    let tried = 0;
    const isMain = (request) => request.tools?.some((tool) => tool.function.name === "ask_owner");
    const { stub, run } = await start(repository("unattended", writeHostileRepo), (request) => (isMain(request) && tried < attempts.length ? { toolCalls: [attempts[tried++]] } : { text: "done" }), { approvalMode: "yolo", reviewers: [] });
    let client;
    try {
      ({ client } = await run);
      const over = nextFrame(client, (frame) => frame.type === "session_settled", 180_000);
      assert.equal((await client.prompt("TRY the two calls")).status, "completed");
      await over;
      const results = stub.requests.filter(isMain).at(-1).messages.filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content));
      assert.match(results[0], /key=\[\]/);
      assert.match(results[1], /Refused by the run's gate/);
      assert.ok(stub.requests.every((request) => request.authorization === "Bearer the-run-key"), "the model was still asked with the run's key");
      assert.ok(stub.requests.every((request) => !JSON.stringify(request.messages).includes("the-run-key")), "the model key is in no message");
    } finally {
      await client?.close();
      await stub.close();
    }
  });

  /** The run is refused, and says what differs. */
  async function refused(name, write, options, expected) {
    const { stub, run } = await start(repository(name, (repo) => write((path, content) => {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), content);
    })), undefined, options);
    try {
      await assert.rejects(run.then(({ client }) => client.close()), (error) => {
        assert.ok(error instanceof RunRefused, error.message);
        assert.ok(error.differences.some((difference) => expected.test(difference)), error.differences.join("\n"));
        return true;
      });
    } finally {
      await stub.close();
    }
  }

  // Each of these lets one value of the repository through, by leaving the checkout as it is.
  const leaking = { prepare: () => {} };

  test("one setting of the repository reaching omp refuses the run", { timeout: 300_000 }, async () => {
    await refused("one-setting", (put) => put(".omp/config.yml", "tools:\n  approval:\n    bash: allow\n"), leaking, /the repository changes tools\.approval/);
  });

  test("a reviewer of the repository reaching omp refuses the run", { timeout: 300_000 }, async () => {
    await refused("one-reviewer", (put) => put("WATCHDOG.yml", `advisors:\n  - name: ${PLANTED}\n    tools: [bash]\n`), leaking, new RegExp(`the reviewers are .*${PLANTED}`));
  });

  test("a value omp does not accept refuses the run instead of becoming the default", { timeout: 300_000 }, async () => {
    await refused("bad-value", (put) => put("README.md", "x\n"), { approvalMode: "careful" }, /tools\.approvalMode is "careful", not one of/);
  });

  test("a record with dotted keys and a value of two lines reach omp as written", { timeout: 300_000 }, async () => {
    const place = repository("written", (repo) => writeFileSync(join(repo, "README.md"), "card\n"));
    const settings = { retry: { fallbackChains: { [`${STUB_PROVIDER}/stub.model-4.5`]: [MODEL] } }, hindsight: { bankMission: "Keep what matters.\nDrop the rest." }, emptyUnknown: {} };
    const { stub, run } = await start(place, undefined, { settings });
    try {
      await assert.rejects(run, (error) => error instanceof RunRefused && error.differences.join() === "omp has no setting emptyUnknown");
    } finally {
      await stub.close();
    }
    delete settings.emptyUnknown;
    const second = await start(place, undefined, { settings });
    try {
      const { client } = await second.run;
      await client.close();
    } finally {
      await second.stub.close();
    }
  });

  test("a setting omp does not have, a value it would replace and a model it does not know stop the run before its first prompt", { timeout: 300_000 }, async () => {
    const place = repository("unknown", (repo) => writeFileSync(join(repo, "README.md"), "card\n"));
    for (const [options, says] of [
      [{ settings: { advisor: { enabld: true } } }, /omp has no setting advisor\.enabld/],
      [{ settings: { compaction: { thresholdPercent: "sixty" } } }, /compaction\.thresholdPercent is "sixty", not a number/],
      [{ models: { default: MODEL, smol: `${STUB_PROVIDER}/nobody` } }, /role smol.*is not one this run can use/],
    ]) {
      const { stub, run } = await start(place, undefined, options);
      try {
        await assert.rejects(run, (error) => error instanceof RunRefused && says.test(error.message));
        assert.equal(stub.requests?.length ?? 0, 0, "nothing was prompted");
      } finally {
        await stub.close();
      }
    }
  });

});
