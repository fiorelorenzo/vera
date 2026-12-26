// The Accounts API against a fake proxy (src/providers/fake-subscription-proxy.fixture.mjs): who sees and may do what, the one open sign-in per
// service, the service stamping the account that appeared, the windows cache, the proxy being off or down, and the audit trail. No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { can as realCan } from "../../tenant/capabilities.mjs";
import { ownerOfNote, poolOfNote } from "../../providers/subscription-proxy.mjs";
import { claudeUsage, codexUsage } from "../../providers/fake-subscription-proxy.fixture.mjs";
import { ANN, BOB, CAT, DAN, OWNER, TENANT, accountPrefixOf, callbackFor, noted, pooled, prefixOf, rig, until } from "./accounts-test-support.mjs";

/** Signs `person` in to `service` as the upstream account `<code>@example.com`, to the end. Returns the status answer. */
async function signIn(r, person, service, code) {
  const started = await r.accounts.startSignIn(person, { service });
  assert.deepEqual(await r.accounts.completeSignIn(person, { state: started.state, redirectUrl: callbackFor(started.state, code) }), { status: "wait" });
  return until(async () => {
    const answer = await r.accounts.signInStatus(person, started.state);
    return answer.status === "wait" ? null : { ...answer, state: started.state };
  }, "the sign-in to end");
}

