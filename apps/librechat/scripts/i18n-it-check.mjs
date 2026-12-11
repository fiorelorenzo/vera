#!/usr/bin/env node
// Guard for the Italian locale (LOR-380). Compares
// client/src/locales/en/translation.json against
// client/src/locales/it/translation.json and reports:
//
//   - keys present in en and missing from it (fatal: exit 1)
//   - keys whose {{placeholder}} set differs between en and it (fatal: exit 1)
//   - keys whose it value is byte-identical to the en value, i.e. never
//     translated (warning)
//   - it values with a literal trailing "\n" the en value does not have
//     (warning)
//   - it values containing a double space (warning)
//   - it values containing a heuristic list of anglicisms that Italian has
//     a native word for (warning)
//
// The assistant repo's own CI should call this script against the
// tenants/ submodule checkout of this fork once that wiring lands
// (tracked separately); it lives here because this locale file only
// exists on the fork.
//
// Usage: node scripts/i18n-it-check.mjs

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const enPath = path.join(root, 'client/src/locales/en/translation.json');
const itPath = path.join(root, 'client/src/locales/it/translation.json');

const en = JSON.parse(readFileSync(enPath, 'utf8'));
const it = JSON.parse(readFileSync(itPath, 'utf8'));

const PLACEHOLDER_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

function placeholders(value) {
  const set = new Set();
  for (const match of value.matchAll(PLACEHOLDER_RE)) {
    set.add(match[1]);
  }
  return set;
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

// Loanwords the glossary accepts as-is in Italian UI copy; excluded from
// the anglicism heuristic and from the identical-value check.
const ACCEPTED_LOANWORDS = new Set([
  'prompt',
  'token',
  'mcp',
  'api',
  'agent',
  'skill',
  'file',
  'email',
  'password',
  'workspace',
  'endpoint',
  'plugin',
  'langfuse',
  'markdown',
  'auto',
  'off',
  'ok',
  'keenable',
]);

// Anglicisms Italian has a native word for; flagged if found as a whole
// word anywhere in an it value. Deliberately excludes accepted loanwords
// (prompt, token, MCP, API, agent, skill, file...).
const SUSPICIOUS_ANGLICISMS = [
  'Toggle',
  'Retrieval',
  'Retrival',
  'Upload',
  'Download',
  'Login',
  'Update',
  'Setting',
  'Settings',
  'Search',
  'Delete',
  'Cancel',
  'Save',
  'Click',
  'Please',
];

function isTrivialValue(value) {
  // Pure punctuation/placeholder/number strings are fine identical between
  // languages (e.g. "OK", "24h", "{{0}}s").
  return /^[\s0-9{}%.:/\-+≈…"']*$/u.test(value.replace(PLACEHOLDER_RE, ''));
}

const missingKeys = [];
const placeholderMismatches = [];
const untranslated = [];
const trailingNewline = [];
const doubleSpace = [];
const anglicisms = [];

for (const [key, enValue] of Object.entries(en)) {
  if (!(key in it)) {
    missingKeys.push(key);
    continue;
  }
  const itValue = it[key];

  const enPlaceholders = placeholders(enValue);
  const itPlaceholders = placeholders(itValue);
  if (!sameSet(enPlaceholders, itPlaceholders)) {
    placeholderMismatches.push({
      key,
      en: [...enPlaceholders].sort(),
      it: [...itPlaceholders].sort(),
    });
  }

  if (itValue === enValue && !isTrivialValue(enValue)) {
    const lower = enValue.toLowerCase().trim();
    if (!ACCEPTED_LOANWORDS.has(lower)) {
      untranslated.push(key);
    }
  }

  if (itValue.endsWith('\n') && !enValue.endsWith('\n')) {
    trailingNewline.push(key);
  }

  if (/ {2,}/.test(itValue)) {
    doubleSpace.push(key);
  }

  for (const word of SUSPICIOUS_ANGLICISMS) {
    const re = new RegExp(`\\b${word}\\b`, 'u');
    if (re.test(itValue)) {
      anglicisms.push(`${key}: "${word}" in "${itValue}"`);
      break;
    }
  }
}

function printList(title, items) {
  console.log(`\n${title} (${items.length})`);
  for (const item of items) {
    console.log(`  - ${item}`);
  }
}

printList('Missing from it (present in en)', missingKeys);
printList(
  'Placeholder mismatches',
  placeholderMismatches.map((m) => `${m.key}: en=[${m.en.join(', ')}] it=[${m.it.join(', ')}]`),
);
printList('Untranslated (it value identical to en)', untranslated);
printList('Literal trailing \\n in it value', trailingNewline);
printList('Double space in it value', doubleSpace);
printList('Suspicious anglicisms in it value', anglicisms);

const fatal = missingKeys.length > 0 || placeholderMismatches.length > 0;

console.log(
  `\n${fatal ? 'FAIL' : 'OK'}: ${missingKeys.length} missing key(s), ${placeholderMismatches.length} placeholder mismatch(es).`,
);

process.exit(fatal ? 1 : 0);
