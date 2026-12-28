import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArchiveDatabase, DIMENSIONS } from "./database.mjs";
import { NEIGHBOURS } from "./layout.mjs";
import { createMapStore, createWatch, updateLayout, updateLayouts } from "./map.mjs";
import { connectPostgres } from "./pg.mjs";
import { gunzipSync } from "node:zlib";
import { startGate } from "../memory-gate/gate.mjs";
import { versionOf } from "./payload.mjs";

/** An archive in memory: per bank, rows with a project, a subject (their vector's direction) and a text the map must never see. */
function world() {
  const banks = new Map();
  let calls = 0;
  const vectorOf = (row) => Array.from({ length: DIMENSIONS }, (_, d) => (d === row.subject ? 1 : d === 10 + (row.n % 20) ? 0.2 : 0));
  const rows = (bank) => [...(banks.get(bank)?.values() ?? [])];
  const plain = (r) => ({ id: r.id, project: r.project, type: r.type, day: r.day });
  let stamps = 0;
  const marked = new Map();
  const stampOf = (m) => [...m.keys()].join();
  const marks = { banks: () => [...marked.keys()], at: (bank) => marked.get(bank) ?? 0 };
  const database = {
    calls: () => calls,
    asked: () => stamps,
    stamp: async (bank) => {
      stamps += 1;
      return banks.get(bank)?.size ? stampOf(banks.get(bank)) : null;
    },
    banks: async () => {
      stamps += 1;
      return [...banks].filter(([, m]) => m.size).map(([bank, m]) => ({ bank, stamp: stampOf(m) }));
    },
    ids: async (bank) => rows(bank).map((r) => r.id),
    rows: async (bank, ids) => rows(bank).filter((r) => ids.includes(r.id)).map(plain),
    all: async (bank) => {
      calls += 1;
      return { points: rows(bank).map(plain), vectors: Float32Array.from(rows(bank).flatMap(vectorOf)) };
    },
    neighbours: async (bank, id) => {
      const me = banks.get(bank).get(id);
      return rows(bank).filter((r) => r.id !== id).sort((a, b) => Number(b.subject === me.subject) - Number(a.subject === me.subject)).slice(0, 10).map((r) => r.id);
    },
  };
  const members = new Map();
  const themes = {
    members: (bank) => members.get(bank) ?? { updatedAt: null, memories: {} },
    changedAt: (bank) => Date.parse(members.get(bank)?.updatedAt ?? 0),
    catalogue: () => ({ themes: [{ id: "garden", name: "Garden" }, { id: "kitchen", name: "Kitchen" }], links: [{ a: "garden", b: "kitchen", weight: 3 }, { a: "garden", b: "gone", weight: 1 }] }),
  };
  const add = (bank, id, { project = "homebase", subject = 0, theme = null } = {}) => {
    const map = banks.get(bank) ?? new Map();
    banks.set(bank, map);
    map.set(id, { id, project, subject, n: map.size, type: subject % 3, day: 20000 + map.size, text: `the secret of ${id}` });
    if (theme) (members.get(bank) ?? members.set(bank, { updatedAt: "2030-01-01T00:00:00Z", memories: {} }).get(bank)).memories[id] = theme;
  };
  const cleanup = (bank, updatedAt) => (members.get(bank).updatedAt = updatedAt);
  return { banks, database, themes, marks, marked, add, cleanup };
}

const setup = () => {
  const w = world();
  for (let i = 0; i < 30; i += 1) w.add("ada", `g${i}`, { subject: 1, theme: "garden" });
  for (let i = 0; i < 30; i += 1) w.add("ada", `k${i}`, { subject: 2, theme: "kitchen" });
  for (let i = 0; i < 10; i += 1) w.add("team", `t${i}`, { project: "acme", subject: 3 });
  const dir = mkdtempSync(join(tmpdir(), "memory-map-"));
  const store = createMapStore(dir);
  const watch = createWatch();
  const clock = { at: 1_900_000_000_000 };
  const logs = [];
  const run = () => updateLayouts({ database: w.database, store, themes: w.themes, marks: w.marks, watch, now: () => clock.at, log: (e) => logs.push(e) });
  /** What the gate does on a write, some minutes later. */
  const write = (bank, minutes = 6) => {
    clock.at += minutes * 60_000;
    w.marked.set(bank, clock.at);
  };
  return { ...w, dir, store, run, logs, write, clock };
};

