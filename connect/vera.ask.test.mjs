// `vera ask`: a question to the person the machine belongs to, and the wait for their answer. Against a temporary HOME and a fake head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TICKET, fakeRelay, makeRun, makeTestContext, tempHome } from "./testkit.mjs";
import { connect, main } from "./vera.mjs";

async function withMachine(fn) {
  const t = tempHome();
  const relay = await fakeRelay();
  const out = [];
  const err = [];
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun() });
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET, force: true });
    ctx.out = (line) => out.push(line);
    ctx.err = (line) => err.push(line);
    ctx.sleep = async () => {};
    await fn({ relay, ctx, out, err });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

test("ask sends the question with its options, waits and prints the answer", async () => {
  await withMachine(async ({ relay, ctx, out }) => {
    relay.state.askAnswers = [{ status: "pending" }, { status: "answered", answer: "Yes" }];
    assert.equal(await main(["ask", "Ship", "it?", "--option", "Yes", "--option=No", "--context", "one skip"], ctx), 0);
    assert.deepEqual(relay.state.asked, [{ question: "Ship it?", options: ["Yes", "No"], context: "one skip" }]);
    assert.deepEqual(out, ["Yes"]);
  });
});

test("ask exits 3 when nobody answers, and 2 when the head refuses", async () => {
  await withMachine(async ({ relay, ctx, out, err }) => {
    relay.state.askAnswers = [{ status: "expired", answer: null }];
    assert.equal(await main(["ask", "Ship it?"], ctx), 3);
    relay.state.askRefusal = { status: 403, body: { code: "NOT_RECEIVED", needs: "ask" } };
    assert.equal(await main(["ask", "Ship it?"], ctx), 2);
    assert.match(err.join("\n"), /may not ask/);
    assert.deepEqual(out, []);
  });
});