test("a person lists only their own accounts, an administrator everyone's, each with its windows", async () => {
  const r = await rig();
  try {
    const mine = r.proxy.add({ provider: "claude", email: "a@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
    const hers = r.proxy.add({ provider: "codex", email: "b@example.com", note: noted(BOB), prefix: prefixOf(BOB) });
    const free = r.proxy.add({ provider: "claude", email: "free@example.com" });
    const broken = r.proxy.add({ provider: "codex", email: "x@example.com", note: noted(ANN), prefix: prefixOf(ANN), status: "error" });
    r.proxy.usage.set(mine, claudeUsage({ five: 0.25, week: 0.1 }));
    r.proxy.usage.set(hers, codexUsage({ five: 0.5, week: 0.75 }));

    const own = await r.accounts.list(ANN);
    assert.deepEqual(own.proxy, { state: "up" });
    assert.deepEqual(own.accounts.map((a) => a.id).sort(), [broken, mine].sort());
    const first = own.accounts.find((a) => a.id === mine);
    assert.deepEqual({ service: first.service, label: first.label, email: first.email, state: first.state, mine: first.mine, owner: first.owner }, { service: "claude", label: "a@example.com", email: "a@example.com", state: "ok", mine: true, owner: { id: "u-ann", name: "ann@example.com" } });
    assert.deepEqual(first.windows, [{ id: "5h", label: "5 hours", utilization: 0.25, resetsAt: "2026-10-23T18:00:00.000Z" }, { id: "7d", label: "Weekly", utilization: 0.1, resetsAt: "2026-10-28T09:00:00.000Z" }]);
    assert.match(first.addedAt, /^\d{4}-\d\d-\d\dT/);
    // The account that is in error does not count as a service the person can spend.
    assert.deepEqual(own.services, ["claude"]);
    assert.equal(own.accounts.some((a) => a.id === hers || a.id === free), false);

    const bob = await r.accounts.list(BOB);
    assert.deepEqual(bob.accounts.map((a) => a.id), [hers]);
    assert.deepEqual(bob.services, ["codex"]);
    assert.deepEqual(bob.accounts[0].windows.map((w) => [w.id, w.utilization]), [["5h", 0.5], ["7d", 0.75]]);

    const everyone = await r.accounts.list(OWNER);
    assert.deepEqual(everyone.accounts.map((a) => a.id).sort(), [broken, free, hers, mine].sort());
    assert.ok(everyone.accounts.every((a) => a.mine === false));
    assert.equal(everyone.accounts.find((a) => a.id === free).owner, null);
    assert.deepEqual(everyone.accounts.find((a) => a.id === hers).owner, { id: "u-bob", name: "bob@example.com" });
    assert.deepEqual(everyone.services, []);

    // A person with no account at all gets an empty answer, never somebody else's.
    assert.deepEqual((await r.accounts.list(CAT)).accounts, []);
    // No key of any kind is in what a person is given.
    assert.doesNotMatch(JSON.stringify(everyone), /prefix|token|m{20}|u[0-9a-f]{24}/);
  } finally {
    await r.done();
  }
});

test("windows are asked of the provider once per five minutes, the last answer is served when a refresh fails, and an unreadable account lists none", async () => {
  const r = await rig();
  try {
    const good = r.proxy.add({ provider: "claude", email: "a@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
    const bad = r.proxy.add({ provider: "codex", email: "b@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
    r.proxy.usage.set(good, claudeUsage({ five: 0.2, week: 0.2 }));
    const calls = () => r.proxy.requests.filter((request) => request.path.endsWith("/requests/api-call")).length;
    const windowsOf = async () => Object.fromEntries((await r.accounts.list(ANN)).accounts.map((a) => [a.id, a.windows.map((w) => w.utilization)]));

    assert.deepEqual(await windowsOf(), { [good]: [0.2, 0.2], [bad]: [] });
    assert.equal(calls(), 2);
    // Within the five minutes (and the minute a failure waits) nothing is asked again, however often the page is opened.
    r.clock.at += 30_000;
    await windowsOf();
    await windowsOf();
    assert.equal(calls(), 2);
    // A failed read is asked again after a minute; a good one after five.
    r.proxy.usage.set(bad, codexUsage({ five: 0.9, week: 0.1 }));
    r.clock.at += 40_000;
    assert.deepEqual(await windowsOf(), { [good]: [0.2, 0.2], [bad]: [0.9, 0.1] });
    assert.equal(calls(), 3);
    // After five minutes the good one is read again and the new figure wins.
    r.proxy.usage.set(good, claudeUsage({ five: 0.6, week: 0.3 }));
    r.clock.at += 5 * 60_000;
    assert.deepEqual(await windowsOf(), { [good]: [0.6, 0.3], [bad]: [0.9, 0.1] });
    // When the provider then refuses (rate limited), the stale figures are served, not nothing.
    r.proxy.usage.set(good, new Error("rate limited"));
    r.clock.at += 5 * 60_000;
    assert.deepEqual(await windowsOf(), { [good]: [0.6, 0.3], [bad]: [0.9, 0.1] });
    assert.ok(r.logged.some((line) => line.msg === "an account's windows could not be read"));
  } finally {
    await r.done();
  }
});

test("the proxy is off without the feature or its key, and down when it does not answer: nothing is listed and no sign-in starts", async () => {
  const off = await rig({ tenant: { ...TENANT, features: { subscriptionProxy: false } } });
  const noKey = await rig({ key: false });
  const down = await rig();
  try {
    assert.deepEqual(await off.accounts.list(OWNER), { proxy: { state: "off" }, services: [], accounts: [] });
    assert.deepEqual(await noKey.accounts.list(OWNER), { proxy: { state: "off" }, services: [], accounts: [] });
    await assert.rejects(off.accounts.startSignIn(OWNER, { service: "claude" }), { code: "proxy_off", status: 409 });
    await assert.rejects(noKey.accounts.remove(OWNER, "x.json"), { code: "proxy_off", status: 409 });
    assert.equal(off.proxy.requests.length, 0);
    await down.proxy.close();
    assert.deepEqual(await down.accounts.list(OWNER), { proxy: { state: "down" }, services: [], accounts: [] });
    await assert.rejects(down.accounts.startSignIn(OWNER, { service: "claude" }), { code: "proxy_down", status: 503 });
  } finally {
    await off.done();
    await noKey.done();
    await rmSync(down.dir, { recursive: true, force: true });
    down.accounts.close();
  }
});

test("a sign-in: the service follows the proxy, stamps the new account with the person's prefix and note, and only then says ok", async () => {
  const r = await rig();
  try {
    const other = r.proxy.add({ provider: "claude", email: "bob-old@example.com", note: noted(BOB), prefix: prefixOf(BOB) });
    const started = await r.accounts.startSignIn(ANN, { service: "claude" });
    assert.match(started.url, /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    assert.equal(started.expiresIn, 300);
    assert.deepEqual(await r.accounts.signInStatus(ANN, started.state), { status: "wait" });

    // Another person cannot see, finish or close it: it is not found.
    await assert.rejects(r.accounts.signInStatus(BOB, started.state), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.completeSignIn(BOB, { state: started.state, redirectUrl: callbackFor(started.state, "ann") }), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.cancelSignIn(BOB, started.state), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.signInStatus(ANN, "no-such-state"), { code: "not_found" });

    // A wrong address is refused with words and leaves the sign-in open for another try.
    assert.equal((await r.accounts.completeSignIn(ANN, { state: started.state, redirectUrl: "not an address" })).status, "error");
    assert.equal((await r.accounts.completeSignIn(ANN, { state: started.state, redirectUrl: `http://localhost:1455/auth/callback?state=${started.state}` })).status, "error");
    assert.deepEqual(await r.accounts.signInStatus(ANN, started.state), { status: "wait" });

    assert.deepEqual(await r.accounts.completeSignIn(ANN, { state: started.state, redirectUrl: callbackFor(started.state, "ann") }), { status: "wait" });
    const done = await until(async () => {
      const answer = await r.accounts.signInStatus(ANN, started.state);
      // `ok` is never answered before the account is stamped.
      if (answer.status === "ok") assert.ok(r.proxy.prefixes.has(answer.accountId), "ok before the stamp");
      return answer.status === "wait" ? null : answer;
    }, "the sign-in to end");
    assert.deepEqual(done, { status: "ok", accountId: "claude-ann@example.com.json" });
    assert.equal(r.proxy.prefixes.get(done.accountId), accountPrefixOf(done.accountId));
    assert.equal(r.proxy.credentials.get(done.accountId).note, pooled(ANN, [ANN]));
    // The account of someone else was not touched.
    assert.equal(r.proxy.prefixes.get(other), prefixOf(BOB));
    assert.deepEqual(ownerOfNote(r.proxy.credentials.get(other).note), { id: "u-bob", email: "bob@example.com" });

    const listed = (await r.accounts.list(ANN)).accounts;
    assert.deepEqual(listed.map((a) => [a.id, a.mine]), [[done.accountId, true]]);
    assert.deepEqual((await r.accounts.list(ANN)).services, ["claude"]);
    // The sign-in is over: the same service can be signed in to again.
    assert.equal((await r.accounts.startSignIn(CAT, { service: "claude" })).url.startsWith("https://claude.ai/"), true);
  } finally {
    await r.done();
  }
});

test("signing in again to an account the proxy still reports broken clears it, and is done only when it is usable", async () => {
  const r = await rig();
  try {
    const signInAgain = async () => {
      const id = r.proxy.add({ provider: "claude", email: "ann@example.com", note: noted(ANN), prefix: prefixOf(ANN), status: "error" });
      r.proxy.credentials.get(id).status_message = "invalid grant (retrying)";
      return id;
    };
    const finish = async () => {
      const started = await r.accounts.startSignIn(ANN, { service: "claude" });
      await r.accounts.completeSignIn(ANN, { state: started.state, redirectUrl: callbackFor(started.state, "ann") });
      return until(async () => {
        const answer = await r.accounts.signInStatus(ANN, started.state);
        return answer.status === "wait" ? null : answer;
      }, "the sign-in to end");
    };

    const id = await signInAgain();
    assert.deepEqual(await finish(), { status: "ok", accountId: id });
    assert.equal((await r.accounts.list(ANN)).accounts[0].state, "ok");
    assert.equal(r.proxy.credentials.get(id).disabled, false);

    // A record that will not clear is said, never called done, and the account is not left off.
    await signInAgain();
    r.proxy.credentials.get(id).stuck = true;
    const failed = await finish();
    assert.equal(failed.status, "error");
    assert.match(failed.error, /still reports it as broken/);
    assert.equal(r.proxy.credentials.get(id).disabled, false);
  } finally {
    await r.done();
  }
});

test("only one sign-in per service is open at a time; another service and the person's own restart are not blocked", async () => {
  const r = await rig();
  try {
    const first = await r.accounts.startSignIn(ANN, { service: "claude" });
    await assert.rejects(r.accounts.startSignIn(CAT, { service: "claude" }), (err) => err.status === 409 && err.code === "sign_in_busy" && /Someone is signing in to Claude right now\. Try again in a few minutes/.test(err.message));
    await assert.rejects(r.accounts.startSignIn(OWNER, { service: "claude" }), { code: "sign_in_busy" });
    // Another service is its own sign-in.
    const codex = await r.accounts.startSignIn(CAT, { service: "codex" });
    assert.match(codex.url, /^https:\/\/auth\.openai\.com\//);
    // The person who has one open starts again: the first is closed (a closed tab is not a reason to wait five minutes).
    const second = await r.accounts.startSignIn(ANN, { service: "claude" });
    assert.notEqual(second.state, first.state);
    assert.deepEqual(await r.accounts.signInStatus(ANN, first.state), { status: "cancelled" });
    assert.equal(r.proxy.sessions.has(first.state), false);
    // Cancelling frees the service for the next person.
    assert.deepEqual(await r.accounts.cancelSignIn(ANN, second.state), { status: "cancelled" });
    assert.equal(r.proxy.sessions.has(second.state), false);
    await r.accounts.startSignIn(CAT, { service: "claude" });
  } finally {
    await r.done();
  }
});

test("who may start a sign-in: a role that reaches a model of that service, a voice's model counts, an administrator always", async () => {
  const r = await rig();
  try {
    await assert.rejects(r.accounts.startSignIn(BOB, { service: "claude" }), { code: "forbidden", status: 403 });
    await assert.rejects(r.accounts.startSignIn(ANN, { service: "codex" }), { code: "forbidden", status: 403 });
    await assert.rejects(r.accounts.startSignIn(DAN, { service: "claude" }), { code: "forbidden", status: 403 });
    await r.accounts.startSignIn(DAN, { service: "codex" });
    await r.accounts.startSignIn(ANN, { service: "claude" });
    await r.accounts.startSignIn(OWNER, { service: "codex" }).catch((err) => assert.equal(err.code, "sign_in_busy"));
    await assert.rejects(r.accounts.startSignIn(OWNER, { service: "gemini" }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.startSignIn({ email: "ann@example.com" }, { service: "claude" }), { status: 400 });
    // The refusals reached no proxy session.
    assert.equal(r.proxy.sessions.size, 2);

    const noProvider = await rig({ tenant: { ...TENANT, models: { providers: [] }, voices: [] } });
    try {
      // The owner (an administrator) may sign in even where no provider uses the service yet.
      assert.match((await noProvider.accounts.startSignIn(OWNER, { service: "claude" })).state, /^state-claude/);
      await assert.rejects(noProvider.accounts.startSignIn(ANN, { service: "claude" }), { status: 403 });
    } finally {
      await noProvider.done();
    }
  } finally {
    await r.done();
  }
});

test("signing in again to an account that someone else holds asks instead of moving it: it keeps working for its holders until the person confirms", async () => {
  const r = await rig();
  try {
    const shared = r.proxy.add({ provider: "claude", email: "zed@example.com", note: pooled(ANN, [ANN, BOB]), prefix: accountPrefixOf("claude-zed@example.com.json") });
    const bystander = r.proxy.add({ provider: "claude", email: "other@example.com", note: noted(BOB), prefix: prefixOf(BOB) });
    const started = await r.accounts.startSignIn(CAT, { service: "claude" });
    // While the sign-in is open the proxy refreshes the bystander's token: its file moves, its owner stays.
    r.proxy.credentials.get(bystander).modtime = "2026-10-23T11:11:11.000Z";
    await r.accounts.completeSignIn(CAT, { state: started.state, redirectUrl: callbackFor(started.state, "zed") });
    const asked = await until(async () => {
      const answer = await r.accounts.signInStatus(CAT, started.state);
      return answer.status === "wait" ? null : answer;
    }, "the sign-in to end");
    assert.deepEqual(asked, { status: "confirm", accountId: shared, account: { label: "zed@example.com", holders: ["ann@example.com", "bob@example.com"] }, canShare: false });
    // The account is as it was, still Ann's and Bob's, and nothing of Cat's.
    assert.equal(r.proxy.prefixes.get(shared), accountPrefixOf(shared));
    assert.equal(r.proxy.credentials.get(shared).note, pooled(ANN, [ANN, BOB]));
    assert.deepEqual((await r.accounts.route(ANN, "claude")).accounts.map((a) => a.id), [shared]);
    assert.deepEqual((await r.accounts.route(BOB, "claude")).accounts.map((a) => a.id).sort(), [bystander, shared].sort());
    assert.deepEqual((await r.accounts.route(CAT, "claude")).accounts, []);
    assert.equal(r.proxy.prefixes.get(bystander), prefixOf(BOB));

    // Cat asks nothing of the others: a choice that is not one is refused, an administrator-only one too, and another person's state is not found.
    await assert.rejects(r.accounts.confirmSignIn(CAT, { state: started.state, choice: "take" }), { status: 400 });
    await assert.rejects(r.accounts.confirmSignIn(CAT, { state: started.state, choice: "share" }), { code: "forbidden", status: 403 });
    await assert.rejects(r.accounts.confirmSignIn(ANN, { state: started.state, choice: "move" }), { code: "not_found", status: 404 });
    assert.equal(r.proxy.credentials.get(shared).note, pooled(ANN, [ANN, BOB]));

    // Confirmed, the account is Cat's alone: Ann and Bob lose it on their next turn.
    assert.deepEqual(await r.accounts.confirmSignIn(CAT, { state: started.state, choice: "move" }), { status: "ok", accountId: shared });
    assert.equal(r.proxy.credentials.get(shared).note, pooled(CAT, [CAT]));
    assert.deepEqual((await r.accounts.route(CAT, "claude")).accounts.map((a) => a.id), [shared]);
    assert.deepEqual((await r.accounts.route(ANN, "claude")).accounts, []);
    assert.deepEqual((await r.accounts.route(BOB, "claude")).accounts.map((a) => a.id), [bystander]);
    assert.equal(r.proxy.prefixes.get(bystander), prefixOf(BOB));
  } finally {
    await r.done();
  }
});

test("declining the move leaves the account as it was; an administrator may share it instead of moving it; the signer's own account just keeps working", async () => {
  const r = await rig();
  try {
    const held = r.proxy.add({ provider: "claude", email: "zed@example.com", note: pooled(ANN, [ANN]), prefix: accountPrefixOf("claude-zed@example.com.json") });
    const own = r.proxy.add({ provider: "claude", email: "mine@example.com", note: pooled(CAT, [CAT, DAN]), prefix: accountPrefixOf("claude-mine@example.com.json") });
    const finish = async (person, code) => {
      const started = await r.accounts.startSignIn(person, { service: "claude" });
      await r.accounts.completeSignIn(person, { state: started.state, redirectUrl: callbackFor(started.state, code) });
      return until(async () => {
        const answer = await r.accounts.signInStatus(person, started.state);
        return answer.status === "wait" ? null : { ...answer, state: started.state };
      }, "the sign-in to end");
    };

    const declined = await finish(CAT, "zed");
    assert.equal(declined.status, "confirm");
    assert.deepEqual(await r.accounts.confirmSignIn(CAT, { state: declined.state, choice: "keep" }), { status: "cancelled" });
    assert.equal(r.proxy.credentials.get(held).note, pooled(ANN, [ANN]));

    // The owner (an administrator) shares it: Ann keeps it and the owner holds it too.
    const shared = await finish(OWNER, "zed");
    assert.equal(shared.canShare, true);
    assert.deepEqual(await r.accounts.confirmSignIn(OWNER, { state: shared.state, choice: "share" }), { status: "ok", accountId: held });
    assert.deepEqual((await r.accounts.route(ANN, "claude")).accounts.map((a) => a.id), [held]);
    assert.deepEqual((await r.accounts.route(OWNER, "claude")).accounts.map((a) => a.id), [held]);

    // Cat's own account, signed in again: no question, it still is Cat's and Dan's.
    assert.deepEqual(await finish(CAT, "mine").then(({ state, ...rest }) => rest), { status: "ok", accountId: own });
    assert.deepEqual((await r.accounts.route(DAN, "claude")).accounts.map((a) => a.id), [own]);
    assert.deepEqual((await r.accounts.route(CAT, "claude")).accounts.map((a) => a.id), [own]);
  } finally {
    await r.done();
  }
});

test("an administrator gives an account to people, one person may hold several, and taking it away applies on the next turn", async () => {
  const r = await rig();
  try {
    const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
    const two = r.proxy.add({ provider: "claude", email: "two@example.com", note: noted(OWNER), prefix: prefixOf(OWNER) });
    const chat = r.proxy.add({ provider: "codex", email: "chat@example.com" });
    r.proxy.usage.set(one, claudeUsage({ five: 0.6, week: 0.2 }));
    r.proxy.usage.set(two, claudeUsage({ five: 0.1, week: 0.1 }));

    // Only an administrator gives; the account is not found by name, the people are emails (or roles, or services).
    await assert.rejects(r.accounts.give(ANN, one, { grants: [ANN.email] }), { code: "forbidden", status: 403 });
    await assert.rejects(r.accounts.give(OWNER, "nope.json", { grants: [] }), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: ["not an email"] }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: "ann@example.com" }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: ["role:ghost"] }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: [{ who: ANN.email, models: ["claude-nope"] }] }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: [{ who: ANN.email, models: [] }] }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: [ANN.email], name: "x".repeat(81) }), { code: "invalid", status: 400 });
    assert.equal(r.proxy.credentials.get(one).note, "");

    // Ann is given both Claude accounts, Cat only one of them, Bob one ChatGPT account.
    assert.deepEqual(await r.accounts.give(OWNER, one, { grants: ["Ann@Example.com", CAT.email] }), { id: one, name: null, grants: [{ who: ANN.email, models: ["*"] }, { who: CAT.email, models: ["*"] }] });
    await r.accounts.give(OWNER, two, { grants: [ANN.email] });
    await r.accounts.give(OWNER, chat, { grants: [BOB.email] });
    // The account of an earlier sign-in took its own prefix and kept who connected it.
    assert.equal(r.proxy.prefixes.get(two), accountPrefixOf(two));
    assert.equal(r.proxy.prefixes.get(one), accountPrefixOf(one));
    assert.deepEqual(ownerOfNote(r.proxy.credentials.get(two).note), { id: "u-owner", email: "owner@example.com" });

    const keys = (answer) => answer.accounts.map((a) => a.id);
    // A person given both is served by either: both are tried, the one with the most headroom first.
    await r.accounts.next(ANN, "claude"); // reads both accounts' windows into the cache, as the Accounts area does
    const ann = await r.accounts.route(ANN, "claude");
    assert.deepEqual(keys(ann), [two, one]);
    assert.deepEqual(ann.accounts.map((a) => a.prefix), [accountPrefixOf(two), accountPrefixOf(one)]);
    // A person given one is never routed to the other, nor to a service they were not given.
    assert.deepEqual(keys(await r.accounts.route(CAT, "claude")), [one]);
    assert.deepEqual(keys(await r.accounts.route(CAT, "codex")), []);
    assert.deepEqual(keys(await r.accounts.route(BOB, "claude")), []);
    assert.deepEqual(keys(await r.accounts.route(BOB, "codex")), [chat]);
    // Somebody given nothing, and the administrator who gave them, are routed nowhere.
    assert.deepEqual(keys(await r.accounts.route(DAN, "claude")), []);
    assert.deepEqual(keys(await r.accounts.route(OWNER, "claude")), []);

    // The next turn: the account with the most headroom, with its windows, and why.
    assert.deepEqual(await r.accounts.next(CAT, "claude").then(({ windows, ...rest }) => rest), { service: "claude", autoSwitch: true, accountId: one, accountLabel: "one@example.com", reason: "only" });
    const nextAnn = await r.accounts.next(ANN, "claude");
    assert.deepEqual([nextAnn.accountId, nextAnn.reason], [two, "least-used"]);
    assert.deepEqual(nextAnn.windows.map((w) => [w.id, w.utilization]), [["5h", 0.1], ["7d", 0.1]]);
    assert.deepEqual(await r.accounts.next(DAN, "claude"), { service: "claude", autoSwitch: true, accountId: null, accountLabel: null, reason: "none", windows: [] });
    // The route of an account that is full for now goes last.
    r.proxy.usage.set(two, claudeUsage({ five: 1, week: 0.3 }));
    r.clock.at += 10 * 60_000;
    assert.deepEqual(keys(await r.accounts.route(ANN, "claude")), [two, one]);
    await r.accounts.next(ANN, "claude");
    assert.deepEqual(keys(await r.accounts.route(ANN, "claude")), [one, two]);

    // Taking one away stops its use on the very next turn; the lists say who holds what, to an administrator.
    await r.accounts.give(OWNER, two, { grants: [] });
    assert.deepEqual(keys(await r.accounts.route(ANN, "claude")), [one]);
    const everyone = await r.accounts.list(OWNER);
    assert.deepEqual(everyone.accounts.map((a) => [a.id, a.grants.map((g) => g.who)]).sort(), [[one, [ANN.email, CAT.email]], [two, []], [chat, [BOB.email]]].sort());
    assert.deepEqual(everyone.people, [ANN.email, CAT.email, DAN.email, OWNER.email]);
    // A person sees what is given to them, without its holders, and does not remove what is not theirs.
    const annSees = await r.accounts.list(ANN);
    assert.deepEqual(annSees.accounts.map((a) => [a.id, a.given, a.mine, a.owner, "grants" in a]), [[one, true, false, null, false]]);
    assert.deepEqual(annSees.services, ["claude"]);
    await assert.rejects(r.accounts.remove(ANN, one), { code: "not_found", status: 404 });
    // A closed account (signed out upstream) is not routed to.
    r.proxy.credentials.get(one).status = "error";
    r.proxy.credentials.get(one).status_message = "token expired";
    assert.deepEqual(keys(await r.accounts.route(ANN, "claude")), []);
  } finally {
    await r.done();
  }
});

test("an administrator gives an account to a service next to people: `service:<id>` is a holder, never a person's, and only a service that can hold one is named", async () => {
  const r = await rig();
  try {
    const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
    assert.deepEqual(await r.accounts.give(OWNER, one, { grants: [ANN.email, "Service:Memory", "service:skills", "service:research", "service:memory", "service:translation"] }), { id: one, name: null, grants: ["ann@example.com", "service:memory"].map((who) => ({ who, models: ["*"] })) });
    assert.deepEqual(poolOfNote(r.proxy.credentials.get(one).note).holders, [ANN.email, "service:memory"], "the jobs done for a person hold no account: what an earlier release wrote for them is dropped");
    // The account stays with its prefix: the service reads the proxy's own list with it (core/service-subscription.mjs).
    assert.equal(r.proxy.prefixes.get(one), accountPrefixOf(one));

    // Titles are paid by the person whose chat it is; an unknown service is not a holder either.
    await assert.rejects(r.accounts.give(OWNER, one, { grants: ["service:titles"] }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: ["service:nap"] }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.give(OWNER, one, { grants: [{ who: "service:memory", models: ["claude-opus-4-8"] }] }), { code: "invalid", status: 400 });

    // A service holder is no person: it routes nobody (no email matches it), and the administrator's list names it among the holders and offers it next to people.
    assert.deepEqual((await r.accounts.route(ANN, "claude")).accounts.map((a) => a.id), [one]);
    assert.deepEqual((await r.accounts.route(CAT, "claude")).accounts.map((a) => a.id), []);
    const listed = await r.accounts.list(OWNER);
    assert.deepEqual(listed.accounts.find((a) => a.id === one).grants.map((g) => g.who), [ANN.email, "service:memory"]);
    assert.deepEqual(listed.serviceHolders, ["service:memory"]);
    assert.equal((await r.accounts.list(ANN)).serviceHolders, undefined, "a person who is not an administrator is told nothing about who holds what");
  } finally {
    await r.done();
  }
});

test("the route is the caller's alone: no field of the request names whose accounts, an account of the pool is never an unnoted one, and a bad service is refused", async () => {
  const r = await rig();
  try {
    const mine = r.proxy.add({ provider: "claude", email: "a@example.com", note: pooled(ANN), prefix: accountPrefixOf("claude-a@example.com.json") });
    // An account with no note, and one whose note names no connector, are nobody's.
    r.proxy.add({ provider: "claude", email: "free@example.com" });
    r.proxy.add({ provider: "claude", email: "forged@example.com", note: JSON.stringify({ v: 2, g: [BOB.email] }) });
    const keys = (answer) => answer.accounts.map((a) => a.id);
    // The caller is a person (the service reads it from the signed identity); extra fields of an argument do nothing.
    assert.deepEqual(keys(await r.accounts.route({ ...BOB, userId: "u-bob" }, "claude")), []);
    assert.deepEqual(keys(await r.accounts.route(ANN, "claude")), [mine]);
    await assert.rejects(r.accounts.route(ANN, "gemini"), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.route({ email: ANN.email }, "claude"), { status: 400 });
    await assert.rejects(r.accounts.next(ANN, null), { code: "invalid", status: 400 });
    // The proxy being off or down is an error for the head to refuse a turn on, never an empty list that looks like "no account".
    const off = await rig({ key: false });
    try {
      await assert.rejects(off.accounts.route(ANN, "claude"), { code: "proxy_off", status: 409 });
    } finally {
      await off.done();
    }
  } finally {
    await r.done();
  }
});

test("a sign-in the proxy ends in error, or that takes more than five minutes, ends with words and frees the service", async () => {
  // 1.5 s: the failing sign-in is completed well inside it on a loaded runner (150 ms was not), and the abandoned one expires inside `until`'s 3 s.
  const r = await rig({ ttlMs: 1500, now: () => Date.now() });
  try {
    const failing = await r.accounts.startSignIn(ANN, { service: "claude" });
    r.proxy.failNextSignIn("the provider refused the code");
    await r.accounts.completeSignIn(ANN, { state: failing.state, redirectUrl: callbackFor(failing.state, "ann") });
    const failed = await until(async () => {
      const answer = await r.accounts.signInStatus(ANN, failing.state);
      return answer.status === "wait" ? null : answer;
    }, "the sign-in to fail");
    assert.deepEqual(failed, { status: "error", error: "the provider refused the code" });
    assert.equal(r.proxy.credentials.size, 0);

    const abandoned = await r.accounts.startSignIn(ANN, { service: "claude" });
    const expired = await until(async () => {
      const answer = await r.accounts.signInStatus(ANN, abandoned.state);
      return answer.status === "wait" ? null : answer;
    }, "the sign-in to expire");
    assert.equal(expired.status, "error");
    assert.match(expired.error, /took too long/);
    assert.equal(expired.code, "expired");
    assert.equal(r.proxy.sessions.has(abandoned.state), false);
    await r.accounts.startSignIn(CAT, { service: "claude" });
  } finally {
    await r.done();
  }
});

test("an account is removed by its owner or by an administrator, by the proxy's own name, and nobody learns another person's exists", async () => {
  const r = await rig();
  try {
    const annAccount = r.proxy.add({ provider: "claude", email: "a@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
    const bobAccount = r.proxy.add({ provider: "codex", email: "b@example.com", note: noted(BOB), prefix: prefixOf(BOB) });
    const free = r.proxy.add({ provider: "claude", email: "free@example.com" });
    const other = r.proxy.add({ provider: "claude", email: "c@example.com", note: noted(CAT), prefix: prefixOf(CAT) });

    await assert.rejects(r.accounts.remove(ANN, bobAccount), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.remove(ANN, free), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.remove(ANN, "does-not-exist.json"), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.remove(ANN, "../../etc/passwd"), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.remove(ANN, ""), { status: 400 });
    assert.equal(r.proxy.credentials.size, 4);
    assert.equal(r.proxy.requests.some((request) => request.method === "DELETE" && request.path.endsWith("/credentials")), false);

    // What the proxy keeps of a ChatGPT renewal: the tokens, under a name that says nothing of the account.
    const receipt = join(r.dir, "auths", ".codex-refresh", "ab".repeat(32));
    mkdirSync(receipt, { recursive: true });
    writeFileSync(join(receipt, "receipt"), JSON.stringify({ value: { refresh_token: "r", account_id: "gone", email: "b@example.com" } }));

    assert.deepEqual(await r.accounts.remove(ANN, annAccount), { removed: true, id: annAccount });
    assert.equal(existsSync(receipt), false, "a removal takes the receipts of the accounts that are gone with it");
    assert.equal(r.proxy.credentials.has(annAccount), false);
    // A person's own account, even after their role lost the model: the right to remove what is theirs does not depend on it.
    assert.deepEqual(await r.accounts.remove(BOB, bobAccount), { removed: true, id: bobAccount });
    // An administrator removes an unassigned account and another person's.
    await r.accounts.remove(OWNER, free);
    await r.accounts.remove(OWNER, other);
    assert.equal(r.proxy.credentials.size, 0);
  } finally {
    await r.done();
  }
});

test("every mutation is in the audit trail, refused ones too, and nothing the person pasted is", async () => {
  const r = await rig();
  try {
    const bobAccount = r.proxy.add({ provider: "codex", email: "b@example.com", note: noted(BOB), prefix: prefixOf(BOB) });
    await assert.rejects(r.accounts.startSignIn(BOB, { service: "claude" }));
    const done = await signIn(r, ANN, "claude", "ann-secret-code");
    assert.equal(done.status, "ok");
    await assert.rejects(r.accounts.startSignIn(CAT, { service: "claude" }).then(() => r.accounts.startSignIn(OWNER, { service: "claude" })));
    await assert.rejects(r.accounts.remove(ANN, bobAccount));
    await r.accounts.remove(ANN, done.accountId);
    const entries = r.audit.list({ limit: 50 }).reverse();
    assert.deepEqual(
      entries.map((e) => [e.action, e.outcome, e.actor.email]),
      [
        ["account.signin.start", "denied", "bob@example.com"],
        ["account.signin.start", "ok", "ann@example.com"],
        ["account.signin.complete", "ok", "ann@example.com"],
        ["account.signin.done", "ok", "ann@example.com"],
        ["account.signin.start", "ok", "cat@example.com"],
        ["account.signin.start", "refused", "owner@example.com"],
        ["account.remove", "denied", "ann@example.com"],
        ["account.remove", "ok", "ann@example.com"],
      ],
    );
    assert.equal(entries.find((e) => e.action === "account.signin.done").target, done.accountId);
    assert.equal(entries.find((e) => e.action === "account.signin.done").actor.uid, "u-ann");
    assert.deepEqual(r.audit.verify(), { ok: true });
    const text = JSON.stringify(entries);
    for (const word of ["localhost:1455", "code=", "state-claude", prefixOf(ANN), prefixOf(BOB)]) assert.equal(text.includes(word), false, word);
  } finally {
    await r.done();
  }
});

test("an administrator's sign-in is audited with its cancel too", async () => {
  const r = await rig();
  try {
    const started = await r.accounts.startSignIn(OWNER, { service: "codex" });
    await r.accounts.cancelSignIn(OWNER, started.state);
    assert.deepEqual(r.audit.list({ limit: 5 }).reverse().map((e) => [e.action, e.outcome]), [["account.signin.start", "ok"], ["account.signin.cancel", "ok"]]);
    // Windows of a ChatGPT account use the account id the proxy reported.
    const name = r.proxy.add({ provider: "codex", email: "c@example.com", note: noted(OWNER), prefix: prefixOf(OWNER) });
    r.proxy.usage.set(name, codexUsage({ five: 0.1, week: 0.2 }));
    assert.deepEqual((await r.accounts.list(OWNER)).accounts[0].windows.map((w) => w.id), ["5h", "7d"]);
  } finally {
    await r.done();
  }
});

test("a person who turns the switch off is routed to exactly one account, even a full one, and nobody reads or sets another's choice", async () => {
  const r = await rig();
  try {
    const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
    const two = r.proxy.add({ provider: "claude", email: "two@example.com" });
    const other = r.proxy.add({ provider: "claude", email: "other@example.com" });
    const chat = r.proxy.add({ provider: "codex", email: "chat@example.com" });
    r.proxy.usage.set(one, claudeUsage({ five: 1, week: 0.9 }));
    r.proxy.usage.set(two, claudeUsage({ five: 0.1, week: 0.1 }));
    await r.accounts.give(OWNER, one, { grants: [ANN.email] });
    await r.accounts.give(OWNER, two, { grants: [ANN.email, CAT.email] });
    await r.accounts.give(OWNER, other, { grants: [BOB.email] });
    await r.accounts.give(OWNER, chat, { grants: [ANN.email] });
    const ids = (answer) => answer.accounts.map((a) => a.id);
    await r.accounts.next(ANN, "claude");

    // Nothing stored: the switch is on and the order is the usual one.
    assert.deepEqual((await r.accounts.preferences(ANN)).preferences, { claude: { autoSwitch: true, account: null }, codex: { autoSwitch: true, account: null } });
    const usual = await r.accounts.route(ANN, "claude");
    assert.equal(usual.autoSwitch, true);
    assert.deepEqual(ids(usual), [two, one]);

    // Off with no account chosen: the earliest-added one, though it is full.
    assert.deepEqual(await r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: false }), { service: "claude", autoSwitch: false, account: null });
    const off = await r.accounts.route(ANN, "claude");
    assert.equal(off.autoSwitch, false);
    assert.deepEqual(ids(off), [one]);
    const chip = await r.accounts.next(ANN, "claude");
    assert.deepEqual([chip.accountId, chip.reason, chip.autoSwitch], [one, "pinned", false]);

    // Off with an account chosen: that one, though another has more headroom. The other service is untouched.
    await r.accounts.setPreferences(ANN, { service: "claude", account: two });
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude")), [two]);
    r.proxy.usage.set(two, claudeUsage({ five: 1, week: 1 }));
    r.clock.at += 10 * 60_000;
    await r.accounts.next(ANN, "claude");
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude")), [two]);
    assert.deepEqual(ids(await r.accounts.route(ANN, "codex")), [chat]);
    assert.equal((await r.accounts.route(ANN, "codex")).autoSwitch, true);

    // Another person is unaffected, and cannot read it or pin an account that is not theirs (nor learn it exists).
    assert.deepEqual(ids(await r.accounts.route(CAT, "claude")), [two]);
    assert.equal((await r.accounts.preferences(CAT)).preferences.claude.autoSwitch, true);
    await assert.rejects(r.accounts.setPreferences(CAT, { service: "claude", account: one }), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.setPreferences(CAT, { service: "claude", account: chat }), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.setPreferences(ANN, { service: "claude", account: other }), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.setPreferences(ANN, { service: "claude", account: chat }), { code: "not_found", status: 404 });
    await assert.rejects(r.accounts.setPreferences(ANN, { service: "mail", autoSwitch: false }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: "no" }), { code: "invalid", status: 400 });
    await assert.rejects(r.accounts.setPreferences(ANN, { service: "claude" }), { code: "invalid", status: 400 });
    assert.equal((await r.accounts.preferences(ANN)).preferences.claude.account, two);

    // The chosen account taken away, or closed: nothing is routed (the turn fails, it does not move to another account).
    await r.accounts.give(OWNER, two, { grants: [CAT.email] });
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude")), []);
    assert.equal((await r.accounts.next(ANN, "claude")).reason, "none");
    await r.accounts.give(OWNER, two, { grants: [ANN.email, CAT.email] });
    r.proxy.credentials.get(two).status = "error";
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude")), []);

    // Back on: the usual order again.
    await r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: true });
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude")), [one]);
    assert.ok(r.audit.list({ limit: 100 }).some((e) => e.action === "account.preferences.set" && e.outcome === "denied"));
  } finally {
    await r.done();
  }
});

