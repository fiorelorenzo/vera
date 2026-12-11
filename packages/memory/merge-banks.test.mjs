import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasBinary, needs } from "../../deploy/test-sandbox/prerequisites.mjs";
import { mergeBanks, validateMap } from "./merge-banks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const IMAGE = "pgvector/pgvector:pg18";

describe("merge-banks map validation", () => {
  test("a bad tag, a non-array entry or the target among the sources is refused before psql runs", () => {
    assert.throws(() => validateMap({ a: ["Client:Acme"] }, "me"), /list of tags/);
    assert.throws(() => validateMap({ a: "client:acme" }, "me"), /list of tags/);
    assert.throws(() => validateMap({ me: ["client:acme"] }, "me"), /also a source/);
    assert.throws(() => validateMap({ renameTags: { "cliente:acme": "acme" } }, "me"), /key:value/);
    assert.throws(() => validateMap([], "me"), /JSON object/);
    assert.doesNotThrow(() => validateMap({ a: ["client:acme", "project:x.y_z"], renameTags: { "cliente:acme": "client:acme" } }, "me"));
  });

  test("mergeBanks rejects a bad map without spawning anything", async () => {
    await assert.rejects(mergeBanks({ db: "x", target: "me", map: { a: ["nope"] }, psql: "/nonexistent/psql" }), /list of tags/);
  });
});

// `docker run` pulls the image when this machine lacks it, so the prerequisite is a container engine that answers.
const NEEDS_DOCKER = needs("a container engine that answers `docker info`", () => hasBinary("docker") && spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0);

