import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadTenant } from "../tenant/tenant.mjs";
import { renderLegal } from "./render-legal.mjs";

/** A tenant dir with `tenant.yaml` plus real `legal/privacy.md`/`legal/terms.md` markdown. */
function tenantDirWithLegal({ privacyMarkdown, termsMarkdown }) {
  const dir = mkdtempSync(join(tmpdir(), "render-legal-test-"));
  writeFileSync(
    join(dir, "tenant.yaml"),
    `id: test
persona:
  name: Aria
  pronoun: they/them
  description: "A test persona."
brand:
  palette:
    graphite:
      fg: "#1f2328"
      bg: "#eaeef2"
      ring: "#1f2328"
      dark:
        fg: "#e6edf3"
        bg: "#2d333b"
        ring: "#e6edf3"
  mark:
    kind: glyph
    glyph: initial
    hue: graphite
  pwa:
    name: Aria
    shortName: Aria
    themeColor: "#111111"
    backgroundColor: "#ffffff"
domain: test.example.com
locale: it-IT
legal:
  privacy: legal/privacy.md
  terms: legal/terms.md
welcome: "Ciao."
footer: "Aria · assistant"
auth:
  kind: email-only
access:
  owner: owner@example.com
models:
  providers:
    - id: claude
      kind: anthropic
      label: Claude
      models: [{ id: claude-opus-5, label: Opus }]
  routing:
    chat: claude/claude-opus-5
    memoryAgent: claude/claude-opus-5
  titles:
    language: conversation
  services:
    titles: { model: claude/claude-opus-5 }
  defaults:
    maxContextTokens: 200000
    maxOutputTokens: 32000
servers: []
voices: []
features:
  dispatch: false
  escalation: false
  browser: false
  memory: false
  inboxPush: false
  budgetGuard: false
  meilisearch: false
credentials:
  ANTHROPIC_API_KEY: anthropic-api-key.secret
`,
  );
  mkdirSync(join(dir, "legal"), { recursive: true });
  writeFileSync(join(dir, "legal", "privacy.md"), privacyMarkdown);
  writeFileSync(join(dir, "legal", "terms.md"), termsMarkdown);
  return dir;
}

