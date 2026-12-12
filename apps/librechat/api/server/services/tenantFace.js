/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("The root voice's face").
 *
 * The root voice's face (LOR-1015), read from `TENANT_FACE`, which `render-env.mjs` writes only where `features.face` is on:
 * `{ default, palette, words? }`. `palette` is the one palette entry the face is drawn in (the tenant's own colours, light and dark),
 * `words` the lines the tenant wrote for the face's expressions by language code. Absent or unreadable, there is no face: the config
 * answer carries none and the head draws the mark as before.
 */
const { z } = require('zod');
const { logger } = require('@librechat/data-schemas');

/** The nine expressions (`FACE_EXPRESSIONS` in `src/render/brand/face.mjs`). */
const EXPRESSIONS = [
  'idle',
  'listening',
  'thinking',
  'working',
  'browsing',
  'waiting',
  'done',
  'sorry',
  'asleep',
];

const language = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/);
/** A palette colour is a 6-digit hex: it is written into a style attribute on the page, so nothing else is let through. */
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const triple = z.object({ fg: color, bg: color, ring: color });
const line = z.record(language, z.string().min(1)).refine((map) => Object.keys(map).length > 0);

const faceSchema = z.object({
  default: language,
  palette: triple.extend({ dark: triple }),
  words: z
    .object(Object.fromEntries(EXPRESSIONS.map((name) => [name, line.optional()])))
    .strict()
    .optional(),
});

/** @type {{ raw: string | undefined, value: object | undefined }} */
let cached = { raw: undefined, value: undefined };

/** The face the tenant configured, or undefined when it is off or unreadable. Read per call (a test flips the variable), parsed once per value. */
function getTenantFace() {
  const raw = process.env.TENANT_FACE;
  if (cached.raw === raw) {
    return cached.value;
  }
  let value;
  if (typeof raw === 'string' && raw.trim() !== '') {
    try {
      const parsed = faceSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        value = parsed.data;
      } else {
        logger.warn(
          `[tenantFace] TENANT_FACE does not have the expected shape, ignoring it: ${parsed.error.message}`,
        );
      }
    } catch (error) {
      logger.warn(`[tenantFace] TENANT_FACE is not valid JSON, ignoring it: ${error.message}`);
    }
  }
  cached = { raw, value };
  return value;
}

module.exports = { getTenantFace };