describe("merge-banks on a throwaway Postgres", { skip: NEEDS_DOCKER }, () => {
  const name = `merge-banks-test-${process.pid}`;
  const DB = "postgresql://postgres:pw@127.0.0.1:5432/hs";
  const psqlCmd = `docker exec -i ${name} psql`;

  function sh(sql, db = "hs") {
    const r = spawnSync("docker", ["exec", "-i", name, "psql", "-U", "postgres", "-d", db, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1"], { input: sql, encoding: "utf8" });
    assert.equal(r.status, 0, `psql failed: ${r.stderr}`);
    return r.stdout.trim();
  }
  const one = (sql) => sh(sql);
  const num = (sql) => Number(one(sql));

  before(() => {
    const run = spawnSync("docker", ["run", "-d", "--rm", "--name", name, "-e", "POSTGRES_PASSWORD=pw", IMAGE], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    let ready = false;
    for (let i = 0; i < 120 && !ready; i++) {
      const logs = spawnSync("docker", ["logs", name], { encoding: "utf8" });
      const up = (logs.stdout + logs.stderr).includes("PostgreSQL init process complete");
      if (up && spawnSync("docker", ["exec", name, "pg_isready", "-U", "postgres"]).status === 0) ready = true;
      else spawnSync("sleep", ["0.5"]);
    }
    assert.ok(ready, "postgres did not come up");
    sh("CREATE DATABASE hs", "postgres");
    sh(readFileSync(join(HERE, "schema-0.9.2.sql"), "utf8"));
    sh(seed());
  });

  after(() => {
    spawnSync("docker", ["rm", "-f", name], { stdio: "ignore" });
  });

  // One bank with 3 documents (2 chunks each), 12 world/experience units on chunk 0, 2 observations over the
  // first 6 units, 4 entities (the first is the shared "Acme"), unit-entity pairs, links, co-occurrences, an
  // observation history row per observation and three mental models (same ids in every bank).
  function seedBank(b, { acme, sharedDoc = false } = {}) {
    return `
INSERT INTO banks (bank_id, name) VALUES ('${b}', '${b}');
INSERT INTO documents (id, bank_id, original_text, tags)
  SELECT '${b}-doc-' || i, '${b}', 'text ' || i, ARRAY['project:old']::varchar[] FROM generate_series(0, 2) i;
${sharedDoc ? `INSERT INTO documents (id, bank_id, original_text, tags) VALUES ('shared-doc', '${b}', 'shared text', ARRAY['cliente:acme']::varchar[]);` : ""}
INSERT INTO chunks (chunk_id, document_id, bank_id, chunk_index, chunk_text)
  SELECT '${b}_' || d.id || '_' || k, d.id, '${b}', k, 'chunk ' || k FROM documents d, generate_series(0, 1) k WHERE d.bank_id = '${b}';
INSERT INTO memory_units (id, bank_id, document_id, text, embedding, fact_type, tags, chunk_id, search_vector, context, metadata, consolidated_at)
  SELECT md5('${b}-u-' || d.id || '-' || j)::uuid, '${b}', d.id, 'fact ' || d.id || ' ' || j,
         array_fill((j + 1)::real / 10, ARRAY[384])::vector,
         CASE WHEN j % 2 = 0 THEN 'world' ELSE 'experience' END,
         (CASE WHEN j = 0 THEN ARRAY['lesson'] ELSE ARRAY[]::text[] END)::varchar[],
         '${b}_' || d.id || '_0', to_tsvector('english', 'fact ' || d.id || ' ' || j), 'ctx', '{"session_id": "s"}', now()
  FROM documents d, generate_series(0, 3) j WHERE d.bank_id = '${b}' AND d.id <> 'shared-doc';
INSERT INTO memory_units (id, bank_id, text, embedding, fact_type, tags, source_memory_ids, proof_count)
  SELECT md5('${b}-o-' || k)::uuid, '${b}', 'observation ' || k, array_fill(0.5::real, ARRAY[384])::vector, 'observation', ARRAY['lesson']::varchar[],
         ARRAY(SELECT id FROM memory_units WHERE bank_id = '${b}' AND fact_type <> 'observation' ORDER BY id LIMIT 3 OFFSET k * 3), 3
  FROM generate_series(0, 1) k;
INSERT INTO entities (id, canonical_name, bank_id, mention_count)
  VALUES (md5('${b}-e-0')::uuid, '${acme}', '${b}', 3), (md5('${b}-e-1')::uuid, '${b}-ent-1', '${b}', 2),
         (md5('${b}-e-2')::uuid, '${b}-ent-2', '${b}', 1), (md5('${b}-e-3')::uuid, '${b}-ent-3', '${b}', 1);
INSERT INTO unit_entities (unit_id, entity_id)
  SELECT id, md5('${b}-e-' || (row_number() OVER (ORDER BY id) % 4))::uuid FROM memory_units WHERE bank_id = '${b}' AND fact_type <> 'observation';
INSERT INTO memory_links (from_unit_id, to_unit_id, link_type, entity_id, weight, bank_id)
  SELECT a.id, b2.id, 'semantic', NULL, 0.5, '${b}'
  FROM (SELECT id, row_number() OVER (ORDER BY id) rn FROM memory_units WHERE bank_id = '${b}' AND fact_type <> 'observation') a
  JOIN (SELECT id, row_number() OVER (ORDER BY id) rn FROM memory_units WHERE bank_id = '${b}' AND fact_type <> 'observation') b2 ON b2.rn = a.rn + 1;
INSERT INTO memory_links (from_unit_id, to_unit_id, link_type, entity_id, weight, bank_id)
  SELECT a.id, b2.id, 'entity', md5('${b}-e-1')::uuid, 0.7, '${b}'
  FROM (SELECT id, row_number() OVER (ORDER BY id) rn FROM memory_units WHERE bank_id = '${b}' AND fact_type <> 'observation') a
  JOIN (SELECT id, row_number() OVER (ORDER BY id) rn FROM memory_units WHERE bank_id = '${b}' AND fact_type <> 'observation') b2 ON b2.rn = a.rn + 2;
INSERT INTO entity_cooccurrences (entity_id_1, entity_id_2, cooccurrence_count)
  SELECT least(md5('${b}-e-' || x)::uuid, md5('${b}-e-' || y)::uuid), greatest(md5('${b}-e-' || x)::uuid, md5('${b}-e-' || y)::uuid), 2
  FROM (VALUES (0, 1), (0, 2), (1, 2)) v(x, y);
INSERT INTO observation_history (observation_id, bank_id, content)
  SELECT id, '${b}', jsonb_build_object('previous_text', 'old', 'previous_tags', '[]'::jsonb, 'new_source_memory_ids', to_jsonb(source_memory_ids))
  FROM memory_units WHERE bank_id = '${b}' AND fact_type = 'observation';
INSERT INTO mental_models (id, bank_id, name, source_query, content)
  SELECT 'project-conventions', '${b}', 'Project Conventions', 'q', 'c';
INSERT INTO bank_stats_cache (bank_id, payload) VALUES ('${b}', '{}');
`;
  }

  function seed() {
    return `
CREATE INDEX ON memory_units USING hnsw (embedding vector_cosine_ops) WHERE fact_type = 'world' AND bank_id = 'me';
${seedBank("me", { acme: "acme" })}
UPDATE memory_units SET tags = ARRAY['cliente:acme', 'lesson']::varchar[] WHERE bank_id = 'me' AND tags = '{lesson}';
UPDATE documents SET tags = ARRAY['cliente:acme']::varchar[] WHERE bank_id = 'me' AND id = 'me-doc-0';
INSERT INTO documents (id, bank_id, original_text) VALUES ('a-doc-0', 'me', 'a document the target already has under a source document id');
${seedBank("a", { acme: "Acme", sharedDoc: true })}
${seedBank("b", { acme: "ACME", sharedDoc: true })}
${seedBank("c", { acme: "Acme" })}
${seedBank("bystander", { acme: "Acme" })}
${seedBank("withdirective", { acme: "Acme" })}
INSERT INTO directives (bank_id, name, content) VALUES ('withdirective', 'd', 'do');
`;
  }

  const MAP_AB = { a: ["client:acme", "project:a"], b: ["client:acme", "project:b"], renameTags: { "cliente:acme": "client:acme" } };

  // A digest of everything a source bank owns, to prove a run never writes to it.
  const sourceFingerprint = () => one(`
SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
  SELECT 'mu' || m::text AS x FROM memory_units m WHERE bank_id <> 'me'
  UNION ALL SELECT 'doc' || d::text FROM documents d WHERE bank_id <> 'me'
  UNION ALL SELECT 'chunk' || c::text FROM chunks c WHERE bank_id <> 'me'
  UNION ALL SELECT 'ent' || e::text FROM entities e WHERE bank_id <> 'me'
  UNION ALL SELECT 'link' || l::text FROM memory_links l WHERE bank_id <> 'me'
  UNION ALL SELECT 'ue' || ue::text FROM unit_entities ue JOIN memory_units m ON m.id = ue.unit_id WHERE m.bank_id <> 'me'
  UNION ALL SELECT 'cooc' || c::text FROM entity_cooccurrences c JOIN entities e ON e.id = c.entity_id_1 WHERE e.bank_id <> 'me'
  UNION ALL SELECT 'oh' || h::text FROM observation_history h WHERE bank_id <> 'me'
  UNION ALL SELECT 'mm' || m::text FROM mental_models m WHERE bank_id <> 'me'
  UNION ALL SELECT 'bank' || b::text FROM banks b WHERE bank_id <> 'me'
) s`);
  const targetFingerprint = () => one(`
SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
  SELECT 'mu' || m::text AS x FROM memory_units m WHERE bank_id = 'me'
  UNION ALL SELECT 'doc' || d::text FROM documents d WHERE bank_id = 'me'
  UNION ALL SELECT 'chunk' || c::text FROM chunks c WHERE bank_id = 'me'
  UNION ALL SELECT 'ent' || e::text FROM entities e WHERE bank_id = 'me'
  UNION ALL SELECT 'link' || l::text FROM memory_links l WHERE bank_id = 'me'
  UNION ALL SELECT 'oh' || h::text FROM observation_history h WHERE bank_id = 'me'
) s`);
  const counts = (bank) => JSON.parse(one(`
SELECT json_build_object(
  'units', (SELECT count(*) FROM memory_units WHERE bank_id = '${bank}'),
  'docs', (SELECT count(*) FROM documents WHERE bank_id = '${bank}'),
  'chunks', (SELECT count(*) FROM chunks WHERE bank_id = '${bank}'),
  'entities', (SELECT count(*) FROM entities WHERE bank_id = '${bank}'),
  'links', (SELECT count(*) FROM memory_links WHERE bank_id = '${bank}'),
  'ue', (SELECT count(*) FROM unit_entities ue JOIN memory_units m ON m.id = ue.unit_id WHERE m.bank_id = '${bank}'),
  'oh', (SELECT count(*) FROM observation_history WHERE bank_id = '${bank}'))`));

  test("a dry run reports and changes nothing", async () => {
    const t0 = targetFingerprint();
    const s0 = sourceFingerprint();
    const c0 = counts("me");
    const report = await mergeBanks({ db: DB, map: MAP_AB, target: "me", dryRun: true, psql: psqlCmd });
    assert.equal(report.dryRun, true);
    assert.equal(report.after.units - report.before.units, counts("a").units + counts("b").units);
    assert.deepEqual(counts("me"), c0);
    assert.equal(targetFingerprint(), t0);
    assert.equal(sourceFingerprint(), s0);
    assert.equal(one("SELECT to_regclass('merge_banks_log') IS NULL"), "t", "the log table is rolled back with the dry run");
  });

  test("copies every row with remapped references, adds the tags and leaves the sources untouched", async () => {
    const s0 = sourceFingerprint();
    const me0 = counts("me");
    const a = counts("a");
    const b = counts("b");
    const report = await mergeBanks({ db: DB, map: MAP_AB, target: "me", psql: psqlCmd });
    assert.equal(report.dryRun, false);
    assert.deepEqual(Object.keys(report.merged).sort(), ["a", "b"]);
    assert.equal(report.merged.a.units, a.units);
    assert.equal(report.merged.a.observations, 2);
    assert.equal(report.merged.b.mental_models_not_copied, 1);

    const me1 = counts("me");
    assert.equal(me1.units, me0.units + a.units + b.units);
    assert.equal(me1.docs, me0.docs + a.docs + b.docs);
    assert.equal(me1.chunks, me0.chunks + a.chunks + b.chunks);
    assert.equal(me1.links, me0.links + a.links + b.links);
    assert.equal(me1.ue, me0.ue + a.ue + b.ue);
    assert.equal(me1.oh, me0.oh + a.oh + b.oh);
    // Entities: "Acme" in a, "ACME" in b and "acme" in the target are one entity; the other three of each bank are new.
    assert.equal(me1.entities, me0.entities + 3 + 3);
    assert.equal(report.entitiesMergedIntoExisting, 1);
    assert.equal(report.entitiesNew, 6);
    assert.equal(num("SELECT count(*) FROM entities WHERE bank_id = 'me' AND lower(canonical_name) = 'acme'"), 1);
    assert.equal(num("SELECT mention_count FROM entities WHERE bank_id = 'me' AND lower(canonical_name) = 'acme'"), 3 + 3 + 3);
    // Co-occurrences of the shared entity add up: 2 pairs per bank touch it, 2 + 2 + 2 more on the target's own rows.
    assert.equal(num("SELECT sum(cooccurrence_count) FROM entity_cooccurrences c JOIN entities e ON e.id = c.entity_id_1 WHERE e.bank_id = 'me'"), 3 * 3 * 2);

    // Sources untouched, byte for byte.
    assert.equal(sourceFingerprint(), s0);

    // Every reference resolves inside the target.
    assert.equal(num(`SELECT count(*) FROM memory_units m, unnest(m.source_memory_ids) s(id)
      WHERE m.bank_id = 'me' AND NOT EXISTS (SELECT 1 FROM memory_units y WHERE y.id = s.id AND y.bank_id = 'me')`), 0);
    assert.equal(num(`SELECT count(*) FROM memory_units m WHERE m.bank_id = 'me' AND m.chunk_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.chunk_id = m.chunk_id AND c.bank_id = 'me' AND c.document_id = m.document_id)`), 0);
    assert.equal(num(`SELECT count(*) FROM memory_units m WHERE m.bank_id = 'me' AND m.document_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.id = m.document_id AND d.bank_id = 'me')`), 0);
    assert.equal(num(`SELECT count(*) FROM memory_links l JOIN memory_units f ON f.id = l.from_unit_id JOIN memory_units t ON t.id = l.to_unit_id
      WHERE l.bank_id = 'me' AND (f.bank_id <> 'me' OR t.bank_id <> 'me')`), 0);
    assert.equal(num(`SELECT count(*) FROM memory_links l JOIN entities e ON e.id = l.entity_id WHERE l.bank_id = 'me' AND e.bank_id <> 'me'`), 0);
    assert.equal(num(`SELECT count(*) FROM observation_history h, jsonb_array_elements_text(h.content -> 'new_source_memory_ids') s(id)
      WHERE h.bank_id = 'me' AND NOT EXISTS (SELECT 1 FROM memory_units y WHERE y.id = s.id::uuid AND y.bank_id = 'me')`), 0);
    // Each copied observation keeps its three sources: the target's own two, a's two and b's two.
    assert.equal(num(`SELECT count(*) FROM memory_units WHERE bank_id = 'me' AND fact_type = 'observation' AND cardinality(source_memory_ids) = 3`), 6);

    // Documents keep their id unless the target has it (or another source claimed it), chunk ids follow the new document id.
    assert.equal(num("SELECT count(*) FROM documents WHERE bank_id = 'me' AND id = 'shared-doc'"), 1);
    assert.equal(num("SELECT count(*) FROM documents WHERE bank_id = 'me' AND id LIKE 'shared-doc~%'"), 1);
    assert.equal(num("SELECT count(*) FROM documents WHERE bank_id = 'me' AND id LIKE 'a-doc-0~%'"), 1);
    assert.equal(num("SELECT count(*) FROM chunks WHERE bank_id = 'me' AND chunk_id <> 'me_' || document_id || '_' || chunk_index"), 0);

    // Tags: own tags first, then the mapping's, renamed and deduplicated; the target's own rows renamed too.
    assert.equal(one("SELECT tags::text FROM memory_units WHERE bank_id = 'me' AND text = 'fact a-doc-1 0'"), "{lesson,client:acme,project:a}");
    assert.equal(one("SELECT tags::text FROM memory_units WHERE bank_id = 'me' AND text = 'fact b-doc-1 1'"), "{client:acme,project:b}");
    assert.equal(one("SELECT tags::text FROM documents WHERE bank_id = 'me' AND id LIKE 'shared-doc~%' AND original_text = 'shared text' AND tags && ARRAY['project:b']::varchar[]"), "{client:acme,project:b}");
    assert.equal(num("SELECT count(*) FROM memory_units WHERE bank_id = 'me' AND tags && ARRAY['cliente:acme']::varchar[]"), 0);
    assert.equal(num("SELECT count(*) FROM documents WHERE bank_id = 'me' AND tags && ARRAY['cliente:acme']::varchar[]"), 0);
    assert.equal(one("SELECT tags::text FROM memory_units WHERE bank_id = 'me' AND text = 'fact me-doc-1 0'"), "{client:acme,lesson}");

    // Consolidation state travels with the unit; mental models are not copied; the stats cache is dropped.
    assert.equal(num("SELECT count(*) FROM memory_units WHERE bank_id = 'me' AND consolidated_at IS NULL AND fact_type <> 'observation'"), 0);
    assert.equal(num("SELECT count(*) FROM mental_models WHERE bank_id = 'me'"), 1);
    assert.equal(num("SELECT count(*) FROM bank_stats_cache WHERE bank_id = 'me'"), 0);
    assert.equal(num("SELECT count(*) FROM merge_banks_log"), 2);
  });

  test("a second run changes nothing and says which banks it skipped", async () => {
    const t0 = targetFingerprint();
    const s0 = sourceFingerprint();
    const report = await mergeBanks({ db: DB, map: MAP_AB, target: "me", psql: psqlCmd });
    assert.deepEqual(report.merged, {});
    assert.deepEqual(report.skipped, ["a", "b"]);
    assert.equal(targetFingerprint(), t0);
    assert.equal(sourceFingerprint(), s0);
    assert.equal(num("SELECT count(*) FROM merge_banks_log"), 2);
  });

  test("a later run copies only the bank that is new", async () => {
    const before = counts("me");
    const c = counts("c");
    const report = await mergeBanks({ db: DB, map: { ...MAP_AB, c: ["project:c"] }, target: "me", psql: psqlCmd });
    assert.deepEqual(Object.keys(report.merged), ["c"]);
    assert.deepEqual(report.skipped, ["a", "b"]);
    const after = counts("me");
    assert.equal(after.units, before.units + c.units);
    assert.equal(after.links, before.links + c.links);
    assert.equal(num("SELECT count(*) FROM merge_banks_log"), 3);
    assert.equal(num("SELECT count(*) FROM entities WHERE bank_id = 'me' AND lower(canonical_name) = 'acme'"), 1);
  });

  test("a failing run (missing source, content the script cannot copy) leaves everything as it was", async () => {
    const t0 = targetFingerprint();
    const s0 = sourceFingerprint();
    await assert.rejects(mergeBanks({ db: DB, map: { nonexistent: ["project:x"] }, target: "me", psql: psqlCmd }), /source bank nonexistent does not exist/);
    await assert.rejects(mergeBanks({ db: DB, map: { withdirective: ["project:x"] }, target: "me", psql: psqlCmd }), /directives, which this script does not copy/);
    await assert.rejects(mergeBanks({ db: DB, map: { bystander: ["project:x"] }, target: "missing-target", psql: psqlCmd }), /target bank missing-target does not exist/);
    assert.equal(targetFingerprint(), t0);
    assert.equal(sourceFingerprint(), s0);
    assert.equal(num("SELECT count(*) FROM merge_banks_log"), 3);
  });

  test("a failure in the middle rolls the whole run back", async () => {
    // A source whose only link points at a unit that does not exist (foreign keys switched off to plant it): the
    // copy drops that link, the post-copy count check notices, and the inserts before it must not survive.
    sh(`INSERT INTO banks (bank_id, name) VALUES ('broken', 'broken');
        INSERT INTO documents (id, bank_id, original_text) VALUES ('broken-doc', 'broken', 't');
        INSERT INTO memory_units (id, bank_id, document_id, text, fact_type, tags) VALUES (md5('broken-u')::uuid, 'broken', 'broken-doc', 'x', 'world', '{}');
        SET session_replication_role = replica;
        INSERT INTO memory_links (from_unit_id, to_unit_id, link_type, bank_id) VALUES (md5('broken-u')::uuid, md5('elsewhere')::uuid, 'semantic', 'broken');`);
    const t0 = targetFingerprint();
    await assert.rejects(mergeBanks({ db: DB, map: { broken: ["project:broken"] }, target: "me", psql: psqlCmd }), /links: expected/);
    assert.equal(targetFingerprint(), t0);
    assert.equal(num("SELECT count(*) FROM merge_banks_log WHERE source_bank = 'broken'"), 0);
  });
});
