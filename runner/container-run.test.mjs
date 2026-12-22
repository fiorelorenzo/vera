// A card's run in the real container, with the pinned omp of the runner image and a model on loopback: chosen, since it needs a container
// engine and the built image (`docker build -t vera-code-runner -f deploy/runner/Dockerfile .`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { optIn } from "../deploy/test-sandbox/prerequisites.mjs";
import { runCard } from "./card-run.mjs";
import { createRunContainer } from "./container.mjs";
import { createCheckouts } from "./checkout.mjs";
import { hostTools } from "./host-tools.mjs";
import { lastText, STUB_KEY_ENV, STUB_MODEL, STUB_PROVIDER, startModelStub, stubModelsYml } from "./model-stub.mjs";
import { startRun } from "./run.mjs";

const image = process.env.VERA_TEST_RUNNER_IMAGE;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();

describe("a run in its container", { skip: optIn("VERA_TEST_RUNNER_IMAGE", "the built runner image (deploy/runner/Dockerfile)"), timeout: 900_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vera-in-container-"));
  after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  test("a card is worked inside it, its runner killed half way goes on, and nothing is left running", { timeout: 600_000 }, async () => {
    const origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "AGENTS.md"), "Name the file made.txt.\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "initial");

    const runDir = join(root, "run");
    const stateDir = join(root, "state");
    mkdirSync(runDir);
    const id = "00000000-0000-4000-8000-000000000001";
    const checkoutContainer = createRunContainer({ image, id, runDir, worktree: join(root, "checkouts"), stateDir });
    const checkouts = createCheckouts({ root: join(root, "checkouts"), inspect: (args, at) => checkoutContainer.inspect(args, at) });
    mkdirSync(join(root, "checkouts"));
    const worktree = await checkouts.prepare({ key: "card-1", url: origin, base: "main", branch: "card/1" });
    const container = () => createRunContainer({ image, id, runDir, worktree, stateDir, network: "host" });

    // It runs a command, is cut off on the next request, and on its second life asks the owner.
    let cut = true;
    const stopRunner = new AbortController();
    const stub = await startModelStub((request) => {
      const last = lastText(request, "tool");
      if (!last) return { toolCalls: [{ name: "bash", arguments: { command: "test -f /.dockerenv && id -u > made.txt && echo in-container", i: "Writing" } }] };
      if (cut) {
        cut = false;
        setTimeout(() => stopRunner.abort(), 200);
        return { text: "working", hang: true };
      }
      if (lastText(request, "user").includes("restarted")) return { toolCalls: [{ name: "ask_owner", arguments: { question: "Keep it?" } }] };
      return { text: "done" };
    });
    const life = (signal) => {
      const { tools, outcome } = hostTools({ service: { ask: async () => ({ ok: true, say: "Sent. End your turn." }) }, observe: async () => ({}) });
      return runCard({
        claim: { session: id },
        brief: "Make the file.",
        tools: { outcome },
        stateFile: join(stateDir, "card.json"),
        signal,
        start: () =>
          startRun({
            container: container(),
            runDir,
            worktree,
            branch: "card/1",
            sessionId: id,
            models: { default: `${STUB_PROVIDER}/${STUB_MODEL}` },
            modelsYml: stubModelsYml(stub.url),
            modelKeys: { [STUB_KEY_ENV]: "the-run-key" },
            approvalMode: "yolo",
            hostTools: tools,
          }),
      });
    };
    try {
      assert.deepEqual(await life(stopRunner.signal), { status: "stopped" });
      assert.equal(readFileSync(join(worktree, "made.txt"), "utf8").trim(), String(process.getuid()), "the command ran in the container, on the checkout");
      assert.deepEqual(await life(), { status: "asked" });
      const users = JSON.stringify(stub.requests.at(-1).messages);
      assert.equal(users.split("Make the file.").length, 2, "the brief is in the conversation once");
      assert.ok(users.includes("Name the file made.txt."), "the repository's instructions were read");
      // The engine may still be finishing a removal it started itself.
      const left = () => execFileSync("docker", ["ps", "--all", "--quiet", "--filter", `label=vera.run=${id}`], { encoding: "utf8" });
      for (let waited = 0; left() && waited < 30; waited += 1) await new Promise((resolve) => setTimeout(resolve, 1000));
      assert.equal(left(), "");
      assert.ok(!existsSync(join(runDir, "tmp", "vera-run-mirror")));
      assert.deepEqual((await checkouts.remove({ key: "card-1", url: origin })).removed, false, "unpushed work is kept");
    } finally {
      await stub.close();
    }
  });
});
