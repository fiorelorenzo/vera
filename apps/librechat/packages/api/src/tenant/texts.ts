import { z } from 'zod';
import { logger } from '@librechat/data-schemas';
import type { TTenantTexts } from 'librechat-data-provider';

/** What a deployment can say in more than one language, as the renderer hands it over. */
export type TenantTextsEnv = Record<string, string | undefined>;

/** Linux refuses a process whose single environment string passes 128 KiB, and every authenticated
 *  `/api/config` answer carries these texts, so the bound is well under both. */
const MAX_TEXTS_LENGTH = 64 * 1024;

/** A language as the head names its resources (`it`, `pt-BR`, `zh-Hans`). */
const languageCode = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/);

/** `language -> text`; every language the field speaks. */
const textMap = z.record(languageCode, z.string()).refine((map) => Object.keys(map).length > 0);

const tenantTextsSchema: z.ZodType<TTenantTexts> = z
  .object({
    default: languageCode,
    welcome: textMap.optional(),
    footer: textMap.optional(),
    voices: z
      .record(z.string(), z.object({ label: textMap.optional(), description: textMap.optional() }))
      .optional(),
  })
  .refine((texts) => texts.welcome ?? texts.footer ?? texts.voices);

/**
 * Parses `TENANT_TEXTS`: the text a deployment gives in more than one language (welcome, footer,
 * and each voice's label and description), keyed by language and, for a voice, by the voice's id.
 *
 * Product patch: the head serves one welcome, one footer and one label per voice, and nothing
 * server-side knows which language a person reads. The renderer hands every language over, the
 * config answer carries them, and the client picks by the language it already resolved for the
 * person. Undefined when the variable is unset, empty or malformed (a warning says which), and
 * then the head behaves as it always did: one text per field, in the deployment's default language.
 */
export function parseTenantTexts(raw: string | undefined): TTenantTexts | undefined {
  if (raw == null || raw.trim() === '') {
    return undefined;
  }
  if (raw.length > MAX_TEXTS_LENGTH) {
    logger.warn('[tenantTexts] TENANT_TEXTS is too large, ignoring it');
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    logger.warn(
      `[tenantTexts] TENANT_TEXTS is not valid JSON, ignoring it: ${(error as Error).message}`,
    );
    return undefined;
  }
  const parsed = tenantTextsSchema.safeParse(json);
  if (!parsed.success) {
    logger.warn(
      `[tenantTexts] TENANT_TEXTS does not have the expected shape, ignoring it: ${parsed.error.message}`,
    );
    return undefined;
  }
  return parsed.data;
}

let cachedRaw: string | undefined;
let cachedTexts: TTenantTexts | undefined;

/** The deployment's texts, read from the environment; the parse is skipped while the variable is
 *  unchanged, so this is cheap enough for a per-request route. */
export function getTenantTexts(env: TenantTextsEnv = process.env): TTenantTexts | undefined {
  const raw = env.TENANT_TEXTS;
  if (raw !== cachedRaw) {
    cachedRaw = raw;
    cachedTexts = parseTenantTexts(raw);
  }
  return cachedTexts;
}

/** What a shared link's footer needs from the texts: the footer's own map and the default language. */
export function getTenantFooterTexts(env: TenantTextsEnv = process.env): TTenantTexts | undefined {
  const texts = getTenantTexts(env);
  return texts?.footer ? { default: texts.default, footer: texts.footer } : undefined;
}
