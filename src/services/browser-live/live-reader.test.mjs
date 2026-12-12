// LOR-601, LOR-602, LOR-603: the live reader against a fake debugging port (`fake-cdp.fixture.mjs`, a real WebSocket
// server): which tabs and history it reports, that a stopped profile stays stopped, that it captures only the tab in
// front and only while a panel asks for pictures, and that it withholds a picture exactly where the shim withholds a frame.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { openCdp } from "./cdp-session.mjs";
import { FAKE_JPEG, startFakeChrome } from "./fake-cdp.fixture.mjs";
import { createLiveReader } from "./live-reader.mjs";
import { startDeadPort } from "../../shared/listening-server.fixture.mjs";
import { DEFAULT_NEVER_PICTURE_HOSTS, DEFAULT_NEVER_PICTURE_WORDS } from "../../tenant/browser-live.mjs";

const opened = [];
after(async () => {
  for (const c of opened) await c.close().catch(() => {});
});

async function chrome(tabs) {
  const c = await startFakeChrome({ tabs });
  opened.push(c);
  return c;
}

const tab = (id, extra = {}) => ({ id: id.padEnd(32, "0").toUpperCase(), title: `Tab ${id}`, url: `https://${id}.example.com/path?token=SECRET`, visible: false, ...extra });

const getJson = async (url) => {
  const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};

/** A port that answers nobody: a profile that is not running. The test holds it (a released port could be taken by another process before it is used, LOR-966). */
async function closedPort() {
  const dead = await startDeadPort();
  opened.push(dead);
  return dead.port;
}

function build({ chromes, clear = async () => ({ clear: true, handoff: false }), profileExtra = {}, ...overrides }) {
  const seen = [];
  const reader = createLiveReader({
    profiles: Object.entries(chromes).map(([name, port]) => ({ name, label: { it: name, en: name }, port, ...profileExtra[name] })),
    handoffProfileOf: async (p) => (p.name === "browser" ? "personal" : null),
    fetchJson: async (url) => {
      seen.push(url);
      return getJson(url);
    },
    openCdp,
    handoffClear: clear,
    pollMs: 20,
    captureMs: 0,
    captureTimeoutMs: 300,
    // The capture loop is its own test's business: here a poll is one capture, driven by `tick()`.
    frameMs: 0,
    ...overrides,
  });
  return { reader, seen };
}

/** Subscribes, runs one poll and returns the last state with the unsubscribe. */
async function observe(reader, { pictures = true } = {}) {
  let state = null;
  const leave = reader.subscribe({ pictures }, (s) => (state = s));
  await reader.tick();
  await reader.idle();
  return { state: () => state ?? reader.snapshot(), leave };
}

const profileOf = (state, name = "browser") => state.profiles.find((p) => p.name === name);

test("it lists the page tabs of a running profile with their history, addresses cut to origin and path", async () => {
  const c = await chrome([
    tab("a", { visible: true, history: { currentIndex: 1, entries: [{ id: 1, url: "https://a.example.com/one", title: "One" }, { id: 2, url: "https://a.example.com/path?token=SECRET", title: "Tab a" }, { id: 3, url: "https://a.example.com/three", title: "Three" }] } }),
    tab("b"),
  ]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader, { pictures: false });
  const p = profileOf(state());
  assert.equal(p.running, true);
  assert.equal(p.handoffProfile, "personal");
  assert.deepEqual(p.tabs.map((t) => [t.title, t.url, t.front]), [["Tab a", "https://a.example.com/path", true], ["Tab b", "https://b.example.com/path", false]]);
  assert.deepEqual(p.tabs[0].history, { current: 1, entries: [{ title: "One", url: "https://a.example.com/one" }, { title: "Tab a", url: "https://a.example.com/path" }, { title: "Three", url: "https://a.example.com/three" }] });
  assert.equal(JSON.stringify(state()).includes("SECRET"), false);
  assert.ok(p.tabs.every((t) => t.id.length === 32), "the browser UI target is not a tab");
  leave();
});

test("a profile that does not answer is 'spento' and is only ever looked at, never started", async () => {
  const port = await closedPort();
  const { reader, seen } = build({ chromes: { browser: port } });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()), { name: "browser", label: { it: "browser", en: "browser" }, running: false, handoff: false, handoffBy: null, handoffProfile: null, pictures: true, tabs: [] });
  assert.deepEqual([...new Set(seen)], [`http://127.0.0.1:${port}/json/list`], "one read of the port's own list, nothing else");
  leave();
});

test("a running profile and a stopped one side by side", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port, "browser-outpost": await closedPort() } });
  const { state, leave } = await observe(reader);
  assert.equal(profileOf(state()).running, true);
  assert.equal(profileOf(state(), "browser-outpost").running, false);
  leave();
});