test("the switch is stored by the service across restarts of the accounts object", async () => {
  const r = await rig();
  try {
    const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
    const two = r.proxy.add({ provider: "claude", email: "two@example.com" });
    await r.accounts.give(OWNER, one, { grants: [ANN.email] });
    await r.accounts.give(OWNER, two, { grants: [ANN.email] });
    await r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: false, account: two });
    const again = (await import("./accounts.mjs")).createAccounts({
      audit: r.audit,
      tenantNow: async () => TENANT,
      can: (t, email, capability) => t !== null && realCan(t, email, capability),
      credentialRoot: () => r.dir,
      identityKey: () => "k".repeat(32),
      preferencesFile: `${r.dir}/account-preferences.json`,
      port: r.proxy.port,
    });
    assert.deepEqual((await again.preferences(ANN)).preferences.claude, { autoSwitch: false, account: two });
    assert.deepEqual((await again.route(ANN, "claude")).accounts.map((a) => a.id), [two]);
    again.close();
  } finally {
    await r.done();
  }
});

const OPUS = "claude-opus-4-8";
const SONNET = "claude-sonnet-4-8";

test("one account given to two people with different models: each route and each picker holds only their own, a role is a grant too, and a name travels with the account", async () => {
  const r = await rig();
  try {
    const shared = r.proxy.add({ provider: "claude", email: "tech@example.com" });
    const mine = r.proxy.add({ provider: "claude", email: "ann@example.com" });
    await r.accounts.give(OWNER, shared, { name: "Claude di Seaview", grants: [{ who: ANN.email, models: [OPUS] }, { who: BOB.email, models: [SONNET] }, { who: "role:everything", models: ["*"] }] });
    await r.accounts.give(OWNER, mine, { grants: [ANN.email] });
    const ids = (answer) => answer.accounts.map((a) => a.id);

    // The route answers for the model of the turn.
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude", { model: OPUS })).sort(), [shared, mine].sort());
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude", { model: SONNET })), [mine], "Ann's grant on the shared account is Opus only");
    assert.deepEqual(ids(await r.accounts.route(BOB, "claude", { model: SONNET })), [shared]);
    assert.deepEqual(ids(await r.accounts.route(BOB, "claude", { model: OPUS })), [], "Bob has no account for Opus: the turn is refused, not moved");
    assert.deepEqual(ids(await r.accounts.route(CAT, "claude", { model: OPUS })), [shared], "a role's members hold what the role is given");
    assert.deepEqual(ids(await r.accounts.route(CAT, "claude", { model: "claude-unlisted" })), [shared], "a grant to every model reaches a model nothing lists");
    assert.deepEqual(ids(await r.accounts.route(BOB, "claude")), [shared], "no model named: any grant");
    assert.deepEqual(ids(await r.accounts.route(DAN, "claude", { model: OPUS })), []);

    // The account a person picked goes first and, with the switch off, alone; one that does not grant the model is not there to pick.
    assert.equal((await r.accounts.route(ANN, "claude", { model: OPUS, account: mine })).accounts[0].id, mine);
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude", { model: SONNET, account: shared })), [mine]);
    await r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: false });
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude", { model: OPUS, account: shared })), [shared]);
    await r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: true });
    // With `only`, the named account or nothing: never another of the person's.
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude", { model: OPUS, account: mine, only: true })), [mine]);
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude", { model: SONNET, account: shared, only: true })), []);

    const refs = (answer) => answer.groups.filter((g) => g.kind === "subscription").map((g) => [g.label, g.models.map((m) => m.ref)]);
    assert.deepEqual(refs(await r.accounts.choices(ANN)), [["Claude di Seaview", [`claude/${OPUS}#${shared}`]], ["ann@example.com", [`claude/${OPUS}#${mine}`, `claude/${SONNET}#${mine}`]]]);
    assert.deepEqual(refs(await r.accounts.choices(BOB)), [["Claude di Seaview", [`claude/${SONNET}#${shared}`]]]);
    assert.deepEqual(refs(await r.accounts.choices(DAN)), []);
    // The administrator reads what a person sees, and nobody else may.
    assert.deepEqual(refs(await r.accounts.choices(OWNER, { person: BOB.email })), refs(await r.accounts.choices(BOB)));
    await assert.rejects(r.accounts.choices(ANN, { person: BOB.email }), { code: "forbidden", status: 403 });
    await assert.rejects(r.accounts.choices(OWNER, { person: "role:sales" }), { code: "invalid", status: 400 });
    // The keys are in the same picker: an API key's grants are the tenant file's.
    const keys = (answer) => answer.groups.filter((g) => g.kind === "openai").map((g) => g.models.map((m) => m.ref));
    assert.deepEqual(keys(await r.accounts.choices(BOB)), [["openai/gpt-5-mini"]]);
    assert.deepEqual(keys(await r.accounts.choices(CAT)), [["openai/gpt-5", "openai/gpt-5-mini"]]);
    assert.deepEqual(keys(await r.accounts.choices(OWNER)), [["openai/gpt-5", "openai/gpt-5-mini"]], "an administrator has every model of every key");

    // Taking a grant away applies on the very next turn; the list tells an administrator who has what, a person nothing of the others.
    await r.accounts.give(OWNER, shared, { grants: [BOB.email] });
    assert.equal((await r.accounts.list(OWNER)).accounts.find((a) => a.id === shared).name, "Claude di Seaview", "no name in the request keeps the name");
    assert.deepEqual(ids(await r.accounts.route(ANN, "claude", { model: OPUS })), [mine]);
    await r.accounts.give(OWNER, shared, { name: null, grants: [BOB.email] });
    assert.equal((await r.accounts.list(OWNER)).accounts.find((a) => a.id === shared).name, null);
  } finally {
    await r.done();
  }
});

