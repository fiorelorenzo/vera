// A claimed card worked end to end by the executor: the real container and the pinned omp of the runner image, against a head on loopback that
// answers the relay (a model that speaks Anthropic, the lease of the run's key) and records what the service was asked. Chosen, since it needs
// a container engine and the built image (`docker build -t vera-code-runner -f deploy/runner/Dockerfile .`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { optIn } from "../deploy/test-sandbox/prerequisites.mjs";
import { executeCard, relayModelsYml } from "./executor.mjs";
import { RunRefused } from "./refused.mjs";

const image = process.env.VERA_TEST_RUNNER_IMAGE;
const TOKEN = `vr_${"a".repeat(64)}`;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();

test("the run's models all go through the relay under one key, and a provider it does not speak is refused", () => {
  const yml = relayModelsYml("https://vera.example", { default: "anthropic/a", smol: "openai/b:low" });
  assert.match(yml, /anthropic:\n {4}baseUrl: https:\/\/vera\.example\/api\/machines\/remote\/models\/anthropic\n {4}apiKey: VERA_MODEL_KEY\n/);
  assert.match(yml, /openai:\n {4}baseUrl: https:\/\/vera\.example\/api\/machines\/remote\/models\/openai\/v1\n/);
  assert.throws(() => relayModelsYml("https://vera.example", { default: "google/c" }), RunRefused);
});

/** One Anthropic streamed answer: `text`, or a call of `tool`. */
function stream(res, { text, tool, input }) {
  res.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  send("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  send("content_block_start", { index: 0, content_block: tool ? { type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name: tool, input: {} } : { type: "text", text: "" } });
  send("content_block_delta", { index: 0, delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(input) } : { type: "text_delta", text } });
  send("content_block_stop", { index: 0 });
  send("message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } });
  send("message_stop", {});
  res.end();
}

describe("a claimed card", { skip: optIn("VERA_TEST_RUNNER_IMAGE", "the built runner image (deploy/runner/Dockerfile)"), timeout: 900_000 }, () => {
  const root = mkdtempSync(join(tmpdir(), "vera-executor-"));
  after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  test("is cloned, worked in its container with the leased key and the relay's models, checked and handed off", { timeout: 600_000 }, async () => {
    const origin = join(root, "origin");
    mkdirSync(origin);
    git(origin, "init", "-q", "-b", "main");
    writeFileSync(join(origin, "README.md"), "a repository\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-qm", "initial");

    const leases = [];
    const toolResults = [];
    const models = [];
    const steps = [
      { tool: "bash", input: { command: "printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill && echo made > made.txt && git add made.txt && git commit -qm made && touch uncommitted.txt", i: "Working" } },
      { tool: "handoff_ready", input: { summary: "made it", validation: [] } },
      { text: "done" },
    ];
    const head = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const json = (status, value) => (res.writeHead(status, { "content-type": "application/json" }), res.end(JSON.stringify(value)));
      if (req.url.startsWith("/api/machines/remote/run/")) {
        assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
        leases.push(req.url.slice("/api/machines/remote/run".length));
        if (req.url.endsWith("/value")) return json(200, { value: "leased-key", kind: "value", type: "token" });
        return json(req.url.endsWith("/leases") ? 201 : 200, req.url.endsWith("/leases") ? { lease: { id: JSON.parse(body).secret } } : {});
      }
      if (req.url.startsWith("/api/machines/remote/models/anthropic/v1/messages")) {
        const request = JSON.parse(body);
        // Where the head takes it from (`codeModels.js`): a key, or a bearer.
        models.push({ key: req.headers["x-api-key"] ?? req.headers.authorization?.replace(/^Bearer /, ""), model: request.model });
        for (const message of request.messages) for (const block of Array.isArray(message.content) ? message.content : []) if (block.type === "tool_result") toolResults.push(JSON.stringify(block.content));
        return stream(res, steps.shift() ?? { text: "done" });
      }
      return json(404, {});
    });
    head.listen(0, "127.0.0.1");
    await once(head, "listening");

    const asked = [];
    const job = {
      brief: "Make the file made.txt, commit it and hand off.",
      repo: { name: "example/app", url: "https://github.com/example/app.git", base: "main" },
      branch: "vera/app-1",
      checks: ["test -f made.txt", "false", "test -f uncommitted.txt"],
      agent: { defaults: { models: { roles: { default: "anthropic/claude-sonnet-4-5" } } }, project: {} },
      image,
      posture: "strict",
      key: "git-push",
      readKey: "git-read",
    };
    const api = async (op, body) => {
      asked.push([op, body]);
      return { status: 200, json: op === "tool" ? { ok: true, say: "Handed off." } : {} };
    };
    try {
      const result = await executeCard({
        job,
        claim: { key: "lin:card-1", session: "00000000-0000-4000-8000-000000000002", token: TOKEN },
        api,
        signal: new AbortController().signal,
        origin: `http://127.0.0.1:${head.address().port}`,
        root: join(root, "code"),
        network: "host",
        checkoutUrl: () => origin,
      });
      assert.deepEqual(result, { status: "handed-off" });
      assert.ok(toolResults.join().includes("password=leased-key"), toolResults.join().slice(0, 2000));
      assert.ok(leases.includes("/leases/git-push/value") && leases.includes("/leases/git-read/value"));
      assert.deepEqual([...new Set(models.map((call) => `${call.model} ${call.key}`))], [`claude-sonnet-4-5 ${TOKEN}`]);
      const [, handoff] = asked.find(([op, sent]) => op === "tool" && sent.tool === "handoff");
      assert.deepEqual(handoff.observed.checks.map((check) => check.exitCode), [0, 1, 1], "what is not committed proves nothing");
      assert.equal(handoff.observed.openItems.length, 0);
      // Nothing was pushed, so the checkout with the commit is kept.
      assert.ok(existsSync(join(root, "code", "checkouts", "lin-card-1", "made.txt")));
      assert.equal(execFileSync("docker", ["ps", "--quiet", "--filter", "label=vera.run=00000000-0000-4000-8000-000000000002"], { encoding: "utf8" }), "");
    } finally {
      head.closeAllConnections();
      head.close();
    }
  });
});