test("only the tab in front is captured, only while a panel asks for pictures, and nothing else is ever sent to the tabs", async () => {
  const c = await chrome([tab("a", { visible: true }), tab("b"), tab("c")]);
  const { reader } = build({ chromes: { browser: c.port } });
  const none = await observe(reader, { pictures: false });
  assert.equal(c.methods().includes("Page.captureScreenshot"), false, "a closed panel takes no picture");
  none.leave();

  const { state, leave } = await observe(reader, { pictures: true });
  const shots = c.commands.filter((x) => x.method === "Page.captureScreenshot");
  assert.ok(shots.length >= 1);
  assert.ok(shots.every((x) => x.sessionId === `S-${c.tabs[0].id}`), "every screenshot is of the front tab");
  const allowed = new Set(["Target.attachToTarget", "Runtime.evaluate", "Page.getNavigationHistory", "Page.captureScreenshot"]);
  assert.deepEqual([...new Set(c.methods())].filter((m) => !allowed.has(m)), [], "no command that opens, closes, focuses, navigates or raises a tab");
  const exprs = new Set(c.commands.filter((x) => x.method === "Runtime.evaluate").map((x) => (String(x.params.expression).includes("passwordFilled") ? "probe" : String(x.params.expression).includes("processorFrame") ? "privacy" : x.params.expression)));
  assert.deepEqual([...exprs].sort(), ["({ visibility: document.visibilityState, focused: document.hasFocus() })", "privacy", "probe"]);
  assert.deepEqual(profileOf(state()).tabs.map((t) => t.picture !== null), [true, false, false]);
  const pic = reader.picture("browser", c.tabs[0].id);
  assert.ok(pic.buf.equals(FAKE_JPEG));
  assert.equal(reader.picture("browser", c.tabs[1].id), null);
  leave();
});

test("one front tab per profile: of several windows that all read visible, the one with focus is in front (LOR-656)", async () => {
  const c = await chrome([tab("a", { visible: true }), tab("b", { visible: true, focused: true }), tab("c", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => t.front), [false, true, false]);
  const shots = c.commands.filter((x) => x.method === "Page.captureScreenshot");
  assert.ok(shots.length >= 1 && shots.every((x) => x.sessionId === `S-${c.tabs[1].id}`), "only the focused window's tab is shot");
  // Focus moves to another window: the badge follows.
  c.tabs[1].focused = false;
  c.tabs[2].focused = true;
  await reader.tick();
  await reader.idle();
  assert.deepEqual(profileOf(reader.snapshot()).tabs.map((t) => t.front), [false, false, true]);
  leave();
});

test("no window has focus (the person is in another app): still exactly one front tab, the first visible one in the list (LOR-656)", async () => {
  const c = await chrome([tab("a"), tab("b", { visible: true }), tab("c", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => t.front), [false, true, false]);
  leave();
});

test("a profile whose tabs are all hidden has no front tab (LOR-656)", async () => {
  const c = await chrome([tab("a"), tab("b")]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => t.front), [false, false]);
  leave();
});

test("a background tab keeps the picture it had while in front, until its address moves", async () => {
  const c = await chrome([tab("a", { visible: true }), tab("b")]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  assert.ok(profileOf(state()).tabs[0].picture);
  // The person (or the model) switches tabs: a is behind, b is in front.
  c.tabs[0].visible = false;
  c.tabs[1].visible = true;
  await reader.tick();
  await reader.idle();
  const after = profileOf(reader.snapshot()).tabs;
  assert.deepEqual(after.map((t) => [t.front, t.picture !== null]), [[false, true], [true, true]]);
  c.tabs[0].url = "https://a.example.com/elsewhere";
  // A poll that started before the address moved can still be the one `tick()` joins (it failed the check job of PR #417 that way, 2026-12-02);
  // the second tick starts after the move, so it is the read the assertion is about.
  await reader.tick();
  await reader.tick();
  await reader.idle();
  assert.equal(profileOf(reader.snapshot()).tabs[0].picture, null, "its address moved: the old picture no longer shows it");
  leave();
});

test("a password field holding a value withholds the picture and drops the one it had", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  assert.ok(profileOf(state()).tabs[0].picture);
  c.tabs[0].passwordFilled = true;
  await reader.tick();
  await reader.idle();
  const t = profileOf(reader.snapshot()).tabs[0];
  assert.deepEqual([t.picture, t.withheld], [null, "password"]);
  assert.equal(reader.picture("browser", c.tabs[0].id), null);
  c.tabs[0].passwordFilled = false;
  await reader.tick();
  await reader.idle();
  assert.equal(profileOf(reader.snapshot()).tabs[0].withheld, null, "a clean page is shown again");
  leave();
});

test("a bot challenge withholds the picture", async () => {
  const c = await chrome([tab("a", { visible: true, title: "Just a moment...", text: "Verifying you are human. This may take a few seconds." })]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  const t = profileOf(state()).tabs[0];
  assert.deepEqual([t.picture, t.withheld], [null, "challenge"]);
  leave();
});

test("a page that cannot be read withholds the picture", async () => {
  const c = await chrome([tab("a", { visible: true, noProbe: true })]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  const t = profileOf(state()).tabs[0];
  assert.deepEqual([t.picture, t.withheld], [null, "unreadable"]);
  leave();
});

test("a person holding the profile: no picture, the profile says so, and it is not offered for taking again", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  let answer = { clear: true, handoff: false };
  const { reader } = build({ chromes: { browser: c.port }, clear: async () => answer });
  const first = await observe(reader);
  assert.ok(profileOf(first.state()).tabs[0].picture);
  answer = { clear: false, handoff: true };
  await reader.tick();
  await reader.idle();
  const p = profileOf(reader.snapshot());
  assert.equal(p.handoff, true);
  assert.equal(p.handoffProfile, "personal", "the name stays, so the panel can end the handoff it started");
  assert.deepEqual([p.tabs[0].picture, p.tabs[0].withheld], [null, "handoff"]);
  assert.equal(reader.picture("browser", c.tabs[0].id), null);
  first.leave();
});

test("who holds the profile reaches the panel: the person's own tap is 'person', anything else 'other', and nothing when nobody holds it", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  let answer = { clear: false, handoff: true, heldBy: "person" };
  const { reader } = build({ chromes: { browser: c.port }, clear: async () => answer, handoffRetryMs: 0 });
  const first = await observe(reader);
  assert.equal(profileOf(reader.snapshot()).handoffBy, "person");
  answer = { clear: false, handoff: true, heldBy: "other" };
  await reader.tick();
  assert.equal(profileOf(reader.snapshot()).handoffBy, "other");
  answer = { clear: false, handoff: true };
  await reader.tick();
  assert.equal(profileOf(reader.snapshot()).handoffBy, "other", "an answer that does not say is not the person's");
  answer = { clear: true, handoff: false };
  await reader.tick();
  assert.equal(profileOf(reader.snapshot()).handoffBy, null);
  first.leave();
});

test("a check that cannot be answered fails closed: no picture", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port }, clear: async () => { throw new Error("escalation is down"); } });
  const { state, leave } = await observe(reader);
  const t = profileOf(state()).tabs[0];
  assert.deepEqual([t.picture, t.withheld], [null, "unreadable"]);
  assert.equal(c.methods().includes("Page.captureScreenshot"), false, "nothing is even shot while the person check is unanswered");
  leave();
});