test("a note from before grants (emails only, every model) keeps working; a person who holds an account may sign in to one of their own", async () => {
  const r = await rig();
  try {
    const v2 = r.proxy.add({ provider: "claude", email: "v2@example.com", note: JSON.stringify({ o: OWNER.userId, e: OWNER.email, v: 2, g: [ANN.email, "service:skills"] }) });
    assert.deepEqual((await r.accounts.route(ANN, "claude", { model: SONNET })).accounts.map((a) => a.id), [v2]);
    assert.deepEqual((await r.accounts.list(OWNER)).accounts.find((a) => a.id === v2).grants, [{ who: ANN.email, models: ["*"] }], "a holder of before is not shown");
    r.proxy.add({ provider: "claude", email: "for-bob@example.com", note: pooled(OWNER, [BOB]) });
    // Bob's role lists no model, but an account is given to him: he may sign in to one of his own for that plan, and for no other.
    const started = await r.accounts.startSignIn(BOB, { service: "codex" }).catch((error) => error);
    assert.equal(started.code, "forbidden", "a person with no model and no account of the service may not");
    assert.ok((await r.accounts.startSignIn(BOB, { service: "claude" })).state);
  } finally {
    await r.done();
  }
});

test("a person who holds an account that is not working is told so by the route, and one who holds none is not", async () => {
  const r = await rig();
  try {
    const broken = r.proxy.add({ provider: "claude", email: "tech@example.com", note: pooled(OWNER, [ANN]), prefix: accountPrefixOf("x"), status: "error" });
    const signedOut = r.proxy.add({ provider: "codex", email: "chat@example.com", note: pooled(OWNER, [ANN]), prefix: accountPrefixOf("y"), status: "disabled" });
    r.proxy.usage.set(broken, claudeUsage({ five: 1, week: 0.2, fiveResetsAt: "2026-10-23T12:30:00Z" }));
    await r.accounts.list(ANN); // reads every account's windows into the cache
    const held = await r.accounts.route(ANN, "claude");
    assert.deepEqual(held.accounts, []);
    assert.deepEqual(held.unavailable, [{ id: broken, label: "tech@example.com", state: "error", resetsAt: "2026-10-23T12:30:00.000Z" }]);
    assert.deepEqual((await r.accounts.route(ANN, "codex")).unavailable, [{ id: signedOut, label: "chat@example.com", state: "disabled", resetsAt: null }]);
    // Nothing is given to Bob: nothing is named, so the refusal can say none is given.
    assert.deepEqual((await r.accounts.route(BOB, "claude")).unavailable, []);
    // A person with a working account is routed to it and told nothing of the other.
    const working = r.proxy.add({ provider: "claude", email: "ok@example.com", note: pooled(OWNER, [ANN]), prefix: accountPrefixOf("z") });
    const mixed = await r.accounts.route(ANN, "claude");
    assert.deepEqual(mixed.accounts.map((a) => a.id), [working]);
    assert.equal("unavailable" in mixed, false);
  } finally {
    await r.done();
  }
});

