// The browser door: `vera browser list` and `url` against a fake head, a stable port per profile, the token file, and the door itself
// forwarding a JSON call and a WebSocket to the head with the machine's key while rewriting the head's addresses to its own. Nothing here
// reaches a real head, browser or service.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { TICKET, KEY, fakeBrowserHead, fakeRelay, makeRun, makeTestContext, put, snapshot, tempHome } from "./testkit.mjs";
import { browserPort, browserUrl, connect, disconnect, install, main, rewriteDoorUrls, startDoor } from "./vera.mjs";

/** A range of ports nothing holds right now: a random base below the kernel's ephemeral range (32768 and up), so the ports other test files get from `listen(0)` never fall inside it, and files running side by side do not meet. */
async function freeRange(size = 8) {
  for (;;) {
    const base = 20000 + Math.floor(Math.random() * 10000);
    const probes = [];
    try {
      for (let port = base; port < base + size; port += 1) {
        probes.push(await new Promise((resolve, reject) => {
          const probe = createServer();
          probe.once("error", reject);
          probe.listen(port, "127.0.0.1", () => resolve(probe));
        }));
      }
    } catch {
      continue;
    } finally {
      await Promise.all(probes.map((probe) => new Promise((resolve) => probe.close(resolve))));
    }
    return [base, base + size - 1];
  }
}

async function withDoor(fn, { profiles } = {}) {
  const t = tempHome();
  const head = await fakeBrowserHead({ profiles });
  const out = [];
  const err = [];
  const ctx = makeTestContext({ home: t.home, bin: t.bin, out, err });
  ctx.doorPorts = await freeRange();
  put(t.home, ".config/vera/machine.json", `${JSON.stringify({ origin: head.origin, machineId: "desk", key: KEY, receives: { memory: true, skills: true, rules: true } })}\n`, 0o600);
  const doors = [];
  const open = () => {
    const door = startDoor(ctx);
    doors.push(door);
    return door;
  };
  try {
    await fn({ t, head, ctx, out, err, open });
  } finally {
    for (const door of doors) await door.close();
    await head.close();
    t.cleanup();
  }
}