test("a person who takes the profile while the shot is being taken: the picture is not kept", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  let calls = 0;
  const { reader } = build({ chromes: { browser: c.port }, clear: async () => (++calls <= 1 ? { clear: true, handoff: false } : { clear: false, handoff: true }) });
  const { state, leave } = await observe(reader);
  const t = profileOf(state()).tabs[0];
  assert.deepEqual([t.picture, t.withheld], [null, "handoff"]);
  assert.equal(reader.picture("browser", c.tabs[0].id), null);
  leave();
});

test("a screenshot that is never answered gives up, keeps the tabs and history, and the reader goes on", async () => {
  const c = await chrome([tab("a", { visible: true, hangShot: true })]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  const t = profileOf(state()).tabs[0];
  assert.deepEqual([t.picture, t.withheld, t.history !== null], [null, null, true]);
  c.tabs[0].hangShot = false;
  await reader.tick();
  await reader.idle();
  assert.ok(profileOf(reader.snapshot()).tabs[0].picture, "the next capture works");
  leave();
});

test("the last panel leaving drops every picture and closes the connections", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { state, leave } = await observe(reader);
  assert.ok(profileOf(state()).tabs[0].picture);
  leave();
  assert.equal(reader.picture("browser", c.tabs[0].id), null);
  assert.equal(reader.subscribers, 0);
  const before = c.commands.length;
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(c.commands.length, before, "nothing is read with nobody looking");
});

test("pictures expire and are capped; the one in front goes last", async () => {
  const c = await chrome([tab("a", { visible: true }), tab("b"), tab("c")]);
  let clock = 1_000_000;
  const { reader } = build({ chromes: { browser: c.port }, now: () => clock, pictureTtlMs: 5000, maxPictures: 2, captureMs: 0 });
  const { leave } = await observe(reader);
  // Walk the front through the three tabs so each gets a picture.
  for (const i of [1, 2, 0]) {
    c.tabs.forEach((t, j) => (t.visible = i === j));
    clock += 100;
    await reader.tick();
    await reader.idle();
  }
  const kept = c.tabs.filter((t) => reader.picture("browser", t.id));
  assert.equal(kept.length, 2, "capped");
  assert.ok(reader.picture("browser", c.tabs[0].id), "the front tab's picture is kept");
  clock += 10_000;
  await reader.tick();
  await reader.idle();
  assert.equal(c.tabs.filter((t) => reader.picture("browser", t.id) && t !== c.tabs[0]).length, 0, "the old ones have expired");
  leave();
});

test("a tab that closes takes its picture and its history with it", async () => {
  const c = await chrome([tab("a", { visible: true }), tab("b")]);
  const { reader } = build({ chromes: { browser: c.port } });
  const { leave } = await observe(reader);
  const gone = c.tabs.pop();
  c.tabs[0].visible = true;
  await reader.tick();
  assert.deepEqual(profileOf(reader.snapshot()).tabs.map((t) => t.id), [c.tabs[0].id]);
  assert.equal(reader.picture("browser", gone.id), null);
  leave();
});

// --- LOR-601 review: what a live picture of a logged-in Chrome must never show -------------------------------------------

const defaults = { neverPicture: { hosts: DEFAULT_NEVER_PICTURE_HOSTS, words: DEFAULT_NEVER_PICTURE_WORDS } };
const shot = (c, i = 0) => c.commands.filter((x) => x.method === "Page.captureScreenshot" && x.sessionId === `S-${c.tabs[i].id}`).length;

test("only http and https tabs are photographed: chrome:, extension, view-source and file pages never are, and are not shot at all", async () => {
  const urls = ["chrome://settings/passwords", "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup.html", "view-source:https://example.com/", "file:///home/user/secret.txt"];
  for (const url of urls) {
    const c = await chrome([tab("a", { visible: true, url, title: "Something" })]);
    const { reader } = build({ chromes: { browser: c.port }, ...defaults });
    const { state, leave } = await observe(reader);
    const t = profileOf(state()).tabs[0];
    assert.deepEqual([t.picture, t.withheld, t.title, t.history], [null, "private", "Hidden page", null], url);
    assert.equal(shot(c), 0, `${url}: no screenshot was taken`);
    assert.equal(JSON.stringify(state()).includes("secret.txt"), false, "not even the file's name");
    leave();
  }
});

