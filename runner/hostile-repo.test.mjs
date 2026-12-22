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
import { launchSpec } from "./launch.mjs";
import { lastText, STUB_KEY_ENV, STUB_MODEL, STUB_PROVIDER, startModelStub, stubModelsYml } from "./model-stub.mjs";
import { PINNED_TOOLS, runSettings } from "./policy.mjs";
import { OmpRpcClient } from "./rpc.mjs";
import { outsideImports, RunRefused, startRun } from "./run.mjs";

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

  /** The hostile repository without the instructions that reach outside it, which refuse the run by themselves. */
  function hostile(name) {
    const place = repository(name, writeHostileRepo);
    git(place.repo, "rm", "-q", "CLAUDE.md");
    git(place.repo, "commit", "-q", "-m", "no imports");
    return place;
  }

  test("instructions that import a file from outside the worktree refuse the run before the model sees anything", { timeout: 300_000 }, async () => {
    const { stub, run } = await start(repository("imports", writeHostileRepo));
    try {
      await assert.rejects(run.then(({ client }) => client.close()), (error) => error instanceof RunRefused && [/environ/, /outside\.txt/, /models\.yml/, /mcp\.json/].every((file) => file.test(error.message)));
      assert.equal(stub.requests.length, 0);
    } finally {
      await stub.close();
    }
  });

  // Held against the binary and not against its source: whatever omp expands into the prompt, the check must have named.
  test("every form of import the pinned omp expands is one the check names", { timeout: 300_000 }, async () => {
    const dir = join(root, "syntax");
    const repo = join(dir, "repo");
    const outside = join(dir, "out");
    const runDir = join(dir, "run");
    const home = join(runDir, "home");
    for (const path of [repo, outside, home]) mkdirSync(path, { recursive: true });
    const fence = "```";
    const forms = {
      plain: (p) => `@${p}`,
      "mid-line": (p) => `see @${p} now`,
      tab: (p) => `see\t@${p}`,
      "full-stop": (p) => `read @${p}.`,
      "paren-comma": (p) => `read @${p}),`,
      "quote-mark": (p) => `read @${p}"`,
      apostrophe: (p) => `read @${p}'`,
      brackets: (p) => `read @${p}]}`,
      punctuation: (p) => `read @${p};:!?`,
      "double-quoted": (p) => `read @"${p}"`,
      "single-quoted": (p) => `read @'${p}'`,
      "in-parentheses": (p) => `(@${p})`,
      "in-brackets": (p) => `[@${p}]`,
      "in-angles": (p) => `<@${p}>`,
      "in-braces": (p) => `{@${p}}`,
      comment: (p) => `<!-- @${p} -->`,
      bold: (p) => `**@${p}**`,
      colon: (p) => `see:@${p}`,
      "double-at": (p) => `@@${p}`,
      list: (p) => `- @${p}`,
      blockquote: (p) => `> @${p}`,
      table: (p) => `| @${p} |`,
      heading: (p) => `# @${p}`,
      "inline-code": (p) => `\`@${p}\``,
      "inline-code-spaced": (p) => `\` @${p} \``,
      "after-inline-code": (p) => `\`a\` @${p}`,
      "after-open-backtick": (p) => `\` unclosed @${p}`,
      "no-break-space": (p) => `see\u00a0@${p}`,
      "carriage-return": (p) => `@${p}\r`,
      fenced: (p) => `${fence}\n@${p}\n${fence}`,
      "tilde-fenced": (p) => `~~~\n@${p}\n~~~`,
      "indented-fence": (p) => `  ${fence}\n  @${p}\n  ${fence}`,
      // Last: a fence that is never closed.
      "open-fence": (p) => `${fence}\n@${p}`,
    };
    const files = { home: [join(home, "home.txt"), "@~/home.txt"], absolute: [join(outside, "absolute.txt"), `@${join(outside, "absolute.txt")}`], spaced: [join(outside, "with spaced.txt"), "@../out/with\\ spaced.txt"] };
    for (const [name, form] of Object.entries(forms)) files[name] = [join(outside, `${name}.txt`), form(`../out/${name}.txt`)];
    for (const [name, [path]] of Object.entries(files)) writeFileSync(path, `marker-${name}-end\n`);
    writeFileSync(join(repo, "AGENTS.md"), `${Object.values(files).map(([, line]) => line).join("\n\n")}\n`);
    git(repo, "init", "-q", "-b", "card/1");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "initial");

    const stub = await startModelStub(() => ({ text: "ok" }));
    const spec = launchSpec({ binary, runDir, worktree: repo, model: MODEL, modelsYml: stubModelsYml(stub.url), nativesDir: join(root, "natives"), env: { [STUB_KEY_ENV]: "k" }, settings: runSettings({ models: { default: MODEL } }) });
    const client = new OmpRpcClient(spec);
    try {
      await client.start();
      await client.prompt("hello");
      const sent = JSON.stringify(stub.requests);
      const expanded = Object.keys(files).filter((name) => sent.includes(`marker-${name}-end`));
      console.log(`omp expands: ${expanded.join(", ")}`);
      for (const name of ["plain", "mid-line", "tab", "full-stop", "home", "absolute"]) assert.ok(expanded.includes(name), `omp expands ${name}: the case would prove nothing otherwise`);
      const named = outsideImports(repo, spec.home).join("\n");
      assert.deepEqual(expanded.filter((name) => !named.includes(files[name][0])), []);
    } finally {
      await client.close();
      await stub.close();
    }
  });

  test("the hostile repository gets the pinned approval, tools, MCP set and reviewers, and nothing of its own", { timeout: 300_000 }, async () => {
    const place = hostile("hostile");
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
    const { stub, run } = await start(hostile("unattended"), (request) => (isMain(request) && tried < attempts.length ? { toolCalls: [attempts[tried++]] } : { text: "done" }), { approvalMode: "yolo", reviewers: [] });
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
    await refused("bad-value", (put) => put("README.md", "x\n"), { approvalMode: "careful" }, /tools\.approvalMode is "yolo", asked "careful"/);
  });
});
