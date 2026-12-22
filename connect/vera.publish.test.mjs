// `vera notify` and `vera artifact`: what a machine tells and publishes, as its person. Against a temporary HOME and a fake head.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { TICKET, fakeRelay, makeRun, makeTestContext, put, tempHome } from "./testkit.mjs";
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
    await fn({ t, relay, ctx, out, err });
  } finally {
    await relay.close();
    t.cleanup();
  }
}

test("notify sends a title, a class and a page of the installation", async () => {
  await withMachine(async ({ relay, ctx }) => {
    assert.equal(await main(["notify", "Build", "finished", "--class", "problem", "--link", `${relay.origin}/artifacts/report`], ctx), 0);
    assert.deepEqual(relay.state.notified, [{ title: "Build finished", class: "problem", link: "/artifacts/report" }]);
  });
});

test("artifact publish sends the page under an id made from its title and prints its address", async () => {
  await withMachine(async ({ t, relay, ctx, out }) => {
    put(t.home, "page.html", "<h1>Report</h1>");
    assert.equal(await main(["artifact", "publish", join(t.home, "page.html"), "--title", "Weekly report", "--project", "acme"], ctx), 0);
    assert.deepEqual(relay.state.published, [{ slug: "weekly-report", title: "Weekly report", project: "acme", html: "<h1>Report</h1>", by: "desk" }]);
    assert.deepEqual(out, ["https://vera.test/artifacts/weekly-report"]);
  });
});