test("the model of a job is one of the caller's own: their accounts and key grants, and why a job stopped", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  const model = (person, job, options) => r.accounts.model(person, job, options);

  assert.deepEqual(await model(ANN, "writing"), { job: "writing", ref: null, reason: "no_model" });
  // Bob's account is nobody else's: Ann is still answered with nothing, not with him.
  r.proxy.add({ provider: "claude", email: "his@example.com", note: noted(BOB), prefix: prefixOf(BOB) });
  assert.deepEqual(await model(ANN, "writing"), { job: "writing", ref: null, reason: "no_model" });
  assert.equal((await model(BOB, "writing")).ref, "claude/claude-opus-4-8");

  r.proxy.add({ provider: "codex", email: "hers@example.com", note: noted(ANN), prefix: prefixOf(ANN), status: "error" });
  assert.deepEqual(await model(ANN, "writing"), { job: "writing", ref: null, reason: "account_unavailable" });
  r.proxy.add({ provider: "codex", email: "works@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
  assert.deepEqual(await model(ANN, "writing"), { job: "writing", ref: "chatgpt/gpt-5-codex", source: "automatic" });
  await assert.rejects(model(ANN, "laundry"), { code: "invalid", status: 400 });

  await r.proxy.close();
  assert.equal((await model(BOB, "writing")).ref, "openai/gpt-5-mini", "the key still pays while the proxy does not answer");
  assert.deepEqual(await model(ANN, "writing"), { job: "writing", ref: null, reason: "proxy_unreachable" });
});

test("the account a turn spends is the only one of its plan that counts: the one picked with the chat, else the chosen one with the switch off", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  const opus = r.proxy.add({ provider: "claude", email: "opus@example.com", note: pooled(OWNER, [], { grants: [{ who: ANN.email, models: ["claude-opus-4-8"] }] }), prefix: accountPrefixOf("claude-opus@example.com.json") });
  const sonnet = r.proxy.add({ provider: "claude", email: "sonnet@example.com", note: pooled(OWNER, [], { grants: [{ who: ANN.email, models: ["claude-sonnet-4-8"] }] }), prefix: accountPrefixOf("claude-sonnet@example.com.json") });
  const writing = async (options) => (await r.accounts.model(ANN, "writing", options)).ref;

  assert.equal(await writing(), "claude/claude-opus-4-8");
  assert.equal(await writing({ account: sonnet }), "claude/claude-sonnet-4-8");
  await r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: false, account: sonnet });
  assert.equal(await writing(), "claude/claude-sonnet-4-8");
  assert.equal(await writing({ account: opus }), "claude/claude-opus-4-8", "a picked account goes before the chosen one");
});