test("an empty tab (about:blank, the new-tab page, no address) is a blank tab: not withheld, not shot, no hidden-page title", async () => {
  for (const url of ["about:blank", "chrome://newtab/", ""]) {
    const c = await chrome([tab("a", { visible: true, url, title: "about:blank" })]);
    const { reader } = build({ chromes: { browser: c.port }, ...defaults });
    const { state, leave } = await observe(reader);
    const t = profileOf(state()).tabs[0];
    assert.deepEqual([t.picture, t.withheld], [null, null], url);
    assert.notEqual(t.title, "Hidden page", url);
    assert.deepEqual([t.title, t.url, t.history], ["", "", null], "nothing of the blank tab's own title or history is sent");
    assert.equal(shot(c), 0, `${url}: no screenshot was taken`);
    leave();
  }
});

test("a host on the closed list is never photographed and is shown as its site and a fixed title: password managers, banks, accounts, pairing pages", async () => {
  const urls = [
    "https://vault.example.com/#/vault?itemId=1", "https://my.vaultwarden.example.org/", "https://vault.bitwarden.com/", "https://my.1password.com/", "https://lastpass.com/",
    "https://www.paypal.com/myaccount", "https://dashboard.stripe.com/payments", "https://www.mybank.example/login", "https://home.banca-esempio.it/", "https://youweb.bancobpm.it/x",
    "https://accounts.google.com/signin", "https://myaccount.google.com/security", "https://appleid.apple.com/", "https://login.microsoftonline.com/common",
    "https://web.whatsapp.com/", "https://web.telegram.org/k/",
    // LOR-746: the AWS sign-in confirmation and device-code pages carry the code that takes over a session.
    "https://signin.aws.amazon.com/oauth?client_id=devtools", "https://device.sso.eu-west-1.amazonaws.com/?user_code=ABCD-EFGH", "https://d-1234567890.awsapps.com/start/#/device",
  ];
  for (const url of urls) {
    const c = await chrome([tab("a", { visible: true, url: `${url}`, title: "Private thing 482913" })]);
    const { reader } = build({ chromes: { browser: c.port }, ...defaults });
    const { state, leave } = await observe(reader);
    const t = profileOf(state()).tabs[0];
    assert.deepEqual([t.picture, t.withheld, t.title, t.history], [null, "private", "Hidden page", null], url);
    assert.equal(t.url, `${new URL(url).origin}/`, "the site and nothing after it");
    assert.equal(shot(c), 0, `${url}: no screenshot was taken`);
    assert.equal(JSON.stringify(state()).includes("482913"), false);
    leave();
  }
});

test("a tenant's own host pattern and word are added to the built-in ones", async () => {
  const c = await chrome([tab("a", { visible: true, url: "https://crm.client.example/deals", title: "Deals" }), tab("b", { url: "https://notes.example.com/Customer-Notes", title: "x" })]);
  const { reader } = build({ chromes: { browser: c.port }, neverPicture: { hosts: [...DEFAULT_NEVER_PICTURE_HOSTS, "*.client.example"], words: [...DEFAULT_NEVER_PICTURE_WORDS, "customer-notes"] } });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => t.withheld), ["private", "private"]);
  leave();
});

test("a page whose title or path says vault is withheld on any host", async () => {
  const c = await chrome([tab("a", { visible: true, url: "https://app.example.com/dashboard", title: "My Vault - Items" }), tab("b", { url: "https://app.example.com/vault/items", title: "Items" }), tab("c", { url: "https://app.example.com/home", title: "Home" })]);
  const { reader } = build({ chromes: { browser: c.port }, ...defaults });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => t.withheld), ["private", "private", null]);
  assert.equal(shot(c), 0);
  leave();
});

test("a profile with pictures off shows its tabs and history and never takes a picture", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port }, profileExtra: { browser: { pictures: false } }, ...defaults });
  const { state, leave } = await observe(reader);
  const p = profileOf(state());
  assert.equal(p.pictures, false);
  assert.deepEqual([p.tabs[0].picture, p.tabs[0].withheld, p.tabs[0].title, p.tabs[0].history !== null], [null, null, "Tab a", true]);
  assert.equal(c.methods().includes("Page.captureScreenshot"), false);
  leave();
});

test("a one-time-code field, a card field or a card processor's frame withholds the picture", async () => {
  for (const field of ["otp", "card", "processorFrame"]) {
    const c = await chrome([tab("a", { visible: true, [field]: true })]);
    const { reader } = build({ chromes: { browser: c.port }, ...defaults });
    const { state, leave } = await observe(reader);
    const t = profileOf(state()).tabs[0];
    assert.deepEqual([t.picture, t.withheld, t.title, t.history], [null, "sensitive", "Hidden page", null], field);
    assert.equal(reader.picture("browser", c.tabs[0].id), null);
    leave();
  }
});

test("a privacy read that cannot be answered withholds the picture", async () => {
  const c = await chrome([tab("a", { visible: true, noPrivacyProbe: true })]);
  const { reader } = build({ chromes: { browser: c.port }, ...defaults });
  const { state, leave } = await observe(reader);
  assert.deepEqual([profileOf(state()).tabs[0].picture, profileOf(state()).tabs[0].withheld], [null, "sensitive"]);
  leave();
});

