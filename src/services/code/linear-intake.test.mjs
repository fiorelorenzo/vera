import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatStrings } from "../../render/chat-strings.mjs";
import { createGateBroker } from "../escalation/gate-store.mjs";
import { serveCode } from "./http.mjs";
import { createCodeService } from "./service.mjs";
import { fakeTracker } from "./tracker.fixture.mjs";
import { TrackerError } from "./tracker.mjs";

const SECRET = ["webhook", "secret"].join("-");
const OWNER = "owner@example.com";
const APP = "00000000-0000-4000-8000-000000000003";
const strings = chatStrings("en").code;
const said = strings.intake;

/** A payload measured on Linear (`fixtures/linear/`), sent now. */
function delivery(name, { at, id, change = () => {} } = {}) {
  const { headers, body } = JSON.parse(readFileSync(new URL(`./fixtures/linear/${name}.json`, import.meta.url), "utf8"));
  body.webhookTimestamp = at;
  change(body);
  const raw = Buffer.from(JSON.stringify(body));
  return { body, raw, headers: { ...headers, "linear-delivery": id ?? headers["linear-delivery"], "linear-signature": createHmac("sha256", SECRET).update(raw).digest("hex") } };
}

/** A tracker that also answers the intake's two questions about sessions. */
function linear() {
  const tracker = fakeTracker();
  tracker.sessions = [];
  tracker.made = [];
  tracker.call = async (query, variables) => {
    if (query.includes("agentSessionCreateOnIssue")) {
      tracker.made.push(variables.input.issueId);
      return { agentSessionCreateOnIssue: { agentSession: { id: `session-${tracker.made.length}` } } };
    }
    if (query.includes("user(id:")) return { user: { email: OWNER } };
    return { viewer: { id: APP }, agentSessions: { nodes: tracker.sessions } };
  };
  return tracker;
}

function intake(t, { installation = {}, projects = [{ id: "app", installation: "lin" }], secret = SECRET } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "code-intake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { at: Date.parse("2026-12-22T12:00:00Z") };
  const tracker = linear();
  const service = createCodeService({ userIdOf: (email) => (email === OWNER ? "u-owner" : null), stateDir: dir, owner: OWNER, installations: [{ id: "lin", ...installation }], projects, trackers: new Map([["lin", tracker]]), questions: createGateBroker({ dir: () => join(dir, "gates") }), strings, webhookSecret: () => secret, now: () => clock.at });
  const send = async (name, options) => {
    const { raw, headers, body } = delivery(name, { at: clock.at, ...options });
    const answer = service.intake.receive(headers, raw);
    await service.intake.process();
    return { answer, body };
  };
  return {
    service,
    questions: createGateBroker({ dir: () => join(dir, "gates") }),
    tracker,
    clock,
    send,
    cards: () => Object.values(service.store.state.cards),
    /** What was posted in sessions: `[session, type, body]`. */
    posted: () => tracker.data.applied.filter((entry) => entry.kind === "activity").map((entry) => [entry.sessionId, entry.content.type, entry.content.body]),
    /** Lets the wait for Linear's own session pass. */
    async settle() {
      clock.at += 3000;
      await service.intake.process();
    },
  };
}

test("a delegated card is answered and queued with no runner online, and a repeated delivery starts nothing", async (t) => {
  const code = intake(t);
  const { answer, body } = await code.send("session-created-delegation");
  assert.deepEqual(answer, [200, {}]);
  const session = body.agentSession.id;
  assert.deepEqual(code.posted(), [[session, "thought", said.queued]]);
  const [card] = code.cards();
  assert.deepEqual([card.state, card.person, card.project, card.sessionId], ["queued", OWNER, "app", session]);

  assert.deepEqual((await code.send("session-created-delegation")).answer, [200, { repeat: true }]);
  assert.equal(code.posted().length, 1);
  assert.equal(code.cards().length, 1);
});

