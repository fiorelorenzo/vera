// LOR-571: text a tenant gives in several languages. The helper, the schema's refusals, and what
// each renderer writes for a tenant that lists two languages, against the same tenant listing one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { loadTenant, TenantSchema } from "../tenant/tenant.mjs";
import { isTextMap, isTranslated, textIn, textsOf, tenantTextsOf } from "./tenant-text.mjs";
import { renderLegal, legalPage, legalSources } from "./render-legal.mjs";
import { renderLibrechat } from "./render-librechat.mjs";
import { renderEnv } from "./render-env.mjs";
import { renderBrand } from "./brand/render-brand.mjs";
import { renderAvatars } from "./brand/render-avatars.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

const WELCOME = { it: "Ciao, due righe e ricordo quello che mi dici.", en: "Hi, two lines and I remember what you tell me." };
const FOOTER = { it: "Aria · assistente", en: "Aria · assistant" };
const PWA_DESCRIPTION = { it: "Memoria, agenda, deleghe.", en: "Memory, calendar, delegation." };

/** The homebase fixture as the plain object `tenant.yaml` parses to. */
function rawFixture() {
  return parseYaml(readFileSync(join(HERE, "..", "tenant", "tenant.homebase.fixture.yaml"), "utf8"));
}

/** The same tenant listing Italian and English, with every translatable field given in both. */
function bilingualRaw() {
  const raw = rawFixture();
  raw.locale = { default: "it-IT", supported: ["it", "en"] };
  raw.welcome = { ...WELCOME };
  raw.footer = { ...FOOTER };
  raw.brand.pwa = { ...raw.brand.pwa, name: { it: "Aria", en: "Aria (assistant)" }, shortName: { it: "Aria", en: "Aria" }, description: { ...PWA_DESCRIPTION } };
  raw.voices[0].label = { it: "Aria", en: "Aria, in English" };
  raw.voices[0].description = { it: "Memoria e agenda.", en: "Memory and calendar." };
  raw.legal = {
    privacy: { it: "legal/it/privacy.md", en: "legal/en/privacy.md" },
    terms: { it: "legal/it/terms.md", en: "legal/en/terms.md" },
  };
  return raw;
}

const PLACEHOLDER_LOGO = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>\n`;

/** Writes `raw` as `tenant.yaml` plus a fixture file at every legal path and every logo, and returns the directory. */
function tenantDirFor(raw) {
  const dir = mkdtempSync(join(tmpdir(), "tenant-text-test-"));
  writeFileSync(join(dir, "tenant.yaml"), stringifyYaml(raw));
  for (const [kind, heading] of [["privacy", "Privacy"], ["terms", "Terms"]]) {
    const files = raw.legal[kind];
    for (const [tag, file] of typeof files === "string" ? [["", files]] : Object.entries(files)) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), `# ${heading} ${tag}\n\nThe ${kind} text${tag ? ` in ${tag}` : ""}.\n`);
    }
  }
  const logos = [...raw.voices.filter((voice) => voice.avatar.kind === "logo").map((voice) => voice.avatar.logo), ...(raw.brand.mark.kind === "logo" ? [raw.brand.mark.logo] : [])];
  for (const logo of logos) {
    mkdirSync(dirname(join(dir, logo)), { recursive: true });
    writeFileSync(join(dir, logo), PLACEHOLDER_LOGO);
  }
  return dir;
}

/** Loads `raw` from a temp directory, runs `body(tenant, dir)` and removes the directory once it is done (an async body included). */
function withTenant(raw, body) {
  const dir = tenantDirFor(raw);
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  let result;
  try {
    result = body(loadTenant(dir), dir);
  } catch (error) {
    cleanup();
    throw error;
  }
  if (typeof result?.then !== "function") {
    cleanup();
    return result;
  }
  return result.finally(cleanup);
}

const issuesAt = (raw, ...path) => {
  const result = TenantSchema.safeParse(raw);
  assert.equal(result.success, false, "expected the tenant to be refused");
  return result.error.issues.filter((issue) => path.every((segment, index) => issue.path[index] === segment));
};

