import { test } from "node:test";
import assert from "node:assert/strict";
import { UsageError, answersFromOptions, askMissing, parseInstallArgs, requireComplete } from "./answers.mjs";

const files = { "/k": "sk-key\n", "/g": "gw-token\n", "/t": "tunnel-token\n", "/p": "pw\n" };
const readFile = (p) => files[p];

test("flags become answers; a secret comes only from a file or the environment, never an argument", () => {
  const parsed = answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "ada@example.test", "--anthropic-api-key-file", "/k", "--admin-password-file", "/p", "--browser-host", "example.com", "--browser-host", "*.example.org", "--features", "full"], {}), {}, readFile);
  assert.equal(parsed.answers.domain, "a.example.test");
  assert.deepEqual(parsed.answers.browserEgress, ["example.com", "*.example.org"]);
  assert.equal(parsed.answers.features, "full");
  assert.deepEqual(parsed.secrets, { anthropicKey: "sk-key", adminPassword: "pw" });
  assert.deepEqual(parsed.missing, []);
  assert.throws(() => parseInstallArgs(["--anthropic-api-key", "sk-x"], {}), /unknown option/, "there is no flag that takes a secret");
  assert.throws(() => parseInstallArgs(["--password", "x"], {}), /unknown option/);
});

test("the environment answers what the flags do not, and an Anthropic address is an answer of its own", () => {
  const parsed = answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "a@example.test", "--anthropic-base-url", "https://g.example.test"], {}), { ANTHROPIC_API_KEY: "from-env", ASSISTANT_ADMIN_PASSWORD: "pw-env" }, readFile);
  assert.equal(parsed.answers.anthropicBaseUrl, "https://g.example.test");
  assert.equal(parsed.secrets.anthropicKey, "from-env");
  assert.equal(parsed.secrets.adminPassword, "pw-env");
  const tunnel = answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "a@example.test", "--ingress", "tunnel", "--tunnel-token-file", "/t"], {}), {}, readFile);
  assert.equal(tunnel.secrets.tunnelToken, "tunnel-token");
});

test("what is missing is named, and --yes-style completion refuses with every problem at once", () => {
  const parsed = answersFromOptions(parseInstallArgs([], {}), {}, readFile);
  assert.deepEqual(parsed.missing, ["domain", "adminEmail"]);
  assert.throws(() => requireComplete(parsed), (e) => e instanceof UsageError && /no value for domain; no value for adminEmail/.test(e.message));
  const bad = answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "nope", "--ingress", "carrier"], {}), {}, readFile);
  assert.throws(() => requireComplete(bad), /access kind "carrier"[\s\S]*admin email "nope"|admin email "nope"[\s\S]*access kind "carrier"/);
  assert.throws(() => parseInstallArgs(["--domain"], {}), /needs a value/);
  assert.throws(() => parseInstallArgs(["--domain", "--yes"], {}), /needs a value/);
});

test("the prompts fill what is missing, asking again on a bad answer", async () => {
  const parsed = answersFromOptions(parseInstallArgs([], {}), {}, readFile);
  const asked = [];
  const replies = ["not a host", "assistant.example.test", "ada@example.test"];
  const orig = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await askMissing(parsed, async (q) => { asked.push(q); return replies.shift(); });
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(parsed.answers.domain, "assistant.example.test");
  assert.equal(parsed.admin.email, "ada@example.test");
  assert.equal(asked.length, 3);
  parsed.missing = [];
  assert.doesNotThrow(() => requireComplete(parsed));
});

test("three bad answers in a row stop the question", async () => {
  const parsed = answersFromOptions(parseInstallArgs([], {}), {}, readFile);
  const orig = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await assert.rejects(askMissing(parsed, async () => "x"), /no usable answer/);
  } finally {
    process.stderr.write = orig;
  }
});

test("--no-memory is a switch that turns memory off whatever the preset says", () => {
  const parsed = answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "a@example.test", "--features", "full", "--no-memory"], {}), {}, readFile);
  assert.equal(parsed.answers.memory, false);
  assert.equal(answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "a@example.test"], {}), {}, readFile).answers.memory, undefined);
});
