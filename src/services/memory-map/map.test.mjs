import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createArchiveDatabase, DIMENSIONS } from "./database.mjs";
import { NEIGHBOURS } from "./layout.mjs";
import { createMapStore, updateLayouts } from "./map.mjs";

/** An archive in memory: per bank, rows with a project, a subject (their vector's direction) and a text the map must never see. */
function world() {
  const banks = new Map();
  let calls = 0;
  const vectorOf = (row) => Array.from({ length: DIMENSIONS }, (_, d) => (d === row.subject ? 1 : d === 10 + (row.n % 20) ? 0.2 : 0));
  const rows = (bank) => [...(banks.get(bank)?.values() ?? [])];
  const plain = (r) => ({ id: r.id, project: r.project, type: r.type, day: r.day });
  const database = {
    calls: () => calls,
    banks: async () => [...banks].filter(([, m]) => m.size).map(([bank, m]) => ({ bank, stamp: [...m.keys()].join() })),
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
  const themes = { members: (bank) => members.get(bank) ?? { updatedAt: null, memories: {} } };
  const add = (bank, id, { project = "homebase", subject = 0, theme = null } = {}) => {
    const map = banks.get(bank) ?? new Map();
    banks.set(bank, map);
    map.set(id, { id, project, subject, n: map.size, type: subject % 3, day: 20000 + map.size, text: `the secret of ${id}` });
    if (theme) (members.get(bank) ?? members.set(bank, { updatedAt: "2030-01-01T00:00:00Z", memories: {} }).get(bank)).memories[id] = theme;
  };
  const cleanup = (bank, updatedAt) => (members.get(bank).updatedAt = updatedAt);
  return { banks, database, themes, add, cleanup };
}

const setup = () => {
  const w = world();
  for (let i = 0; i < 30; i += 1) w.add("ada", `g${i}`, { subject: 1, theme: "garden" });
  for (let i = 0; i < 30; i += 1) w.add("ada", `k${i}`, { subject: 2, theme: "kitchen" });
  for (let i = 0; i < 10; i += 1) w.add("team", `t${i}`, { project: "acme", subject: 3 });
  const dir = mkdtempSync(join(tmpdir(), "memory-map-"));
  const store = createMapStore(dir);
  const seen = new Map();
  const logs = [];
  const run = () => updateLayouts({ database: w.database, store, themes: w.themes, seen, log: (e) => logs.push(e) });
  return { ...w, dir, store, run, logs };
};

/** What a layout says of one memory. */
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
  const { store, run, add, banks, database } = setup();
  await run();
  const before = store.read("ada");
  const whole = database.calls();
  add("ada", "new", { subject: 1 });
  banks.get("ada").delete("k3");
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
  const { store, run, cleanup, banks, database } = setup();
  await run();
  const whole = database.calls();
  await run();
  assert.equal(database.calls(), whole, "nothing changed, nothing is read");
  cleanup("ada", "2030-02-02T00:00:00Z");
  banks.get("team").clear();
  await run();
  assert.equal(database.calls(), whole + 1);
  assert.equal(store.read("team"), null);
  assert.deepEqual(store.banks(), ["ada"]);
});

/** A Postgres double: asks for the password, answers each query with the rows `answer(sql)` gives, records the queries. */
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
        const bytes = Buffer.concat([...answer(sql).map(row), frame("C", Buffer.from("SELECT\0")), frame("Z", Buffer.from("I"))]);
        // In two pieces, as a socket delivers.
        socket.write(bytes.subarray(0, 7));
        setImmediate(() => socket.write(bytes.subarray(7)));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

test("the database is read over its own protocol: vectors decoded, no query names a memory's text", async (t) => {
  const floats = Buffer.alloc(4 + DIMENSIONS * 4);
  floats.writeInt16BE(DIMENSIONS, 0);
  floats.writeFloatBE(1, 4);
  floats.writeFloatBE(-0.5, 8);
  const queries = [];
  const server = await postgres((sql) => (sql.startsWith("select count") ? [["1"]] : [["a-1", "observation", "client:x\u001fproject:home's", "20001", `\\x${floats.toString("hex")}`]]), queries);
  const database = createArchiveDatabase({ account: { host: "127.0.0.1", port: server.address().port, user: "u", password: "p", database: "d" } });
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