// --- the helper -----------------------------------------------------------------------------

test("a string is the default language's text for every reader", () => {
  const tenant = { locale: { default: "it-IT", supported: ["it", "en"] } };
  assert.equal(textIn(tenant, "Ciao"), "Ciao");
  assert.equal(textIn(tenant, "Ciao", "en"), "Ciao");
  assert.deepEqual([...textsOf(tenant, "Ciao")], [["it", "Ciao"]]);
  assert.equal(isTranslated(tenant, "Ciao"), false);
  assert.equal(isTextMap("Ciao"), false);
});

test("a map answers each language's own text, a regional tag as its language, and the default for a language it lacks", () => {
  const tenant = { locale: { default: "it-IT", supported: ["it", "en", "fr"] } };
  const map = { "it-IT": "Ciao", en: "Hello" };
  assert.equal(textIn(tenant, map), "Ciao");
  assert.equal(textIn(tenant, map, "it"), "Ciao");
  assert.equal(textIn(tenant, map, "en-US"), "Hello");
  assert.equal(textIn(tenant, map, "fr"), "Ciao");
  assert.deepEqual([...textsOf(tenant, { en: "Hello", it: "Ciao" })], [["it", "Ciao"], ["en", "Hello"]]);
  assert.equal(isTranslated(tenant, map), true);
  assert.equal(isTranslated(tenant, { it: "Ciao" }), false);
});

// --- the schema -----------------------------------------------------------------------------

test("a tenant that writes every field as a string loads exactly as it did", () => {
  const raw = rawFixture();
  const result = TenantSchema.safeParse(raw);
  assert.equal(result.success, true);
  assert.equal(result.data.welcome, raw.welcome);
  assert.equal(result.data.footer, raw.footer);
  assert.equal(result.data.voices[0].label, raw.voices[0].label);
  assert.equal(result.data.legal.privacy, raw.legal.privacy);
  assert.equal(result.data.brand.pwa.description, undefined);
});

test("a tenant that lists two languages and translates every field loads", () => {
  const result = TenantSchema.safeParse(bilingualRaw());
  assert.equal(result.success, true, result.error?.message);
  assert.deepEqual(result.data.welcome, WELCOME);
});

test("a map may hold only the default language", () => {
  const raw = bilingualRaw();
  raw.welcome = { it: "Ciao" };
  assert.equal(TenantSchema.safeParse(raw).success, true);
});

test("a key that is not one of the tenant's supported languages is refused, naming the field and the key", () => {
  for (const [field, set] of [
    ["welcome", (raw) => (raw.welcome = { it: "Ciao", fr: "Bonjour" })],
    ["footer", (raw) => (raw.footer = { it: "Aria", fr: "Aria" })],
    ["voices", (raw) => (raw.voices[0].label = { it: "Aria", fr: "Aria" })],
    ["brand", (raw) => (raw.brand.pwa.description = { it: "Ciao", fr: "Bonjour" })],
  ]) {
    const raw = bilingualRaw();
    set(raw);
    const [issue] = issuesAt(raw, field);
    assert.ok(issue, `${field}: no issue`);
    assert.equal(issue.path.at(-1), "fr");
    assert.match(issue.message, /"fr" is not in locale\.supported \(it, en\)/);
  }
});

test("a server title takes both forms, in the languages the tenant supports, and only what the head accepts", () => {
  const raw = bilingualRaw();
  const mount = raw.servers.find((server) => server.name === "browser");
  mount.title = { it: "Chrome personale", en: "Personal Chrome" };
  assert.equal(TenantSchema.safeParse(raw).success, true);
  mount.title = "Chrome personale";
  assert.equal(TenantSchema.safeParse(raw).success, true);
  mount.title = { it: "Chrome personale", fr: "Chrome perso" };
  assert.match(issuesAt(raw, "servers")[0].message, /"fr" is not in locale\.supported/);
  mount.title = { it: "Chrome (personale)", en: "Personal Chrome" };
  assert.ok(issuesAt(raw, "servers").length > 0, "a title outside the head's pattern is refused");
});