/** What a kept layout says of one memory. */
function point(state, id) {
  const i = state.ids.indexOf(id);
  const [project, theme] = state.cells[state.cell[i]];
  const neighbours = state.neighbours.slice(i * NEIGHBOURS, (i + 1) * NEIGHBOURS).filter((j) => j >= 0).map((j) => state.ids[j]);
  return { project, theme, x: state.x[i], y: state.y[i], type: state.type[i], day: state.day[i], neighbours };
}

test("every bank gets a layout: each memory with its project, theme, type, day and neighbours, and no memory text", async () => {
  const { store, run, dir } = setup();
  await run();
  assert.equal(store.read("ada").ids.length, 60);
  assert.equal(store.read("team").ids.length, 10);
  const g = point(store.read("ada"), "g0");
  assert.deepEqual([g.project, g.theme, g.type, g.day], ["homebase", "garden", 1, 20000]);
  assert.ok(g.neighbours.length === NEIGHBOURS && g.neighbours.every((id) => id.startsWith("g")));
  for (const file of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir, file), "utf8"), /secret/);
});

test("a new memory is put among its neighbours without a whole run, and a removed one goes, the rest staying put", async () => {
  const { store, run, add, banks, database, write } = setup();
  await run();
  const before = store.read("ada");
  const whole = database.calls();
  add("ada", "new", { subject: 1 });
  banks.get("ada").delete("k3");
  write("ada");
  await run();
  const after = store.read("ada");
  assert.equal(database.calls(), whole, "no vector of the archive was read again");
  assert.equal(after.ids.length, 60);
  assert.ok(!after.ids.includes("k3"));
  assert.ok(after.neighbours.every((j) => j < after.ids.length));
  const placed = point(after, "new");
  assert.equal(placed.theme, "garden", "the theme of what it means the same as, until the cleanup says");
  assert.ok(Math.hypot(placed.x - point(after, placed.neighbours[0]).x, placed.y - point(after, placed.neighbours[0]).y) < 2.3 * Math.sqrt(30) * 2);
  assert.deepEqual([point(after, "g0").x, point(after, "g0").y], [point(before, "g0").x, point(before, "g0").y]);
});

test("a cleanup makes a whole run that starts from the last, and a bank without memories loses its layout", async () => {
  const { store, run, cleanup, banks, database, write, clock } = setup();
  await run();
  const whole = database.calls();
  await run();
  assert.equal(database.calls(), whole, "nothing changed, nothing is read");
  cleanup("ada", "2030-02-02T00:00:00Z");
  banks.get("team").clear();
  write("ada");
  await run();
  assert.equal(database.calls(), whole + 1);
  assert.notEqual(store.read("team"), null, "a bank nobody marked is left for the hourly look");
  clock.at += 3_600_000;
  await run();
  assert.equal(store.read("team"), null);
  assert.deepEqual(store.banks(), ["ada"]);
});

test("with nothing written the database is asked once an hour; a bank written to at most once in five minutes, and for a quarter of an hour after", async () => {
  const { run, database, write, clock } = setup();
  await run();
  const first = database.asked();
  for (let minute = 2; minute < 60; minute += 2) {
    clock.at += 2 * 60_000;
    await run();
  }
  assert.equal(database.asked(), first);
  write("ada", 1);
  const before = database.asked();
  for (let i = 0; i < 2; i += 1) await run();
  assert.equal(database.asked(), before + 1, "once, not at each pass");
  for (let minute = 0; minute < 40; minute += 2) {
    clock.at += 2 * 60_000;
    await run();
  }
  const asked = database.asked() - before;
  assert.ok(asked >= 3 && asked <= 5, `asked ${asked} times in the 40 minutes after one write (the hourly look included)`);
});

/** The download's bytes back into its header and columns, as the page reads them. */
function decode(payload) {
  const body = gunzipSync(payload);
  assert.equal(body.toString("latin1", 0, 4), "VMAP");
  const length = body.readUInt32LE(4);
  const header = JSON.parse(body.toString("utf8", 8, 8 + length));
  const n = header.points;
  let at = 8 + length;
  const u16 = () => Array.from({ length: n }, (_, i) => body.readUInt16LE(at + i * 2));
  const column = () => {
    const out = u16();
    at += n * 2;
    return out;
  };
  const summed = (deltas) => deltas.reduce((all, d) => (all.push(((all.at(-1) ?? 0) + d) % 65536), all), []);
  const x = summed(column());
  const y = summed(column());
  const day = column();
  const cell = column();
  return { header, x, y, day, cell, type: [...body.subarray(at, at + n)] };
}

