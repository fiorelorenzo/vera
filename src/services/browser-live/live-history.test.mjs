// LOR-602: the history of a tab and the way the panel names a tab and a profile, as a table.
import { test } from "node:test";
import assert from "node:assert/strict";
import { HISTORY_MAX, cleanLine, hostOnly, looksLikeToken, mapHistory, profileLabel, publicUrl, tabTitle } from "./live-history.mjs";

const entry = (n) => ({ id: n, url: `https://site.example/p${n}`, title: `Page ${n}` });

test("an address is the origin and the path: no query, fragment or credentials", () => {
  assert.equal(publicUrl("https://user:secret@console.example.com/billing/invoices?token=abc&x=1#frag"), "https://console.example.com/billing/invoices");
  assert.equal(publicUrl("http://localhost:3080/c/new?a=b"), "http://localhost:3080/c/new");
  assert.equal(publicUrl("https://example.com"), "https://example.com/");
  assert.equal(publicUrl("chrome://newtab/"), "chrome://newtab/");
  assert.equal(publicUrl("about:blank"), "about:blank");
});

test("a scheme that is not a page keeps nothing but its name, and garbage is empty", () => {
  assert.equal(publicUrl("data:text/html,<script>secret</script>"), "data:");
  assert.equal(publicUrl("javascript:alert(1)"), "javascript:");
  assert.equal(publicUrl("blob:https://example.com/uuid"), "blob:");
  assert.equal(publicUrl("not a url"), "");
  assert.equal(publicUrl(undefined), "");
});

test("a title is one printable line; one Chrome made up from the address is replaced by the site", () => {
  assert.equal(cleanLine("  Billing \u0000\n\u2028 Invoices  "), "Billing Invoices");
  assert.equal(cleanLine("x".repeat(500)).length, 120);
  assert.equal(tabTitle("Billing · Invoices", "https://console.example.com/billing?token=abc"), "Billing · Invoices");
  assert.equal(tabTitle("", "https://console.example.com/billing?token=abc"), "console.example.com/billing");
  assert.equal(tabTitle("console.example.com/billing?token=abc", "https://console.example.com/billing?token=abc"), "console.example.com/billing");
  assert.equal(tabTitle("https://console.example.com/x?token=abc", "https://console.example.com/x?token=abc"), "console.example.com/x");
});

test("the history is the steps in order with the current one marked and the forward ones after it", () => {
  const answer = { currentIndex: 2, entries: [entry(1), entry(2), entry(3), entry(4)] };
  assert.deepEqual(mapHistory(answer), {
    current: 2,
    entries: [
      { title: "Page 1", url: "https://site.example/p1" },
      { title: "Page 2", url: "https://site.example/p2" },
      { title: "Page 3", url: "https://site.example/p3" },
      { title: "Page 4", url: "https://site.example/p4" },
    ],
  });
});

test("a long history is cut to a window that keeps the current step and its neighbours", () => {
  const entries = Array.from({ length: 100 }, (_, i) => entry(i));
  const atEnd = mapHistory({ currentIndex: 99, entries });
  assert.equal(atEnd.entries.length, HISTORY_MAX);
  assert.equal(atEnd.entries[atEnd.current].title, "Page 99");
  const inMiddle = mapHistory({ currentIndex: 50, entries });
  assert.equal(inMiddle.entries.length, HISTORY_MAX);
  assert.equal(inMiddle.entries[inMiddle.current].title, "Page 50");
  assert.ok(inMiddle.current > 5 && inMiddle.current < HISTORY_MAX - 5, "neighbours on both sides");
  const atStart = mapHistory({ currentIndex: 0, entries });
  assert.equal(atStart.current, 0);
});

test("a history in a shape Chrome does not send is null, never a guess", () => {
  assert.equal(mapHistory(undefined), null);
  assert.equal(mapHistory({ currentIndex: 3, entries: [entry(1)] }), null);
  assert.equal(mapHistory({ currentIndex: -1, entries: [entry(1)] }), null);
  assert.equal(mapHistory({ currentIndex: 0, entries: [] }), null);
  assert.equal(mapHistory({ currentIndex: "0", entries: [entry(1)] }), null);
});

test("a history entry with a secret in its address shows none of it", () => {
  const out = mapHistory({ currentIndex: 0, entries: [{ url: "https://login.example/cb?code=SECRET#id_token=SECRET2", title: "" }] });
  assert.equal(JSON.stringify(out).includes("SECRET"), false);
  assert.equal(out.entries[0].title, "login.example/cb");
});

