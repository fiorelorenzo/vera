import type {
  Agent,
  TModelSpec,
  TStartupConfig,
  TTenantTextMap,
  TTenantTexts,
  TSharedLinkStartupConfig,
} from 'librechat-data-provider';

type VoiceTexts = NonNullable<TTenantTexts['voices']>[string];

/** The language the head loads for a tag it has an alias for (`i18n.ts`, `localeAliases`), lowercased. */
const LANGUAGE_ALIASES: Record<string, string> = {
  pt: 'pt-pt',
  zh: 'zh-hans',
  'zh-cn': 'zh-hans',
  'zh-sg': 'zh-hans',
  'zh-tw': 'zh-hant',
  'zh-hk': 'zh-hant',
  'zh-mo': 'zh-hant',
  'he-he': 'he',
};

/**
 * The key of `map` for the language the person reads: the key that is their language, then the key
 * of its primary subtag (`en-US` reads `en`), then, for a bare language, the first key that is a
 * variant of it. Tags are compared without case and with `_` as `-`; `auto` is the browser's
 * language, as the head's own language setting reads it. A script or region the tenant did not
 * list (`zh-Hant` against `zh-Hans`) has no key.
 *
 * This does not import `~/locales/i18n`, which starts the translation library as a side effect of
 * being loaded and so cannot sit under every data hook. `tenantTexts.spec.ts` checks that it agrees
 * with `normalizeLocale` on every language the head ships and on its aliases.
 */
function keyFor(map: TTenantTextMap, lang: string): string | undefined {
  const requested =
    lang === 'auto' ? (typeof navigator !== 'undefined' && navigator.language) || 'en' : lang;
  const tag = requested.replace(/_/g, '-').toLowerCase();
  const wanted = LANGUAGE_ALIASES[tag] ?? tag;
  const primary = wanted.split('-')[0];
  const keys = Object.keys(map);
  return (
    keys.find((k) => k.toLowerCase() === wanted) ??
    keys.find((k) => k.toLowerCase() === primary) ??
    (wanted === primary ? keys.find((k) => k.toLowerCase().split('-')[0] === primary) : undefined)
  );
}

/**
 * The text of `map` for a field that has no text of the head's own to fall back on (the face's lines): the person's language, else
 * the deployment's default language, else nothing. Unlike `pickTenantText` it answers the default language too.
 */
export function pickText(
  map: TTenantTextMap | undefined,
  lang: string | undefined,
  defaultLang: string,
): string | undefined {
  if (!map) {
    return undefined;
  }
  const key = (lang ? keyFor(map, lang) : undefined) ?? keyFor(map, defaultLang);
  return key === undefined ? undefined : map[key];
}

/**
 * The text of `map` in the person's language, when it is a language other than the deployment's
 * default. Undefined for the default language, for a language the map lacks and for a field the
 * deployment gave in one language, and then the head's own string stays: it is what the head
 * serves for the default language, so anything changed on the head after the render (an agent
 * renamed in the builder, a welcome set through a role override) is not overwritten for the
 * people who read it.
 *
 * The person's language is the one the head already resolved for them (their choice, then the
 * deployment's default language), so the text and the interface around it are always in the same
 * language. The browser's is read only when the person picked Automatic, as the interface does.
 */
export function pickTenantText(
  texts: TTenantTexts,
  map: TTenantTextMap | undefined,
  lang: string | undefined,
): string | undefined {
  if (!map || !lang) {
    return undefined;
  }
  const key = keyFor(map, lang);
  return key === undefined || key.toLowerCase() === texts.default.toLowerCase()
    ? undefined
    : map[key];
}

function localizeSpec(spec: TModelSpec, texts: TTenantTexts, lang: string | undefined): TModelSpec {
  const voice: VoiceTexts | undefined = texts.voices?.[spec.name];
  if (!voice) {
    return spec;
  }
  const label = pickTenantText(texts, voice.label, lang);
  const description = pickTenantText(texts, voice.description, lang);
  if (
    (label ?? spec.label) === spec.label &&
    (description ?? spec.description) === spec.description
  ) {
    return spec;
  }
  return {
    ...spec,
    ...(label !== undefined ? { label } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}

/**
 * The startup config with the welcome, the footer and each voice's label and description in the
 * person's language. The same object when the deployment gives one language (no `tenantTexts`)
 * or nothing differs, so a deployment that never opted in renders exactly what it always did.
 *
 * Every surface that shows a voice's label or description reads them from here (the picker, the
 * landing, the mention list), which is what keeps a picker from being half translated. Only the
 * text a person reads is replaced: nothing here reaches the model.
 */
export function localizeStartupConfig(
  config: TStartupConfig,
  lang: string | undefined,
): TStartupConfig {
  const texts = config?.tenantTexts;
  if (!texts) {
    return config;
  }
  let next = config;

  const welcome = pickTenantText(texts, texts.welcome, lang);
  if (
    welcome !== undefined &&
    typeof config.interface?.customWelcome === 'string' &&
    welcome !== config.interface.customWelcome
  ) {
    next = { ...next, interface: { ...config.interface, customWelcome: welcome } };
  }

  const footer = pickTenantText(texts, texts.footer, lang);
  if (
    footer !== undefined &&
    typeof config.customFooter === 'string' &&
    footer !== config.customFooter
  ) {
    next = { ...next, customFooter: footer };
  }

  const specs = config.modelSpecs;
  if (specs?.list?.length && texts.voices) {
    const localized = specs.list.map((spec) => localizeSpec(spec, texts, lang));
    if (localized.some((spec, index) => spec !== specs.list[index])) {
      next = { ...next, modelSpecs: { ...specs, list: localized } };
    }
  }
  return next;
}

/** A shared link's startup config carries the footer alone. */
export function localizeSharedConfig(
  config: TSharedLinkStartupConfig,
  lang: string | undefined,
): TSharedLinkStartupConfig {
  const texts = config?.tenantTexts;
  if (!texts) {
    return config;
  }
  const footer = pickTenantText(texts, texts.footer, lang);
  return footer !== undefined &&
    typeof config.customFooter === 'string' &&
    footer !== config.customFooter
    ? { ...config, customFooter: footer }
    : config;
}

/**
 * The agent with the name and description of its voice in the person's language, for every place
 * an agent is shown by name (the message author, the landing, the mention list, the schedules).
 * The same object for an agent that is not a voice, and for a voice whose text is the agent record's own.
 * The agent's instructions are not touched: what the model is told never depends on the reader.
 */
export function localizeAgent<T extends Pick<Agent, 'id' | 'name' | 'description'>>(
  agent: T,
  config: TStartupConfig | undefined,
  lang: string | undefined,
): T {
  if (!config || !agent?.id) {
    return agent;
  }
  const spec = config.modelSpecs?.list?.find((entry) => entry.preset?.agent_id === agent.id);
  if (spec === undefined) {
    return agent;
  }
  const texts = config.tenantTexts;
  const voice = texts?.voices?.[spec.name];
  const name = texts && voice ? pickTenantText(texts, voice.label, lang) : undefined;
  /**
   * The voice's description in the person's language, else the spec's: the head cut the spec's down to the voices this person's
   * role may use (a voice that calls other voices names only theirs, LOR-729), where the agent record is the owner's whole text.
   */
  const description =
    (texts && voice ? pickTenantText(texts, voice.description, lang) : undefined) ??
    (typeof spec.description === 'string' ? spec.description : undefined);
  if (
    (name ?? agent.name) === agent.name &&
    (description ?? agent.description) === agent.description
  ) {
    return agent;
  }
  return {
    ...agent,
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
  };
}
