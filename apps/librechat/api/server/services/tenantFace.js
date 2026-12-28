/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/head/new-chat.md ("The voices' faces").
 *
 * The voices' faces, read from `TENANT_FACE`, which `render-env.mjs` writes only where `features.face` is on:
 * `{ default, palette, words?, style?, looks? }`. `words` holds the lines the tenant wrote for the face's expressions by language
 * code, `style` how every face is drawn and `looks` the character each voice wears, by voice id. Absent or unreadable, there is no
 * face: the config answer carries none and the head draws the mark as before. A `style` or a look that is not well formed is left
 * out and the rest kept; which ids the head can draw is the page's to know (`client/src/components/Face/ids.js`).
 *
 * Where there is a Settings service, `style` and `looks` are what it reads from the configuration now (`liveTenantFace`), so a face
 * chosen in Settings shows without a restart. When it does not answer, what it last answered is served; `TENANT_FACE`, which
 * holds the last render's, is what is left when there is no such service or it never answered. A picture that change drew again
 * reaches the picker the same way (`liveIcons`) and a new message's stamp (`withLiveSpecIcon`).
 *
 * A person is told the looks of the voices they may use and of no other, a voice of somebody else's included; a guest the main
 * voice's alone.
 */
const { z } = require('zod');
const { logger } = require('@librechat/data-schemas');
const { fetchFace, settingsConfigured } = require('~/server/services/tenantChoices');
const { identityHeaders } = require('~/server/services/tenantIdentity');
const { canUseVoice, installationVoices } = require('~/server/services/tenantAccess');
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
/** @type {object | null} the last faces the service answered: newer than `TENANT_FACE`, so what is served when it fails to */
let lastAnswered = null;
/** Changes made through this head, so that an answer asked before one is not kept as the last. */
let changes = 0;

async function askLive(user) {
  const asked = changes;
  const parsed = liveSchema.safeParse(await fetchFace(user));
  if (!parsed.success) {
    return lastAnswered;
  }
  if (asked === changes) {
    lastAnswered = parsed.data;
  }
  return parsed.data;
}

/**
 * The service's `{ style, looks }`, or null. Asked as the person whose page asks, at most once every `LIVE_MS` for all of them; a
 * request the head can sign nothing for (a guest's) takes what was last answered.
 */
function liveLooks(user) {
  if (!settingsConfigured()) {
    return null;
  }
  if (live && Date.now() - live.at < LIVE_MS) {
    return live.answer;
  }
  if (Object.keys(identityHeaders(user, { aud: 'settings' })).length === 0) {
    return live?.answer ?? lastAnswered;
  }
  live = { at: Date.now(), answer: askLive(user) };
  return live.answer;
}

/** The configuration just changed through this head: the next page asks the service again. */
function forgetLiveFace() {
  changes += 1;
  live = undefined;
}

/**
 * The looks `user` may be told of, out of every voice's.
 * @param {{ id?: string, _id?: unknown, email?: string, role?: string }} user
 * @param {Record<string, object | undefined>} looks by voice id
 * @param {{ list?: { name?: string, softDefault?: boolean }[] } | undefined} modelSpecs every voice, before any cut by role
 */
function looksOf(user, looks, modelSpecs) {
  const list = installationVoices(modelSpecs);
  const main =
    list.find((spec) => spec.softDefault === true) ?? (list.length === 1 ? list[0] : null);
  const guest = isGuest(user);
  return Object.fromEntries(
    Object.entries(looks).filter(([id]) => (guest ? id === main?.name : canUseVoice(user, id))),
  );
}

/**
 * The face a signed-in person is sent: `TENANT_FACE`, with the style and the looks the configuration holds now, the looks cut to
 * their own voices.
 * @param {{ id?: string, _id?: unknown, email?: string, role?: string }} user
 * @param {{ list?: { name?: string, softDefault?: boolean }[] } | undefined} modelSpecs every voice, before any cut by role
 */
async function liveTenantFace(user, modelSpecs) {
  const configured = getTenantFace();
  if (!configured) {
    return undefined;
  }
  const answered = await liveLooks(user);
  const face = answered ? { ...configured, ...answered } : configured;
  return face.looks ? { ...face, looks: looksOf(user, face.looks, modelSpecs) } : face;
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

/**
 * `appConfig` with the voice `name`'s entry holding the picture its agent has now, for the request that starts a message there: the
 * message and the conversation are stamped with the entry's address, and the loaded one may name a file that is gone.
 * @param {{ modelSpecs?: { list?: { name?: string, iconURL?: string, preset?: { agent_id?: string } }[] } }} appConfig
 * @param {unknown} name the spec the request names
 */
async function withLiveSpecIcon(appConfig, name) {
  const spec = appConfig?.modelSpecs?.list?.find((entry) => entry.name === name);
  if (!spec) {
    return appConfig;
  }
  const { list } = await liveIcons({ list: [spec] });
  if (list[0].iconURL === spec.iconURL) {
    return appConfig;
  }
  return {
    ...appConfig,
    modelSpecs: {
      ...appConfig.modelSpecs,
      list: appConfig.modelSpecs.list.map((entry) => (entry === spec ? list[0] : entry)),
    },
  };
}

module.exports = { liveTenantFace, liveIcons, withLiveSpecIcon, forgetLiveFace };
