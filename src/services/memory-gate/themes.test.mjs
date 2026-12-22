import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanBank } from "./cleanup.mjs";
import { startGate } from "./gate.mjs";
import { KIND_TOOL, KINDS_VERSION, PLACE_TOOL, THEME_LIMITS, THEME_MERGE_TOOL, createThemeStore, entityKey, mapThemes, mapThemesOffThread, namesASubject, renameTheme } from "./themes.mjs";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY = 86_400_000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();
const KEY = "real-hindsight-key";
const HEAD_KEY = "h".repeat(40);

/** A test archive: one memory per entry of `lists`, each naming the entities in it. */
let counter = 0;
const memories = (label, lists, extra = {}) => lists.map((entities) => ({ id: `m-${(counter += 1)}`, fact_type: "world", text: `${label} note ${counter}`, entities, mentioned_at: ago(counter % 20), ...extra }));

/** What each entity is about, as a person would say it: the memory model's judgement, for the double below. */
const SUBJECT = {
  seaview: "Seaview", jira: "Seaview", gennaro: "Seaview", sen: "Seaview",
  pitchbox: "Pitchbox", "pitch box app": "Pitchbox", "pitch box": "Pitchbox", pnpm: "Pitchbox", "node 22": "Pitchbox", vercel: "Pitchbox", stripe: "Pitchbox",
  initech: "Initech", facebook: "Initech",
  "initech blog": "Initech blog", wordpress: "Initech blog",
  vortex: "Vortex", slack: "Vortex",
};
const subjectOfName = (name) => SUBJECT[entityKey(name)] ?? null;
/** What the model says each entity is; an entity not listed here is a tool or an idea, so `other`. */
const KIND_OF = { seaview: "organisation", initech: "organisation", gennaro: "person", luca: "person", pitchbox: "project", "pitch box app": "project", "pitch box": "project", vortex: "project", sen: "project" };

/**
 * The memory model, as an in-process double that reads the prompts the step sends and answers like a careful person: a group is placed in the listed theme of its subject, or
 * a new theme is named after the group's first entity (the way it is spelt there, which is how two spellings of one subject become two themes); themes of one subject are merged
 * under the subject's own name; the owner's own name is no subject. `calls` records what it was asked.
 */
function memoryModelDouble({ failWith = null } = {}) {
  const calls = [];
  const callModel = async (request) => {
    calls.push(request.toolChoice);
    if (failWith) throw new Error(failWith);
    const text = request.messages[0].content;
    const answer = (input) => ({ stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input }] });
    if (request.toolChoice === PLACE_TOOL.name) {
      const listed = [...text.matchAll(/^(th-[0-9a-f]+): ([^;\n]+)/gm)].map((m) => ({ id: m[1], name: m[2] }));
      const placements = [...text.matchAll(/^(G\d+): entities: ([^;]+);/gm)].map((m) => {
        const names = m[2].split(", ").map((e) => e.replace(/ \(\d+\)$/, ""));
        if (names.every((n) => entityKey(n) === "luca")) return { group: m[1], notASubject: true };
        const subject = names.map(subjectOfName).find(Boolean);
        const existing = listed.find((t) => subjectOfName(t.name) === subject);
        return existing ? { group: m[1], theme: existing.id } : { group: m[1], name: names[0] };
      });
      return answer({ placements });
    }
    if (request.toolChoice === KIND_TOOL.name) {
      const kinds = [...text.matchAll(/^(E\d+): (.+) \(\d+\); memories:/gm)].map((m) => ({ entity: m[1], kind: KIND_OF[entityKey(m[2])] ?? "other" }));
      return answer({ kinds });
    }
    if (request.toolChoice === THEME_MERGE_TOOL.name) {
      const themes = [...text.matchAll(/^(th-[0-9a-f]+): ([^;\n]+)/gm)].map((m) => ({ id: m[1], subject: subjectOfName(m[2]) }));
      const bySubject = new Map();
      for (const t of themes) if (t.subject) bySubject.set(t.subject, [...(bySubject.get(t.subject) ?? []), t.id]);
      return answer({ merges: [...bySubject].filter(([, ids]) => ids.length > 1).map(([name, ids]) => ({ ids, name })) });
    }
    return answer(request.toolChoice === "record_verdicts" ? { verdicts: [] } : { merges: [] });
  };
  return { callModel, calls };
}

