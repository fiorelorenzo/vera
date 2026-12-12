// LOR-825: which service a connector is, and so which official mark it wears: by catalog entry, then by the host of its address, then by its hosted kind.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { svgProblem } from "../../../render/brand/svg-safety.mjs";
import { HOSTED_KINDS } from "../../../tenant/hosted-servers.mjs";
import { ID, catalog } from "./index.mjs";
import { ENTRIES } from "./entries.mjs";
import { MARKS, markById, markFor, markOfHost, markOfKind } from "./marks.mjs";

const https = (url, extra = {}) => ({ name: "x", transport: { kind: "streamable-http", url }, auth: { kind: "oauth" }, ...extra });
const file = (id) => readFileSync(new URL(`./logos/${id}.svg`, import.meta.url), "utf8");

test("every mark is a plain drawing in the one tile format, has a name, https sources and a file of its own", () => {
  const ids = new Set();
  for (const mark of MARKS) {
    assert.match(mark.id, ID);
    assert.ok(!ids.has(mark.id), `${mark.id} twice`);
    ids.add(mark.id);
    assert.ok(mark.name.length > 0);
    assert.ok(mark.sources.length > 0 && mark.sources.every((source) => /^https:\/\//.test(source)), `${mark.id} names where its artwork came from`);
    const svg = file(mark.id);
    assert.equal(svgProblem(svg), null, mark.id);
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="10" fill="#FFFFFF"\/>/, `${mark.id} is on the white tile`);
  }
  for (const entry of ENTRIES) assert.ok(markById(entry.id) ?? markOfKind(entry.auth.hosted), `catalog entry ${entry.id} has a mark`);
});

test("no domain and no hosted kind belongs to two marks, and every hosted kind of the product has its service's mark", () => {
  const domains = MARKS.flatMap((mark) => mark.hosts);
  assert.deepEqual(domains, [...new Set(domains)]);
  const kinds = MARKS.flatMap((mark) => mark.kinds);
  assert.deepEqual(kinds, [...new Set(kinds)]);
  for (const kind of HOSTED_KINDS) assert.ok(markOfKind(kind), kind);
  assert.deepEqual([markOfKind("google-workspace").id, markOfKind("openwa").id, markOfKind("telegram").id], ["google", "whatsapp", "telegram"]);
});

test("a known service is recognised by the host of its address, whatever the subdomain", () => {
  for (const [host, id] of [
    ["mcp.slack.com", "slack"],
    ["slack.com", "slack"],
    ["mcp.atlassian.com", "atlassian"],
    ["mcp.linear.app", "linear"],
    ["mcp.stripe.com", "stripe"],
    ["acme.mcp.eu.chargebee.com", "chargebee"],
    ["api.wisprflow.ai", "wisprflow"],
    ["mcp.notion.com", "notion"],
    ["api.githubcopilot.com", "github"],
    ["mcp.sentry.dev", "sentry"],
    ["mcp.asana.com", "asana"],
    ["mcp.clickup.com", "clickup"],
    ["mcp.monday.com", "monday"],
    ["mcp.neon.tech", "neon"],
    ["mcp.supabase.com", "supabase"],
    ["mcp.context7.com", "context7"],
    ["MCP.Linear.App", "linear"],
  ]) assert.equal(markOfHost(host)?.id, id, host);
});

test("a host that only carries a service's name is not that service", () => {
  for (const host of ["slack.com.crm.example.com", "notslack.com", "slack.example.com", "mcp.linear.app.evil.example", "example.com", "linear.apps", "", "localhost", "127.0.0.1"]) assert.equal(markOfHost(host), null, host);
  assert.equal(markOfHost(undefined), null);
});

test("the order: the catalog entry a server exactly is, then the service at its address, then its hosted kind", () => {
  const linear = catalog.get("linear");
  assert.equal(markFor(https("https://mcp.crm.example.com/mcp"), linear), "linear", "an entry decides before any address does");
  assert.equal(markFor(https("https://mcp.stripe.com/", { hosted: { kind: "openwa" } })), "stripe", "an address decides before a hosted kind");
  assert.equal(markFor({ name: "openwa", transport: { kind: "streamable-http", url: "http://127.0.0.1:2785/mcp" }, hosted: { kind: "openwa" } }), "whatsapp", "a hosted kind answers where the address is the installation's own");
  assert.equal(markFor({ name: "telegram", transport: { kind: "streamable-http", url: "http://127.0.0.1:2786/mcp" }, hosted: { kind: "telegram" } }), "telegram");
  assert.equal(markFor(https("https://mcp.crm.example.com/mcp")), null, "a service the product knows nothing of is not guessed");
  assert.equal(markFor({ name: "hindsight", transport: { kind: "streamable-http", url: "http://127.0.0.1:8300/mcp" } }), null);
  assert.equal(markFor(https("http://mcp.slack.com/mcp")), null, "an address that is not https is no service's");
  assert.equal(markFor({ name: "broken", transport: { url: "not a url" } }), null);
});

test("a Google account of the catalog wears Google's four-colour G, by its entry, and the catalog entry's logo is the same", () => {
  const entry = catalog.get("google-workspace");
  const server = catalog.serverFor(entry, { name: "gws-sam", email: "sam@example.com" });
  assert.equal(catalog.match(server), "google-workspace");
  assert.equal(catalog.logoOf(server).bytes.toString("utf8"), file("google"));
  assert.equal(catalog.logo("google-workspace").bytes.toString("utf8"), file("google"));
  for (const colour of ["#4285F4", "#34A853", "#FBBC05", "#EA4335"]) assert.match(file("google"), new RegExp(colour, "i"));
});

test("a connector called Jira at Atlassian's address wears Jira's mark, any other Atlassian address the Atlassian mark", () => {
  const url = "https://mcp.atlassian.com/v2/mcp";
  assert.equal(markFor(https(url, { name: "jira" })), "jira");
  assert.equal(markFor(https(url, { name: "work", title: "Jira (acme)" })), "jira");
  assert.equal(markFor(https(url, { name: "work", title: { en: "Jira", it: "Jira" } })), "jira");
  assert.equal(markFor(https(url, { name: "atlassian" })), "atlassian");
  assert.equal(markFor(https(url, { name: "jiraffe-zoo" })), "atlassian", "a word, not a substring");
  assert.equal(markFor(https(url, { name: "jira" }), catalog.get("atlassian")), "jira", "also for the catalog entry");
  assert.equal(markFor(https("https://mcp.slack.com/mcp", { name: "jira" })), "slack", "only an address that serves Jira is narrowed to it");
});

test("what the live tenant has: every connector of its shape resolves to a mark of its own", () => {
  const live = [
    ["whatsapp", { name: "openwa", transport: { url: "http://127.0.0.1:2785/mcp" }, hosted: { kind: "openwa" } }, "whatsapp"],
    ["telegram", { name: "telegram", transport: { url: "http://127.0.0.1:2786/mcp" }, hosted: { kind: "telegram" } }, "telegram"],
    ["google", { name: "gws-sam", transport: { url: "http://127.0.0.1:8771/mcp" }, hosted: { kind: "google-workspace" } }, "google"],
    ["slack", https("https://mcp.slack.com/mcp"), "slack"],
    ["jira", https("https://mcp.atlassian.com/v2/mcp", { name: "jira" }), "jira"],
    ["wisprflow", https("https://api.wisprflow.ai/connect/mcp"), "wisprflow"],
    ["chargebee", https("https://acme-test.mcp.eu.chargebee.com/v1/mcp", { auth: { kind: "header" } }), "chargebee"],
    ["stripe", https("https://mcp.stripe.com/", { auth: { kind: "header" } }), "stripe"],
    ["linear", https("https://mcp.linear.app/mcp", { auth: { kind: "header" } }), "linear"],
  ];
  for (const [what, server, id] of live) {
    assert.equal(markFor(server), id, what);
    assert.ok(catalog.logoOf(server), `${what} has a file`);
  }
  assert.equal(catalog.logoOf(https("https://crm.client.example/mcp")), null, "a client's own site is for its favicon, not for a mark");
});

test("LOR-935: a browser mount wears Chrome's mark whatever the profile is called, and a server that only has the word in its name does not", () => {
  const mount = (name) => ({ name, transport: { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-shim.mjs"] } });
  for (const name of ["browser", "browser-studio", "browser-acme_2"]) {
    assert.equal(markFor(mount(name)), "chrome", name);
    assert.ok(catalog.logoOf(mount(name)), `${name} has a file`);
  }
  for (const name of ["browserless", "my-browser", "browser studio"]) assert.equal(markFor(mount(name)), null, name);
  assert.equal(markFor(https("https://mcp.slack.com/mcp", { name: "browser" })), "chrome", "what a server is by kind decides before its address");
});

test("LOR-935: Intercom, Wix, Discord and Svelte are recognised by their address", () => {
  for (const [host, id] of [
    ["mcp.intercom.com", "intercom"],
    ["mcp.eu.intercom.com", "intercom"],
    ["mcp.wix.com", "wix"],
    ["discord.com", "discord"],
    ["mcp.svelte.dev", "svelte"],
  ]) {
    assert.equal(markOfHost(host)?.id, id, host);
    assert.ok(catalog.logoOf(https(`https://${host}/mcp`)), `${host} has a file`);
  }
  for (const host of ["wix.com.example.com", "mydiscord.com", "svelte.dev.example"]) assert.equal(markOfHost(host), null, host);
});

test("LOR-935: a local process that bridges to a remote address is judged by that address, and one started from a service's package by the package", () => {
  const local = (args, extra = {}) => ({ name: "x", transport: { kind: "stdio", command: "npx", args }, ...extra });
  assert.equal(markFor(local(["-y", "mcp-remote", "https://mcp.wix.com/sse"])), "wix");
  assert.equal(markFor(local(["-y", "wix-mcp-remote@latest", "--url", "https://example.com/x"])), "wix", "the package decides where the address is no service's");
  assert.equal(markFor(local(["-y", "wix-mcp-remote"])), "wix");
  assert.equal(markFor(local(["-y", "@sveltejs/mcp@1.2.3"])), "svelte");
  assert.equal(markFor(local(["-y", "@sveltejs/mcp"])), "svelte");
  assert.equal(markFor(local(["-y", "mcp-remote", "http://mcp.wix.com/sse"])), null, "an address that is not https is no service's");
  assert.equal(markFor(local(["-y", "not-wix-mcp-remote"])), null);
  assert.equal(markFor({ name: "x", transport: { kind: "streamable-http", url: "http://127.0.0.1:1/mcp", args: ["wix-mcp-remote"] } }), null, "only a local process has a package");
});

test("LOR-935: the installation's own tools have no mark: the page draws an icon of its own for them", () => {
  const own = (name, extra = {}) => ({ name, transport: { kind: "streamable-http", url: "http://127.0.0.1:8319/mcp" }, ...extra });
  for (const server of [own("dispatch"), own("pages"), own("skills"), own("artifacts"), own("watch"), own("websearch"), own("team-memory", { memory: "group" }), own("notes", { memory: "personal" })]) {
    assert.equal(markFor(server), null, server.name);
    assert.equal(catalog.logoOf(server), null, server.name);
  }
});
