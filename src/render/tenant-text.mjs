// Text a tenant may give in more than one language (LOR-571).
//
// A translatable field is either a string, which is the text in the tenant's default language
// (`locale.default`) and the only text there is, or a map keyed by language tag. Every field a
// person reads (`welcome`, `footer`, a voice's `label` and `description`, `brand.pwa`'s `name`,
// `shortName` and `description`, the two `legal` files) takes both forms, so a tenant that lists
// one language writes what it always wrote and a tenant that lists several adds the others.
//
// Keys are compared as the head compares them (`client-locales.mjs`): `it-IT`, `it_IT` and `it`
// are one language, `pt` is `pt-PT`. The map must hold the default language, so a reader whose
// language the map lacks (and a consumer that wants one string) always has a text to fall back to.
import { normalizeClientLocale } from "./client-locales.mjs";

/** Whether `value` is the map form of a translatable field. */
export function isTextMap(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The head's resource code for each language in `locale.supported`, default first, no duplicates. */
export function supportedCodes(locale) {
  const codes = [normalizeClientLocale(locale.default), ...locale.supported.map(normalizeClientLocale)];
  return [...new Set(codes)].filter((code) => code !== undefined);
}

/** `code -> text` for a map, keyed by the head's resource code of each key. */
function entriesByCode(map) {
  const entries = new Map();
  for (const [tag, text] of Object.entries(map)) {
    const code = normalizeClientLocale(tag);
    if (code !== undefined) entries.set(code, text);
  }
  return entries;
}

/**
 * Every language `value` speaks, as `code -> text`, default language first. A string speaks only
 * the default language.
 *
 * @param {{ locale: { default: string } }} tenant
 */
export function textsOf(tenant, value) {
  const defaultCode = normalizeClientLocale(tenant.locale.default);
  if (!isTextMap(value)) return new Map([[defaultCode, value]]);
  const entries = entriesByCode(value);
  return new Map([[defaultCode, entries.get(defaultCode)], ...[...entries].filter(([code]) => code !== defaultCode)]);
}

/**
 * The text of `value` for `language` (a tag, default: the tenant's default language). A string is
 * the default language's text for every reader; a map answers the language's own entry, or the
 * default's when it has none.
 *
 * @param {{ locale: { default: string } }} tenant
 */
export function textIn(tenant, value, language) {
  if (!isTextMap(value)) return value;
  const entries = entriesByCode(value);
  return entries.get(normalizeClientLocale(language ?? tenant.locale.default)) ?? entries.get(normalizeClientLocale(tenant.locale.default));
}

/**
 * Whether any language but the default has its own text in `value`.
 *
 * @param {{ locale: { default: string } }} tenant
 */
export function isTranslated(tenant, value) {
  return textsOf(tenant, value).size > 1;
}

/** `code -> text` of a field the tenant gave in more than one language, as a plain object; undefined for one language. */
function translatedMap(tenant, value) {
  return isTranslated(tenant, value) ? Object.fromEntries(textsOf(tenant, value)) : undefined;
}

/**
 * What the head needs to show each reader their own language: every translated welcome, footer,
 * voice label and voice description, keyed by the head's language code (voices by `id`), plus the
 * default language the head's single text is in. Undefined when the tenant translates none of
 * them, so a tenant that lists one language renders nothing extra anywhere.
 *
 * A field written as a plain string is left out, and the head's own text for it stands.
 *
 * @param {{ locale: { default: string }, welcome: unknown, footer: unknown, voices: Array<{ id: string, label: unknown, description?: unknown }> }} tenant
 */
export function tenantTextsOf(tenant) {
  const welcome = translatedMap(tenant, tenant.welcome);
  const footer = translatedMap(tenant, tenant.footer);
  const voices = {};
  for (const voice of tenant.voices) {
    const label = translatedMap(tenant, voice.label);
    const description = voice.description === undefined ? undefined : translatedMap(tenant, voice.description);
    if (label || description) voices[voice.id] = { ...(label ? { label } : {}), ...(description ? { description } : {}) };
  }
  if (!welcome && !footer && Object.keys(voices).length === 0) return undefined;
  return {
    default: normalizeClientLocale(tenant.locale.default),
    ...(welcome ? { welcome } : {}),
    ...(footer ? { footer } : {}),
    ...(Object.keys(voices).length > 0 ? { voices } : {}),
  };
}

/** A language tag as people write one (`it`, `en-US`, `zh_Hans`). The head resolves a tag by its
 * primary subtag, so a key such as `it-../x` would still read as Italian; and a key is also a
 * directory name in the legal layout, so only the plain shape is allowed. */
const LANGUAGE_TAG = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8})*$/;

/**
 * Schema refinement for one translatable field: every key is a language the tenant supports, no
 * two keys are the same language, and the default language has an entry. `report` receives the
 * path and message of each problem; a string needs no check.
 *
 * @param {unknown} value
 * @param {{ default: string, supported: string[] }} locale
 * @param {Array<string | number>} path
 * @param {(path: Array<string | number>, message: string) => void} report
 */
export function checkTextMap(value, locale, path, report) {
  if (!isTextMap(value)) return;
  const supported = supportedCodes(locale);
  const seen = new Set();
  for (const tag of Object.keys(value)) {
    if (!LANGUAGE_TAG.test(tag)) {
      report([...path, tag], `"${tag}" is not a language tag (a code such as "it" or "en-US")`);
      continue;
    }
    const code = normalizeClientLocale(tag);
    if (code === undefined || !supported.includes(code)) {
      report([...path, tag], `"${tag}" is not in locale.supported (${supported.join(", ")})`);
    } else if (seen.has(code)) {
      report([...path, tag], `"${tag}" is the same language as another key of this map`);
    }
    if (code !== undefined) seen.add(code);
  }
  const defaultCode = normalizeClientLocale(locale.default);
  if (defaultCode !== undefined && !seen.has(defaultCode)) {
    report(path, `needs an entry for the default language "${locale.default}" (a map holds the text every other reader falls back to)`);
  }
}
