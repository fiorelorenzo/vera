import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEGACY_EMBEDDING, REEMBED_BATCH, REEMBED_CONCURRENCY, REEMBED_CONTAINER, REEMBED_MEMORY, REEMBED_ONNX_BATCH, REEMBED_SCRIPT, embeddingMove, finishArgs, parseSpace, readStamp, reembedArgs, reembedSummary, renderedEmbedding, settleStamp, spaceNeededKb, writeStamp } from "./reembed.mjs";
import { rollbackRefusal } from "./data.mjs";

const LEGACY = "HINDSIGHT_API_TENANT_API_KEY=hs-secret-key\nHINDSIGHT_API_EMBEDDINGS_PROVIDER=local\nHINDSIGHT_API_RERANKER_MAX_CANDIDATES=100\n";
const NEXT = [
  "# Written by `veractl render`",
  "HINDSIGHT_API_TENANT_API_KEY=hs-secret-key",
  "HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx",
  "HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID=intfloat/multilingual-e5-small",
  "HINDSIGHT_API_EMBEDDINGS_ONNX_FILE=onnx/model_qint8_avx512_vnni.onnx",
  "HINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS=384",
  "HF_HOME=/home/hindsight/.pg0/huggingface",
  "HINDSIGHT_API_LLM_API_KEY=sk-ant-secret",
  "",
].join("\n");

const ONNX = "onnx:intfloat/multilingual-e5-small:onnx/model_qint8_avx512_vnni.onnx";
const inState = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), "stamp-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

test("the move is the stamp against what was rendered, and only that", () => {
  assert.deepEqual(embeddingMove(LEGACY_EMBEDDING, NEXT), { from: "local:default", to: ONNX });
  assert.equal(embeddingMove(ONNX, NEXT), null, "the same model again (every later update): nothing to move");
  assert.equal(embeddingMove(LEGACY_EMBEDDING, `${LEGACY}HINDSIGHT_API_LLM_MODEL=m2\n`), null, "another setting of the same model");
  assert.equal(embeddingMove(LEGACY_EMBEDDING, null), null, "memory is turned off by this release: nothing starts on the volume");
  assert.ok(embeddingMove(ONNX, NEXT.replace("model_qint8_avx512_vnni.onnx", "model.onnx")), "another file of the same model makes other vectors");
  assert.equal(renderedEmbedding(), ONNX, "what this release renders is what the tests above name");
});

test("a render writes down the model the vectors belong to before it can change it, and refuses a model the stamp does not name", () => inState((state) => {
  // a first render: nothing before it, the vectors will be the model it names
  assert.equal(settleStamp({ state, previousEnv: null, nextEnv: NEXT }), null);
  assert.equal(readStamp(state), ONNX);
  assert.equal(settleStamp({ state, previousEnv: NEXT, nextEnv: NEXT }), null, "and the same again");
  // memory switched off and on: no file, but the stamp is still there
  assert.throws(() => settleStamp({ state, previousEnv: null, nextEnv: LEGACY }), /made by onnx:.* and this release configures local:default.*veractl update/s);
  assert.equal(readStamp(state), ONNX, "a refused render changes nothing");
}));

test("an installation from before the stamp is stamped with what its file named, then refused or moved by the render that names another", () => inState((state) => {
  assert.throws(() => settleStamp({ state, previousEnv: LEGACY, nextEnv: NEXT }), /made by local:default and this release configures onnx/);
  assert.equal(readStamp(state), "local:default", "written first, so a render that fails after the file was written leaves it");
  assert.deepEqual(settleStamp({ state, previousEnv: NEXT, nextEnv: NEXT, allowMove: true }), { from: "local:default", to: ONNX }, "the update's own render: the stamp, not the file, says what the vectors are");
  assert.equal(readStamp(state), "local:default", "and it is not moved by a render");
  writeStamp(state, ONNX);
  assert.equal(settleStamp({ state, previousEnv: NEXT, nextEnv: NEXT, allowMove: true }), null);
}));

test("with an outside database the re-embed is given its URL by name on Hindsight's bridge, and starts no Postgres of the volume's", () => {
  const password = ["s3", "cret"].join("");
  const args = reembedArgs({ image: "i", volume: "vera_hindsight-data", nextEnv: `${NEXT}HINDSIGHT_API_DATABASE_URL=postgresql://app:${password}@db.example.test/memory\n` });
  const line = args.join(" ");
  assert.ok(line.includes("--network vera-memory -e HINDSIGHT_API_DATABASE_URL "), "the name alone: the value is in the docker client's environment");
  assert.ok(!line.includes(password) && !line.includes("db.example.test"));
  assert.ok(args.includes("-v") && line.includes("vera_hindsight-data:/home/hindsight/.pg0"), "the volume still holds the model's cache");
  assert.ok(!args.at(-1).includes("pg_ctl") && args.at(-1).includes("hindsight-admin reembed --all-schemas"));
});