test("asking for a chat's model answers its accounts too, and the picker names the model of each voice on a plan", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  const hers = r.proxy.add({ provider: "codex", email: "hers@example.com", note: noted(DAN), prefix: prefixOf(DAN) });

  const answer = await r.accounts.model(DAN, "voice:helper", { talking: true, withRoute: true });
  assert.deepEqual([answer.ref, answer.route.service, answer.route.accounts.map((account) => account.id)], ["chatgpt/gpt-5-codex", "codex", [hers]]);
  assert.deepEqual((await r.accounts.choices(DAN)).voices, { helper: "chatgpt/gpt-5-codex" });
  assert.deepEqual((await r.accounts.choices(OWNER, { person: DAN.email })).voices, {}, "a preview says nothing of what a voice would answer them with");

  // Signed out: the voice's model is still theirs, and the route says which account does not work.
  await r.proxy.close();
  assert.deepEqual(await r.accounts.model(DAN, "voice:helper", { talking: true, withRoute: true }), { job: "voice:helper", ref: null, reason: "proxy_unreachable" });
});

test("a chat whose account is signed out is answered that model with the reason, so nothing moves it to another plan", async (t) => {
  const r = await rig();
  t.after(() => r.done());
  r.proxy.add({ provider: "codex", email: "gone@example.com", note: noted(DAN), prefix: prefixOf(DAN), status: "error" });
  const answer = await r.accounts.model(DAN, "voice:helper", { talking: true, withRoute: true });
  assert.deepEqual([answer.ref, answer.reason, answer.route.accounts], ["chatgpt/gpt-5-codex", "account_unavailable", []]);
});

