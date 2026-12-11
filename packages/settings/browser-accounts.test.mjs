import test from "node:test";
import assert from "node:assert/strict";
import { accountLabel, accountsOf } from "./browser-accounts.mjs";

test("a service with an email shows the email; a service with any other detail shows its name alone", () => {
  assert.equal(accountLabel("google:lorenzo@example.com"), "Google (lorenzo@example.com)");
  assert.equal(accountLabel("aws"), "AWS");
  assert.equal(accountLabel("linear:acme"), "Linear", "a handle is not an account in words");
  assert.equal(accountLabel("slack:T04D28ARU81"), "Slack", "a workspace id is a number to the person");
  assert.equal(accountLabel("jira:acme.atlassian.net"), "Jira", "a host name is an endpoint");
  assert.equal(accountLabel("search-console:example.com"), "Google Search Console");
  assert.equal(accountLabel("bancobpm:youweb"), "Banco BPM");
  assert.equal(accountLabel("some-new-tool"), "Some New Tool", "an unknown service is its key in words");
  assert.equal(accountLabel("GitHub:octo"), "GitHub", "the key is read case-insensitively");
});

test("an entry that is not shaped like a service is never shown, whatever it says", () => {
  for (const note of ["password in agents-mcp/clients/acme/locize.secret", "/etc/shadow", "https://api.example.com/v1/me", "c_user+xs cookies", "IBAN IT60X0542811101000000123456", ":x", "", "  ", 7, null, { a: 1 }]) {
    assert.equal(accountLabel(note), null, JSON.stringify(note));
  }
  // The shape is checked on the key, so a note hiding behind a colon shows at most the key it starts with.
  assert.equal(accountLabel("github:password in agents-mcp/x.secret"), "GitHub");
});

test("accountsOf keeps the listing's order, drops repeats and non-entries, and answers [] for anything but a list", () => {
  assert.deepEqual(accountsOf(["google:a@example.com", "github:octo", "github:other", "google:b@example.com", "google:a@example.com", "/bad path", 3]), [
    { label: "Google (a@example.com)", host: "google.com" },
    { label: "GitHub", host: "github.com" },
    { label: "Google (b@example.com)", host: "google.com" },
  ]);
  assert.deepEqual(accountsOf(["locize:acme", "bancobpm:youweb", "slack:T04D28ARU81"]).map((a) => a.host), [null, null, null], "a service that is not one site has no logo to look up, a bank included");
  assert.deepEqual(accountsOf([]), []);
  assert.deepEqual(accountsOf(undefined), []);
  assert.deepEqual(accountsOf("google:a@example.com"), []);
});