test("the download draws every point with its project and theme names, and a point of it names its memory and neighbours", async () => {
  const { store, run } = setup();
  await run();
  const payload = store.download("ada");
  const { header, x, y, day, cell, type } = decode(payload);
  assert.equal(header.points, 60);
  assert.deepEqual(header.projects.map((p) => [p.name, p.count]), [["homebase", 60]]);
  assert.deepEqual(header.themes.map((t) => t.name).sort(), ["Garden", "Kitchen"]);
  assert.equal(header.links.length, 1, "a link to a theme with no memory here is left out");
  const state = store.read("ada");
  assert.equal(state.version, versionOf(payload));
  // Point 7 of the download is memory 7 of the state: same disc, type and day, and its position is inside that disc.
  assert.deepEqual([cell[7], type[7], day[7]], [state.cell[7], state.type[7], state.day[7]]);
  const [, , cx, cy, r] = header.cells[cell[7]];
  assert.ok(Math.hypot(x[7] - cx, y[7] - cy) <= r * 1.6);
  const found = store.point("ada", state.version, 7);
  assert.equal(found.id, state.ids[7]);
  assert.ok(found.neighbours.length > 0 && found.neighbours.every((n) => state.ids[n.index] === n.id && n.index !== 7));
  assert.equal(store.point("ada", "older", 7), "stale");
  assert.equal(store.point("ada", state.version, 60), null);
});

test("the links name each point's neighbours in the download's order, closest first", async () => {
  const { store, run } = setup();
  await run();
  const state = store.read("ada");
  const body = gunzipSync(store.links("ada", state.version));
  assert.equal(body.toString("latin1", 0, 4), "VMLK");
  assert.equal(body.readUInt32LE(4), state.ids.length);
  const per = body.readUInt32LE(8);
  const read = [];
  let at = 12;
  for (let slot = 0; slot < state.ids.length * per; slot += 1) {
    let value = 0;
    let shift = 0;
    let byte;
    do {
      byte = body[at++];
      value += (byte & 127) * 2 ** shift;
      shift += 7;
    } while (byte >= 128);
    const distance = value % 2 ? -(value + 1) / 2 : value / 2;
    read.push(value === 0 ? -1 : Math.floor(slot / per) + distance);
  }
  assert.equal(at, body.length);
  assert.deepEqual(read, state.neighbours);
  assert.equal(store.links("ada", "older"), "stale");
});

test("a state with no download, or one of another version, is written again without a whole run", async () => {
  const { store, database, themes } = setup();
  await updateLayout({ bank: "ada", database, store, themes });
  const whole = database.calls();
  const good = store.read("ada").version;
  // A service from before the download kept the state alone; a stop between the two writes leaves an older one.
  const { version: _, ...old } = store.read("ada");
  writeFileSync(join(store.dir, "ada.layout.json"), JSON.stringify(old));
  rmSync(join(store.dir, "ada.map.gz"));
  assert.equal(await updateLayout({ bank: "ada", database, store, themes }), "written");
  assert.equal(store.read("ada").version, good);
  assert.equal(versionOf(store.download("ada")), good);
  writeFileSync(join(store.dir, "ada.map.gz"), "older");
  assert.equal(await updateLayout({ bank: "ada", database, store, themes }), "written");
  assert.equal(versionOf(store.download("ada")), good);
  // A service from before the links wrote the download alone.
  rmSync(join(store.dir, "ada.links.gz"));
  assert.equal(await updateLayout({ bank: "ada", database, store, themes }), "written");
  assert.ok(Buffer.isBuffer(store.links("ada", good)));
  assert.equal(await updateLayout({ bank: "ada", database, store, themes }), "none");
  assert.equal(database.calls(), whole);
});