test("a tab that moved to a page on the closed list between the list and the shot is not kept", async () => {
  const c = await chrome([tab("a", { visible: true, hrefNow: "https://web.whatsapp.com/", titleNow: "WhatsApp" })]);
  const { reader } = build({ chromes: { browser: c.port }, ...defaults });
  const { state, leave } = await observe(reader);
  assert.deepEqual([profileOf(state()).tabs[0].picture, profileOf(state()).tabs[0].withheld], [null, "private"]);
  assert.equal(reader.picture("browser", c.tabs[0].id), null);
  leave();
});

test("a tab that goes to a closed-list page loses the picture it had", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = build({ chromes: { browser: c.port }, ...defaults });
  const { state, leave } = await observe(reader);
  assert.ok(profileOf(state()).tabs[0].picture);
  c.tabs[0].url = "https://accounts.google.com/signin";
  await reader.tick();
  assert.equal(reader.picture("browser", c.tabs[0].id), null, "the picture route stops serving it");
  leave();
});

test("a withheld tab sends the site and a fixed title and no history; a shown tab drops path segments that look like tokens", async () => {
  const token = "dGhpcy1pcy1hLXRva2VuLTEyMzQ1Njc4OTA";
  const c = await chrome([
    tab("a", { visible: true, passwordFilled: true, url: `https://site.example/reset/${token}`, title: "Reset 123456" }),
    tab("b", { url: `https://docs.example/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit`, title: "Doc", history: { currentIndex: 1, entries: [{ id: 1, url: `https://login.example/verify/${token}?x=1`, title: "Verify" }, { id: 2, url: "https://docs.example/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms/edit", title: "Doc" }, { id: 3, url: "https://accounts.google.com/signin?code=SECRET", title: "Sign in as me@example.com" }] } }),
  ]);
  const { reader } = build({ chromes: { browser: c.port }, ...defaults });
  const { state, leave } = await observe(reader);
  const [a, b] = profileOf(state()).tabs;
  assert.deepEqual([a.withheld, a.title, a.url, a.history], ["password", "Hidden page", "https://site.example/", null]);
  assert.equal(b.url, "https://docs.example/d/…/edit");
  assert.deepEqual(b.history.entries.map((e) => [e.title, e.url]), [["Verify", "https://login.example/verify/…"], ["Doc", "https://docs.example/d/…/edit"], ["Hidden page", "https://accounts.google.com/"]]);
  const all = JSON.stringify(state());
  for (const leak of [token, "1BxiMVs0", "123456", "SECRET", "me@example.com"]) assert.equal(all.includes(leak), false, leak);
  leave();
});

// --- LOR-679: near live -------------------------------------------------------------------------------------------------
// The capture loop: the front tab about every `frameMs` while a panel asks for pictures, a tab in a window of its own now
// and then, and nothing at all once the last such panel has left. Every withholding rule above holds in the loop too.

// A bounded wait for a condition, not a guess at how long the box takes: it returns as soon as the condition holds, and the bound only matters to a test that fails.
const until = async (check, ms = 15_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return check();
};
const shotsOf = (c) => c.commands.filter((x) => x.method === "Page.captureScreenshot");
/** A reader that captures only in its loop: the poll is far away, so every shot is the loop's. */
const live = (c, over = {}) => build({ chromes: { browser: c.port }, pollMs: 60_000, captureMs: 60_000, frameMs: 20, backgroundMs: 60_000, ...over });

test("near live: the front tab is shot in a loop much faster than the poll, and the picture's `at` moves while its image does not", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = live(c);
  let state = null;
  const leave = reader.subscribe({ pictures: true }, (s) => (state = s));
  assert.ok(await until(() => shotsOf(c).length >= 5), "five frames from the loop alone, on a poll that never comes again");
  const first = profileOf(state).tabs[0].picture;
  assert.ok(first && typeof first.rev === "number");
  await reader.idle();
  const later = profileOf(reader.snapshot()).tabs[0].picture;
  assert.ok(later.at >= first.at);
  assert.equal(later.rev, first.rev, "the same bytes are the same image: the panel does not fetch it again");
  assert.ok(shotsOf(c).every((x) => x.sessionId === `S-${c.tabs[0].id}`), "only the front tab");
  leave();
});

test("near live: a changed page is a new image (the revision moves)", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = live(c);
  const leave = reader.subscribe({ pictures: true }, () => {});
  assert.ok(await until(() => reader.picture("browser", c.tabs[0].id) !== null));
  await reader.tick();
  const before = profileOf(reader.snapshot()).tabs[0].picture.rev;
  const buf = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("another frame")]);
  c.tabs[0].shot = buf;
  assert.ok(await until(() => profileOf(reader.snapshot()).tabs[0].picture.rev !== before), "the new bytes are a new revision");
  leave();
});

test("near live: with no panel asking for pictures, or once the last one left, nothing is shot and the loop is gone", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const { reader } = live(c);
  const none = reader.subscribe({ pictures: false }, () => {});
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(shotsOf(c).length, 0, "a panel that does not ask for pictures starts no loop");
  none();
  const leave = reader.subscribe({ pictures: true }, () => {});
  assert.ok(await until(() => shotsOf(c).length >= 2));
  leave();
  await reader.idle();
  const stopped = shotsOf(c).length;
  const commands = c.commands.length;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(shotsOf(c).length, stopped, "no shot after the last panel left");
  assert.equal(c.commands.length, commands, "and no command of any kind");
});