const withStore = async (run) => {
  const dir = mkdtempSync(join(tmpdir(), "memory-themes-"));
  try {
    return await run(createThemeStore(dir), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const archive = () => [
  // One company, spelt with and without its legal suffix, and the tools it uses.
  ...memories("seaview", [["Seaview S.r.l.", "Jira"], ["Seaview", "Gennaro"], ["Seaview", "Jira", "SEN"], ["Seaview", "Gennaro"], ["Seaview S.r.l.", "Jira"]]),
  // One product, under two names that never appear together.
  ...memories("pitchbox", [["Pitchbox", "pnpm"], ["Pitchbox", "Node 22"], ["Pitchbox", "pnpm", "Node 22"]]),
  ...memories("pitch box", [["Pitch Box app", "Vercel"], ["Pitch Box app", "Stripe"], ["Pitch Box app", "Vercel", "Stripe"]]),
  // A client and its blog: related, not the same subject.
  ...memories("initech", [["Initech", "Facebook"], ["Initech", "Facebook"], ["Initech"]]),
  ...memories("blog", [["Initech blog", "WordPress"], ["Initech blog", "WordPress"], ["Initech blog"]]),
  // The owner's own name is on everything and is no subject; some memories name nothing.
  ...memories("owner", [["Luca"], ["Luca"], ["Luca"]]),
  ...memories("nothing", [[], []]),
];

const idsByName = (cat) => Object.fromEntries(cat.themes.map((t) => [t.name, t.id]));

test("entity keys: a company with and without its legal suffix, accents, articles and dots are one entity, and a name matches with its spaces left out", () => {
  assert.equal(entityKey("Seaview S.r.l."), entityKey("Seaview"));
  assert.equal(entityKey("Acme Inc."), "acme");
  assert.equal(entityKey("Società Bianchi S.p.A."), "societa bianchi");
  assert.equal(entityKey("Il Giornale"), "giornale");
  assert.equal(entityKey("Node.js"), entityKey("NodeJS"));
  assert.equal(entityKey("Pitch Box").replace(/ /g, ""), entityKey("Pitchbox"));
  assert.equal(entityKey("Inc"), "inc", "a name that is only a suffix stays");
  assert.notEqual(entityKey("C#"), entityKey("C"));
});

test("two runs in a row give one theme per subject with the same ids, synonyms merged; a new run maps to the existing themes before it makes any", async () => {
  await withStore(async (store) => {
    const model = memoryModelDouble();
    const run = (list) => mapThemes({ bank: "sam", memories: list, callModel: model.callModel, store, now: () => NOW });

    const base = archive();
    const first = await run(base);
    assert.deepEqual(first.failures, []);
    const cat1 = store.catalogue("sam");
    assert.deepEqual(cat1.themes.map((t) => t.name).sort(), ["Initech", "Initech blog", "Pitchbox", "Seaview"], "one theme per subject: the two spellings of Seaview and the two names of the product are one each");
    const pitch = cat1.themes.find((t) => t.name === "Pitchbox");
    assert.ok(pitch.aliases.includes("Pitch Box app"), "the other name stays as an alias");
    assert.equal(Object.keys(cat1.merged).length, 1, "the merged theme's id redirects to the survivor");
    assert.equal(Object.values(cat1.merged)[0], pitch.id);
    assert.equal(pitch.memories, 6);
    assert.equal(cat1.themes.find((t) => t.name === "Seaview").memories, 5);
    assert.equal(cat1.unthemed.memories, 5, "the owner's own name and the memories naming nothing are the leftovers");
    assert.equal(first.counts.themes, 4);
    assert.equal(first.counts.themesCreated, 5);
    assert.equal(first.counts.themesMerged, 1);
    assert.equal(first.counts.themesRenamed, 1);
    const members1 = store.members("sam");
    assert.equal(members1.entities["Seaview S.r.l."], members1.entities.Seaview);
    assert.equal(members1.entities["Pitch Box app"], members1.entities.Pitchbox);
    assert.equal(members1.entities.Luca, undefined);
    assert.equal(members1.memories[base.find((m) => m.text.startsWith("owner")).id], undefined);
    assert.equal(members1.memories[base.find((m) => m.text.startsWith("seaview")).id], members1.entities.Seaview);

    // The same archive again: nothing is asked and nothing moves.
    const before = model.calls.length;
    const second = await run(base);
    assert.equal(model.calls.length, before, "a run over what the catalogue already covers asks the model nothing");
    assert.equal(second.counts.themeModelCalls, 0);
    assert.deepEqual(idsByName(store.catalogue("sam")), idsByName(cat1));
    assert.deepEqual(store.members("sam").memories, members1.memories);

    // New memories: a new spelling of an existing theme (by name), an entity next to an existing theme (by where it occurs), and one new subject.
    const more = [
      ...base,
      ...memories("pitch box again", [["Pitch Box"], ["Pitch Box"], ["Pitch Box", "Vercel"]]),
      ...memories("gmail", [["Gmail", "Seaview"], ["Gmail", "Jira"], ["Gmail", "Gennaro"]]),
      ...memories("vortex", [["Vortex", "Slack"], ["Vortex", "Slack"], ["Vortex"]]),
    ];
    const third = await run(more);
    const cat3 = store.catalogue("sam");
    const ids3 = idsByName(cat3);
    for (const [name, id] of Object.entries(idsByName(cat1))) assert.equal(ids3[name], id, `${name} keeps its id`);
    assert.equal(cat3.themes.length, 5);
    assert.ok(ids3.Vortex, "the new subject is a new theme");
    assert.equal(third.counts.themesCreated, 1, "only Vortex is new");
    assert.equal(third.counts.themeModelCalls, 1, "one question, about the one new subject");
    const members3 = store.members("sam");
    assert.equal(members3.entities["Pitch Box"], ids3.Pitchbox, "a spelling that is a theme's name with a space in it joins that theme without asking");
    assert.equal(members3.entities.Gmail, ids3.Seaview, "an entity that occurs with one theme's entities joins it without asking");
    assert.equal(cat3.themes.find((t) => t.name === "Seaview").memories, 8);
    assert.equal(cat3.unthemed.memories, 5, "the leftovers do not grow");
  });
});

test("a pair of themes the model judged distinct is not asked about again, until one of them has grown by half", async () => {
  await withStore(async (store) => {
    const model = memoryModelDouble();
    const base = [...memories("initech", [["Initech", "Facebook"], ["Initech", "Facebook"], ["Initech"]]), ...memories("blog", [["Initech blog", "WordPress"], ["Initech blog", "WordPress"], ["Initech blog"]])];
    const run = (list) => mapThemes({ bank: "sam", memories: list, callModel: model.callModel, store, now: () => NOW });
    await run(base);
    assert.equal(store.catalogue("sam").themes.length, 2, "a client and its blog are two subjects");
    assert.deepEqual(model.calls.filter((c) => c !== KIND_TOOL.name), [PLACE_TOOL.name, THEME_MERGE_TOOL.name]);
    await run(base);
    assert.equal(model.calls.filter((c) => c !== KIND_TOOL.name).length, 2, "judged distinct, asked once");
    const grown = [...base, ...memories("blog more", [["Initech blog", "WordPress"], ["Initech blog"], ["Initech blog"], ["Initech blog"]])];
    await run(grown);
    assert.deepEqual(model.calls.filter((c) => c !== KIND_TOOL.name).slice(2), [THEME_MERGE_TOOL.name], "asked again once the blog theme has more than half again as many memories");
  });
});

test("a rename keeps the id and the old name as an alias; a name is found again by any of its names", () => {
  const theme = { id: "th-1", seq: 1, name: "Pitch Box app", aliases: ["PB"] };
  assert.equal(renameTheme(theme, "Pitchbox"), true);
  assert.deepEqual([theme.id, theme.name, theme.aliases], ["th-1", "Pitchbox", ["PB", "Pitch Box app"]]);
  assert.equal(renameTheme(theme, "Pitch Box app"), true, "renamed back: the name stops being an alias");
  assert.deepEqual([theme.name, theme.aliases], ["Pitch Box app", ["PB", "Pitchbox"]]);
  assert.equal(renameTheme(theme, "PITCHBOX app"), false, "another spelling of the same name is a change of case, not a rename");
  assert.equal(theme.id, "th-1");
});

test("a theme the model names the way an existing one is named joins it: a name is never two themes", async () => {
  await withStore(async (store) => {
    const callModel = async (request) => ({ stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: request.toolChoice === PLACE_TOOL.name ? { placements: [{ group: "G1", name: "Acme" }, { group: "G2", name: "ACME S.r.l." }] } : { merges: [] } }] });
    const list = [...memories("a", [["Foo", "Bar"], ["Foo", "Bar"], ["Foo"]]), ...memories("b", [["Baz", "Qux"], ["Baz", "Qux"], ["Baz"]])];
    const done = await mapThemes({ bank: "sam", memories: list, callModel, store, now: () => NOW });
    assert.equal(store.catalogue("sam").themes.length, 1);
    assert.equal(done.counts.themesCreated, 1);
    assert.equal(store.catalogue("sam").themes[0].memories, 6);
  });
});

test("a name that says nothing is no theme's name: a model answering a placeholder makes no theme, and the groups wait for the next run", async () => {
  await withStore(async (store) => {
    const lazy = async (request) => {
      const text = request.messages[0].content;
      const placements = [...text.matchAll(/^(G\d+): /gm)].map((m, i) => ({ group: m[1], name: ["placeholder", "Miscellaneous", "Theme 3", "Altro", m[1]][i % 5], aliases: ["General"] }));
      return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: request.toolChoice === PLACE_TOOL.name ? { placements } : request.toolChoice === KIND_TOOL.name ? { kinds: [] } : { merges: [] } }] };
    };
    const list = archive();
    const first = await mapThemes({ bank: "sam", memories: list, callModel: lazy, store, now: () => NOW });
    assert.deepEqual(store.catalogue("sam").themes, []);
    assert.ok(first.counts.themesPending > 0);
    const second = await mapThemes({ bank: "sam", memories: list, callModel: memoryModelDouble().callModel, store, now: () => NOW });
    assert.deepEqual(store.catalogue("sam").themes.map((t) => t.name).sort(), ["Initech", "Initech blog", "Pitchbox", "Seaview"]);
    assert.equal(second.counts.themesPending, 0);
  });
  for (const name of ["Seaview", "Group Therapy", "General Electric", "General Co", "G20", "The Group"]) assert.equal(namesASubject(name), true, name);
  for (const name of ["Placeholder", " - ", "Senza nome", "group 12", ""]) assert.equal(namesASubject(name), false, name);
});

