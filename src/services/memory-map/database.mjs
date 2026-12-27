// What the map service reads of Hindsight's own database (the pinned image's bundled Postgres on the loopback of Hindsight's container, or the outside one of `memory.database.url`):
// per bank, which memories there are, their project tag, type, day and vector, and the nearest ones to a new memory through Hindsight's own vector index. Never a memory's text,
// context or entities: no query here names them.
import { connectPostgres, literal } from "./pg.mjs";
import { DATABASE_ENV, parseDatabaseUrl } from "../memory-gate/hindsight-database.mjs";

/** The account pg0 makes in Hindsight's image, reachable only on that container's loopback (docs/develop/servers/hindsight.md). */
const BUNDLED = { host: "127.0.0.1", port: 5432, user: "hindsight", password: "hindsight", database: "hindsight", sslmode: "disable", cleartext: true };

/** Whose database: the outside one the render names in `memory-map.env`, else the bundled one in this network namespace. */
export function accountOf(env = process.env) {
  const url = env[DATABASE_ENV];
  if (!url) return BUNDLED;
  const { sslmode, ...parts } = parseDatabaseUrl(url, DATABASE_ENV);
  return { ...parts, sslmode: sslmode ?? "prefer" };
}

/** The kinds of memory, in the order their number stands for. Hindsight keeps one vector index per kind and bank. */
export const TYPES = ["world", "experience", "observation"];

/** The dimensions of the embedding model the install sets (`EMBEDDINGS` in hindsight-compose.mjs). */
export const DIMENSIONS = 384;

const PROJECT = "project:";
const SEPARATOR = "\u001f";

/** `id, fact_type, tags, day` as the queries below select them. */
const COLUMNS = `id, fact_type, array_to_string(tags, E'\\x1f'), floor(extract(epoch from coalesce(mentioned_at, created_at)) / 86400)`;

const rowOf = ([id, type, tags, day]) => ({
  id,
  type: Math.max(0, TYPES.indexOf(type)),
  project: (tags ?? "").split(SEPARATOR).find((t) => t.startsWith(PROJECT))?.slice(PROJECT.length) ?? "",
  day: Math.max(0, Math.min(65535, Number(day) || 0)),
});

/** A `vector_send` value (hex text of: the dimensions, two unused bytes, big-endian floats) into `into` at `at`. */
function readVector(value, into, at) {
  const bytes = Buffer.from(value.slice(2), "hex");
  if (bytes.readInt16BE(0) !== DIMENSIONS) throw new Error(`the archive's vectors have ${bytes.readInt16BE(0)} dimensions, the map reads ${DIMENSIONS}`);
  for (let d = 0; d < DIMENSIONS; d += 1) into[at + d] = bytes.readFloatBE(4 + d * 4);
}

/**
 * The queries, on one connection opened at the first use and opened again after a failure.
 *
 * @param {{ connect?: typeof connectPostgres, account?: object }} [options]
 */
export function createArchiveDatabase({ connect = connectPostgres, account = accountOf() } = {}) {
  let session = null;
  const run = async (sql, onRow) => {
    session ??= connect(account);
    try {
      return await (await session).query(sql, onRow);
    } catch (err) {
      close();
      throw err;
    }
  };
  function close() {
    session?.then((s) => s.close()).catch(() => {});
    session = null;
  }
  const from = (bank) => `from memory_units where bank_id = ${literal(bank)} and embedding is not null`;
  return {
    close,
    /** One bank's stamp (as `banks` gives it), or null when it holds no memory. */
    async stamp(bank) {
      const [[count, ...rest]] = await run(`select count(*), max(created_at), max(updated_at) ${from(bank)}`);
      return Number(count) === 0 ? null : [count, ...rest].join("|");
    },
    /** Every bank that holds memories, with a stamp that changes when one is added, removed or edited. */
    async banks() {
      const rows = await run("select bank_id, count(*), max(created_at), max(updated_at) from memory_units where embedding is not null group by 1");
      return rows.map(([bank, ...stamp]) => ({ bank, stamp: stamp.join("|") }));
    },
    async ids(bank) {
      return (await run(`select id ${from(bank)}`)).map(([id]) => id);
    },
    /** The memories of `ids` (those still there). */
    async rows(bank, ids) {
      if (!ids.length) return [];
      return (await run(`select ${COLUMNS} ${from(bank)} and id in (${ids.map(literal).join(",")})`)).map(rowOf);
    },
    /** Every memory of the bank and its vectors, `DIMENSIONS` numbers per point in the order of `points`. */
    async all(bank) {
      const [[count]] = await run(`select count(*) ${from(bank)}`);
      // Room for what is written while the rows come.
      const room = Number(count) + 1000;
      const vectors = new Float32Array(room * DIMENSIONS);
      const points = [];
      await run(`select ${COLUMNS}, vector_send(embedding) ${from(bank)} order by id`, (row) => {
        if (points.length >= room) return;
        readVector(row[4], vectors, points.length * DIMENSIONS);
        points.push(rowOf(row));
      });
      return { points, vectors: vectors.subarray(0, points.length * DIMENSIONS) };
    },
    /** The ids of the `limit` memories of the bank that mean the most like memory `id`, nearest first. */
    async neighbours(bank, id, limit = 10) {
      const to = `(select embedding from memory_units where id = ${literal(id)})`;
      // One query per kind, so that each is answered by that kind's vector index.
      const found = [];
      for (const type of TYPES) {
        found.push(...(await run(`select id, embedding <=> ${to} from memory_units where bank_id = ${literal(bank)} and fact_type = ${literal(type)} and id <> ${literal(id)} order by embedding <=> ${to} limit ${limit}`)));
      }
      return found
        .sort((a, b) => Number(a[1]) - Number(b[1]))
        .slice(0, limit)
        .map(([other]) => other);
    },
  };
}