test("with a window at 85% a chat is served and background work waits for the reset, then runs", async () => {
  const r = await rig();
  try {
    const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
    await r.accounts.give(OWNER, one, { grants: [ANN.email] });
    r.proxy.usage.set(one, claudeUsage({ five: 0.85, week: 0.2, fiveResetsAt: "2026-10-23T18:00:00Z" }));
    const chat = await r.accounts.model(ANN, "voice:chat");
    assert.deepEqual([chat.ref, (await r.accounts.route(ANN, "claude")).accounts.map((a) => a.id)], ["claude/claude-opus-4-8", [one]]);
    assert.deepEqual(await r.accounts.model(ANN, "skills", { background: true }), { job: "skills", ref: null, reason: "window", resetsAt: "2026-10-23T18:00:00.000Z" });
    const held = await r.accounts.route(ANN, "claude", { background: true });
    assert.deepEqual([held.accounts, held.waiting], [[], { resetsAt: "2026-10-23T18:00:00.000Z" }]);

    // The window reset: the reading of before it no longer holds anything.
    r.clock.at = Date.parse("2026-10-23T18:00:01Z");
    assert.equal((await r.accounts.model(ANN, "skills", { background: true })).ref, "claude/claude-sonnet-4-8");
    assert.deepEqual((await r.accounts.route(ANN, "claude", { background: true })).accounts.map((a) => a.id), [one]);

    // The route that comes with the model is background's too: it never names an account above the limit.
    const two = r.proxy.add({ provider: "claude", email: "two@example.com" });
    await r.accounts.give(OWNER, two, { grants: [ANN.email] });
    r.proxy.usage.set(one, claudeUsage({ five: 0.85, week: 0.2, fiveResetsAt: "2026-10-24T18:00:00Z" }));
    r.clock.at += 60 * 60 * 1000;
    const picked = await r.accounts.model(ANN, "skills", { background: true, withRoute: true });
    assert.deepEqual(picked.route.accounts.map((a) => a.id), [two]);
  } finally {
    await r.done();
  }
});

test("a person's own model for one job is what every caller is answered, until they may no longer use it, and is theirs alone", async (t) => {
  const r = await rig({ tenant: { ...TENANT, features: { ...TENANT.features, skills: true, initiative: true }, voices: [{ id: "chat", softDefault: true, model: "claude/claude-opus-4-8" }], roles: [{ name: "claude-people", members: [ANN.email, BOB.email], models: [], voices: ["chat"], grants: [] }] } });
  t.after(() => r.done());
  const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
  await r.accounts.give(OWNER, one, { grants: [ANN.email, BOB.email] });
  const jobOf = async (person, id) => (await r.accounts.jobs(person)).jobs.find((job) => job.id === id);
  const opus = "claude/claude-opus-4-8";

  assert.deepEqual([(await jobOf(ANN, "skills")).ref, (await jobOf(ANN, "skills")).options], ["claude/claude-sonnet-4-8", [opus, "claude/claude-sonnet-4-8"]]);
  await r.accounts.setJobModel(ANN, { job: "skills", ref: opus });
  assert.deepEqual(await r.accounts.model(ANN, "skills", { background: true }), { job: "skills", ref: opus, source: "person" });
  assert.equal((await r.accounts.model(BOB, "skills")).ref, "claude/claude-sonnet-4-8", "another person's list is untouched");
  assert.equal((await jobOf(ANN, "skills")).automatic, "claude/claude-sonnet-4-8");

  // Vera's rounds are the administrator's to choose, and a model they were never given is refused for any job.
  await assert.rejects(r.accounts.setJobModel(ANN, { job: "initiative", ref: opus }), { status: 404 });
  await assert.rejects(r.accounts.setJobModel(ANN, { job: "titles", ref: "openai/gpt-5" }), { status: 403 });

  // The grant narrows: the choice stays stored, is not run, and the list says why.
  await r.accounts.give(OWNER, one, { grants: [{ who: ANN.email, models: ["claude-sonnet-4-8"] }] });
  assert.deepEqual(await r.accounts.model(ANN, "skills"), { job: "skills", ref: "claude/claude-sonnet-4-8", source: "automatic" });
  const narrowed = await jobOf(ANN, "skills");
  assert.deepEqual([narrowed.chosen, narrowed.refused], [opus, "not_held"]);

  await r.accounts.setJobModel(ANN, { job: "skills", ref: null });
  assert.equal((await jobOf(ANN, "skills")).chosen, null);
  assert.equal((await r.accounts.preferences(ANN)).preferences.claude.autoSwitch, true, "the switch preference beside it is untouched");
});

test("a chat model the person chose names itself to the composer, and the chat's provider goes to the jobs beside it", async (t) => {
  const tenant = { ...TENANT, features: { ...TENANT.features, skills: true }, voices: [{ id: "chat", softDefault: true, model: "claude/claude-opus-4-8" }], roles: [{ name: "claude-people", members: [ANN.email], models: [], voices: ["chat"], grants: [] }] };
  const r = await rig({ tenant });
  t.after(() => r.done());
  const claude = r.proxy.add({ provider: "claude", email: "one@example.com" });
  const codex = r.proxy.add({ provider: "codex", email: "two@example.com" });
  await r.accounts.give(OWNER, claude, { grants: [ANN.email] });
  await r.accounts.give(OWNER, codex, { grants: [ANN.email] });

  // Background work of a nearly used-up plan says until when it waits.
  r.proxy.usage.set(claude, claudeUsage({ five: 0.85, week: 0.2, fiveResetsAt: "2026-10-23T18:00:00Z" }));
  const memory = (await r.accounts.jobs(ANN)).jobs.find((job) => job.id === "skills");
  assert.deepEqual(memory.paused, { resetsAt: "2026-10-23T18:00:00.000Z" });

  await r.accounts.setJobModel(ANN, { job: "voice:chat", ref: "chatgpt/gpt-5-codex" });
  const choices = await r.accounts.choices(ANN);
  assert.deepEqual([choices.voices, choices.chosen], [{ chat: "chatgpt/gpt-5-codex" }, ["chat"]]);
  assert.equal((await r.accounts.model(ANN, "titles")).ref, "chatgpt/gpt-5-codex");
});

