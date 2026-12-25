import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { INSTALL_USAGE, UsageError, answersFromOptions, askMissing, parseInstallArgs, requireComplete } from "./answers.mjs";
import { checkAnswers } from "./scaffold.mjs";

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
  const parsed = answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "a@example.test", "--anthropic-base-url", "https://g.example.test"], {}), { ANTHROPIC_API_KEY: "from-env", VERA_ADMIN_PASSWORD: "pw-env" }, readFile);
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
  const replies = ["not a host", "vera.example.test", "ada@example.test"];
  const orig = process.stderr.write;
  process.stderr.write = () => true;
  try {
    await askMissing(parsed, async (q) => { asked.push(q); return replies.shift(); });
  } finally {
    process.stderr.write = orig;
  }
  assert.equal(parsed.answers.domain, "vera.example.test");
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

test("--auth oidc: the provider, its domains and its client become the sign-in answers; the client comes only from a file or the environment", () => {
  const argv = ["--domain", "a.example.test", "--admin-email", "ada@example.test", "--auth", "oidc", "--oidc-provider", "entra", "--oidc-tenant-id", "11111111-2222-3333-4444-555555555555", "--allowed-domain", "example.test", "--allowed-domain", "example.org", "--oidc-client-id-file", "/ci", "--join-policy", "domain", "--oidc-label", "Entra"];
  const parsed = answersFromOptions(parseInstallArgs(argv, {}), { OIDC_CLIENT_SECRET: "from-env" }, (p) => ({ "/ci": "the-client-id\n" })[p]);
  assert.deepEqual(parsed.answers.auth, { kind: "oidc", provider: "entra", tenantId: "11111111-2222-3333-4444-555555555555", allowedDomains: ["example.test", "example.org"], joinPolicy: "domain", label: "Entra" });
  assert.deepEqual(parsed.secrets, { oidcClientId: "the-client-id", oidcClientSecret: "from-env" });
  assert.doesNotThrow(() => requireComplete(parsed));
  assert.throws(() => parseInstallArgs(["--oidc-client-secret", "x"], {}), /unknown option/, "there is no flag that takes the secret itself");
});

test("company sign-in is refused, each problem named, when the provider is incomplete or the owner could not sign in", () => {
  const check = (extra) => () => requireComplete(answersFromOptions(parseInstallArgs(["--domain", "a.example.test", "--admin-email", "ada@example.test", ...extra], {}), {}, readFile));
  assert.throws(check(["--auth", "oidc"]), /provider "" is not one of google, entra, generic[\s\S]*at least one allowed email domain/);
  assert.throws(check(["--oidc-provider", "generic", "--allowed-domain", "example.test"]), /provider generic needs the provider's issuer/);
  assert.throws(check(["--oidc-provider", "generic", "--oidc-issuer", "http://idp.example.test", "--allowed-domain", "example.test"]), /must be an https address/);
  assert.throws(check(["--oidc-provider", "entra", "--allowed-domain", "example.test"]), /entra needs the directory/);
  assert.throws(check(["--oidc-provider", "entra", "--oidc-tenant-id", "contoso.onmicrosoft.com", "--allowed-domain", "example.test"]), /is not a directory \(tenant\) id: use the GUID/);
  assert.throws(check(["--oidc-provider", "google", "--oidc-issuer", "https://x.example.test", "--allowed-domain", "example.test"]), /fixed issuer/);
  assert.throws(check(["--oidc-provider", "google", "--allowed-domain", "other.example.org"]), /the first admin ada@example\.test is the owner and signs in through the provider, so their domain must be one of the allowed domains \(other\.example\.org\)/);
  assert.throws(check(["--allowed-domain", "example.test"]), /need --auth oidc/);
  assert.throws(check(["--auth", "saml"]), /--auth saml: it is email or oidc/);
  assert.throws(check(["--auth", "email", "--oidc-provider", "google"]), /contradict/);
  assert.doesNotThrow(check(["--oidc-provider", "google", "--allowed-domain", "example.test"]));
});

test("--ingress private takes the address, the port and each --trusted-proxy", () => {
  const parsed = parseInstallArgs(["--domain", "vera.example.test", "--ingress", "private", "--listen-address", "10.0.1.5", "--listen-port", "8080", "--trusted-proxy", "10.0.0.0/24", "--trusted-proxy", "10.0.2.0/24", "--admin-email", "a@example.test"], {});
  assert.deepEqual(answersFromOptions(parsed, {}, () => "").answers.ingress, { kind: "private", address: "10.0.1.5", port: 8080, trustedProxies: ["10.0.0.0/24", "10.0.2.0/24"] });
});

test("the CLI page names every option `veractl install --help` does", () => {
  const page = readFileSync(new URL("../../docs/cli.md", import.meta.url), "utf8");
  const section = page.slice(page.indexOf("## `install`"), page.indexOf("## `render"));
  const named = new Set(section.match(/--[a-z][a-z-]*/g));
  assert.deepEqual([...new Set(INSTALL_USAGE.match(/--[a-z][a-z-]*/g))].filter((option) => !named.has(option)), []);
});

test("--listen-address is repeatable for acme, one IPv4 and one IPv6, and refused where it means nothing", () => {
  const parsed = parseInstallArgs(["--domain", "vera.example.test", "--admin-email", "a@example.test", "--listen-address", "203.0.113.5", "--listen-address", "2001:db8::5"], {});
  assert.deepEqual(answersFromOptions(parsed, {}, () => "").answers.ingress, { kind: "acme", address: ["203.0.113.5", "2001:db8::5"] });
  const problems = (ingress) => checkAnswers({ domain: "vera.example.test", adminEmail: "a@example.test", ingress }).join("\n");
  assert.equal(problems({ kind: "acme", address: ["203.0.113.5", "2001:db8::5"] }), "");
  assert.equal(problems({ kind: "acme", address: "10.0.1.5" }), "");
  assert.match(problems({ kind: "acme", address: ["203.0.113.5", "203.0.113.6"] }), /one IPv4 and one IPv6/);
  assert.match(problems({ kind: "acme", address: ["203.0.113.5", "2001:db8::5", "203.0.113.6"] }), /one address, or one IPv4/);
  for (const address of ["0.0.0.0", "::", "vera.example.test"]) assert.match(problems({ kind: "acme", address }), /not an address of this machine/, address);
  assert.match(problems({ kind: "internal", address: "10.0.1.5" }), /only makes sense with access kind acme or private/);
  assert.match(problems({ kind: "private", address: ["10.0.1.5", "10.0.1.6"], trustedProxies: ["10.0.0.0/24"] }), /needs a private address/);
});

test("--apps-host names the second name, and is refused where it would do nothing", () => {
  const parsed = parseInstallArgs(["--domain", "vera.example.test", "--admin-email", "a@example.test", "--apps-host", "views.example.test"], {});
  assert.equal(answersFromOptions(parsed, {}, () => "").answers.ingress.appsHost, "views.example.test");
  assert.match(checkAnswers({ domain: "vera.example.test", ingress: { kind: "tunnel", appsHost: "views.example.test" } }).join("\n"), /behind a tunnel/);
  assert.match(checkAnswers({ domain: "vera.example.test", ingress: { kind: "acme", appsHost: "vera.example.test" } }).join("\n"), /other than the domain/);
});