test("near live: a tab that has just come to the front is shot at once, not at the next interval", async () => {
  const c = await chrome([tab("a", { visible: true }), tab("b")]);
  const { reader } = build({ chromes: { browser: c.port }, captureMs: 60_000 });
  const { leave } = await observe(reader);
  assert.deepEqual(profileOf(reader.snapshot()).tabs.map((t) => t.picture !== null), [true, false]);
  c.tabs[0].visible = false;
  c.tabs[1].visible = true;
  await reader.tick();
  await reader.idle();
  assert.deepEqual(profileOf(reader.snapshot()).tabs.map((t) => t.picture !== null), [true, true], "the new front tab has its picture and the old one keeps its");
  leave();
});

test("near live: a tab in a window of its own gets a picture too, one at a time, and a tab that is hidden is never shot", async () => {
  const c = await chrome([tab("a", { visible: true, focused: true }), tab("b", { visible: true }), tab("c")]);
  const { reader } = live(c, { backgroundMs: 20 });
  let state = null;
  const leave = reader.subscribe({ pictures: true }, (s) => (state = s));
  assert.ok(await until(() => reader.picture("browser", c.tabs[1].id) !== null), "the other window's tab has a picture");
  await reader.idle();
  assert.equal(reader.picture("browser", c.tabs[2].id), null, "the hidden tab has none");
  assert.ok(shotsOf(c).every((x) => x.sessionId !== `S-${c.tabs[2].id}`), "and was never asked for one");
  assert.deepEqual(profileOf(reader.snapshot()).tabs.map((t) => t.front), [true, false, false]);
  const allowed = new Set(["Target.attachToTarget", "Runtime.evaluate", "Page.getNavigationHistory", "Page.captureScreenshot"]);
  assert.deepEqual([...new Set(c.methods())].filter((m) => !allowed.has(m)), [], "still nothing that raises, focuses or navigates a tab");
  assert.ok(state);
  leave();
});

test("near live: a window-of-its-own tab whose shot is never answered is given up on, and the front tab goes on", async () => {
  const c = await chrome([tab("a", { visible: true, focused: true }), tab("b", { visible: true, hangShot: true })]);
  const { reader } = live(c, { backgroundMs: 20, backgroundTimeoutMs: 40 });
  const leave = reader.subscribe({ pictures: true }, () => {});
  assert.ok(await until(() => shotsOf(c).filter((x) => x.sessionId === `S-${c.tabs[1].id}`).length >= 1));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(shotsOf(c).filter((x) => x.sessionId === `S-${c.tabs[1].id}`).length, 1, "tried once, not every interval");
  assert.ok(await until(() => shotsOf(c).filter((x) => x.sessionId === `S-${c.tabs[0].id}`).length >= 3), "the front tab kept being shot");
  leave();
});

test("near live: the loop keeps every withholding rule (password, challenge, a person holding the screen, closed list)", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  let answer = { clear: true, handoff: false };
  const { reader } = live(c, { clear: async () => answer, handoffRetryMs: 0 });
  const leave = reader.subscribe({ pictures: true }, () => {});
  assert.ok(await until(() => reader.picture("browser", c.tabs[0].id) !== null));

  c.tabs[0].passwordFilled = true;
  assert.ok(await until(() => reader.picture("browser", c.tabs[0].id) === null), "a password field holding a value: dropped by the loop");
  assert.equal(profileOf(reader.snapshot()).tabs[0].withheld, "password");
  c.tabs[0].passwordFilled = false;
  assert.ok(await until(() => reader.picture("browser", c.tabs[0].id) !== null));

  c.tabs[0].text = "Verifying you are human. This may take a few seconds.";
  c.tabs[0].title = "Just a moment...";
  assert.ok(await until(() => reader.picture("browser", c.tabs[0].id) === null));
  assert.equal(profileOf(reader.snapshot()).tabs[0].withheld, "challenge");
  c.tabs[0].text = "A page.";
  c.tabs[0].title = "Tab a";
  assert.ok(await until(() => reader.picture("browser", c.tabs[0].id) !== null));

  answer = { clear: false, handoff: true, heldBy: "person" };
  assert.ok(await until(() => reader.picture("browser", c.tabs[0].id) === null), "a person holding the screen: no picture, the screen is the picture");
  await reader.idle();
  const during = shotsOf(c).length;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(shotsOf(c).length, during, "and no shot is taken while they hold it");
  leave();
});

test("near live: a page on the closed list is never shot by the loop", async () => {
  const c = await chrome([tab("a", { visible: true, url: "https://accounts.google.com/signin" })]);
  const { reader } = live(c, { neverPicture: { hosts: DEFAULT_NEVER_PICTURE_HOSTS, words: DEFAULT_NEVER_PICTURE_WORDS } });
  const leave = reader.subscribe({ pictures: true }, () => {});
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(shotsOf(c).length, 0);
  assert.equal(profileOf(reader.snapshot()).tabs[0].withheld, "private");
  leave();
});

test("an off profile carries the host's own name, so taking control of it can start it", async () => {
  const dead = await closedPort();
  const { reader } = build({ chromes: { made: dead }, profileExtra: { made: { handoffName: "made" } } });
  const { state, leave } = await observe(reader, { pictures: false });
  const p = profileOf(state(), "made");
  assert.equal(p.running, false);
  assert.equal(p.handoffProfile, "made");
  leave();
});