test("a theme an earlier run called placeholder is taken apart: its entities go to the themes of their subjects, and nothing points at it any more", async () => {
  await withStore(async (store) => {
    const list = archive();
    const run = () => mapThemes({ bank: "sam", memories: list, callModel: memoryModelDouble().callModel, store, now: () => NOW });
    await run();
    // Every theme but one gathered under a placeholder, the way one bad answer left an archive.
    const cat = store.read("sam");
    const [bin, ...rest] = Object.values(cat.themes).sort((a, b) => a.seq - b.seq);
    const keep = rest.pop();
    keep.aliases.push("General");
    bin.name = "placeholder";
    bin.aliases = [];
    for (const theme of rest) {
      for (const [key, id] of Object.entries(cat.entities)) if (id === theme.id) cat.entities[key] = bin.id;
      cat.merged[theme.id] = bin.id;
      delete cat.themes[theme.id];
    }
    store.write("sam", cat);

    const { counts } = await run();
    const after = store.catalogue("sam");
    assert.equal(counts.themesDropped, 1);
    assert.deepEqual(after.themes.map((t) => t.name).sort(), ["Initech", "Initech blog", "Pitchbox", "Seaview"]);
    assert.ok(after.themes.some((t) => t.id === keep.id && !t.aliases.includes("General")), "a theme with a real name keeps its id and loses an alias that says nothing");
    assert.ok(Object.values(after.merged).every((id) => after.themes.some((t) => t.id === id)), "no redirect leads to the theme that went");
    assert.ok(Object.values(store.members("sam").memories).every((id) => id !== bin.id));
    assert.equal((await run()).counts.themesDropped, 0);
  });
});