test("the re-embed runs the new settings over the old volume in a container of the image that made the data, with no key", () => {
  const args = reembedArgs({ image: "ghcr.io/x/hindsight:1.2.1@sha256:abc", volume: "vera_hindsight-data", nextEnv: NEXT });
  const line = args.join(" ");
  assert.deepEqual(args.slice(0, 2), ["run", "--rm"]);
  assert.ok(line.includes(`--name ${REEMBED_CONTAINER}`), "named, so a second one cannot start beside a first on the same volume");
  assert.ok(line.includes("-v vera_hindsight-data:/home/hindsight/.pg0"), "the volume where the service mounts it");
  for (const want of ["HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx", "HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID=intfloat/multilingual-e5-small", "HINDSIGHT_API_EMBEDDINGS_ONNX_FILE=onnx/model_qint8_avx512_vnni.onnx", "HINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS=384", "HF_HOME=/home/hindsight/.pg0/huggingface"]) assert.ok(args.includes(want), want);
  assert.ok(!/secret/.test(line), "this container calls no model: it is given neither Hindsight's key nor the memory model's");
  assert.equal(args.filter((a) => a === "-e").length, 6);
  assert.ok(reembedArgs({ image: "i", volume: "v", nextEnv: `${NEXT}\nHF_HUB_OFFLINE=1\n` }).includes("HF_HUB_OFFLINE=1"), "a host whose model came from files stays off the network");
  assert.ok(args.includes(`HINDSIGHT_API_EMBEDDINGS_ONNX_BATCH_SIZE=${REEMBED_ONNX_BATCH}`), "the model takes a few texts a pass: Hindsight's own 32, four calls at once, peaked at 3.3 GB and was killed in 3 GB");
  const at = args.indexOf("--memory");
  assert.deepEqual(args.slice(at, at + 4), ["--memory", REEMBED_MEMORY, "--memory-swap", REEMBED_MEMORY], "a ceiling with no swap beyond it: the container is killed rather than the box made to swap");
  assert.ok(line.includes("--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true"), "as unprivileged as the service");
  assert.deepEqual(args.slice(-5), ["--entrypoint", "sh", "ghcr.io/x/hindsight:1.2.1@sha256:abc", "-c", REEMBED_SCRIPT], "the image the volume was made by, run on the script");
});

test("a re-embed over an outside database checked with verify-full is told where the certificate authorities are, and one over another is not", () => {
  const env = (extra) => `HINDSIGHT_API_DATABASE_URL=postgresql://app@db.example.test/memory\n${extra}`;
  const args = (extra) => reembedArgs({ image: "h:1", volume: "v", nextEnv: env(extra) }).join(" ");
  assert.match(args("PGSSLROOTCERT=/etc/ssl/certs/ca-certificates.crt\n"), / -e HINDSIGHT_API_DATABASE_URL -e PGSSLROOTCERT=\/etc\/ssl\/certs\/ca-certificates\.crt /);
  assert.doesNotMatch(args(""), /PGSSLROOTCERT/);
});

test("the script re-embeds every schema and stops Postgres cleanly even when it failed, and leaves upstream's write guard for the running Hindsight to remove", () => {
  const lines = REEMBED_SCRIPT.split("\n");
  assert.equal(lines[0], "set -eu", "the first failing command ends it, with its status");
  const trap = lines.findIndex((l) => l.startsWith("trap stop_pg EXIT"));
  const embed = lines.findIndex((l) => /^hindsight-admin reembed --all-schemas --batch-size \d+ --concurrency \d+$/.test(l));
  assert.ok(trap > 0 && trap < embed, "the trap is set before the work");
  assert.ok(REEMBED_ONNX_BATCH <= 8 && REEMBED_CONCURRENCY <= 2 && REEMBED_BATCH <= 128, "the bounds the 70,778-memory rehearsal was measured with (1.34 GB anonymous, 2.4 GB with the page cache), not upstream's 32 and four");
  assert.ok(lines[embed].includes(`--batch-size ${REEMBED_BATCH} --concurrency ${REEMBED_CONCURRENCY}`));
  assert.ok(!/--finish/.test(REEMBED_SCRIPT), "no server runs on the new model yet: the guard that refuses one that does not is still wanted");
  assert.match(lines[1], /pg_ctl.* stop -m fast -w/);
  assert.deepEqual(finishArgs(), ["exec", "vera-hindsight", "hindsight-admin", "reembed", "--all-schemas", "--finish"]);
});

test("the room an update needs is twice the volume and a gigabyte, read from two numbers the probe prints", () => {
  assert.equal(spaceNeededKb(2 * 1048576), 5 * 1048576);
  assert.deepEqual(parseSpace("2097152\n83886080\n"), { usedKb: 2097152, availKb: 83886080 });
  assert.deepEqual(parseSpace("noise\n12\n34\n"), { usedKb: 12, availKb: 34 }, "the last two lines");
  assert.equal(parseSpace(""), null);
  assert.equal(parseSpace("12\nabc\n"), null);
});

test("what a person is told: the schemas the re-embed swapped and how many rows it embedded", () => {
  assert.equal(reembedSummary("New embedding model: onnx:x:384\nRe-embedding schema 'public'...\n  public: swapped, 70778 rows embedded\nNext: restart every server\n  public: finished\n"), "public: swapped, 70778 rows embedded; public: finished");
  assert.equal(reembedSummary("boom\n"), "boom");
});

test("a rollback across a re-embed is refused, and one across nothing is not", () => {
  const compose = "services:\n  hindsight:\n    image: ghcr.io/x/hindsight:1.2.1\n";
  const why = rollbackRefusal(compose, compose, { leaving: "1.4.0", reembedded: true });
  assert.match(why, /cannot go back past release 1\.4\.0: it moved Hindsight's embedding model.*wrong memories.*restore a backup.*Nothing was changed/s);
  assert.equal(rollbackRefusal(compose, compose, { leaving: "1.5.0", reembedded: false }), null, "the release after the one that re-embedded is on the new model too");
  assert.match(rollbackRefusal(compose, compose, { leaving: null, reembedded: true }), /past the release that runs now/);
});