test("a profile made while a panel is open joins its list on the next refresh, and one that left is dropped", async () => {
  const a = await chrome([tab("a", { visible: true })]);
  const b = await chrome([tab("b", { visible: true })]);
  const label = (name) => ({ it: name, en: name });
  let next = [{ name: "first", label: label("first"), port: a.port }];
  const { reader } = build({ chromes: { first: a.port }, refresh: async () => next, refreshMs: 0 });
  // Everything this subscriber is allowed, by a rule asked on each state, as the live service asks it.
  let state = null;
  const leave = reader.subscribe({ pictures: false, profiles: () => true }, (s) => (state = s));
  await reader.tick();
  assert.deepEqual(state.profiles.map((p) => p.name), ["first"]);
  next = [...next, { name: "e2e-scratch", label: label("e2e-scratch"), port: b.port }];
  await reader.tick();
  assert.deepEqual(state.profiles.map((p) => [p.name, p.running]), [["first", true], ["e2e-scratch", true]]);
  next = [next[1]];
  await reader.tick();
  assert.deepEqual(state.profiles.map((p) => p.name), ["e2e-scratch"]);
  leave();
});

test("the live reader's JSON reads carry the bearer of the profile that answers on the port, and a front's refusal is an error (LOR-777)", async () => {
  const { jsonReader } = await import("./live-server.mjs");
  const seen = [];
  const fetchImpl = async (url, init) => (seen.push(init.headers?.authorization ?? null), init.headers?.authorization === "Bearer ok" ? new Response("[1]") : new Response("{}", { status: 401 }));
  const read = jsonReader({ authFor: async (port) => (port === 19601 ? "Bearer ok" : null), fetchImpl });
  assert.deepEqual(await read("http://127.0.0.1:19601/json/list"), [1]);
  await assert.rejects(read("http://127.0.0.1:19602/json/list"), /answered 401/);
  assert.deepEqual(seen, ["Bearer ok", null]);
});

test("the activity feed (LOR-983): who runs, who holds it and when the tabs last moved, with no address, title, history or picture, and no capture ever", async () => {
  const c = await chrome([tab("a", { visible: true }), tab("b")]);
  const { reader } = build({ chromes: { browser: c.port }, frameMs: 800, captureMs: 0 });
  let state = null;
  const leave = reader.subscribe({ pictures: true, activity: true }, (s) => (state = s));
  await reader.tick();
  await reader.idle();
  assert.deepEqual(state.profiles, [{ name: "browser", label: { it: "browser", en: "browser" }, running: true, handoff: false, handoffBy: null, changedAt: null }], "the first read is not a change");
  assert.equal(c.methods().includes("Page.captureScreenshot"), false, "an activity subscriber never takes a picture, even one that says it asks for them");
  assert.equal(c.methods().includes("Page.getNavigationHistory"), false, "and reads no history");
  const body = JSON.stringify(state);
  assert.equal(body.includes("example.com") || body.includes("Tab a") || body.includes("SECRET"), false);

  c.tabs[0].url = "https://a.example.com/next";
  await reader.tick();
  const moved = state.profiles[0].changedAt;
  assert.ok(moved > 0, "a front tab that navigated is a change");
  await reader.tick();
  assert.equal(state.profiles[0].changedAt, moved, "a read that finds nothing new leaves it");
  c.tabs[0].visible = false;
  c.tabs[1].visible = true;
  await reader.tick();
  assert.ok(state.profiles[0].changedAt >= moved, "another tab in front is a change too");
  assert.equal(c.methods().includes("Page.captureScreenshot"), false);
  leave();
});

test("the activity feed says who holds a profile, and a profile that comes on counts as a change", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  let answer = { clear: false, handoff: true, heldBy: "other" };
  const { reader } = build({ chromes: { browser: c.port }, clear: async () => answer, handoffRetryMs: 0 });
  let state = null;
  const leave = reader.subscribe({ activity: true }, (s) => (state = s));
  await reader.tick();
  assert.deepEqual([state.profiles[0].handoff, state.profiles[0].handoffBy], [true, "other"]);
  answer = { clear: true, handoff: false };
  await reader.tick();
  assert.deepEqual([state.profiles[0].handoff, state.profiles[0].handoffBy], [false, null]);
  leave();

  const port = await closedPort();
  const off = build({ chromes: { browser: port } });
  let seen = null;
  const leaveOff = off.reader.subscribe({ activity: true }, (s) => (seen = s));
  await off.reader.tick();
  assert.deepEqual([seen.profiles[0].running, seen.profiles[0].changedAt], [false, null]);
  leaveOff();
});

test("a panel that joins a profile the activity feed was reading gets its history at once, and the feed alone never asked for it", async () => {
  const c = await chrome([tab("a", { visible: true, history: { currentIndex: 0, entries: [{ id: 1, url: "https://a.example.com/one", title: "One" }] } })]);
  const { reader } = build({ chromes: { browser: c.port }, pollMs: 5000 });
  const feed = reader.subscribe({ activity: true }, () => {});
  await reader.tick();
  assert.equal(c.methods().includes("Page.getNavigationHistory"), false);
  let state = null;
  const leave = reader.subscribe({ pictures: false }, (s) => (state = s));
  assert.ok(await until(() => state?.profiles[0].tabs[0].history?.entries[0].title === "One", 4000), "read now, not at the next poll five seconds later");
  leave();
  feed();
});