test("the gate serves a bank's download to the head's key, once per version", { timeout: 60_000 }, async (t) => {
  const { store, run } = setup();
  await run();
  const gate = await startGate({ port: 0, hindsightUrl: "http://127.0.0.1:1", hindsightKey: "h", headKey: "head-key".padEnd(40, "0"), maps: store });
  t.after(() => gate.close());
  const get = (path, headers = {}) => fetch(`http://127.0.0.1:${gate.port}${path}`, { headers: { authorization: `Bearer ${"head-key".padEnd(40, "0")}`, ...headers } });
  const links = await get(`/map/ada/links?v=${store.read("ada").version}`);
  assert.equal(links.status, 200);
  assert.deepEqual(Buffer.from(await links.arrayBuffer()), store.links("ada", store.read("ada").version));
  assert.equal((await get("/map/ada/links?v=old")).status, 409);
  const first = await get("/map/ada");
  assert.equal(first.status, 200);
  assert.deepEqual(Buffer.from(await first.arrayBuffer()), store.download("ada"));
  const again = await get("/map/ada", { "if-none-match": first.headers.get("etag") });
  assert.equal(again.status, 304);
  const version = first.headers.get("etag").slice(1, -1);
  assert.equal((await (await get(`/map/ada/points/0?v=${version}`)).json()).id, store.read("ada").ids[0]);
  assert.equal((await get("/map/ada/points/0?v=old")).status, 409);
  const two = await (await get(`/map/ada/points?v=${version}&i=1,2,999`)).json();
  assert.deepEqual(two.points.map((p) => p.index), [1, 2]);
  const at = await (await get(`/map/ada/locate?id=${two.points[1].id},nothing`)).json();
  assert.deepEqual(at, { version, points: [{ id: two.points[1].id, index: 2 }] });
  assert.equal((await get("/map/nobody")).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${gate.port}/map/ada`)).status, 401);
});

/** A Postgres double of the bundled database: asks for the password in clear, answers each query with the rows `answer(sql)` gives, records the queries. */
async function postgres(answer, queries) {
  const frame = (type, body) => {
    const out = Buffer.alloc(5 + body.length);
    out.write(type, 0, "latin1");
    out.writeInt32BE(body.length + 4, 1);
    body.copy(out, 5);
    return out;
  };
  const int32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    return b;
  };
  const row = (values) => {
    const count = Buffer.alloc(2);
    count.writeInt16BE(values.length);
    return frame("D", Buffer.concat([count, ...values.flatMap((v) => [int32(Buffer.byteLength(v)), Buffer.from(v)])]));
  };
  const server = createServer((socket) => {
    let started = false;
    socket.on("data", (data) => {
      if (!started) {
        started = true;
        socket.write(frame("R", int32(3)));
      } else if (data[0] === 0x70) socket.write(Buffer.concat([frame("R", int32(0)), frame("Z", Buffer.from("I"))]));
      else if (data[0] === 0x51) {
        const sql = data.toString("utf8", 5, data.length - 1);
        queries.push(sql);
        const rows = answer(sql);
        if (rows === null) return;
        const bytes = Buffer.concat([...rows.map(row), frame("C", Buffer.from("SELECT\0")), frame("Z", Buffer.from("I"))]);
        // In two pieces, as a socket delivers.
        socket.write(bytes.subarray(0, 7));
        setImmediate(() => socket.write(bytes.subarray(7)));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

test("a quiet connection is not a failed one, a query nobody answers is", { timeout: 60_000 }, async (t) => {
  const server = await postgres((sql) => (sql === "silence" ? null : [["1"]]), []);
  const session = await connectPostgres({ port: server.address().port, user: "u", password: "p", database: "d", cleartext: true, timeoutMs: 100 });
  t.after(() => {
    session.close();
    server.close();
  });
  assert.deepEqual(await session.query("select 1"), [["1"]]);
  // Longer than the time a query may take, with nothing asked.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(await session.query("select 1"), [["1"]]);
  await assert.rejects(session.query("silence"), /did not answer in time/);
});

test("the database is read over its own protocol: vectors decoded, no query names a memory's text", { timeout: 60_000 }, async (t) => {
  const floats = Buffer.alloc(4 + DIMENSIONS * 4);
  floats.writeInt16BE(DIMENSIONS, 0);
  floats.writeFloatBE(1, 4);
  floats.writeFloatBE(-0.5, 8);
  const queries = [];
  const server = await postgres((sql) => (sql.startsWith("select count") ? [["1"]] : [["a-1", "observation", "client:x\u001fproject:home's", "20001", `\\x${floats.toString("hex")}`]]), queries);
  const database = createArchiveDatabase({ account: { host: "127.0.0.1", port: server.address().port, user: "u", password: "p", database: "d", cleartext: true } });
  t.after(() => {
    database.close();
    server.close();
  });
  const { points, vectors } = await database.all("o'brien");
  assert.deepEqual(points, [{ id: "a-1", type: 2, project: "home's", day: 20001 }]);
  assert.deepEqual([vectors.length, vectors[0], vectors[1]], [DIMENSIONS, 1, -0.5]);
  assert.match(queries[0], /bank_id = 'o''brien'/);
  for (const sql of queries) assert.doesNotMatch(sql, /\btext\b|context|entities/);
});