test("renders both legal pages as HTML carrying the source markdown headings", () => {
  const tenantDir = tenantDirWithLegal({
    privacyMarkdown: "# Privacy\n\n## Cosa viene registrato\n\n- Le conversazioni\n- Le chiamate agli strumenti\n",
    termsMarkdown: "# Termini di utilizzo\n\nIstanza personale, un solo utente.\n",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
  try {
    const tenant = loadTenant(tenantDir);
    const written = renderLegal(tenant, tenantDir, outDir);

    assert.equal(written.privacy, join(outDir, "legal", "privacy.html"));
    assert.equal(written.terms, join(outDir, "legal", "terms.html"));

    const privacyHtml = readFileSync(written.privacy, "utf8");
    assert.match(privacyHtml, /<h1>Privacy<\/h1>/);
    assert.match(privacyHtml, /<h2>Cosa viene registrato<\/h2>/);
    assert.match(privacyHtml, /<ul><li>Le conversazioni<\/li><li>Le chiamate agli strumenti<\/li><\/ul>/);

    const termsHtml = readFileSync(written.terms, "utf8");
    assert.match(termsHtml, /<h1>Termini di utilizzo<\/h1>/);
    assert.match(termsHtml, /<p>Istanza personale, un solo utente\.<\/p>/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("escapes HTML-significant characters from the source markdown", () => {
  const tenantDir = tenantDirWithLegal({
    privacyMarkdown: "# Privacy\n\nMongo & Hindsight, <script>alert(1)</script> non eseguito.\n",
    termsMarkdown: "# Termini\n\nOk.\n",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
  try {
    const tenant = loadTenant(tenantDir);
    const written = renderLegal(tenant, tenantDir, outDir);
    const privacyHtml = readFileSync(written.privacy, "utf8");
    assert.match(privacyHtml, /Mongo &amp; Hindsight/);
    assert.doesNotMatch(privacyHtml, /<script>alert/);
    assert.match(privacyHtml, /&lt;script&gt;/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("a list item wrapped across lines for readability stays one <li>, not truncated", () => {
  const tenantDir = tenantDirWithLegal({
    privacyMarkdown:
      "# Privacy\n\n- Le conversazioni: testo e allegati, salvati in MongoDB sullo stesso server che fa\n  girare l'assistente stesso.\n- Una riga sola.\n",
    termsMarkdown: "# Termini\n\nOk.\n",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
  try {
    const tenant = loadTenant(tenantDir);
    const written = renderLegal(tenant, tenantDir, outDir);
    const privacyHtml = readFileSync(written.privacy, "utf8");
    assert.match(
      privacyHtml,
      /<li>Le conversazioni: testo e allegati, salvati in MongoDB sullo stesso server che fa girare l'assistente stesso\.<\/li>/,
    );
    assert.match(privacyHtml, /<li>Una riga sola\.<\/li>/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// --- retention token (LOR-421) -----------------------------------------------------------

test("{{retentionDays}} in the privacy page renders the tenant's decided number", () => {
  const tenantDir = tenantDirWithLegal({
    privacyMarkdown: "# Privacy\n\nLe conversazioni vengono eliminate dopo {{retentionDays}} giorni.\n",
    termsMarkdown: "# Termini\n\nOk.\n",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
  try {
    const tenant = loadTenant(tenantDir);
    // Mutating the loaded object directly, same shape as render-librechat.test.mjs's
    // fixtures: the schema itself is covered in tenant.test.mjs.
    tenant.retention = { conversationsDays: 90, mode: "all" };
    const written = renderLegal(tenant, tenantDir, outDir);
    const privacyHtml = readFileSync(written.privacy, "utf8");
    assert.match(privacyHtml, /Le conversazioni vengono eliminate dopo 90 giorni\./);
    assert.doesNotMatch(privacyHtml, /\{\{retentionDays\}\}/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("a page using {{retentionDays}} on a tenant with no retention block fails the render, naming both", () => {
  const tenantDir = tenantDirWithLegal({
    privacyMarkdown: "# Privacy\n\nLe conversazioni vengono eliminate dopo {{retentionDays}} giorni.\n",
    termsMarkdown: "# Termini\n\nOk.\n",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
  try {
    const tenant = loadTenant(tenantDir);
    assert.throws(
      () => renderLegal(tenant, tenantDir, outDir),
      /legal\/privacy\.md uses \{\{retentionDays\}\} but tenant "test" has no retention block/,
    );
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("a page without the token is untouched when the tenant has retention", () => {
  const tenantDir = tenantDirWithLegal({
    privacyMarkdown: "# Privacy\n\nNessun numero qui.\n",
    termsMarkdown: "# Termini\n\nOk.\n",
  });
  const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
  try {
    const tenant = loadTenant(tenantDir);
    tenant.retention = { conversationsDays: 30, mode: "temporary" };
    const written = renderLegal(tenant, tenantDir, outDir);
    assert.match(readFileSync(written.privacy, "utf8"), /<p>Nessun numero qui\.<\/p>/);
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the document language and the title word follow the tenant's locale, the Italian output unchanged", () => {
  const render = (locale) => {
    const tenantDir = tenantDirWithLegal({ privacyMarkdown: "# Privacy\n", termsMarkdown: "# Terms\n" });
    const file = join(tenantDir, "tenant.yaml");
    writeFileSync(file, readFileSync(file, "utf8").replace("locale: it-IT", `locale: ${locale}`));
    const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
    try {
      const written = renderLegal(loadTenant(tenantDir), tenantDir, outDir);
      return [readFileSync(written.privacy, "utf8"), readFileSync(written.terms, "utf8")];
    } finally {
      rmSync(tenantDir, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  };
  const [itPrivacy, itTerms] = render("it-IT");
  assert.match(itPrivacy, /<html lang="it">/);
  assert.match(itPrivacy, /<title>Privacy \u2014 Aria<\/title>/);
  assert.match(itTerms, /<title>Termini \u2014 Aria<\/title>/);
  const [enPrivacy, enTerms] = render("en-US");
  assert.match(enPrivacy, /<html lang="en">/);
  assert.match(enPrivacy, /<title>Privacy \u2014 Aria<\/title>/);
  assert.match(enTerms, /<html lang="en">/);
  assert.match(enTerms, /<title>Terms \u2014 Aria<\/title>/);
  // A locale the phrasebook does not carry still labels the document with its own language.
  assert.match(render("fr-FR")[0], /<html lang="fr">/);
});

/** Renders the fixture tenant with `edit` applied to its tenant.yaml text and returns what the pages and the sheet say. */
function renderStyled(edit = (text) => text) {
  const tenantDir = tenantDirWithLegal({ privacyMarkdown: "# Privacy\n\nText.\n", termsMarkdown: "# Terms\n" });
  const file = join(tenantDir, "tenant.yaml");
  writeFileSync(file, edit(readFileSync(file, "utf8")));
  const outDir = mkdtempSync(join(tmpdir(), "render-legal-out-"));
  try {
    const written = renderLegal(loadTenant(tenantDir), tenantDir, outDir);
    return { html: readFileSync(written.privacy, "utf8"), css: readFileSync(join(outDir, "legal", "legal.css"), "utf8") };
  } finally {
    rmSync(tenantDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
}

test("a legal page links the product stylesheet, declares both schemes, and keeps all content in one main landmark", () => {
  const { html, css } = renderStyled();
  assert.match(html, /<link rel="stylesheet" href="legal\.css">/);
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  assert.match(html, /<body>\n<main>\n<h1>Privacy<\/h1>\n<p>Text\.<\/p>\n<\/main>\n<\/body>/);
  assert.equal((html.match(/<main>/g) ?? []).length, 1);
  assert.match(css, /color-scheme: light dark/);
  assert.match(css, /font-family: Inter, sans-serif/);
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,8}\b/, "the product stylesheet holds no colour of its own");
});

test("the page surface and link colour are the tenant's, light and dark, and a tenant with none falls back to the scheme's own", () => {
  const plain = renderStyled().html;
  assert.match(plain, /:root\{--legal-bg:#ffffff;\}/);
  assert.doesNotMatch(plain, /prefers-color-scheme|--legal-accent/);

  const { html } = renderStyled((text) =>
    text.replace(
      'backgroundColor: "#ffffff"',
      'backgroundColor: "#ffffff"\n    backgroundColorDark: "#0d0d0d"',
    ) + "\n",
  );
  assert.match(html, /@media \(prefers-color-scheme:dark\)\{:root\{--legal-bg:#0d0d0d;\}\}/);
});

test("a colour that could leave its declaration is refused rather than written into the page", () => {
  assert.throws(
    () => renderStyled((text) => text.replace('backgroundColor: "#ffffff"', 'backgroundColor: "red;}</style><script>x</script>"')),
    /is not a colour value/,
  );
});