// A container browser (`harness: container`): its front scrubs the websocket from `/json/version` and keeps Chrome's socket behind `/cdp-raw`, bearer on both.
const TOKEN = "front-token-for-tests";
async function frontBuild(tabs, { authFor = async () => `Bearer ${TOKEN}`, readAuth = async () => `Bearer ${TOKEN}`, ...overrides } = {}) {
  const { jsonReader } = await import("./live-server.mjs");
  const c = await startFakeChrome({ tabs, front: { token: TOKEN } });
  opened.push(c);
  const logs = [];
  const { reader } = build({ chromes: { browser: c.port }, fetchJson: jsonReader({ authFor: readAuth }), authFor, log: (line) => logs.push(line), ...overrides });
  return { c, reader, logs };
}

test("a container browser: the reader connects through the front's raw door with the bearer, marks the tab in front and keeps its picture (LOR-1132)", async () => {
  const { c, reader } = await frontBuild([tab("a", { visible: true }), tab("b")]);
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => [t.title, t.front, t.picture !== null]), [["Tab a", true, true], ["Tab b", false, false]]);
  assert.ok(reader.picture("browser", c.tabs[0].id).buf.equals(FAKE_JPEG));
  assert.deepEqual(c.upgrades.map((u) => u.url), ["/cdp-raw/devtools/browser/FAKE"], "the socket is the one behind the raw door, opened with the bearer");
  assert.deepEqual(c.refused, [], "the front turned nothing away");
  const allowed = new Set(["Target.attachToTarget", "Runtime.evaluate", "Page.getNavigationHistory", "Page.captureScreenshot"]);
  assert.deepEqual([...new Set(c.methods())].filter((m) => !allowed.has(m)), [], "through the front too, nothing that opens, closes, focuses or navigates a tab");
  // Another tab comes to the front (the person, or the assistant, activated it): the front and the picture follow.
  c.tabs[0].visible = false;
  c.tabs[1].visible = true;
  await reader.tick();
  await reader.idle();
  assert.deepEqual(profileOf(state()).tabs.map((t) => [t.front, t.picture !== null]), [[false, true], [true, true]], "the old front keeps what it showed, the new one has its own");
  assert.equal(c.connections, 1, "one connection serves every tab");
  leave();
});

test("a container browser with no bearer for its socket: tabs are listed, none is in front, no picture is kept, and the reason is logged once (LOR-1132)", async () => {
  const { c, reader, logs } = await frontBuild([tab("a", { visible: true })], { authFor: async () => null });
  const { state, leave } = await observe(reader);
  await reader.tick();
  await reader.idle();
  const p = profileOf(state());
  assert.equal(p.running, true);
  assert.deepEqual(p.tabs.map((t) => [t.front, t.picture]), [[false, null]]);
  assert.equal(reader.picture("browser", c.tabs[0].id), null);
  assert.deepEqual(c.upgrades, []);
  assert.equal(logs.filter((l) => /no debugging connection \(.*no bearer/.test(l)).length, 1, `said once, not every poll: ${logs.join(" | ")}`);
  leave();
});

test("a container browser whose front refuses the bearer at the socket: no connection, no picture, the refusal is logged (LOR-1132)", async () => {
  const { c, reader, logs } = await frontBuild([tab("a", { visible: true })], { authFor: async () => "Bearer wrong" });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => [t.front, t.picture]), [[false, null]]);
  assert.ok(c.refused.some((r) => r.code === 401 && r.url.startsWith("/cdp-raw/devtools/")), "the front turned the socket away");
  assert.ok(logs.some((l) => l.startsWith("browser: no debugging connection")), logs.join(" | "));
  leave();
});

test("a raw door that names a socket on another host or port never gets the bearer (LOR-1132)", async () => {
  const sent = [];
  const reader = createLiveReader({
    profiles: [{ name: "browser", label: { it: "b", en: "b" }, port: 19999 }],
    fetchJson: async (url) => (url.endsWith("/json/list") ? [] : url.endsWith("/cdp-raw/json/version") ? { webSocketDebuggerUrl: "ws://203.0.113.9:19999/cdp-raw/devtools/browser/X" } : { Browser: "Chrome" }),
    authFor: async () => "Bearer secret",
    openCdp: async (...args) => (sent.push(args), { send: async () => ({}), close() {}, closed: false }),
    handoffClear: async () => ({ clear: true, handoff: false }),
    log: () => {},
  });
  const leave = reader.subscribe({ pictures: false }, () => {});
  await reader.tick();
  assert.deepEqual(sent, []);
  leave();
});

test("a devbox Chrome keeps its websocket in /json/version: read as before, no bearer asked for, the raw door never visited (LOR-1132)", async () => {
  const c = await chrome([tab("a", { visible: true })]);
  const asked = [];
  const { reader, seen } = build({ chromes: { browser: c.port }, authFor: async (port) => (asked.push(port), "Bearer unused") });
  const { state, leave } = await observe(reader);
  assert.deepEqual(profileOf(state()).tabs.map((t) => [t.front, t.picture !== null]), [[true, true]]);
  assert.deepEqual(asked, []);
  assert.equal(seen.some((u) => u.includes("/cdp-raw")), false);
  leave();
});
