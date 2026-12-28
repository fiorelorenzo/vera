#!/usr/bin/env node
// A key one language has and the other lost (`docs/develop/i18n.md`). Two tables, held to the
// same rule from a step in `pnpm run check`:
//
//   - the fork's client locales, `apps/librechat/client/src/locales/{en,it}/translation.json`:
//     a key in `en` and not in `it` fails. One direction only: a key `it` carries and `en`
//     lacks is upstream's own drift, not something a reader of the app can fall into.
//   - the two phrasebook tables in `chat-strings.mjs` (`chatStrings("en")` and
//     `chatStrings("it")`): the key sets must be identical, both directions, because a missing
//     `it` line falls back to English inside an Italian conversation without a word, and a
//     missing `en` line is the same hole for the fallback itself.
//
// Plural suffixes are ignored (`_zero`, `_one`, `_two`, `_few`, `_many`, `_other`) where a key is
// a real plural family: English has two forms and Italian three, so `foo_many` on one side only
// is a language fact, not a loss (`keysMissingFrom` has the exact rule). A phrasebook leaf that
// is a function on one side and a list or a string on the other fails too.
//
// The fork is a directory of this repo, so both halves always run. `--fork-locales
// <dir>` points the fork half at another directory holding `en/translation.json` and
// `it/translation.json` (a scratch copy, a checkout elsewhere). A directory missing either file
// is a failure, never a skip.
//
// Read-only on every file it reads.

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chatStrings } from "./chat-strings.mjs";

const PLURAL_SUFFIX = /_(zero|one|two|few|many|other)$/;

export function baseKey(key) {
  return key.replace(PLURAL_SUFFIX, "");
}

/** What a phrasebook leaf is, so a phrase that became a list (or a function) on one side shows. */
function leafKind(value) {
  if (typeof value === "function") return "function";
  return Array.isArray(value) ? "array" : typeof value;
}

/**
 * Every leaf of a phrasebook table as `[dotted path, kind]`. A function (a phrase with
 * parameters) and an array (a list of button labels) are one leaf each: the table's contract is
 * that the key exists with the same kind, not what is inside it.
 */
export function flattenLeaves(table, prefix = "") {
  const leaves = [];
  for (const [key, value] of Object.entries(table)) {
    const at = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) leaves.push(...flattenLeaves(value, at));
    else leaves.push([at, leafKind(value)]);
  }
  return leaves;
}

export function flattenKeys(table) {
  return flattenLeaves(table).map(([key]) => key);
}

/**
 * Keys of `from` that `to` lost, in `from` order. A key `to` has verbatim is never lost. A
 * plural-suffixed key it lacks is forgiven only when it is a real plural family on its own side
 * (two or more suffixed siblings of one stem, e.g. `_one` and `_other`) and `to` carries some
 * form of that stem: English has two forms and Italian three, so a form one side lacks is a
 * language fact. A lone `foo_other` is a key that merely ends that way, and stays exact.
 */
export function keysMissingFrom(from, to) {
  const have = new Set(to);
  const toStems = new Set(to.filter((key) => PLURAL_SUFFIX.test(key)).map(baseKey));
  const forms = new Map();
  for (const key of from) {
    if (!PLURAL_SUFFIX.test(key)) continue;
    forms.set(baseKey(key), (forms.get(baseKey(key)) ?? 0) + 1);
  }
  return from.filter((key) => {
    if (have.has(key)) return false;
    return !(PLURAL_SUFFIX.test(key) && forms.get(baseKey(key)) >= 2 && toStems.has(baseKey(key)));
  });
}

export function checkClientLocales(en, it) {
  return keysMissingFrom(Object.keys(en), Object.keys(it)).map((key) => `client locale: "${key}" is in en and not in it`);
}

/**
 * People read "agents" for what the code calls a voice, so a value that says voice (or voce) is wrong unless it speaks of a
 * real voice or of an entry of a list. These are the keys that do.
 */
export const VOICE_KEYS = new Set([
  // Speech: the Voice settings, speech to text, read aloud, voice messages.
  "com_nav_enable_cloud_browser_voice",
  "com_nav_setting_speech",
  "com_nav_speech_to_text",
  "com_nav_text_to_speech",
  "com_nav_voice_select",
  "com_settings_person_device_text",
  "com_shortcut_read_aloud",
  "com_ui_read_aloud",
  "com_ui_settings_label_engine_stt",
  "com_ui_settings_label_language_stt",
  "com_ui_settings_label_voice",
  "com_ui_settings_section_stt",
  "com_ui_speech_not_supported",
  "com_ui_speech_not_supported_use_external",
  "com_ui_speech_while_submitting",
  "com_ui_speech_while_uploading",
  // Italian "voce" as an entry: of a directory, of the activity log, of the prompt library.
  "com_ui_people_picker_admin_description",
  "com_tenant_settings_chain_broken",
  "com_ui_langfuse_prompt_sync_description",
]);