test("with the proxy down a chat on a key is answered as usual, one on a plan waits, and the list says the same", async () => {
  const voices = [{ id: "chat", softDefault: true, model: "openai/gpt-5" }, { id: "helper", model: "claude/claude-opus-4-8" }];
  const r = await rig({ tenant: { ...TENANT, voices, roles: [{ name: "claude-people", members: [CAT.email], models: ["*"], voices: ["chat", "helper"], grants: [] }] } });
  try {
    await r.proxy.close();
    assert.deepEqual(await r.accounts.model(CAT, "voice:chat", { talking: true }), { job: "voice:chat", ref: "openai/gpt-5", source: "administrator" });
    assert.deepEqual(await r.accounts.model(CAT, "voice:helper", { talking: true }), { job: "voice:helper", ref: null, reason: "proxy_unreachable" });
    const listed = (await r.accounts.jobs(CAT)).jobs;
    assert.deepEqual(listed.filter((job) => job.voice !== undefined).map((job) => [job.ref, job.stopped?.reason]), [["openai/gpt-5", undefined], [null, "proxy_unreachable"]]);
  } finally {
    await r.done();
  }
});

test("a turn's models are one question: a job that names no chat takes the model its voice was answered", async (t) => {
  const tenant = { ...TENANT, voices: [{ id: "chat", softDefault: true, model: "claude/claude-opus-4-8" }], roles: [{ name: "claude-people", members: [ANN.email], models: [], voices: ["chat"], grants: [] }], models: { ...TENANT.models, services: { titles: { model: "claude/claude-sonnet-4-8" } } } };
  const r = await rig({ tenant });
  t.after(() => r.done());
  const codex = r.proxy.add({ provider: "codex", email: "two@example.com" });
  await r.accounts.give(OWNER, codex, { grants: [ANN.email] });

  const { answers } = await r.accounts.turnModels(ANN, { jobs: [{ job: "voice:chat", talking: true }, { job: "titles" }, { job: "summaries" }] });
  // Her one plan answers the voice, so the title is written there and not on the file's Claude model.
  assert.deepEqual(answers.map((answer) => [answer.job, answer.ref]), [["voice:chat", "chatgpt/gpt-5-codex"], ["titles", "chatgpt/gpt-5-codex"], ["summaries", null]]);
  await assert.rejects(r.accounts.turnModels(ANN, {}), { status: 400 });
});

test("the second read is neither run on the model that answers nor offered it", async (t) => {
  const tenant = { ...TENANT, voices: [{ id: "chat", softDefault: true, model: "claude/claude-sonnet-4-8" }], roles: [{ name: "claude-people", members: [ANN.email], models: [], voices: ["chat"], grants: [] }] };
  const r = await rig({ tenant });
  t.after(() => r.done());
  const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
  await r.accounts.give(OWNER, one, { grants: [ANN.email] });
  const second = async () => (await r.accounts.jobs(ANN)).jobs.find((job) => job.id === "secondRead");

  assert.deepEqual([(await second()).ref, (await second()).options], ["claude/claude-opus-4-8", ["claude/claude-opus-4-8"]]);
  await assert.rejects(r.accounts.setJobModel(ANN, { job: "secondRead", ref: "claude/claude-sonnet-4-8" }), { status: 403 });
});

test("a delegated voice is on the list of a person who may talk to the voice that hands it work", async (t) => {
  const voices = [{ id: "chat", softDefault: true, model: "claude/claude-opus-4-8", subagents: { childVoices: ["helper"] } }, { id: "helper", label: "Helper", model: "claude/claude-opus-4-8" }];
  const r = await rig({ tenant: { ...TENANT, voices, roles: [{ name: "claude-people", members: [ANN.email], models: [], voices: ["chat"], grants: [] }] } });
  t.after(() => r.done());
  const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
  await r.accounts.give(OWNER, one, { grants: [ANN.email] });

  const helper = (await r.accounts.jobs(ANN)).jobs.find((job) => job.voice === "helper");
  assert.deepEqual([helper.label, helper.ref], ["Helper", "claude/claude-opus-4-8"]);
  await r.accounts.setJobModel(ANN, { job: "voice:helper", ref: "claude/claude-sonnet-4-8" });
  assert.equal((await r.accounts.model(ANN, "voice:helper")).ref, "claude/claude-sonnet-4-8");
});

test("an administrator is told whose memory waits: the people with nothing of their own that can do it", async () => {
  const r = await rig({ tenant: { ...TENANT, features: { ...TENANT.features, memory: true } } });
  try {
    const one = r.proxy.add({ provider: "claude", email: "one@example.com" });
    await r.accounts.give(OWNER, one, { grants: [ANN.email] });
    const waiting = (await r.accounts.list(OWNER)).memoryWaiting;
    assert.deepEqual(waiting, [DAN.email], "Dan has nothing; Ann holds an account, Cat's role a key, the owner is an administrator");
    assert.equal((await r.accounts.list(ANN)).memoryWaiting, undefined, "a member is not told of others");
  } finally {
    await r.done();
  }
});

test("a person's own plan never passes to anybody, though somebody held their address before them", async () => {
  const heir = { email: OWNER.email, userId: OWNER.userId };
  const r = await rig({ tenant: { ...TENANT, access: { ...TENANT.access, ownerUserId: heir.userId } } });
  try {
    const own = r.proxy.add({ provider: "claude", email: "a@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
    await r.accounts.give(OWNER, own, { grants: [ANN.email] });
    // The address is theirs now, and was another account's before: it is not among those only they held.
    assert.deepEqual(await r.accounts.erasePerson({ userId: ANN.userId, email: ANN.email, addresses: [] }), { removed: 1, passedOn: 0, ungranted: 0 });
    assert.equal(r.proxy.credentials.has(own), false);
  } finally {
    await r.done();
  }
});

test("erasing a person removes what only they could use, passes a shared plan to the owner, and takes them out of the others", async () => {
  const heir = { email: OWNER.email, userId: OWNER.userId };
  const r = await rig({ tenant: { ...TENANT, access: { ...TENANT.access, ownerUserId: heir.userId } } });
  try {
    const mine = r.proxy.add({ provider: "claude", email: "a@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
    const team = r.proxy.add({ provider: "claude", email: "plan@example.com", note: pooled(ANN, [ANN, BOB]), prefix: prefixOf(ANN) });
    const hers = r.proxy.add({ provider: "codex", email: "b@example.com", note: noted(BOB), prefix: prefixOf(BOB) });
    const shared = r.proxy.add({ provider: "claude", email: "team@example.com" });
    await r.accounts.give(OWNER, shared, { grants: [ANN.email, BOB.email] });
    await r.accounts.setPreferences(ANN, { service: "claude", autoSwitch: false });
    const person = { userId: ANN.userId, addresses: [ANN.email] };

    assert.deepEqual(await r.accounts.erasePerson(person), { removed: 1, passedOn: 1, ungranted: 1 });
    assert.equal(r.proxy.credentials.has(mine), false);
    assert.equal(r.proxy.credentials.has(hers), true);
    assert.equal(r.proxy.credentials.has(team), true, "a plan others use is not removed with the person who connected it");
    const passed = r.proxy.credentials.get(team).note;
    assert.equal(ownerOfNote(passed).id, heir.userId);
    assert.deepEqual(poolOfNote(passed).grants.map((grant) => grant.who), [BOB.email]);
    for (const id of [team, shared]) assert.doesNotMatch(r.proxy.credentials.get(id).note, /ann@example\.com/);
    assert.match(r.proxy.credentials.get(shared).note, /bob@example\.com/);
    assert.equal(await r.accounts.countPerson(person), 0);
    assert.deepEqual(await r.accounts.erasePerson(person), { removed: 0, passedOn: 0, ungranted: 0 });
  } finally {
    await r.done();
  }
});

test("without the permission for a plan a person signs in again to their own account and to no other", async () => {
  const r = await rig({ tenant: { ...TENANT, access: { ...TENANT.access, ownAccounts: "by-permission" } } });
  try {
    const own = r.proxy.add({ provider: "claude", email: "ann@example.com", note: noted(ANN), prefix: prefixOf(ANN) });
    const signIn = async (name) => {
      const started = await r.accounts.startSignIn(ANN, { service: "claude" });
      await r.accounts.completeSignIn(ANN, { state: started.state, redirectUrl: callbackFor(started.state, name) });
      return until(async () => {
        const answer = await r.accounts.signInStatus(ANN, started.state);
        return answer.status === "wait" ? null : answer;
      }, "the sign-in to end");
    };
    const other = await signIn("second");
    assert.equal(other.status, "error");
    assert.match(other.error, /takes a permission/);
    assert.ok(!r.proxy.credentials.has("claude-second@example.com.json"), "the account the sign-in added is gone");
    assert.deepEqual(await signIn("ann"), { status: "ok", accountId: own });
  } finally {
    await r.done();
  }
});
