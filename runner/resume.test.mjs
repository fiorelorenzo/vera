// A run that asks the owner, is stopped, and goes on in the same session with the answer, on the pinned omp (`contract/lane.sh`).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { optIn } from "../deploy/test-sandbox/prerequisites.mjs";
import { nextFrame, SESSION_ID } from "./contract/scenarios.mjs";
import { answerPrompt, hostTools } from "./host-tools.mjs";
import { launchSpec } from "./launch.mjs";
import { STUB_KEY_ENV, STUB_MODEL, STUB_PROVIDER, startModelStub, stubModelsYml } from "./model-stub.mjs";
import { OmpRpcClient } from "./rpc.mjs";

const binary = process.env.VERA_REAL_OMP;

describe("a parked run goes on", { skip: optIn("VERA_REAL_OMP", "the path of the pinned omp (runner/fetch-omp.mjs)"), timeout: 600_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vera-resume-"));
  after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  test("the question, the process stopped, and the answer in the same conversation", { timeout: 300_000 }, async () => {
    const asked = [];
    const service = { ask: async (input) => (asked.push(input), { ok: true, say: "Sent to the owner. End your turn now." }) };
    const { tools, outcome } = hostTools({ service, observe: async () => ({}) });
    let calls = 0;
    const stub = await startModelStub(() => (calls++ === 0 ? { toolCalls: [{ name: "ask_owner", arguments: { question: "Which colour is the button?" } }] } : { text: "understood" }));
    const spec = launchSpec({ binary, runDir: join(root, "run"), worktree: root, model: `${STUB_PROVIDER}/${STUB_MODEL}`, modelsYml: stubModelsYml(stub.url), nativesDir: join(root, "natives"), env: { [STUB_KEY_ENV]: "k" } });
    /** One life of the run's process: its session, one prompt, gone. */
    const life = async (message) => {
      const client = new OmpRpcClient(spec);
      try {
        await client.start();
        await client.openSession(spec.sessionDir, SESSION_ID);
        await client.setEventFilter();
        await client.setHostTools(tools);
        const over = nextFrame(client, (frame) => frame.type === "session_settled", 180_000);
        assert.equal((await client.prompt(message)).status, "completed");
        await over;
      } finally {
        await client.close();
      }
    };
    try {
      await life("Make the button.");
      assert.deepEqual([asked.length, outcome.asked], [1, true]);
      await life(answerPrompt({ question: asked[0].question, answer: "blue" }));
      const last = JSON.stringify(stub.requests.at(-1).messages);
      assert.ok(last.includes("Make the button.") && last.includes("Sent to the owner") && last.includes("Answer: blue"), "one conversation");
    } finally {
      await stub.close();
    }
  });
});
