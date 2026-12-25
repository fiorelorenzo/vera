/**
 * TENANT-ONLY. Never goes upstream: see docs/head/new-chat.md ("The voices' faces").
 *
 * The voices' faces, read from `TENANT_FACE`, which `render-env.mjs` writes only where `features.face` is on:
 * `{ default, palette, words?, style?, looks? }`. `words` holds the lines the tenant wrote for the face's expressions by language
 * code, `style` how every face is drawn and `looks` the character each voice wears, by voice id. Absent or unreadable, there is no
 * face: the config answer carries none and the head draws the mark as before. A `style` or a look that is not well formed is left
 * out and the rest kept; which ids the head can draw is the page's to know (`client/src/components/Face/ids.js`).
 *
 * Where there is a Settings service, `style` and `looks` are what it reads from the configuration now (`liveTenantFace`), so a face
 * chosen in Settings shows without a restart; `TENANT_FACE` is what is left when there is none or it does not answer. A picture
 * that change drew again reaches the picker the same way (`liveIcons`).
 */
const { z } = require('zod');
const { logger } = require('@librechat/data-schemas');
const { fetchFace, settingsConfigured } = require('~/server/services/tenantChoices');
const { identityHeaders } = require('~/server/services/tenantIdentity');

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

/** What the Settings service answers for the faces; an answer without them (faces off in the file) is none. */
const liveSchema = z.object({
  style: id,
  looks: z.record(z.string().min(1), look.optional().catch(undefined)),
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

/** How long an answer of the Settings service is served before it is asked again. A change made through this head drops it at once. */
const LIVE_MS = 5000;

/** @type {{ at: number, answer: Promise<object | null> } | undefined} the looks are the installation's, the same for everyone */
let live;

async function askLive(user) {
  const parsed = liveSchema.safeParse(await fetchFace(user));
  return parsed.success ? parsed.data : null;
}

/**
 * The service's `{ style, looks }`, or null. Asked as the person whose page asks, at most once every `LIVE_MS` for all of them; a
 * request the head can sign nothing for (a guest's) takes what was last answered.
 */
function liveLooks(user) {
  if (live && Date.now() - live.at < LIVE_MS) {
    return live.answer;
  }
  if (
    !settingsConfigured() ||
    Object.keys(identityHeaders(user, { aud: 'settings' })).length === 0
  ) {
    return live?.answer ?? null;
  }
  live = { at: Date.now(), answer: askLive(user) };
  return live.answer;
}

/** The configuration just changed through this head: the next page asks the service again. */
function forgetLiveFace() {
  live = undefined;
}

/**
 * The face a signed-in person is sent: `TENANT_FACE`, with the style and the looks the configuration holds now.
 * @param {{ id?: string, _id?: unknown, email?: string }} user
 */
async function liveTenantFace(user) {
  const face = getTenantFace();
  if (!face) {
    return undefined;
  }
  const looks = await liveLooks(user);
  return looks ? { ...face, ...looks } : face;
}

/**
 * The picker's entries with the picture each voice's agent has now. The head reads `modelSpecs` once, when it starts, and a picture
 * drawn again without a restart replaces the file that list still names.
 * @param {{ list?: { iconURL?: string, preset?: { agent_id?: string } }[] } | undefined} modelSpecs
 */
async function liveIcons(modelSpecs) {
  const ids = (modelSpecs?.list ?? [])
    .filter((spec) => spec.iconURL && spec.preset?.agent_id)
    .map((spec) => spec.preset.agent_id);
  if (ids.length === 0 || !settingsConfigured()) {
    return modelSpecs;
  }
  const { getAgents } = require('~/models');
  const agents = await getAgents({ id: { $in: ids } }, { id: 1, avatar: 1 });
  const pictures = new Map(agents.map((agent) => [agent.id, agent.avatar?.filepath]));
  return {
    ...modelSpecs,
    list: modelSpecs.list.map((spec) => {
      const picture = spec.iconURL ? pictures.get(spec.preset?.agent_id) : undefined;
      return picture ? { ...spec, iconURL: picture } : spec;
    }),
  };
}

module.exports = { liveTenantFace, liveIcons, forgetLiveFace };
