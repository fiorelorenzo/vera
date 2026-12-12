import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_LOCALES, CLIENT_LOCALE_ALIASES, normalizeClientLocale } from "./client-locales.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

test("a tag resolves the way the head resolves it, and a tag it has no resource for does not", () => {
  assert.equal(normalizeClientLocale("it-IT"), "it");
  assert.equal(normalizeClientLocale("it_IT"), "it");
  assert.equal(normalizeClientLocale("EN-us"), "en");
  assert.equal(normalizeClientLocale("pt"), "pt-PT");
  assert.equal(normalizeClientLocale("pt-br"), "pt-BR");
  assert.equal(normalizeClientLocale("zh-TW"), "zh-Hant");
  assert.equal(normalizeClientLocale("de-CH"), "de");
  assert.equal(normalizeClientLocale("xx"), undefined);
  assert.equal(normalizeClientLocale(""), undefined);
  assert.equal(normalizeClientLocale(undefined), undefined);
});

// The copy is only as good as its comparison with the file it copies. The fork is a directory of
// this repo, so this always runs.
const forkLocales = join(HERE, "..", "..", "apps", "librechat", "client", "src", "locales", "resolve.ts");
test("the copy matches the fork's locales/resolve.ts", () => {
  const source = readFileSync(forkLocales, "utf8");
  const locales = [...source.match(/export const supportedLocales = \[([\s\S]*?)\] as const;/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual(CLIENT_LOCALES, locales);
  const aliases = Object.fromEntries(
    [...source.match(/const localeAliases[^=]*= \{([\s\S]*?)\n\};/)[1].matchAll(/^\s+'?([a-z-]+)'?: '([^']+)',$/gm)].map((m) => [m[1], m[2]]),
  );
  assert.deepEqual(CLIENT_LOCALE_ALIASES, aliases);
});