test("two projects of one team each take the cards with their label, and a card with neither or both is refused in its session", async (t) => {
  const projects = [{ id: "web", installation: "lin", team: "APP", label: "repo/web" }, { id: "api", installation: "lin", team: "APP", label: "api" }];
  const cardId = delivery("session-created-delegation", { at: 0 }).body.agentSession.issueId;
  for (const [labels, project, answer] of [
    [[{ name: "web", group: "repo" }], "web", said.queued],
    [[{ name: "API", group: null }, { name: "bug", group: null }], "api", said.queued],
    [[{ name: "web", group: "area" }], null, said.noLabel("repo/web, api")],
    [[{ name: "web", group: "repo" }, { name: "api", group: "repo" }], null, said.twoLabels("repo/web, api")],
  ]) {
    const code = intake(t, { projects });
    code.tracker.cards[cardId] = { labels };
    const { body } = await code.send("session-created-delegation");
    assert.deepEqual(code.cards().map((card) => card.project), project ? [project] : []);
    assert.deepEqual(code.posted(), [[body.agentSession.id, project ? "thought" : "response", answer]]);
  }
});

test("a payload that is not signed by the app, or is old, is refused and does nothing", async (t) => {
  const code = intake(t);
  const forged = delivery("session-created-delegation", { at: code.clock.at });
  assert.equal(code.service.intake.receive({ ...forged.headers, "linear-signature": createHmac("sha256", "another").update(forged.raw).digest("hex") }, forged.raw)[0], 401);
  assert.equal(code.service.intake.receive(forged.headers, Buffer.concat([forged.raw, Buffer.from(" ")]))[0], 401);
  const old = delivery("session-created-delegation", { at: code.clock.at - 61_000 });
  assert.equal(code.service.intake.receive(old.headers, old.raw)[0], 401);
  await code.service.intake.process();
  assert.deepEqual([code.posted(), code.cards()], [[], []]);
});

test("a captured delivery sent again under another id does nothing, and an empty webhook secret signs nothing", async (t) => {
  const code = intake(t);
  await code.send("session-created-delegation");
  assert.deepEqual((await code.send("session-created-delegation", { id: "another-id" })).answer, [200, { repeat: true }]);
  assert.equal(code.posted().length, 1);

  const unset = intake(t, { secret: "" });
  const { raw, headers } = delivery("session-created-delegation", { at: unset.clock.at });
  assert.equal(unset.service.intake.receive({ ...headers, "linear-signature": createHmac("sha256", "").update(raw).digest("hex") }, raw)[0], 401);
});

test("a session is left at work only where its card is in hand: a reply or a mention anywhere else is closed with a response", async (t) => {
  const stranger = intake(t, { installation: { delegators: [{ email: "someone-else@example.com" }] } });
  await stranger.send("session-created-delegation");
  await stranger.send("session-prompted-select", { change: (payload) => (payload.agentSession.issueId = "unknown-card") });
  assert.deepEqual(stranger.posted().map(([, type]) => type), ["response", "response"]);

  const { code, issueId, session } = await delegated(t);
  await code.send("session-prompted-select", { change: (payload) => Object.assign(payload.agentSession, { issueId, id: session }) });
  await code.send("session-created-mention", { change: (payload) => (payload.agentSession.issueId = issueId) });
  assert.deepEqual(code.posted().slice(1).map(([where, type, body]) => [where === session, type, body]), [[true, "thought", said.reply], [false, "response", said.already]]);
});

