import { test } from "node:test";
import assert from "node:assert/strict";
import { REEMBED_CONTAINER, REEMBED_SCRIPT, embeddingMove, reembedArgs, reembedSummary } from "./reembed.mjs";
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

test("the vectors are moved when the render changes the model, and only then", () => {
  assert.deepEqual(embeddingMove(LEGACY, NEXT), { from: "local:default", to: "onnx:intfloat/multilingual-e5-small:onnx/model_qint8_avx512_vnni.onnx" });
  assert.equal(embeddingMove(NEXT, NEXT), null, "the same model again (every later update): nothing to move");
  assert.equal(embeddingMove(LEGACY, `${LEGACY}HINDSIGHT_API_LLM_MODEL=m2\n`), null, "another setting of the same model");
  assert.equal(embeddingMove(null, NEXT), null, "no Hindsight was rendered before (memory was off): no vectors exist");
  assert.equal(embeddingMove(LEGACY, null), null, "memory is turned off by this release: nothing starts on the volume");
  assert.ok(embeddingMove(NEXT, NEXT.replace("model_qint8_avx512_vnni.onnx", "model.onnx")), "another file of the same model makes other vectors");
});

test("the re-embed runs the new settings over the old volume in a container of the image that made the data, with no key", () => {
  const args = reembedArgs({ image: "ghcr.io/x/hindsight:1.2.1@sha256:abc", volume: "vera_hindsight-data", nextEnv: NEXT });
  const line = args.join(" ");
  assert.deepEqual(args.slice(0, 2), ["run", "--rm"]);
  assert.ok(line.includes(`--name ${REEMBED_CONTAINER}`), "named, so a second one cannot start beside a first on the same volume");
  assert.ok(line.includes("-v vera_hindsight-data:/home/hindsight/.pg0"), "the volume where the service mounts it");
  for (const want of ["HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx", "HINDSIGHT_API_EMBEDDINGS_ONNX_MODEL_ID=intfloat/multilingual-e5-small", "HINDSIGHT_API_EMBEDDINGS_ONNX_FILE=onnx/model_qint8_avx512_vnni.onnx", "HINDSIGHT_API_EMBEDDINGS_ONNX_DIMENSIONS=384", "HF_HOME=/home/hindsight/.pg0/huggingface"]) assert.ok(args.includes(want), want);
  assert.ok(!/secret/.test(line), "this container calls no model: it is given neither Hindsight's key nor the memory model's");
  assert.equal(args.filter((a) => a === "-e").length, 5);
  assert.ok(line.includes("--user 1000:1000 --cap-drop ALL --security-opt no-new-privileges:true"), "as unprivileged as the service");
  assert.deepEqual(args.slice(-5), ["--entrypoint", "sh", "ghcr.io/x/hindsight:1.2.1@sha256:abc", "-c", REEMBED_SCRIPT], "the image the volume was made by, run on the script");
});

test("the script re-embeds every schema, then removes the write guard, and stops Postgres cleanly even when one of them failed", () => {
  const lines = REEMBED_SCRIPT.split("\n");
  assert.equal(lines[0], "set -eu", "the first failing command ends it, with its status");
  const trap = lines.findIndex((l) => l.startsWith("trap stop_pg EXIT"));
  const embed = lines.findIndex((l) => /^hindsight-admin reembed --all-schemas --batch-size \d+ --concurrency \d+$/.test(l));
  const finish = lines.findIndex((l) => l === "hindsight-admin reembed --all-schemas --finish");
  assert.ok(trap > 0 && trap < embed && embed < finish, "the trap is set before the work, and the guard goes only after the swap");
  assert.match(lines[1], /pg_ctl.* stop -m fast -w/);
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