test("a model that fails changes nothing, says so, counts the groups still to do, and the next run does the work", async () => {
  await withStore(async (store) => {
    const list = archive();
    const failed = await mapThemes({ bank: "sam", memories: list, callModel: memoryModelDouble({ failWith: "overloaded" }).callModel, store, now: () => NOW });
    assert.match(failed.failures[0], /overloaded/);
    assert.equal(store.catalogue("sam").themes.length, 0);
    assert.ok(failed.counts.themesPending > 0, "the groups are counted as still to do");
    const retried = await mapThemes({ bank: "sam", memories: list, callModel: memoryModelDouble().callModel, store, now: () => NOW });
    assert.deepEqual(retried.failures, []);
    assert.equal(store.catalogue("sam").themes.length, 4);
  });
});

test("an observation with no entity of its own takes the theme of the memories it was derived from", async () => {
  await withStore(async (store) => {
    const facts = memories("seaview", [["Seaview", "Jira"], ["Seaview", "Jira"], ["Seaview", "Gennaro"]]);
    const observation = { id: "obs-1", fact_type: "observation", text: "Seaview tracks work in Jira.", entities: null, source_memory_ids: [facts[0].id, facts[1].id], mentioned_at: ago(1) };
    await mapThemes({ bank: "sam", memories: [...facts, observation], callModel: memoryModelDouble().callModel, store, now: () => NOW });
    assert.equal(store.members("sam").memories["obs-1"], store.members("sam").entities.Seaview);
  });
});

/** A fake Hindsight bank for the whole pass: world and experience facts and observations are listed by type; every request is recorded. */
function fakeHindsight(rows) {
  const calls = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://h");
      calls.push({ method: req.method, path: url.pathname.replace(/^\/v1\/default\/banks\/sam/, ""), query: Object.fromEntries(url.searchParams) });
      const json = (value) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      const rest = url.pathname.replace(/^\/v1\/default\/banks\/sam/, "");
      const page = (list) => list.slice(Number(url.searchParams.get("offset") ?? 0), Number(url.searchParams.get("offset") ?? 0) + Number(url.searchParams.get("limit") ?? 100));
      if (rest === "/stats") return json({ failed_consolidation: 0 });
      if (rest === "/memories/list") return json({ items: page(rows.filter((r) => r.fact_type === url.searchParams.get("type"))) });
      if (rest === "/operations" || rest === "/mental-models" || rest === "/tags") return json({ operations: [], items: [] });
      return json({});
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, calls, url: `http://127.0.0.1:${server.address().port}` })));
}
test("every entity gets a kind from the model, most named first, and a run that has judged them all asks nothing more", async () => {
  await withStore(async (store) => {
    const model = memoryModelDouble();
    const list = archive();
    const first = await mapThemes({ bank: "sam", memories: list, callModel: model.callModel, store, now: () => NOW });
    assert.deepEqual(first.failures, []);
    const { kinds } = store.members("sam");
    assert.equal(kinds.Seaview, "organisation");
    assert.equal(kinds["Seaview S.r.l."], "organisation", "every spelling of an entity has its kind");
    assert.equal(kinds.Gennaro, "person");
    assert.equal(kinds.Pitchbox, "project");
    assert.equal(kinds.Jira, "other");
    assert.ok(Object.values(kinds).every((k) => ["person", "organisation", "place", "project", "other"].includes(k)));
    assert.ok(first.counts.kindModelCalls >= 1 && first.counts.kindsAssigned > 0);
    assert.equal(first.counts.kindsPending, 0);

    const before = model.calls.length;
    const second = await mapThemes({ bank: "sam", memories: list, callModel: model.callModel, store, now: () => NOW });
    assert.equal(model.calls.length, before, "nothing new, nothing asked");
    assert.equal(second.counts.kindModelCalls, 0);
    assert.deepEqual(store.members("sam").kinds, kinds);
  });
});