test("a reply answers the run's question only in the session it was asked in, written after it, by whom it was put to", async (t) => {
  const { code, issueId, session } = await delegated(t);
  const { gateId } = await code.questions.create({ question: "Quale?", options: ["Il primo", "Il secondo"], form: { code: true }, userId: "u-owner" });
  const ask = { gate: gateId, question: "Quale?", options: ["Il primo", "Il secondo"], cardOptions: ["The first", "The second"], sessionId: session, to: OWNER, at: code.clock.at };
  const asked = (over) => code.service.store.update((state) => (Object.values(state.cards)[0].ask = { ...ask, ...over }));
  let n = 0;
  const reply = (body, { id = session, at = code.clock.at + 1000 } = {}) =>
    code.send("session-prompted-select", {
      id: `reply-${(n += 1)}`,
      change: (payload) => {
        Object.assign(payload.agentSession, { issueId, id });
        Object.assign(payload.agentActivity, { createdAt: new Date(at).toISOString() });
        payload.agentActivity.content.body = body;
      },
    });
  const gate = async () => (await code.questions.list({})).gates[0];
  const last = () => code.posted().at(-1)[2];

  asked();
  await reply("The second", { id: "a-mention-thread" });
  assert.equal((await gate()).status, "pending", "another session");
  await reply("please also add a test", { at: code.clock.at - 1000 });
  assert.equal((await gate()).status, "pending", "written before the question");
  asked({ to: "bo@example.com" });
  await code.send("session-prompted-select", { id: "not-asked", change: (payload) => Object.assign(payload.agentSession, { issueId, id: session }) });
  assert.equal((await gate()).status, "pending");

  asked();
  await reply("The second.");
  assert.equal((await gate()).resolution, "Il secondo\n\nWritten on the card: The second.");
  assert.equal(last(), said.answered);
  await reply("The first");
  assert.equal(last(), said.alreadyAnswered);
});

test("somebody not on the list is refused in the session, and a person on it works as who they are in Vera", async (t) => {
  const stranger = intake(t, { installation: { delegators: [{ email: "someone-else@example.com" }] } });
  const { body } = await stranger.send("session-created-delegation");
  assert.deepEqual(stranger.posted(), [[body.agentSession.id, "response", said.notAllowed]]);
  assert.deepEqual(stranger.cards(), []);

  const known = intake(t, { installation: { delegators: [{ email: "Owner@Example.com", person: "ada@example.com" }] } });
  await known.send("session-created-delegation");
  assert.equal(known.cards()[0].person, "ada@example.com");
});

test("a card of a team no project takes is refused, and a project by team takes its own", async (t) => {
  const none = intake(t, { projects: [{ id: "other", installation: "lin", team: "OPS" }] });
  await none.send("session-created-delegation");
  assert.equal(none.posted()[0][2], said.noProject);

  const two = intake(t, { projects: [{ id: "rest", installation: "lin" }, { id: "app", installation: "lin", team: "APP" }] });
  await two.send("session-created-delegation");
  assert.equal(two.cards()[0].project, "app");
});

test("a delegation is answered once, whether its session or its notification comes first", async (t) => {
  for (const first of ["session", "notification"]) {
    const code = intake(t);
    const { body } = delivery("session-created-delegation", { at: code.clock.at });
    const { id: session, issueId } = body.agentSession;
    code.tracker.sessions = [{ id: session, status: "pending", createdAt: body.agentSession.createdAt, appUser: { id: APP }, issue: { id: issueId } }];
    const notification = () =>
      code.send("notification-assigned", {
        change: (payload) => Object.assign(payload.notification, { issueId, createdAt: body.agentSession.createdAt }),
      });
    if (first === "session") await code.send("session-created-delegation");
    await notification();
    await code.settle();
    if (first === "notification") await code.send("session-created-delegation");
    assert.deepEqual(code.posted(), [[session, "thought", said.queued]], first);
    assert.deepEqual([code.cards().length, code.tracker.made], [1, []], first);
  }
});

test("a delegation that made no session gets one from the app, and is answered in it", async (t) => {
  const code = intake(t);
  const { body } = await code.send("notification-assigned");
  assert.deepEqual(code.posted(), [], "Linear is given a moment to make the session itself");
  await code.settle();
  assert.deepEqual(code.tracker.made, [body.notification.issueId]);
  assert.deepEqual(code.posted(), [["session-1", "thought", said.queued]]);
  // The app's own session says so too, and that starts nothing more.
  await code.send("session-created-by-app", { change: (payload) => (payload.agentSession.issueId = body.notification.issueId) });
  assert.equal(code.posted().length, 1);
});