const VOICE_WORD = /\b(voices?|voce|voci)\b/i;

/** What ordinary English and Italian say with the word about speech, menus and tone. A line of a page may also carry `<!-- voice -->`. */
const VOICE_ALLOWED = new RegExp(
  [
    "\\bvoice[- ](input|output|messages?|notes?|mail|calls?|settings?|recognition|typing|mode|commands?)\\b",
    "\\bvoice[- ]to[- ]text\\b",
    "\\btext[- ]to[- ]voice\\b",
    "\\b(tone of|own|your|their|his|her) voice\\b",
    "\\bad alta voce\\b",
    "\\b(tono di|la tua|la sua) voce\\b",
    "\\b(voce|voci) (del|nel|di) menu\\b",
    "\\b(voce|voci) (a|in) testo\\b",
    "\\btesto (a|in) voce\\b",
    "\\b(messaggi?|nota|note) vocal[ei]\\b|\\bmessaggi? a voce\\b",
    "Impostazioni\\s*>\\s*\\*{0,2}Voce\\b",
    "Settings\\s*>\\s*\\*{0,2}Voice\\b",
    "\\*\\*(Voce|Da voce a testo|Voice)\\*\\*",
    "\\bvoce \\*\\*[^*]+\\*\\*",
    "\"A voice's face\"",
    "<!-- voice -->.*|.*<!-- voice -->",
  ].join("|"),
  "gi",
);

/** Whether `text` says voice (or voce) of anything but speech, a menu or tone. */
export const saysVoice = (text) => VOICE_WORD.test(String(text).replace(VOICE_ALLOWED, ""));

export function checkVoiceWords(table, language) {
  return Object.entries(table)
    .filter(([key, value]) => !VOICE_KEYS.has(key) && saysVoice(String(value).replace(/\{\{[^}]*\}\}/g, "")))
    .map(([key]) => `client locale: "${key}" (${language}) says voice where people read agent; reword it, or add the key to VOICE_KEYS if it means speech or an entry`);
}

export function checkPhrasebooks(en, it) {
  if (en === it) return ['phrasebook: chatStrings("it") resolved to the en table, so the it table does not exist'];
  const enLeaves = flattenLeaves(en);
  const itLeaves = flattenLeaves(it);
  const enKeys = enLeaves.map(([key]) => key);
  const itKeys = itLeaves.map(([key]) => key);
  const itKind = new Map(itLeaves);
  return [
    ...keysMissingFrom(enKeys, itKeys).map((key) => `phrasebook: "${key}" is in the en table and not in it`),
    ...keysMissingFrom(itKeys, enKeys).map((key) => `phrasebook: "${key}" is in the it table and not in en`),
    ...enLeaves
      .filter(([key, kind]) => itKind.has(key) && itKind.get(key) !== kind)
      .map(([key, kind]) => `phrasebook: "${key}" is ${kind} in en and ${itKind.get(key)} in it`),
  ];
}

function main(argv) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const flagValue = (name) => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const flagged = argv.includes("--fork-locales");
  const flagArg = flagValue("--fork-locales");
  if (flagged && (!flagArg || flagArg.startsWith("--"))) {
    console.error("i18n-parity: --fork-locales needs a directory");
    return 2;
  }
  const forkLocales = path.resolve(flagArg ?? path.join(repo, "apps/librechat/client/src/locales"));

  const problems = [];
  const enFile = path.join(forkLocales, "en/translation.json");
  const itFile = path.join(forkLocales, "it/translation.json");
  if (existsSync(enFile) && existsSync(itFile)) {
    const [en, it] = [enFile, itFile].map((file) => JSON.parse(readFileSync(file, "utf8")));
    problems.push(...checkClientLocales(en, it), ...checkVoiceWords(en, "en"), ...checkVoiceWords(it, "it"));
  } else {
    problems.push(`client locale: ${forkLocales} must hold en/translation.json and it/translation.json, and does not`);
  }
  problems.push(...checkPhrasebooks(chatStrings("en"), chatStrings("it")));

  if (problems.length) {
    for (const problem of problems) console.error(`i18n-parity: ${problem}`);
    console.error(`i18n-parity: FAIL, ${problems.length} problem(s)`);
    return 1;
  }
  console.log("i18n-parity: OK");
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