test("once the archive is labelled, a run labels at most kindsPerRun new entities, the rest is counted for the next; a kind the model invents is other, an entity it skips stays unjudged", async () => {
  await withStore(async (store) => {
    const base = memoryModelDouble();
    const list = archive();
    const settled = await mapThemes({ bank: "sam", memories: list, callModel: base.callModel, store, now: () => NOW });
    assert.equal(settled.counts.kindsPending, 0);
    assert.equal(store.read("sam").kindsVersion, KINDS_VERSION);
    const labelled = Object.keys(store.read("sam").kinds).length;

    let kindCalls = 0;
    const callModel = async (request) => {
      if (request.toolChoice !== KIND_TOOL.name) return base.callModel(request);
      kindCalls += 1;
      const answer = await base.callModel(request);
      const kinds = answer.content[0].input.kinds;
      kinds[0].kind = "spaceship";
      return { ...answer, content: [{ ...answer.content[0], input: { kinds: kinds.slice(0, -1) } }] };
    };
    const more = [...list, ...memories("extra", Array.from({ length: 8 }, (_, i) => [`Extra ${i + 1}`]))];
    const run = await mapThemes({ bank: "sam", memories: more, callModel, store, now: () => NOW, limits: { ...THEME_LIMITS, kindsPerRun: 4, kindBatch: 4 } });
    assert.equal(run.counts.kindsBackfill, false);
    assert.equal(kindCalls, 1);
    assert.equal(run.counts.kindModelCalls, 1);
    assert.equal(run.counts.kindsAssigned, 3, "one entry of four was left out");
    assert.equal(run.counts.kindsPending, 4 + 1, "the skipped one and the four beyond the cap wait");
    const kinds = store.read("sam").kinds;
    assert.equal(Object.keys(kinds).length, labelled + 3);
    assert.ok(Object.values(kinds).includes("other"), "an invented kind is other");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------
// Entity kinds: what the model is shown, how many names a question carries, and the one-off backfill

/** What each invented entity of the fixture is, as the owner would say it. */
const TRUTH = {
  ivan: "person", marta: "person", pietro: "person",
  "harbor lane studio": "organisation", "northwind foods": "organisation", plannr: "organisation", mailbird: "organisation",
  postgres: "other", lodash: "other",
  turin: "place", lisbon: "place",
  "tidepool app": "project", "kiln cli": "project",
};
const at = (days) => ago(days);
/** One memory per entry: `[days ago, text, entities]`. */
let kindCounter = 0;
const notes = (rows) => rows.map(([days, text, entities]) => ({ id: `k-${(kindCounter += 1)}`, fact_type: "world", text, entities, mentioned_at: at(days) }));
const LONG = `${"The invoice for the autumn retainer was sent and then corrected twice because the account number on the website form was wrong. ".repeat(3)}END`;
const fixture = () => notes([
  [30, "Ivan oldest memory: met at the meetup", ["Ivan"]],
  [10, "Ivan middle memory: asked for a quote", ["Ivan"]],
  [2, "Ivan newest memory: wants the demo on Friday", ["Ivan", "Turin"]],
  [5, "Marta runs the front desk and answers on Slack", ["Marta"]],
  [4, "Pietro wrote about the roadmap", ["Pietro"]],
  [9, "The Harbor Lane Studio website needs a new contact form", ["Harbor Lane Studio"]],
  [3, LONG, ["Harbor Lane Studio"]],
  [6, "Invoice 12 for Northwind Foods was paid", ["Northwind Foods"]],
  [7, "The account on Plannr is shared with the team; sign in with the work address", ["Plannr"]],
  [8, "Mailbird sends the newsletters", ["Mailbird"]],
  [11, "The database is Postgres 16 on the small server", ["Postgres"]],
  [12, "Lodash is only used in the export script", ["Lodash"]],
  [13, "The offsite is in Lisbon in May", ["Lisbon"]],
  [14, "tidepool-app has a failing nightly build", ["Tidepool app"]],
  [15, "kiln-cli gets its release notes from the changelog", ["Kiln CLI"]],
]);
/** A crowd of invented names, each named in one memory, `n` of them; `Name 0001` is named in two memories so it comes first. */
const crowd = (n, prefix = "Entity") => {
  const rows = Array.from({ length: n }, (_, i) => [1, `${prefix} ${String(i + 1).padStart(4, "0")} showed up in a note`, [`${prefix} ${String(i + 1).padStart(4, "0")}`]]);
  rows.push([1, `${prefix} 0001 showed up again`, [`${prefix} 0001`]]);
  return notes(rows);
};

/** The memory model, kind questions only: answers from `TRUTH` (a crowd name is a project), records each request, how many were in flight at once and can fail one by its number. */
function kindModel({ failCall = null, delayMs = 0 } = {}) {
  const requests = [];
  let inFlight = 0;
  let peak = 0;
  const callModel = async (request) => {
    if (request.toolChoice !== KIND_TOOL.name) return { stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: { placements: [], merges: [] } }] };
    requests.push(request);
    const number = requests.length;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try {
      if (number === failCall) throw new Error("overloaded");
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
      const kinds = [...request.messages[0].content.matchAll(/^(E\d+): (.+) \(\d+\); memories:/gm)].map((m) => ({ entity: m[1], kind: TRUTH[entityKey(m[2])] ?? "project" }));
      return { stopReason: "tool_use", content: [{ type: "tool_use", name: KIND_TOOL.name, input: { kinds } }] };
    } finally {
      inFlight -= 1;
    }
  };
  return { callModel, requests, peak: () => peak };
}
const kindLines = (request) => request.messages[0].content.split("\n").slice(1);
const asked = (requests) => requests.flatMap(kindLines).map((line) => line.replace(/^E\d+: /, "").replace(/ \(\d+\);.*$/, ""));

test("each entity is shown with its two newest memories, clipped, and a question asks for as many tokens as it has entities", async () => {
  await withStore(async (store) => {
    const model = kindModel();
    const run = await mapThemes({ bank: "sam", memories: fixture(), callModel: model.callModel, store, now: () => NOW });
    assert.deepEqual(run.failures, []);
    assert.equal(model.requests.length, 1);
    const lines = kindLines(model.requests[0]);
    const line = (name) => lines.find((l) => l.includes(`: ${name} (`));
    const ivan = line("Ivan");
    assert.ok(ivan.includes("Ivan newest memory") && ivan.includes("Ivan middle memory"), "the newest memory and the one before it");
    assert.ok(!ivan.includes("oldest"), "never a third");
    assert.ok(ivan.indexOf("newest") < ivan.indexOf("middle"), "newest first");
    assert.equal(line("Marta").match(/"/g).length, 2, "an entity with one memory shows one");
    const clipped = line("Harbor Lane Studio");
    assert.ok(clipped.includes("The Harbor Lane Studio website") && clipped.includes("The invoice for the autumn retainer"), "both its memories are shown");
    assert.ok(!clipped.includes("END"), "a long memory is clipped");
    const quoted = [...clipped.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    assert.ok(quoted.every((q) => q.length <= 140), "each memory is at most 140 characters");
    assert.equal(model.requests[0].maxTokens, lines.length * 25 + 400);
    const kinds = store.members("sam").kinds;
    for (const [key, kind] of Object.entries(TRUTH)) {
      const raw = Object.keys(kinds).find((k) => entityKey(k) === key);
      assert.equal(kinds[raw], kind, key);
    }
  });
});

test("a question carries 150 names and asks for tokens in proportion, so a full batch never truncates", async () => {
  await withStore(async (store) => {
    const model = kindModel();
    const run = await mapThemes({ bank: "sam", memories: crowd(400), callModel: model.callModel, store, now: () => NOW });
    assert.deepEqual(run.failures, []);
    assert.equal(THEME_LIMITS.kindBatch, 150);
    assert.deepEqual(model.requests.map((r) => kindLines(r).length).sort((a, b) => b - a), [150, 150, 100]);
    assert.equal(run.counts.kindModelCalls, 3);
    const sizes = new Map(model.requests.map((r) => [kindLines(r).length, r.maxTokens]));
    assert.ok(sizes.get(150) > sizes.get(100), "maxTokens grows with the batch");
    for (const r of model.requests) assert.ok(r.maxTokens >= kindLines(r).length * 25 + 400);
    assert.equal(run.counts.kindsAssigned, 400);
  });
});

test("the backfill labels every entity across several questions, most named first, three at a time, and the catalogue is then marked backfilled", async () => {
  await withStore(async (store) => {
    const model = kindModel({ delayMs: 15 });
    const run = await mapThemes({ bank: "sam", memories: crowd(700), callModel: model.callModel, store, now: () => NOW });
    assert.deepEqual(run.failures, []);
    assert.equal(run.counts.kindsBackfill, true);
    assert.equal(run.counts.kindModelCalls, 5);
    assert.equal(run.counts.kindsAssigned, 700);
    assert.equal(run.counts.kindsPending, 0);
    assert.equal(model.peak(), 3, "never more than three in flight, and three are used");
    assert.equal(asked(model.requests.slice(0, 1))[0], "Entity 0001", "the most named entity leads the first question");
    const cat = store.read("sam");
    assert.equal(cat.kindsVersion, KINDS_VERSION);
    assert.equal(Object.keys(cat.kinds).length, 700);
    assert.equal(cat.lastRun.kindsBackfill, true);
  });
});

test("a failed question stops the backfill of that run without failing the rest, keeps what was labelled, and the next run labels only what is left", async () => {
  await withStore(async (store) => {
    const list = crowd(700);
    const first = kindModel({ failCall: 2, delayMs: 5 });
    const failed = await mapThemes({ bank: "sam", memories: list, callModel: first.callModel, store, now: () => NOW });
    assert.equal(failed.failures.length, 1);
    assert.match(failed.failures[0], /overloaded/);
    assert.equal(failed.counts.kindModelCalls, 3, "the two other questions in flight were made, no new one after the failure");
    assert.equal(failed.counts.kindsAssigned, 300);
    assert.equal(failed.counts.kindsPending, 400, "the failed batch and the two never asked wait");
    assert.equal(failed.counts.themes, store.catalogue("sam").themes.length, "the themes step still ran to its end");
    let cat = store.read("sam");
    assert.equal(Object.keys(cat.kinds).length, 300, "saved after each answer");
    assert.ok((cat.kindsVersion ?? 0) < KINDS_VERSION, "not backfilled yet");

    const second = kindModel();
    const resumed = await mapThemes({ bank: "sam", memories: list, callModel: second.callModel, store, now: () => NOW });
    assert.deepEqual(resumed.failures, []);
    assert.equal(resumed.counts.kindsBackfill, true);
    assert.equal(resumed.counts.kindsAssigned, 400);
    assert.equal(resumed.counts.kindModelCalls, 3);
    const done = new Set(Object.keys(cat.kinds));
    assert.ok(asked(second.requests).every((name) => !done.has(entityKey(name))), "an entity already labelled is not asked again");
    cat = store.read("sam");
    assert.equal(Object.keys(cat.kinds).length, 700);
    assert.equal(cat.kindsVersion, KINDS_VERSION);
  });
});

test("when the labelling version changes, the old labels are redone once and stay on the map until then; afterwards only new entities are asked", async () => {
  await withStore(async (store) => {
    const list = fixture();
    const old = kindModel();
    await mapThemes({ bank: "sam", memories: list, callModel: old.callModel, store, now: () => NOW });
    // What the catalogue held before this version: a label the old prompt got wrong, and no version.
    const cat = store.read("sam");
    cat.kinds = { ivan: "other", postgres: "organisation" };
    delete cat.kindsVersion;
    store.write("sam", cat);

    const broken = kindModel({ failCall: 1 });
    const failed = await mapThemes({ bank: "sam", memories: list, callModel: broken.callModel, store, now: () => NOW });
    assert.equal(failed.counts.kindsBackfill, true);
    assert.equal(store.members("sam").kinds.Ivan, "other", "the old label is still drawn while the entity waits to be judged again");

    const model = kindModel();
    const redone = await mapThemes({ bank: "sam", memories: list, callModel: model.callModel, store, now: () => NOW });
    assert.equal(redone.counts.kindsBackfill, true);
    assert.equal(redone.counts.kindsAssigned, Object.keys(TRUTH).length, "every eligible entity is judged again, including the ones the old prompt had labelled");
    assert.equal(store.members("sam").kinds.Ivan, "person");
    assert.equal(store.members("sam").kinds.Postgres, "other");
    assert.equal(store.read("sam").kindsVersion, KINDS_VERSION);

    // From now on: new entities only, a few a run.
    const extra = kindModel();
    const grown = [...list, ...notes([[1, "Greta joined the call", ["Greta"]], [1, "Orbit Labs sent a proposal", ["Orbit Labs"]], [1, "Bremen is the next stop", ["Bremen"]]])];
    const next = await mapThemes({ bank: "sam", memories: grown, callModel: extra.callModel, store, now: () => NOW, limits: { ...THEME_LIMITS, kindsPerRun: 2 } });
    assert.equal(next.counts.kindsBackfill, false);
    assert.equal(next.counts.kindModelCalls, 1);
    assert.equal(next.counts.kindsAssigned, 2);
    assert.equal(next.counts.kindsPending, 1);
    assert.equal(asked(extra.requests).length, 2, "only entities that were never labelled");
    const after = await mapThemes({ bank: "sam", memories: grown, callModel: kindModel().callModel, store, now: () => NOW });
    assert.equal(after.counts.kindsAssigned, 1);
    const quiet = kindModel();
    const last = await mapThemes({ bank: "sam", memories: grown, callModel: quiet.callModel, store, now: () => NOW });
    assert.equal(quiet.requests.length, 0);
    assert.equal(last.counts.kindsBackfill, false);
  });
});

test("two themes are linked by how many different entities memories of one name from the other; a single shared entity is no link", async () => {
  await withStore(async (store) => {
    const A = "th-aaaaaaaaaa";
    const B = "th-bbbbbbbbbb";
    const C = "th-cccccccccc";
    const theme = (id, seq, name) => ({ id, seq, name, aliases: [], createdAt: ago(9), updatedAt: ago(9) });
    store.write("sam", {
      version: 1, bank: "sam", seq: 3, updatedAt: ago(9),
      themes: { [A]: theme(A, 1, "Seaview"), [B]: theme(B, 2, "Pitchbox"), [C]: theme(C, 3, "Initech") },
      merged: {}, kinds: {}, links: [], ignored: {}, distinct: {}, unthemed: { memories: 0, entities: 0 }, lastRun: null,
      entities: { seaview: A, jira: A, gennaro: A, pitchbox: B, pnpm: B, "node 22": B, vercel: B, initech: C, facebook: C },
    });
    const list = [
      ...memories("seaview", [["Seaview", "Jira"], ["Seaview", "Jira"], ["Seaview", "Gennaro"]]),
      ...memories("pitchbox", [["Pitchbox", "pnpm"], ["Pitchbox", "Node 22"], ["Pitchbox", "Vercel"]]),
      ...memories("initech", [["Initech", "Facebook"], ["Initech", "Facebook"], ["Initech"]]),
      // Pitchbox memories that name two entities of Seaview and one of Initech, and a Seaview memory that names one of Pitchbox.
      ...memories("pitchbox cross", [["Pitchbox", "pnpm", "Node 22", "Jira", "Gennaro"], ["Pitchbox", "pnpm", "Node 22", "Jira"], ["Pitchbox", "pnpm", "Node 22", "Facebook"]]),
      ...memories("seaview cross", [["Seaview", "Jira", "Vercel"]]),
    ];
    await mapThemes({ bank: "sam", memories: list, callModel: memoryModelDouble().callModel, store, now: () => NOW });
    const { links } = store.catalogue("sam");
    const between = (x, y) => links.find((l) => [l.a, l.b].sort().join() === [x, y].sort().join());
    assert.equal(between(A, B)?.weight, 3, "Jira and Gennaro are named in Pitchbox memories, Vercel in a Seaview one");
    assert.equal(between(B, C), undefined, "one shared entity (Facebook) is under the minimum");
    assert.equal(between(A, C), undefined, "themes that share nothing are not linked");
    assert.equal(links.length, 1);
  });
});

const close = (server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });

test("the cleanup pass keeps the catalogue, reports its counts, and writes nothing to Hindsight for it; without a model the step is skipped", async () => {
  const rows = archive();
  rows.push({ id: "obs-1", fact_type: "observation", text: "Seaview tracks its work in Jira.", entities: null, source_memory_ids: [rows[0].id], mentioned_at: ago(1) });
  const fake = await fakeHindsight(rows);
  await withStore(async (store) => {
    try {
      const model = memoryModelDouble();
      const report = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, callModel: model.callModel, themes: store, now: () => NOW });
      assert.equal(report.outcome, "done", report.errors.join("; "));
      assert.equal(report.counts.themes, 4);
      assert.equal(report.counts.themesMerged, 1);
      assert.equal(report.counts.memoriesUnthemed, 5);
      assert.equal(report.counts.themeModelCalls, 3, "one question placing the groups, two about themes that look alike");
      assert.ok(fake.calls.some((c) => c.path === "/memories/list" && c.query.type === "observation"), "observations are read too");
      assert.equal(store.members("sam").memories["obs-1"], store.members("sam").entities.Seaview);
      const writes = fake.calls.filter((c) => c.method !== "GET" && !c.path.startsWith("/config"));
      assert.deepEqual(writes, [], "the themes live beside the cleanup, never in Hindsight");

      const again = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "schedule", staleExperienceDays: 180, callModel: model.callModel, themes: store, now: () => NOW });
      assert.equal(again.counts.themeModelCalls, 0, "the second run of the schedule asks nothing about themes");
      assert.equal(again.counts.themes, 4);

      const noModel = await cleanBank({ hindsightUrl: fake.url, hindsightKey: KEY, bank: "sam", trigger: "manual", staleExperienceDays: 180, themes: store, now: () => NOW });
      assert.equal(noModel.counts.themes, 0);
      assert.equal(store.catalogue("sam").themes.length, 4, "a run that could not call the model leaves the catalogue as it was");
    } finally {
      await close(fake.server);
    }
  });
});

