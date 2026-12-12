// LOR-730: what an installation has for omp, read from its environment and the pool's answer for the person: nothing is started and no model is called.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ompState } from "./agent-state.mjs";

const env = { PATH: "/nonexistent" };

test("a person who holds an account of the pool, or an installation that gave omp a key, can have a run; anyone else is told where to get an account", () => {
  const held = ompState({ env, image: true, poolHeld: { claude: false, codex: true } });
  assert.deepEqual([held.state, held.via, held.detail], ["ready", "pool", ""]);
  const keyed = ompState({ env: { ...env, ANTHROPIC_API_KEY: "k" }, image: true, poolHeld: { claude: false, codex: false } });
  assert.deepEqual([keyed.state, keyed.via], ["ready", "key"]);
  const both = ompState({ env: { ...env, ANTHROPIC_API_KEY: "k" }, image: true, poolHeld: { claude: true, codex: false } });
  assert.equal(both.via, "pool", "an account somebody gave is what the run spends, not the installation's key");
  const none = ompState({ env, image: true, poolHeld: { claude: false, codex: false } });
  assert.deepEqual([none.state, none.via, none.signedIn], ["not-signed-in", null, false]);
  assert.match(none.detail, /no account to spend.*Settings, Models and accounts/);
});

test("an installation that does not serve its agents from the pool runs them on keys alone, and says so when it has none", () => {
  assert.match(ompState({ env, image: true }).detail, /does not serve agents from the subscription pool/);
  assert.equal(ompState({ env: { ...env, OPENAI_API_KEY: "k" }, image: true }).state, "ready");
  assert.equal(ompState({ env: { ...env, GEMINI_API_KEY: "  " }, image: true }).state, "not-signed-in", "an empty key is none");
});

test("with no worker image no run can start, whatever the person holds", () => {
  const s = ompState({ env: { ...env, ANTHROPIC_API_KEY: "k" }, image: false, poolHeld: { claude: true, codex: true } });
  assert.deepEqual([s.state, s.installed], ["not-installed", false]);
  assert.match(s.detail, /No worker image.*ASSISTANT_AGENT_IMAGE.*ASSISTANT_AGENT_NETWORK/);
});
