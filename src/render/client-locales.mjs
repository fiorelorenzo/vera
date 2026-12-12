// The locales the head ships, and how the head turns a language tag into one of them (LOR-565).
//
// A copy of `supportedLocales`, `localeAliases` and `normalizeLocale` in the fork's
// `client/src/locales/resolve.ts`, because a render must be able to refuse a tenant whose
// `locale` the head cannot show without loading the client's TypeScript. `client-locales.test.mjs`
// compares this copy with the fork's file (`apps/librechat`, a directory of this repo), so a
// locale added or renamed there fails here.
//
// Unlike the client, which falls back to English for a tag it does not know, this returns
// `undefined`: a tenant that names a language the head has no resource for is a mistake to
// report at render time, not a silent English head.

export const CLIENT_LOCALES = [
  "ar", "bo", "bs", "ca", "cs", "da", "de", "en", "es", "et", "fa", "fi", "fr", "he", "hi", "hu", "hy", "id", "is", "it",
  "ja", "ka", "ko", "lt", "lv", "mr", "nb", "nl", "nn", "pl", "pt-BR", "pt-PT", "ru", "sk", "sl", "sv", "ta", "th", "tr", "ug",
  "uk", "vi", "zh-Hans", "zh-Hant",
];

export const CLIENT_LOCALE_ALIASES = {
  "ar-eg": "ar",
  "ca-es": "ca",
  "cs-cz": "cs",
  "da-dk": "da",
  "de-de": "de",
  "en-us": "en",
  "es-es": "es",
  "et-ee": "et",
  "fa-ir": "fa",
  "fi-fi": "fi",
  "fr-fr": "fr",
  "he-he": "he",
  "he-il": "he",
  "hu-hu": "hu",
  "hy-am": "hy",
  "id-id": "id",
  "it-it": "it",
  "ja-jp": "ja",
  "ka-ge": "ka",
  "ko-kr": "ko",
  "lt-lt": "lt",
  "lv-lv": "lv",
  "nl-nl": "nl",
  "pl-pl": "pl",
  pt: "pt-PT",
  "ru-ru": "ru",
  "sv-se": "sv",
  "th-th": "th",
  "tr-tr": "tr",
  "uk-ua": "uk",
  "vi-vn": "vi",
  zh: "zh-Hans",
  "zh-cn": "zh-Hans",
  "zh-sg": "zh-Hans",
  "zh-tw": "zh-Hant",
  "zh-hk": "zh-Hant",
  "zh-mo": "zh-Hant",
};

const byLowercase = new Map(CLIENT_LOCALES.map((locale) => [locale.toLowerCase(), locale]));

/** The head's own resource code for a tag (`it-IT` -> `it`, `en` -> `en`), or `undefined`. */
export function normalizeClientLocale(tag) {
  if (typeof tag !== "string" || tag === "") return undefined;
  const normalized = tag.replace(/_/g, "-").toLowerCase();
  const base = normalized.split("-")[0];
  return byLowercase.get(normalized) ?? CLIENT_LOCALE_ALIASES[normalized] ?? byLowercase.get(base) ?? CLIENT_LOCALE_ALIASES[base];
}