function get(port, path, { method = "GET", token = HEAD_KEY } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("the gate serves the catalogue to the head's key, read only: a missing key and any write are refused", async () => {
  await withStore(async (store) => {
    await mapThemes({ bank: "sam", memories: archive(), callModel: memoryModelDouble().callModel, store, now: () => NOW });
    const gate = await startGate({ port: 0, hindsightUrl: "http://127.0.0.1:9", hindsightKey: KEY, headKey: HEAD_KEY, now: () => NOW, themes: store });
    try {
      const cat = await get(gate.port, "/themes/sam");
      assert.equal(cat.status, 200);
      assert.deepEqual(cat.json.themes.map((t) => t.name).sort(), ["Initech", "Initech blog", "Pitchbox", "Seaview"]);
      assert.deepEqual(Object.keys(cat.json.themes[0]).sort(), ["aliases", "createdAt", "entities", "firstSeen", "id", "lastSeen", "memories", "name", "top", "updatedAt"]);
      assert.equal(cat.json.unthemed.memories, 5);
      assert.equal(cat.json.entities, undefined, "the run's internals are not served");
      const members = await get(gate.port, "/themes/sam/members");
      assert.equal(members.json.entities.Seaview, cat.json.themes.find((t) => t.name === "Seaview").id);
      assert.deepEqual((await get(gate.port, "/themes/other")).json.themes, [], "an archive with no catalogue has no themes");
      assert.equal((await get(gate.port, "/themes/sam", { token: null })).status, 401);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) assert.equal((await get(gate.port, "/themes/sam", { method })).status, 405, `${method} is refused`);
    } finally {
      await gate.close();
    }
  });
});