test("a chip is the mount's title without the word Chrome", () => {
  assert.equal(profileLabel("Chrome personale"), "Personale");
  assert.equal(profileLabel("Personal Chrome"), "Personal");
  assert.equal(profileLabel("Studio Chrome"), "Studio");
  assert.equal(profileLabel("Chrome Outpost"), "Outpost");
  assert.equal(profileLabel("Chrome", "work"), "Work");
  assert.equal(profileLabel(undefined, "acme"), "Acme");
});

test("a chip drops the words that only joined Chrome to the name, and keeps a name's own", () => {
  assert.equal(profileLabel("Chrome di Alice"), "Alice");
  assert.equal(profileLabel("Alice's Chrome"), "Alice");
  assert.equal(profileLabel("Alice’s Chrome"), "Alice");
  assert.equal(profileLabel("James' Chrome"), "James");
  assert.equal(profileLabel("Chrome per il lavoro"), "Lavoro");
  assert.equal(profileLabel("Chrome for work"), "Work");
  assert.equal(profileLabel("The Studio Chrome"), "Studio");
  assert.equal(profileLabel("Chrome dell'ufficio"), "Ufficio");
  assert.equal(profileLabel("Chrome del team di Alice"), "Team di Alice");
  assert.equal(profileLabel("Chrome Da Vinci"), "Da Vinci", "a capital inside the title is a name's");
  assert.equal(profileLabel("Chrome D'Angelo"), "D'Angelo");
  assert.equal(profileLabel("Alice's work Chrome"), "Alice's work", "only the word in front of Chrome loses its possessive");
  assert.equal(profileLabel("Il mio Chrome", "main"), "Il mio Chrome", "no name left: the title stays whole");
  assert.equal(profileLabel("My Chrome", "main"), "My Chrome");
  assert.equal(profileLabel("The Chrome", "work"), "Work", "nothing left: the mount's name");
  assert.equal(profileLabel("Personal browser"), "Personal browser", "a title without Chrome is not touched");
});

test("a path segment that looks like a token is dropped; a plain slug and a short id stay", () => {
  assert.equal(publicUrl("https://x.example/reset/dGhpcy1pcy1hLXRva2VuLTEyMzQ1Njc4OTA/now"), "https://x.example/reset/…/now");
  assert.equal(publicUrl("https://x.example/d/1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms"), "https://x.example/d/…");
  assert.equal(publicUrl("https://x.example/v/0123456789abcdef0123456789abcdef"), "https://x.example/v/…");
  assert.equal(publicUrl("https://x.example/blog/how-to-set-up-your-account-in-five-minutes"), "https://x.example/blog/how-to-set-up-your-account-in-five-minutes");
  assert.equal(publicUrl("https://x.example/orders/12345"), "https://x.example/orders/12345");
  assert.equal(looksLikeToken("AbCdEfGhIjKlMnOpQrSt"), true);
  assert.equal(looksLikeToken("short-Token1"), false);
});

test("only the site of an address, and a hidden step keeps its place with a fixed title", () => {
  assert.equal(hostOnly("https://vault.example.com:8443/a/b?c=d#e"), "https://vault.example.com:8443/");
  assert.equal(hostOnly("chrome://settings/passwords"), "chrome://settings");
  assert.equal(hostOnly("file:///home/u/x"), "file:");
  assert.equal(hostOnly("nonsense"), "");
  const out = mapHistory({ currentIndex: 0, entries: [{ url: "https://bank.example/a?b", title: "Balance 1,234" }] }, 30, () => true);
  assert.deepEqual(out.entries, [{ title: "Hidden page", url: "https://bank.example/" }]);
});

test("a blank step (about:blank, the new-tab page, no address) is a blank step even when the denial would hide it (LOR-656)", () => {
  const notWeb = ({ url }) => !/^https?:/.test(String(url));
  const answer = {
    currentIndex: 1,
    entries: [
      { id: 1, url: "about:blank", title: "about:blank" },
      { id: 2, url: "https://a.example.com/x", title: "X" },
      { id: 3, url: "chrome://newtab/", title: "New Tab" },
      { id: 4, url: "chrome://settings/passwords", title: "Passwords" },
    ],
  };
  const { entries } = mapHistory(answer, undefined, notWeb);
  assert.deepEqual(entries.map((e) => [e.title, e.url]), [["", ""], ["X", "https://a.example.com/x"], ["", ""], ["Hidden page", "chrome://settings"]]);
});
