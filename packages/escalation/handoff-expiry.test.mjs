// LOR-652: the line the chat gets when a handoff window ends with no answer. One the person started
// from the browser panel is worded for the panel (the profile's display name, nobody left blocked);
// one the assistant or a worker asked for keeps the wording that says whatever asked is blocked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "handoff-expiry-"));
process.env.HOME = home;
const { expiredLine } = await import("./handoff.mjs");
test.after(() => rmSync(home, { recursive: true, force: true }));

const mount = (name, port, title) => ({
  name,
  title,
  transport: { kind: "stdio", args: ["--browserUrl", `http://127.0.0.1:${port}`] },
});
const tenantOf = (locale) => ({
  locale: { default: locale },
  servers: [
    mount("browser", 9222, { it: "Chrome personale", en: "Personal Chrome" }),
    mount("browser-seaview", 9223, { it: "Chrome Seaview", en: "Seaview Chrome" }),
    { name: "websearch", transport: { kind: "http", url: "https://search.example/mcp" } },
  ],
});
/** What the host's own profile list reports: the profile's name and the port its Chrome listens on. */
const profiles = {
  enabled: true,
  profiles: [
    { name: "personal", cdpUrl: "http://127.0.0.1:9222" },
    { name: "seaview", cdpUrl: "http://127.0.0.1:9223" },
  ],
};
const deps = (locale, listed = profiles) => ({ getTenant: () => tenantOf(locale), listProfiles: async () => listed });

test("a handoff the person started names the profile as the panel does, and blocks nobody", async () => {
  const it = await expiredLine({ profile: "personal", requestedBy: "person" }, deps("it"));
  assert.equal(it, "Il controllo del browser Personale è scaduto senza risposta; lo schermo è chiuso.");
  assert.doesNotMatch(it, /bloccato|`/);

  const en = await expiredLine({ profile: "seaview", requestedBy: "person" }, deps("en"));
  assert.equal(en, "Control of the Seaview browser expired with no answer; the screen is closed.");
  assert.doesNotMatch(en, /blocked|`/);
});

test("a handoff the assistant or a worker asked for keeps the wording that says whatever asked is blocked", async () => {
  for (const requestedBy of ["assistant", "worker:run_1", "unknown", "cli"]) {
    assert.equal(
      await expiredLine({ profile: "personal", requestedBy }, deps("it")),
      "Handoff su `personal` scaduto senza risposta; lo schermo è chiuso. Chi lo aveva richiesto resta bloccato.",
      requestedBy,
    );
    assert.equal(
      await expiredLine({ profile: "personal", requestedBy }, deps("en")),
      "Handoff on `personal` expired with no answer; the screen is closed. Whatever asked for it is blocked.",
      requestedBy,
    );
  }
});

test("a profile the list or the tenant cannot name is said by its own name, never an error", async () => {
  const line = (listed, locale = "it") => expiredLine({ profile: "work", requestedBy: "person" }, deps(locale, listed));
  const own = "Il controllo del browser work è scaduto senza risposta; lo schermo è chiuso.";
  assert.equal(await line(profiles), own, "no profile of that name");
  assert.equal(await line({ enabled: false, reason: "none" }), own, "no browser profiles adapter");
  assert.equal(await line(undefined), own);
  assert.equal(
    await expiredLine(
      { profile: "personal", requestedBy: "person" },
      { getTenant: () => tenantOf("it"), listProfiles: async () => { throw new Error("chrome-profiles unreachable"); } },
    ),
    "Il controllo del browser personal è scaduto senza risposta; lo schermo è chiuso.",
  );
  /** A listed profile whose Chrome no mount of this tenant drives. */
  const stranger = { enabled: true, profiles: [{ name: "work", cdpUrl: "http://127.0.0.1:9999" }] };
  assert.equal(await line(stranger), own);
});

test("a tenant locale the panel has no label for falls back to English", async () => {
  const line = await expiredLine({ profile: "personal", requestedBy: "person" }, deps("de"));
  assert.match(line, /^Control of the Personal browser expired/);
});