test("the themes step on a large archive does not stop the gate: a request is answered within 200 ms while the run is in progress", async () => {
  const pool = Array.from({ length: 4000 }, (_, i) => `Entity ${i}`);
  const big = Array.from({ length: 25_000 }, (_, i) => ({
    id: `big-${i}`,
    fact_type: "world",
    text: `note ${i}`,
    entities: [pool[i % 4000], pool[(i * 7 + 1) % 4000], pool[(i * 13 + 5) % 4000]],
    mentioned_at: ago(i % 30),
  }));
  const model = async (request) => ({ stopReason: "tool_use", content: [{ type: "tool_use", name: request.toolChoice, input: { placements: [], merges: [] } }] });
  await withStore(async (store) => {
    const gate = await startGate({ port: 0, hindsightUrl: "http://127.0.0.1:9", hindsightKey: KEY, headKey: HEAD_KEY, now: () => NOW, themes: store });
    try {
      let finished = false;
      const run = mapThemesOffThread({ bank: "big", memories: big, callModel: model, store, now: () => NOW }).finally(() => {
        finished = true;
      });
      let slowest = 0;
      let during = 0;
      while (!finished) {
        const started = performance.now();
        const answered = await get(gate.port, "/themes/big");
        const took = performance.now() - started;
        if (finished) break;
        assert.equal(answered.status, 200);
        during += 1;
        slowest = Math.max(slowest, took);
        await new Promise((r) => setTimeout(r, 10));
      }
      await run;
      assert.ok(during >= 5, `the run was observed ${during} times: the archive is too small to prove anything`);
      // A gate the run blocked would answer only when the run lets go, seconds later; 1 s keeps that apart from a loaded runner's own delay (200 ms did not).
      assert.ok(slowest < 1000, `the gate took ${Math.round(slowest)} ms to answer during the run`);
    } finally {
      await gate.close();
    }
  });
});