test("a key the head cannot show at all is refused the same way", () => {
  const raw = bilingualRaw();
  raw.welcome = { it: "Ciao", xx: "..." };
  const [issue] = issuesAt(raw, "welcome");
  assert.match(issue.message, /"xx" is not in locale\.supported/);
});

test("a map without the default language is refused", () => {
  const raw = bilingualRaw();
  raw.welcome = { en: "Hello" };
  const [issue] = issuesAt(raw, "welcome");
  assert.match(issue.message, /needs an entry for the default language "it-IT"/);
});

test("a key that is not a plain language tag is refused, so it cannot steer a legal path", () => {
  for (const key of ["it-../../x", "it/../x", "it x", 'it"', "it#1", "italiano"]) {
    const raw = bilingualRaw();
    raw.legal.privacy = { it: "legal/it/privacy.md", [key]: `legal/${key}/privacy.md` };
    const issues = issuesAt(raw, "legal", "privacy", key);
    assert.ok(issues.some((issue) => /is not a language tag/.test(issue.message)), `${key}: ${JSON.stringify(issues)}`);
  }
  const raw = bilingualRaw();
  raw.welcome = { it: "Ciao", "en-US": "Hello" };
  assert.equal(TenantSchema.safeParse(raw).success, true);
});

test("two keys for one language are refused", () => {
  const raw = bilingualRaw();
  raw.welcome = { it: "Ciao", "it-IT": "Salve", en: "Hello" };
  const [issue] = issuesAt(raw, "welcome");
  assert.match(issue.message, /same language as another key/);
});

test("the persona text the model reads stays one string", () => {
  const raw = bilingualRaw();
  raw.persona.description = { it: "Ciao", en: "Hello" };
  assert.ok(issuesAt(raw, "persona", "description").length > 0);
});

test("legal files of the map form sit at legal/<language>/<kind>.md, and only there", () => {
  const raw = bilingualRaw();
  raw.legal.privacy = { it: "legal/privacy.md", en: "legal/en/privacy.md" };
  const [issue] = issuesAt(raw, "legal", "privacy", "it");
  assert.match(issue.message, /must be "legal\/it\/privacy\.md"/);

  const swapped = bilingualRaw();
  swapped.legal.terms = { it: "legal/it/privacy.md", en: "legal/en/terms.md" };
  assert.match(issuesAt(swapped, "legal", "terms", "it")[0].message, /must be "legal\/it\/terms\.md"/);

  const missing = bilingualRaw();
  missing.legal.privacy = { en: "legal/en/privacy.md" };
  assert.match(issuesAt(missing, "legal", "privacy")[0].message, /needs an entry for the default language/);
});

// --- the renderers --------------------------------------------------------------------------

test("legalPage: a string is one page at its own path, a map is a page per language behind one link", () => {
  withTenant(rawFixture(), (tenant) => {
    assert.deepEqual(legalPage(tenant, "privacy"), {
      url: "legal/privacy.html",
      selector: false,
      variants: [{ code: "it", source: "legal/privacy.md", out: "legal/privacy.html" }],
    });
  });
  withTenant(bilingualRaw(), (tenant) => {
    assert.deepEqual(legalPage(tenant, "terms"), {
      url: "legal/terms.html",
      selector: true,
      variants: [
        { code: "it", source: "legal/it/terms.md", out: "legal/it/terms.html" },
        { code: "en", source: "legal/en/terms.md", out: "legal/en/terms.html" },
      ],
    });
    assert.deepEqual(legalSources(tenant), ["legal/it/privacy.md", "legal/en/privacy.md", "legal/it/terms.md", "legal/en/terms.md"]);
  });
});