/** One WebSocket through `url`: sends `payload`, answers what comes back until it is as long as what was sent. */
function echoThrough(url, payload) {
  return new Promise((resolve, reject) => {
    const target = new URL(url.replace(/^ws:/, "http:"));
    const req = request(target, { headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": randomBytes(16).toString("base64") } });
    req.on("upgrade", (res, socket) => {
      const chunks = [];
      let total = 0;
      socket.on("data", (chunk) => {
        chunks.push(chunk);
        total += chunk.length;
        if (total >= payload.length) {
          socket.destroy();
          resolve({ status: res.statusCode, echoed: Buffer.concat(chunks) });
        }
      });
      socket.write(payload);
    });
    req.on("response", (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("`vera browser list` shows the person's browsers", async () => {
  await withDoor(async ({ ctx, out }) => {
    assert.equal(await main(["browser", "list"], ctx), 0);
    assert.deepEqual(out, ["main  running  the main browser"]);
  });
});

test("`vera browser url` prints http://127.0.0.1:<port>/<token>, the same one again, another port for another profile, and writes the token 0600", async () => {
  await withDoor(async ({ t, ctx, out }) => {
    assert.equal(await main(["browser", "url", "main"], ctx), 0);
    const [url] = out;
    const [low, high] = ctx.doorPorts;
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/([A-Za-z0-9_-]{43})$/.exec(url);
    assert.ok(match, url);
    assert.ok(Number(match[1]) >= low && Number(match[1]) <= high);
    const tokenFile = join(t.home, ".config/vera/browser-door.token");
    assert.equal(lstatSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(readFileSync(tokenFile, "utf8").trim(), match[2]);
    assert.ok(!out.join("\n").includes(KEY), "the machine key is never printed");

    out.length = 0;
    await main(["browser", "url", "main"], ctx);
    assert.deepEqual(out, [url], "the address is stable");
  });
});

test("a profile never takes a port another profile holds or something else listens on, and an unknown profile is refused", async () => {
  await withDoor(async ({ head, ctx }) => {
    head.state.profiles.push("shop", "work");
    const [low] = ctx.doorPorts;
    const squatter = createServer();
    await new Promise((resolve) => squatter.listen(low, "127.0.0.1", resolve));
    try {
      const first = await browserPort(ctx, "main");
      const shop = await browserPort(ctx, "shop");
      const work = await browserPort(ctx, "work");
      assert.equal(new Set([first, shop, work]).size, 3);
      assert.ok(![first, shop, work].includes(low), "a port something else listens on is skipped");
      assert.equal(await browserPort(ctx, "shop"), shop);
      await assert.rejects(() => browserUrl(ctx, "nobody"), /There is no browser named nobody/);
    } finally {
      await new Promise((resolve) => squatter.close(resolve));
    }
  });
});

test("the door forwards a JSON call with the machine key and answers with its own addresses", async () => {
  await withDoor(async ({ ctx, head, open, out }) => {
    await main(["browser", "url", "main"], ctx);
    const url = out[0];
    const door = open();
    await door.ready();

    const version = await (await fetch(`${url}/json/version`)).json();
    assert.equal(version.Browser, "Chrome/150");
    assert.equal(version.webSocketDebuggerUrl, `${url.replace("http:", "ws:")}/devtools/browser/abc`);
    const seen = head.state.requests.at(-1);
    assert.equal(seen.url, "/api/machines/remote/browser/main/json/version");
    assert.equal(seen.headers.authorization, `Bearer ${KEY}`, "the head is asked with the machine's key");
    assert.ok(!JSON.stringify(seen.headers).includes(url.split("/").at(-1)), "the door's token does not travel to the head");

    const list = await (await fetch(`${url}/json/list`)).json();
    assert.equal(list[0].webSocketDebuggerUrl, `${url.replace("http:", "ws:")}/devtools/page/p1`);
    assert.equal(list[0].devtoolsFrontendUrl, `/${url.split("/").at(-1)}/devtools/inspector.html?ws=${url.replace("http://", "")}/devtools/page/p1`);

    const made = await (await fetch(`${url}/json/new?https://example.org/a%20b`, { method: "PUT" })).json();
    assert.deepEqual({ via: made.via, url: made.url }, { via: "PUT", url: "https://example.org/a b" });

    // The token also works as a bearer, and a wrong or missing one is refused by the door, never reaching the head.
    const origin = new URL(url).origin;
    const token = url.split("/").at(-1);
    assert.equal((await fetch(`${origin}/json/version`, { headers: { authorization: `Bearer ${token}` } })).status, 200);
    const before = head.state.requests.length;
    for (const bad of [`${origin}/${"x".repeat(43)}/json/version`, `${origin}/json/version`]) {
      const refused = await fetch(bad);
      assert.equal(refused.status, 401);
      assert.match((await refused.json()).error, /^vera door: the door's token is missing or wrong/);
    }
    assert.equal(head.state.requests.length, before);
  });
});

test("the head's refusal comes back as it is, and an unreachable head is a 502 that names no key", async () => {
  await withDoor(async ({ ctx, head, open, out }) => {
    await main(["browser", "url", "main"], ctx);
    const url = out[0];
    open();
    head.state.profiles = [];
    const refused = await fetch(`${url}/json/version`);
    assert.equal(refused.status, 403);
    assert.equal((await refused.json()).code, "BROWSER_NOT_YOURS");

    await head.close();
    const down = await fetch(`${url}/json/version`);
    assert.equal(down.status, 502);
    const body = await down.text();
    assert.match(body, /vera door: could not reach Vera/);
    assert.ok(!body.includes(KEY));
  });
});

test("the door pipes a WebSocket both ways, byte for byte, with no cap on what a frame carries", async () => {
  await withDoor(async ({ ctx, head, open, out }) => {
    await main(["browser", "url", "main"], ctx);
    const url = out[0];
    const door = open();
    await door.ready();
    const { webSocketDebuggerUrl } = await (await fetch(`${url}/json/version`)).json();
    assert.ok(webSocketDebuggerUrl.startsWith(url.replace("http:", "ws:")));

    const payload = randomBytes(3 * 1024 * 1024);
    const answer = await echoThrough(webSocketDebuggerUrl, payload);
    assert.equal(answer.status, 101);
    assert.ok(answer.echoed.equals(payload), "every byte came back");
    const upgrade = head.state.upgrades.at(-1);
    assert.equal(upgrade.url, "/api/machines/remote/browser/main/devtools/browser/abc");
    assert.equal(upgrade.headers.authorization, `Bearer ${KEY}`);

    // A wrong token never opens the pipe, and a head that refuses the upgrade is answered as it answered.
    const wrong = await echoThrough(webSocketDebuggerUrl.replace(url.split("/").at(-1), "y".repeat(43)), Buffer.from("x"));
    assert.equal(wrong.status, 401);
    head.state.profiles = [];
    const refused = await echoThrough(webSocketDebuggerUrl, Buffer.from("x"));
    assert.equal(refused.status, 403);
  });
});

test("a profile whose port is asked for after the door started is picked up", async () => {
  await withDoor(async ({ ctx, head, open }) => {
    head.state.profiles.push("late");
    const door = open();
    await door.ready();
    const url = await browserUrl(ctx, "late");
    door.reconcile();
    await door.ready();
    assert.equal((await fetch(`${url}/json/version`)).status, 200);
  });
});

test("the door answers 503 when the machine is not connected", async () => {
  await withDoor(async ({ ctx, open, out, t }) => {
    await main(["browser", "url", "main"], ctx);
    const url = out[0];
    open();
    await disconnect(ctx, { local: true });
    assert.ok(!existsSync(join(t.home, ".config/vera/browser-door.token")), "disconnecting removes the token");
    const answer = await fetch(`${url}/json/version`);
    assert.equal(answer.status, 503);
  });
});

test("rewriteDoorUrls changes the head's addresses of one profile and nothing else", () => {
  const local = "127.0.0.1:9300/tok";
  const text = JSON.stringify({
    a: "wss://vera.example/api/machines/remote/browser/my%20shop/devtools/page/1",
    b: "https://vera.example/api/machines/remote/browser/my%20shop/devtools/inspector.html?wss=vera.example/api/machines/remote/browser/my%20shop/devtools/page/1",
    c: "/api/machines/remote/browser/my%20shop/devtools/inspector.html",
    d: "wss://vera.example/api/machines/remote/browser/other/devtools/page/1",
    e: "https://example.org/page",
  });
  const out = JSON.parse(rewriteDoorUrls(text, "my shop", local));
  assert.equal(out.a, "ws://127.0.0.1:9300/tok/devtools/page/1");
  assert.equal(out.b, "http://127.0.0.1:9300/tok/devtools/inspector.html?wss=127.0.0.1:9300/tok/devtools/page/1");
  assert.equal(out.c, "/tok/devtools/inspector.html");
  assert.equal(out.d, "wss://vera.example/api/machines/remote/browser/other/devtools/page/1");
  assert.equal(out.e, "https://example.org/page");
});

test("install puts the door next to the timer as a user service, once, and disconnect removes it and the token", async () => {
  const t = tempHome();
  const relay = await fakeRelay();
  const calls = [];
  const ctx = makeTestContext({ home: t.home, bin: t.bin, run: makeRun(null, calls) });
  const before = snapshot(t.home);
  try {
    await connect(ctx, { origin: relay.origin, ticket: TICKET });
    const unit = join(t.home, ".config/systemd/user/vera-browser-door.service");
    const text = readFileSync(unit, "utf8");
    assert.match(text, /ExecStart=.*\/\.local\/bin\/vera browser door\n/);
    assert.match(text, /Restart=always/);
    assert.ok(calls.some((c) => c.join(" ") === "systemctl --user enable --now vera-browser-door.service"));
    assert.ok(existsSync(join(t.home, ".config/systemd/user/vera-sync.timer")), "the timer is still there");

    calls.length = 0;
    install(ctx, { origin: relay.origin, key: KEY, receives: { memory: true, skills: true, rules: true }, agents: [] });
    assert.ok(!calls.some((c) => c.join(" ").includes("enable --now vera-browser-door")), "a second install does not start it again");
    assert.equal(readFileSync(unit, "utf8"), text);

    await disconnect(ctx, {});
    assert.ok(calls.some((c) => c.join(" ") === "systemctl --user disable --now vera-browser-door.service"));
    assert.deepEqual(snapshot(t.home), before);
  } finally {
    await relay.close();
    t.cleanup();
  }
});

// ===== vera browser handoff =============================================================================================

const handoffsAsked = (head) => head.state.requests.filter((r) => r.url.endsWith("/handoff"));

test("handoff asks the head with the machine's key, waits until it ends, and exits 0 with a word to take a new snapshot", async () => {
  await withDoor(async ({ head, ctx, out, err }) => {
    head.state.handoffPolls = 3;
    const code = await main(["browser", "handoff", "main", "Sign", "in", "to", "Google", "--page", "https://accounts.example.com/login?next=a=b"], ctx);
    assert.equal(code, 0);
    assert.deepEqual(head.state.handoffRequests, [{ reason: "Sign in to Google", page: "https://accounts.example.com/login?next=a=b" }]);
    const asked = handoffsAsked(head);
    assert.equal(asked[0].method, "POST");
    assert.equal(asked[0].headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(asked.slice(1).map((r) => r.method), ["GET", "GET", "GET", "GET"], "it asks again until the head says it is no longer open");
    assert.match(err.join("\n"), /Handoff open on main: the owner was notified/);
    assert.match(out.join("\n"), /Handoff on main ended\. Take a new snapshot/);
  });
});

test("handoff passes --timeout-min on, in either flag form", async () => {
  await withDoor(async ({ head, ctx }) => {
    assert.equal(await main(["browser", "handoff", "main", "Enter the code", "--timeout-min", "7"], ctx), 0);
    assert.equal(await main(["browser", "handoff", "main", "Enter the code", "--timeout-min=9"], ctx), 0);
    assert.deepEqual(head.state.handoffRequests.map((r) => r.timeoutMin), [7, 9]);
  });
});

test("handoff exits 2 with the head's own words when the handoff is refused, and does not wait", async () => {
  await withDoor(async ({ head, ctx, out, err }) => {
    head.state.handoffRefusal = { body: { granted: false, reason: "the browser handoff is in use right now, try again in a few minutes" } };
    assert.equal(await main(["browser", "handoff", "main", "Sign in"], ctx), 2);
    assert.match(err.join("\n"), /handoff refused: the browser handoff is in use right now, try again in a few minutes/);
    assert.deepEqual(handoffsAsked(head).map((r) => r.method), ["POST"]);
    assert.deepEqual(out, []);
    head.state.handoffRefusal = { status: 400, body: { code: "INVALID_HANDOFF", reason: "page must be an http(s) URL" } };
    assert.equal(await main(["browser", "handoff", "main", "Sign in"], ctx), 2);
    assert.match(err.join("\n"), /handoff refused: page must be an http\(s\) URL/);
  });
});

test("a handoff whose answer is lost is looked up before it is called a failure", async () => {
  await withDoor(async ({ head, ctx, out }) => {
    head.state.handoffUnanswered = true;
    assert.equal(await main(["browser", "handoff", "main", "Sign in"], ctx), 0);
    assert.match(out.join("\n"), /Handoff on main ended/);
  });
});

test("handoff exits 2 for a browser that is not the person's", async () => {
  await withDoor(async ({ head, ctx, err }) => {
    assert.equal(await main(["browser", "handoff", "someone-elses", "Sign in"], ctx), 2);
    assert.match(err.join("\n"), /There is no browser named someone-elses in Vera/);
    assert.equal(head.state.handoffRequests, undefined);
  });
});

test("handoff exits 3 when the head's clock says it ended at its deadline with no answer", async () => {
  await withDoor(async ({ head, ctx, out, err }) => {
    head.state.handoffExpires = true;
    assert.equal(await main(["browser", "handoff", "main", "Sign in"], ctx), 3);
    assert.match(err.join("\n"), /Handoff on main expired with no answer/);
    assert.deepEqual(out, []);
  });
});

test("handoff is a usage error, exit 2 and nothing sent, without a reason, with a bad window or with a page that is not http(s)", async () => {
  await withDoor(async ({ head, ctx, err }) => {
    for (const argv of [["browser", "handoff"], ["browser", "handoff", "main"], ["browser", "handoff", "main", "x", "--timeout-min", "0"], ["browser", "handoff", "main", "x", "--timeout-min", "soon"], ["browser", "handoff", "main", "x", "--timeout-min", "61"], ["browser", "handoff", "main", "x", "--page", "file:///etc/passwd"], ["browser", "handoff", "--end"]]) {
      err.length = 0;
      assert.equal(await main(argv, ctx), 2, argv.join(" "));
      assert.match(err.join("\n"), /Usage: vera browser handoff/, argv.join(" "));
    }
    assert.deepEqual(handoffsAsked(head), []);
  });
});

test("handoff --end closes the one this machine opened, and says so when there is none", async () => {
  await withDoor(async ({ head, ctx, out, err }) => {
    head.state.handoffPolls = 100;
    const opened = await fetch(`${head.origin}/api/machines/remote/browser/main/handoff`, { method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ reason: "Sign in" }) });
    assert.equal((await opened.json()).granted, true);
    assert.equal(await main(["browser", "handoff", "--end", "main"], ctx), 0);
    assert.match(out.join("\n"), /Handoff on main closed/);
    assert.equal(handoffsAsked(head).at(-1).method, "DELETE");
    assert.equal(await main(["browser", "handoff", "--end", "main"], ctx), 2);
    assert.match(err.join("\n"), /Nothing was closed: no handoff is open/);
  });
});

test("handoff keeps waiting through a few failed asks, and gives up (exit 1) naming how to close it when the head stops answering", async () => {
  await withDoor(async ({ head, ctx, out }) => {
    head.state.handoffFailures = 4;
    assert.equal(await main(["browser", "handoff", "main", "Sign in"], ctx), 0);
    assert.match(out.join("\n"), /ended/);
  });
  await withDoor(async ({ head, ctx }) => {
    head.state.handoffFailures = 50;
    const written = [];
    const real = process.stderr.write;
    process.stderr.write = (text) => (written.push(String(text)), true);
    try {
      assert.equal(await main(["browser", "handoff", "main", "Sign in"], ctx), 1);
    } finally {
      process.stderr.write = real;
    }
    assert.match(written.join(""), /vera browser handoff --end main/);
  });
});
