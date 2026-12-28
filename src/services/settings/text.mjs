// The words the Settings service writes into a tenant's history (a commit's subject, the name a hand edit is credited to), in
// the tenant's own language: `locale.default`, Italian or English. The names of the fields come from `tenant-fields.mjs` (`label.it`,
// `label.en`), the one place a setting's name is written, so the history reads in the same words as the Settings area.
import { fieldFor } from "./fields.mjs";

const STRINGS = {
  en: {
    change_one: "Change {name}",
    change_many: "Change {count} settings",
    undo: "Undo: {subject}",
    hand_subject: "Changes made outside Settings",
    hand_author: "Edited by hand",
    imported: "Imported from a file",
    answers_again: "{names} answers again: reading its tools",
    access_ended: "Access ended: {email}",
    address_changed: "Address changed: {from} to {to}",
    sign_in_put_back: "Put back: the sign-in check failed after applying ({reason})",
  },
  it: {
    change_one: "Modifica {name}",
    change_many: "Modifica {count} impostazioni",
    undo: "Annulla: {subject}",
    hand_subject: "Modifiche fatte fuori da Impostazioni",
    hand_author: "Modificato a mano",
    imported: "Importato da un file",
    answers_again: "{names} risponde di nuovo: rileggo i suoi strumenti",
    access_ended: "Accesso terminato: {email}",
    address_changed: "Indirizzo cambiato: {from} in {to}",
    sign_in_put_back: "Rimesso com'era: il controllo dell'accesso dopo l'applicazione è fallito ({reason})",
  },
};

/** `"it"` for an Italian locale tag (`it`, `it-IT`), else `"en"`. */
export const languageOf = (tenant) => (String(tenant?.locale?.default ?? "en").toLowerCase().startsWith("it") ? "it" : "en");

/** The sentence `key` in `lang`, with `{name}` style values filled in. */
export function say(lang, key, values = {}) {
  const table = STRINGS[lang] ?? STRINGS.en;
  return (table[key] ?? STRINGS.en[key]).replace(/\{(\w+)\}/g, (_m, name) => String(values[name] ?? ""));
}

// The two subjects that hold a person's address. A job keeps its subject as its summary, so erasing a person composes them again to find them
// (`erase.mjs`): both are written here and nowhere else.

export const accessEndedSubject = (lang, email) => say(lang, "access_ended", { email }).slice(0, 100);

/** The new address stays visible in History whatever the length of the old one. */
export function addressChangedSubject(lang, from, to) {
  const overflow = Math.max(0, say(lang, "address_changed", { from, to }).length - 100);
  return say(lang, "address_changed", { from: overflow > 0 ? `${from.slice(0, Math.max(6, from.length - overflow - 1))}…` : from, to }).slice(0, 100);
}

/** `voices[0].label` -> `["voices", 0, "label"]`. A file path (`prompts/voice/x.md`) has no segments to split and stays as one. */
export function parsePath(text) {
  if (/\//.test(text)) return null;
  return [...String(text).matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map((m) => (m[2] !== undefined ? Number(m[2]) : m[1]));
}

/**
 * A label (`Capacità del prodotto`) is written to stand alone, capitalised; inside a subject (`Modifica ...`) it is part of the
 * sentence. Its first letter drops to lower case, unless the first word is an acronym or a name (`URL`, `iOS`: another capital in it).
 */
const inSentence = (label) => (/^\p{Lu}\p{Ll}*(?:\P{L}|$)/u.test(label) ? label[0].toLowerCase() + label.slice(1) : label);

/** The name of a changed path in `lang`: the schema's label as part of a sentence, or the path itself (a file, a field with no entry). */
export function nameOf(text, lang) {
  const path = parsePath(text);
  const label = path ? fieldFor(path)?.label : null;
  const named = label?.[lang] ?? label?.en;
  return named ? inSentence(named) : text;
}

/** The subject of a change: its one field's name, or how many settings it touched. `paths` are strings as the summary writes them. */
export function subjectFor(paths, lang) {
  if (paths.length === 1) return say(lang, "change_one", { name: nameOf(paths[0], lang) }).slice(0, 100);
  return say(lang, "change_many", { count: paths.length });
}

/**
 * What a recorded change says in `lang`, worked out from what the commit kept (its kind and the fields it changed) instead of from its
 * subject, which stays the English-or-tenant words it was written in. `null` for a commit that records no fields (one written by hand,
 * or before the fields were kept): the page then shows the subject as it is.
 */
export function describeChange(entry, lang) {
  const fields = Array.isArray(entry?.fields) ? entry.fields : [];
  if (entry?.kind === "import") return say(lang, "imported");
  if (fields.length === 0) return null;
  if (entry?.kind === "change" || entry?.kind === "code-keys") return subjectFor(fields, lang);
  if (entry?.kind === "undo") return say(lang, "undo", { subject: subjectFor(fields, lang) }).slice(0, 100);
  return null;
}