test("legal pages: a two-language tenant writes the link's page and one page per language, each in its own language", () => {
  const out = mkdtempSync(join(tmpdir(), "tenant-text-legal-"));
  try {
    withTenant(bilingualRaw(), (tenant, dir) => {
      const written = renderLegal(tenant, dir, out);
      assert.equal(written.privacy, join(out, "legal", "privacy.html"));
      assert.equal(written.terms, join(out, "legal", "terms.html"));
      assert.deepEqual(readdirSync(join(out, "legal")).sort(), ["en", "it", "legal.css", "privacy.html", "terms.html"]);

      const it = readFileSync(join(out, "legal", "it", "privacy.html"), "utf8");
      const en = readFileSync(join(out, "legal", "en", "privacy.html"), "utf8");
      assert.match(it, /<html lang="it">/);
      assert.match(it, /<title>Privacy \u2014 Aria<\/title>/);
      assert.match(it, /<h1>Privacy it<\/h1>/);
      assert.match(en, /<html lang="en">/);
      assert.match(en, /<h1>Privacy en<\/h1>/);
      assert.match(readFileSync(join(out, "legal", "en", "terms.html"), "utf8"), /<title>Terms \u2014 Aria<\/title>/);

      // Each page links the other language, itself unlinked, and carries no script.
      assert.match(it, /<nav><strong lang="it">italiano<\/strong> \| <a href="..\/en\/privacy\.html" hreflang="en" lang="en">English<\/a><\/nav>/);
      assert.match(en, /<nav><a href="..\/it\/privacy\.html" hreflang="it" lang="it">italiano<\/a> \| <strong lang="en">English<\/strong><\/nav>/);
      assert.doesNotMatch(it + en, /<script/);

      // The page the link names is the default language's text, with the switch and the script.
      const entry = readFileSync(written.privacy, "utf8");
      assert.match(entry, /<html lang="it">/);
      assert.match(entry, /<h1>Privacy it<\/h1>/);
      assert.match(entry, /<a href="en\/privacy\.html" hreflang="en" lang="en">English<\/a>/);
      assert.equal((entry.match(/<script>/g) ?? []).length, 1);
    });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

/** Runs the selector script of a rendered entry page the way a browser would and returns where it sent the reader. */
function whereTheScriptSends(entryHtml, { cookie = "", stored = null, storedThrows = false } = {}) {
  const script = /<script>([\s\S]*?)<\/script>/.exec(entryHtml)[1];
  const moves = [];
  vm.runInNewContext(script, {
    document: { cookie },
    localStorage: {
      getItem: (key) => {
        if (storedThrows) throw new Error("blocked");
        return key === "lang" ? stored : null;
      },
    },
    location: { replace: (to) => moves.push(to) },
  });
  assert.ok(moves.length <= 1, "the script must move at most once");
  return moves[0];
}

test("the page the link names opens the page of the language the head is in, in the head's own order", () => {
  const out = mkdtempSync(join(tmpdir(), "tenant-text-legal-"));
  try {
    const entry = withTenant(bilingualRaw(), (tenant, dir) => readFileSync(renderLegal(tenant, dir, out).privacy, "utf8"));
    // The `lang` cookie of the language picker, a regional tag included.
    assert.equal(whereTheScriptSends(entry, { cookie: "a=1; lang=en-US; b=2" }), "en/privacy.html");
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=en" }), "en/privacy.html");
    // The stored choice, which the client keeps as JSON (and, in older stores, as a bare tag).
    assert.equal(whereTheScriptSends(entry, { stored: '"en"' }), "en/privacy.html");
    assert.equal(whereTheScriptSends(entry, { stored: "en-US" }), "en/privacy.html");
    // The cookie wins over the stored choice, as in the head.
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=it-IT", stored: '"en"' }), undefined);
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=en", stored: '"it"' }), "en/privacy.html");
    // The default language, nothing chosen, a language the tenant does not list, or a broken
    // store: the page on screen is already the right one.
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=it" }), undefined);
    assert.equal(whereTheScriptSends(entry, {}), undefined);
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=fr" }), undefined);
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=%E0%A4%A" }), undefined);
    assert.equal(whereTheScriptSends(entry, { storedThrows: true }), undefined);
    // The head takes the cookie whenever it is set, so a language this tenant does not list there
    // keeps the default page even when the store still says English.
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=fr", stored: '"en"' }), undefined);
    // Each source is read on its own: a blocked store does not hide the cookie, and a cookie that
    // does not decode does not hide the store.
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=en", storedThrows: true }), "en/privacy.html");
    assert.equal(whereTheScriptSends(entry, { cookie: "lang=%E0%A4%A", stored: '"en"' }), "en/privacy.html");
    // A value that names a property of every object is not a language.
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      assert.equal(whereTheScriptSends(entry, { cookie: `lang=${name}` }), undefined, name);
      assert.equal(whereTheScriptSends(entry, { stored: JSON.stringify(name) }), undefined, name);
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("legal pages: a tenant that lists one language writes one page per policy with no switch and no script", () => {
  const out = mkdtempSync(join(tmpdir(), "tenant-text-legal-"));
  try {
    withTenant(rawFixture(), (tenant, dir) => {
      const written = renderLegal(tenant, dir, out);
      assert.deepEqual(readdirSync(join(out, "legal")).sort(), ["legal.css", "privacy.html", "terms.html"]);
      const html = readFileSync(written.privacy, "utf8");
      assert.match(html, /<link rel="stylesheet" href="legal\.css">/);
      assert.match(html, /<main>\n<h1>Privacy <\/h1>\n<p>The privacy text\.<\/p>\n<\/main>/);
      assert.doesNotMatch(html, /<nav|<script/);
    });
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("the interface and the env carry the default language, and the policy links name the page that picks", () => {
  withTenant(bilingualRaw(), (tenant) => {
    const yaml = parseYaml(renderLibrechat(tenant));
    assert.equal(yaml.interface.customWelcome, WELCOME.it);
    assert.equal(yaml.interface.privacyPolicy.externalUrl, `https://${tenant.domain}/legal/privacy.html`);
    assert.equal(yaml.interface.termsOfService.externalUrl, `https://${tenant.domain}/legal/terms.html`);
    assert.equal(yaml.modelSpecs.list.find((spec) => spec.name === "chat").label, "Aria");
    assert.equal(yaml.modelSpecs.list.find((spec) => spec.name === "chat").description, "Memoria e agenda.");

    const env = renderEnv(tenant, { proxyAddress: "127.0.0.1" });
    assert.match(env, /^CUSTOM_FOOTER=Aria \u00b7 assistente$/m);
    assert.match(env, /^APP_TITLE=Aria$/m);
  });
});

/** The JSON `TENANT_TEXTS` carries, read back the way compose reads a single-quoted value: literally. */
function tenantTextsLine(env) {
  const [line] = env.match(/^TENANT_TEXTS=.*$/m) ?? [];
  if (line === undefined) return undefined;
  const value = line.slice("TENANT_TEXTS=".length);
  assert.ok(value.startsWith("'") && value.endsWith("'"), "single-quoted so compose reads it literally");
  const json = value.slice(1, -1);
  assert.ok(!json.includes("'"), "no apostrophe left to end the quoting early");
  return JSON.parse(json);
}

test("a tenant that lists two languages hands the head every translated text, keyed by code and voice id", () => {
  withTenant(bilingualRaw(), (tenant) => {
    const expected = {
      default: "it",
      welcome: WELCOME,
      footer: FOOTER,
      voices: { chat: { label: { it: "Aria", en: "Aria, in English" }, description: { it: "Memoria e agenda.", en: "Memory and calendar." } } },
    };
    assert.deepEqual(tenantTextsOf(tenant), expected);
    assert.deepEqual(tenantTextsLine(renderEnv(tenant, { proxyAddress: "127.0.0.1" })), expected);
    // The default language stays the first key, so the text the head serves on its own is the first one read.
    assert.deepEqual(Object.keys(tenantTextsOf(tenant).welcome), ["it", "en"]);
  });
});

test("only a translated field is handed over, and an apostrophe or a dollar sign survives the env line", () => {
  const raw = bilingualRaw();
  raw.welcome = { it: "Ciao, sono l'assistente di $nome", en: "Hi, I'm the assistant of $name" };
  raw.footer = FOOTER.it;
  raw.voices[0].label = "Aria";
  raw.voices[0].description = { it: "L'agenda e la memoria.", en: "Calendar and memory." };
  withTenant(raw, (tenant) => {
    assert.deepEqual(tenantTextsOf(tenant), {
      default: "it",
      welcome: raw.welcome,
      voices: { chat: { description: raw.voices[0].description } },
    });
    assert.deepEqual(tenantTextsLine(renderEnv(tenant, { proxyAddress: "127.0.0.1" })).welcome, raw.welcome);
  });
});

/** Reads one env line the way compose's env_file parser reads a single-quoted value: literally, a backslash before anything but a quote kept as it is, and a backslash before a quote the one escape. */
function readSingleQuoted(line) {
  const value = line.slice(line.indexOf("=") + 1);
  assert.equal(value[0], "'");
  let out = "";
  for (let i = 1; i < value.length; i++) {
    if (value[i] === "\\" && value[i + 1] === "'") { out += "'"; i++; continue; }
    if (value[i] === "'") { assert.equal(i, value.length - 1, "an unescaped quote ends the value, and nothing may follow it"); return out; }
    out += value[i];
  }
  assert.fail("the quoted value never ends");
}

test("texts with every character an env line could mishandle round-trip through a compose-style reader", () => {
  const nasty = "back\\slash \\\\ end\\ # not a comment, $HOME ${X} `tick` \"dq\" it's \u00e8 \u2028 \ud83d\ude00\nsecond line\ttab {{appTitle}} $&";
  const raw = bilingualRaw();
  raw.welcome = { it: nasty, en: `${nasty}\\` };
  withTenant(raw, (tenant) => {
    const env = renderEnv(tenant, { proxyAddress: "127.0.0.1" });
    const lines = env.split("\n").filter((line) => line.startsWith("TENANT_TEXTS="));
    assert.equal(lines.length, 1, "one physical line, whatever the text holds");
    assert.deepEqual(JSON.parse(readSingleQuoted(lines[0])).welcome, raw.welcome);
    assert.match(env, /^APP_TITLE=Aria$/m, "a {{token}} inside a text is not substituted a second time");
  });
});

test("texts too long for one environment string fail at render, naming the size", () => {
  const raw = bilingualRaw();
  raw.welcome = { it: "x".repeat(40 * 1024), en: "y".repeat(40 * 1024) };
  withTenant(raw, (tenant) => {
    assert.throws(() => renderEnv(tenant, { proxyAddress: "127.0.0.1" }), /TENANT_TEXTS, over the 65536/);
  });
});

test("a tenant that lists one language renders no TENANT_TEXTS, and the env is the one it always was", () => {
  withTenant(rawFixture(), (tenant) => {
    assert.equal(tenantTextsOf(tenant), undefined);
    const env = renderEnv(tenant, { proxyAddress: "127.0.0.1" });
    assert.doesNotMatch(env, /TENANT_TEXTS|tenantTexts/);
    assert.match(env, /^TENANT_DEFAULT_LOCALE=it$/m);
  });
  // Several languages listed but nothing the head shows translated: nothing extra either.
  const raw = rawFixture();
  raw.locale = { default: "it-IT", supported: ["it", "en"] };
  withTenant(raw, (tenant) => {
    assert.equal(tenantTextsOf(tenant), undefined);
    assert.doesNotMatch(renderEnv(tenant, { proxyAddress: "127.0.0.1" }), /TENANT_TEXTS/);
  });
});

test("a manifest per extra language beside the default one, and everything the head links stays the default's", async () => {
  const work = mkdtempSync(join(tmpdir(), "tenant-text-brand-"));
  try {
    await withTenant(bilingualRaw(), async (tenant, dir) => {
      const build = join(work, "build");
      await renderAvatars(tenant, { outDir: build, tenantDir: dir });
      const result = renderBrand(tenant, { buildDir: build, outDir: build });
      const read = (file) => JSON.parse(readFileSync(join(build, file), "utf8"));

      assert.deepEqual(
        readdirSync(build).filter((file) => file.startsWith("manifest")).sort(),
        ["manifest.dark.webmanifest", "manifest.en.dark.webmanifest", "manifest.en.webmanifest", "manifest.webmanifest"],
      );
      assert.equal(result.languageManifestPaths.length, 2);

      const it = read("manifest.webmanifest");
      assert.deepEqual([it.name, it.short_name, it.description, it.lang], ["Aria", "Aria", PWA_DESCRIPTION.it, "it"]);
      const en = read("manifest.en.webmanifest");
      assert.deepEqual([en.name, en.short_name, en.description, en.lang], ["Aria (assistant)", "Aria", PWA_DESCRIPTION.en, "en"]);
      assert.equal(read("manifest.en.dark.webmanifest").description, PWA_DESCRIPTION.en);
      assert.deepEqual(en.icons, it.icons);

      assert.deepEqual(read("patch-index.json"), { title: "Aria", description: PWA_DESCRIPTION.it, themeColor: tenant.brand.pwa.themeColor });
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("a language the tenant stops giving leaves no manifest behind in the reused build directory", async () => {
  const work = mkdtempSync(join(tmpdir(), "tenant-text-brand-"));
  const manifests = (build) => readdirSync(build).filter((file) => file.startsWith("manifest")).sort();
  try {
    const build = join(work, "build");
    await withTenant(bilingualRaw(), async (tenant, dir) => {
      await renderAvatars(tenant, { outDir: build, tenantDir: dir });
      renderBrand(tenant, { buildDir: build, outDir: build });
      assert.equal(manifests(build).length, 4);
    });
    await withTenant(rawFixture(), async (tenant) => {
      renderBrand(tenant, { buildDir: build, outDir: build });
      assert.deepEqual(manifests(build), ["manifest.dark.webmanifest", "manifest.webmanifest"]);
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("a field that is neither a string nor a map says what it expects, and an empty text is refused", () => {
  for (const value of [3, ["it"]]) {
    const raw = bilingualRaw();
    raw.welcome = value;
    const [issue] = issuesAt(raw, "welcome");
    assert.match(issue.message, /non-empty string, or a map of language tag to non-empty string/, JSON.stringify(value));
  }
  for (const value of ["", { it: "" }]) {
    const raw = bilingualRaw();
    raw.welcome = value;
    assert.ok(issuesAt(raw, "welcome").length > 0, JSON.stringify(value));
  }
});

test("the persona's own line is the manifest description until brand.pwa.description says otherwise", async () => {
  const work = mkdtempSync(join(tmpdir(), "tenant-text-brand-"));
  try {
    await withTenant(rawFixture(), async (tenant, dir) => {
      const build = join(work, "build");
      await renderAvatars(tenant, { outDir: build, tenantDir: dir });
      renderBrand(tenant, { buildDir: build, outDir: build });
      assert.equal(JSON.parse(readFileSync(join(build, "manifest.webmanifest"), "utf8")).description, tenant.persona.description);
      assert.equal(JSON.parse(readFileSync(join(build, "patch-index.json"), "utf8")).description, tenant.persona.description);
      assert.equal(readdirSync(build).filter((file) => file.startsWith("manifest")).length, 2);
    });
    const raw = rawFixture();
    raw.brand.pwa.description = "A line for people, not for the model.";
    await withTenant(raw, async (tenant, dir) => {
      const build = join(work, "build-own");
      await renderAvatars(tenant, { outDir: build, tenantDir: dir });
      renderBrand(tenant, { buildDir: build, outDir: build });
      assert.equal(JSON.parse(readFileSync(join(build, "manifest.webmanifest"), "utf8")).description, "A line for people, not for the model.");
      assert.notEqual(tenant.persona.description, "A line for people, not for the model.");
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
    assert.equal(existsSync(work), false);
  }
});