test("a card delegated again while its session is open is taken up in that session", async (t) => {
  const code = intake(t);
  const { body } = delivery("notification-assigned", { at: code.clock.at });
  code.tracker.sessions = [{ id: "open-one", status: "active", createdAt: "2026-01-01T00:00:00Z", appUser: { id: APP }, issue: { id: body.notification.issueId } }];
  await code.send("notification-assigned");
  await code.settle();
  assert.deepEqual([code.tracker.made, code.posted()], [[], [["open-one", "thought", said.queued]]]);
});

/** The card of the fixtures that take it back, delegated first. */
async function delegated(t) {
  const code = intake(t);
  const issueId = delivery("notification-unassigned", { at: 0 }).body.notification.issueId;
  const { body } = await code.send("session-created-delegation", { change: (payload) => (payload.agentSession.issueId = issueId) });
  return { code, issueId, session: body.agentSession.id, key: `lin:${issueId}` };
}

test("taking a card back, closing it or stopping the session cancels it and says so", async (t) => {
  for (const [fixture, card, type, text] of [
    ["notification-unassigned", { delegated: false }, "response", said.unassigned],
    ["notification-status-changed", { closed: true, canceled: true }, "response", said.closed],
    ["session-prompted-stop", {}, "response", said.stopped],
  ]) {
    const { code, issueId, session, key } = await delegated(t);
    code.tracker.cards[issueId] = card;
    await code.send(fixture, {
      change: (payload) => {
        if (payload.notification) payload.notification.issueId = issueId;
        else Object.assign(payload.agentSession, { issueId, id: session });
      },
    });
    assert.equal(code.service.store.state.cards[key].state, "done", fixture);
    assert.deepEqual(code.posted().at(-1), [session, type, text], fixture);
  }
});

test("a team the app loses takes its cards with it", async (t) => {
  const { code, key } = await delegated(t);
  await code.send("permission-change", { change: (payload) => (payload.removedTeamIds = ["another-team"]) });
  assert.equal(code.service.store.state.cards[key].state, "queued");
  await code.send("permission-change", { id: "removed" });
  assert.equal(code.service.store.state.cards[key].state, "done");
});

test("a status change that leaves the card open stops nothing", async (t) => {
  const { code, issueId, key } = await delegated(t);
  await code.send("notification-status-changed", { change: (payload) => (payload.notification.issueId = issueId) });
  assert.equal(code.service.store.state.cards[key].state, "queued");
  assert.equal(code.posted().length, 1);
});

test("an event the tracker could not be asked about is kept and done at a later tick", async (t) => {
  const code = intake(t);
  const read = code.tracker.readCard;
  code.tracker.readCard = async () => {
    throw new TrackerError("transient", "Linear was not reached");
  };
  assert.deepEqual((await code.send("session-created-delegation")).answer, [200, {}]);
  assert.deepEqual(code.posted(), []);
  code.tracker.readCard = read;
  code.clock.at += 5000;
  await code.service.tick();
  assert.equal(code.posted()[0][2], said.queued);
  assert.deepEqual(code.service.store.state.intake.inbox, []);
});

test("the webhook answers over HTTP before anything is asked of the tracker, and takes a POST of its one path", async (t) => {
  const code = intake(t);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const read = code.tracker.readCard;
  code.tracker.readCard = async (id) => {
    await held;
    return read(id);
  };
  const server = serveCode({ port: 0, status: code.service.status, webhook: code.service.intake });
  await once(server, "listening");
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/hooks/linear`;
  const { raw, headers } = delivery("session-created-delegation", { at: code.clock.at });
  const res = await fetch(url, { method: "POST", headers, body: raw });
  assert.equal(res.status, 200);
  assert.deepEqual(code.posted(), []);
  release();
  assert.equal((await fetch(url)).status, 405);
  assert.equal((await fetch(url, { method: "POST", body: Buffer.alloc(1024 * 1024 + 1) }).catch(() => ({ status: 413 }))).status, 413);
});
