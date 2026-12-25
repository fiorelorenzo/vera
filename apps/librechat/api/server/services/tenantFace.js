/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("The voices' faces").
 *
 * The voices' faces, read from `TENANT_FACE`, which `render-env.mjs` writes only where `features.face` is on:
 * `{ default, palette, words?, style?, looks? }`. `words` holds the lines the tenant wrote for the face's expressions by language
 * code, `style` how every face is drawn and `looks` the character each voice wears, by voice id. Absent or unreadable, there is no
 * face: the config answer carries none and the head draws the mark as before. A `style` or a look that is not well formed is left
 * out and the rest kept; which ids the head can draw is the page's to know (`client/src/components/Face/ids.js`).
 *
 * A person is told the looks of the voices they may use and of no other, a voice of somebody else's included; a guest the main
 * voice's alone.
 */
const { z } = require('zod');
const { logger } = require('@librechat/data-schemas');
const { canUseVoice } = require('~/server/services/tenantAccess');
const { isGuest } = require('~/server/services/guestRole');

/** The expressions the tenant may write words for (`FACE_EXPRESSIONS` in `src/render/brand/face.mjs`). */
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
/** An id of the drawing (a style, a character, a colour, an accessory). */
const id = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const look = z.object({
  character: id,
  color: id.optional().catch(undefined),
  accessory: id.optional().catch(undefined),
  glasses: z.boolean().optional().catch(undefined),
});

const faceSchema = z.object({
  default: language,
  palette: triple.extend({ dark: triple }),
  words: z
    .object(Object.fromEntries(EXPRESSIONS.map((name) => [name, line.optional()])))
    .strict()
    .optional(),
  style: id.optional().catch(undefined),
  /* One voice's malformed look costs that voice its face, never the others theirs. */
  looks: z.record(z.string().min(1), look.optional().catch(undefined)).optional().catch(undefined),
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

/**
 * The looks `user` may be told of, out of every voice's.
 * @param {{ id?: string, _id?: unknown, email?: string, role?: string }} user
 * @param {Record<string, object | undefined>} looks by voice id
 * @param {{ list?: { name?: string, softDefault?: boolean }[] } | undefined} modelSpecs every voice, before any cut by role
 */
function looksOf(user, looks, modelSpecs) {
  const list = modelSpecs?.list ?? [];
  const main =
    list.find((spec) => spec.softDefault === true) ?? (list.length === 1 ? list[0] : null);
  const guest = isGuest(user);
  return Object.fromEntries(
    Object.entries(looks).filter(([id]) => (guest ? id === main?.name : canUseVoice(user, id))),
  );
}

/**
 * The face a signed-in person is sent: `TENANT_FACE`, its looks cut to their own voices.
 * @param {{ id?: string, _id?: unknown, email?: string, role?: string }} user
 * @param {{ list?: { name?: string, softDefault?: boolean }[] } | undefined} modelSpecs every voice, before any cut by role
 */
function tenantFaceFor(user, modelSpecs) {
  const face = getTenantFace();
  return face?.looks ? { ...face, looks: looksOf(user, face.looks, modelSpecs) } : face;
}

module.exports = { tenantFaceFor };
