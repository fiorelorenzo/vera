/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * Which voices a person may talk to. A voice is an agent the assistant syncs (`src/render/sync-agents.mjs`)
 * and is listed in the rendered `modelSpecs`: the spec's `name` is the voice id and `preset.agent_id` is its agent. The role of
 * the signed-in person (`tenantAccess.js`) decides:
 *
 *  - the picker (`/api/config`'s `modelSpecs`) lists only the voices the role allows, and, where the role has the picker off
 *    (`voicePicker`), marks the person's start voice as the default every new chat opens on;
 *  - a chat request that names a voice the role does not allow, by `spec` or by `agent_id` (a scheduled run posts the
 *    agent with no spec), is refused before anything runs, whatever the picker showed; with the picker off, so is a request
 *    that starts a NEW conversation on a voice other than the start voice.
 *
 * An agent a person made for themselves is a voice of theirs alone, listed for their request only (`ownAgentDoors.js`): it is
 * started and scheduled whatever the picker switch says, is never where a new chat starts, and nothing of its words is cut.
 * An agent that is no voice (a voice's subagent, one of the old builder's) is not a voice and is judged as it always was.
 */
const { installationWork } = require('@librechat/data-schemas');
const { personLanguage } = require('@librechat/api');
const { SystemRoles } = require('librechat-data-provider');
const {
  canUseVoice,
  canPickVoice,
  canSee,
  isOwnVoice,
  installationVoices,
} = require('./tenantAccess');

/** @param {{ list?: unknown } | null | undefined} modelSpecs */
const specsOf = (modelSpecs) => (Array.isArray(modelSpecs?.list) ? modelSpecs.list : []);

/** The strings a refusal is shown as, in the person's language (`personLanguage`). */
const REFUSAL = {
  en: 'This agent is not available to you.',
  it: 'Questo agente non è disponibile per te.',
};

/** What a new chat on another voice is refused with when the person's role has the voice picker off; `name` is their start voice's. */
const PICKER_OFF = {
  en: (name) => `New chats start with ${name}. Reload the page and try again.`,
  it: (name) => `Le nuove chat partono con ${name}. Ricarica la pagina e riprova.`,
};

/** What saving a schedule on another voice is refused with under the same role setting: the form offers the start voice only, so a reload is not the fix. */
const SCHEDULE_PICKER_OFF = {
  en: (name) => `A schedule runs with ${name}. Choose ${name} as the agent and save again.`,
  it: (name) =>
    `Una pianificazione parte con ${name}. Scegli ${name} come agente e salva di nuovo.`,
};

/** The name the installation gave the voice `voice` (its spec's label, as `services/tenantVera.js` names the first one), or "Vera". */
const startName = (modelSpecs, voice) =>
  specsOf(modelSpecs).find((spec) => spec.name === voice)?.label ?? 'Vera';

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * `text` with the names of the voices that are not `visible` taken out. A voice's own description may say which other voices
 * it calls ("... e chiama Seaview, Vortex, Harbor o Initech per una cosa loro."), and a person whose role holds none of them must
 * not read the owner's list of clients. A run of voice names joined by commas and "o", "e", "or" or "and" is rebuilt with the visible
 * ones; when none is left the whole clause the run sat in goes (from the comma before it to the end of the sentence). A text that
 * names no hidden voice is returned as it was.
 * @param {string} text
 * @param {string[]} everyLabel the label of every voice, in every language
 * @param {Set<string>} visibleLabels the labels of the voices the person may use
 */
function withoutHiddenVoices(text, everyLabel, visibleLabels) {
  const labels = [...new Set(everyLabel.filter((label) => label !== ''))];
  if (typeof text !== 'string' || labels.every((label) => visibleLabels.has(label))) {
    return text;
  }
  const name = labels
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  const one = `(?<![\\p{L}\\p{N}])(?:${name})(?![\\p{L}\\p{N}])`;
  const run = new RegExp(`${one}(?:(?:,\\s*|\\s+(?:o|e|or|and|oppure)\\s+)${one})*`, 'gu');
  const single = new RegExp(one, 'gu');
  let out = '';
  let done = 0;
  for (const found of text.matchAll(run)) {
    const names = found[0].match(single) ?? [];
    if (names.every((label) => visibleLabels.has(label))) {
      continue;
    }
    const kept = names.filter((label) => visibleLabels.has(label));
    if (kept.length > 0) {
      const joiner = found[0].match(/\s(o|e|or|and|oppure)\s+\S+$/u)?.[1] ?? 'o';
      out += text.slice(done, found.index);
      out +=
        kept.length === 1
          ? kept[0]
          : `${kept.slice(0, -1).join(', ')} ${joiner} ${kept[kept.length - 1]}`;
      done = found.index + found[0].length;
      continue;
    }
    // None is visible: the clause goes, from the last comma before the run (or the start of its sentence) up to the sentence's end.
    const before = text.slice(done, found.index);
    const comma = before.lastIndexOf(',');
    const sentence = Math.max(
      before.lastIndexOf('. '),
      before.lastIndexOf('! '),
      before.lastIndexOf('? '),
    );
    let cut = 0;
    if (comma > sentence) {
      cut = comma;
    } else if (sentence >= 0) {
      cut = sentence + 2;
    }
    const from = done + cut;
    const rest = text.slice(found.index + found[0].length);
    const stop = rest.search(/[.!?](?:\s|$)/u);
    out += text.slice(done, from);
    done = found.index + found[0].length + (stop < 0 ? rest.length : stop);
    if (comma <= sentence && stop >= 0) {
      // The whole sentence went: its full stop and the space after it go too.
      done += 1;
      while (text[done] === ' ') {
        done += 1;
      }
    }
  }
  return out + text.slice(done);
}

/** The label of every voice, whatever the language: the rendered spec's and each translated one. */
function everyVoiceLabel(modelSpecs, tenantTexts) {
  const labels = new Set();
  for (const spec of installationVoices(modelSpecs)) {
    if (typeof spec?.label === 'string') {
      labels.add(spec.label);
    }
  }
  for (const voice of Object.values(tenantTexts?.voices ?? {})) {
    for (const label of Object.values(voice?.label ?? {})) {
      if (typeof label === 'string') {
        labels.add(label);
      }
    }
  }
  return [...labels];
}

/**
 * `modelSpecs` with only the voices `user` may use, and each kept voice's description without the names of the voices the person
 * may not use. Unchanged for a config with no list.
 * @template {{ list?: Array<{ name?: string }> }} T
 * @param {{ email?: string } | null | undefined} user the verified session's user
 * @param {T | undefined} modelSpecs
 * @param {{ voices?: Record<string, { label?: Record<string, string> }> } | null} [tenantTexts] translated labels, so a name in another language is known too
 * @returns {T | undefined}
 */
function filterModelSpecs(user, modelSpecs, tenantTexts = null) {
  if (!Array.isArray(modelSpecs?.list)) {
    return modelSpecs;
  }
  const every = everyVoiceLabel(modelSpecs, tenantTexts);
  const held = installationVoices(modelSpecs).filter((spec) => canUseVoice(user, spec?.name));
  const visible = new Set(held.flatMap((spec) => voiceLabels(spec, tenantTexts)));
  // A person with the picker off starts every new chat on their start voice, whatever they used last: that spec is the
  // hard default the head's `getDefaultModelSpec` returns ahead of the soft default and of the last conversation's spec.
  const start = canPickVoice(user) ? null : startVoice(user, modelSpecs);
  const own = modelSpecs.list.filter(
    (spec) => isOwnVoice(spec?.name) && canUseVoice(user, spec.name),
  );
  return {
    ...modelSpecs,
    list: [
      ...held.map((spec) => {
        const kept =
          typeof spec.description === 'string'
            ? { ...spec, description: withoutHiddenVoices(spec.description, every, visible) }
            : spec;
        return start !== null && spec.name === start ? { ...kept, default: true } : kept;
      }),
      ...own,
    ],
  };
}

/** A voice's labels: the rendered one and the translated ones. */
function voiceLabels(spec, tenantTexts) {
  return [spec?.label, ...Object.values(tenantTexts?.voices?.[spec?.name]?.label ?? {})].filter(
    (label) => typeof label === 'string',
  );
}

/**
 * The translated texts for `user`: the voices the person may not use are dropped, and a kept voice's description loses the names of
 * those voices. Without voice texts, the same object.
 * @param {{ email?: string } | null | undefined} user
 * @param {{ voices?: Record<string, { label?: Record<string, string>, description?: Record<string, string> }> } | null | undefined} tenantTexts
 * @param {{ list?: Array<{ name?: string, label?: string }> } | undefined} modelSpecs the full list, before the role's cut
 */
function filterTenantTexts(user, tenantTexts, modelSpecs) {
  if (tenantTexts?.voices == null) {
    return tenantTexts;
  }
  const every = everyVoiceLabel(modelSpecs, tenantTexts);
  const allowed = Object.keys(tenantTexts.voices).filter((id) => canUseVoice(user, id));
  const listed = installationVoices(modelSpecs);
  const visible = new Set(
    [...new Set([...listed.map((spec) => spec?.name), ...Object.keys(tenantTexts.voices)])]
      .filter((id) => typeof id === 'string' && canUseVoice(user, id))
      .flatMap((id) =>
        voiceLabels(listed.find((spec) => spec?.name === id) ?? { name: id }, tenantTexts),
      ),
  );
  const voices = {};
  for (const id of allowed) {
    const { label, description } = tenantTexts.voices[id];
    voices[id] = {
      ...(label ? { label } : {}),
      ...(description
        ? {
            description: Object.fromEntries(
              Object.entries(description).map(([lang, text]) => [
                lang,
                withoutHiddenVoices(text, every, visible),
              ]),
            ),
          }
        : {}),
    };
  }
  return { ...tenantTexts, voices };
}

/**
 * The voice ids a request names, from the spec it posted and the agent ids it posted (the agent, an added conversation's
 * agent). Ids that match no voice are no voice and name nothing.
 * @param {{ list?: unknown } | undefined} modelSpecs
 * @param {{ spec?: unknown, agentIds?: unknown[] }} named
 * @returns {string[]}
 */
function voicesNamed(modelSpecs, { spec, agentIds = [] }) {
  const voices = new Set();
  for (const entry of specsOf(modelSpecs)) {
    const name = typeof entry?.name === 'string' ? entry.name : null;
    if (name == null) {
      continue;
    }
    const agentId = entry?.preset?.agent_id;
    if (
      spec === name ||
      (typeof agentId === 'string' && agentId !== '' && agentIds.includes(agentId))
    ) {
      voices.add(name);
    }
  }
  return [...voices];
}

/**
 * The voice a new chat starts on for `user`: the tenant's default voice (the spec marked `softDefault`) when the role holds
 * it, else the first voice the role holds, in the picker's order; `null` when the role holds none. The one answer the picker's
 * default (`filterModelSpecs`) and the refusal of a new chat on another voice (`createVoiceGate`) both read.
 * @param {{ email?: string } | null | undefined} user the verified session's user
 * @param {{ list?: unknown } | null | undefined} modelSpecs the full list, before the role's cut
 * @returns {string | null}
 */
function startVoice(user, modelSpecs) {
  const held = installationVoices(modelSpecs).filter(
    (spec) => typeof spec?.name === 'string' && canUseVoice(user, spec.name),
  );
  return (held.find((spec) => spec.softDefault === true) ?? held[0])?.name ?? null;
}

/**
 * Whether the request goes on with a conversation that already exists and is the person's, and every voice it names (`voices`) is
 * that conversation's own. A new conversation (no id, or `new`) is not one. A conversation that cannot be read is not one either,
 * so a failing lookup refuses (the picker is off for this person) and never lets a request through.
 */
async function continuesConversation(req, voices, modelSpecs, getConvo) {
  const conversationId = req.body?.conversationId;
  const userId = req.user?.id ?? req.user?._id;
  if (
    typeof conversationId !== 'string' ||
    conversationId === '' ||
    conversationId === 'new' ||
    userId == null
  ) {
    return false;
  }
  try {
    const convo = await getConvo(String(userId), conversationId);
    if (convo == null) {
      return false;
    }
    const own = voicesNamed(modelSpecs, { spec: convo.spec, agentIds: [convo.agent_id] });
    return voices.every((voice) => own.includes(voice));
  } catch {
    return false;
  }
}

/**
 * The agents chat chain's gate, over `getConvo(userId, conversationId)` (the conversation as its owner stored it).
 *
 * It refuses (403) a request that names a voice the signed-in person's role does not allow (`tenant_voice_forbidden`), and, for a
 * person whose role has the voice picker off (`canPickVoice`), a request that starts a NEW conversation on a voice other
 * than their start voice (`tenant_voice_picker_off`): refused and not moved to the start voice, because a request that names a voice
 * (a stale tab, a scheduled run, an API call) gets that voice's tools and persona or an answer saying it did not, never another's
 * under its name. A conversation that already exists and is on that voice keeps working, whatever the switch says. The person is
 * `req.user`; the spec and agent ids are only the voices being asked for, never who asks.
 * @param {(userId: string, conversationId: string) => Promise<{ spec?: string, agent_id?: string } | null>} getConvo
 */
function createVoiceGate(getConvo) {
  return async function tenantVoiceGate(req, res, next) {
    const body = req.body ?? {};
    const modelSpecs = req.config?.modelSpecs;
    const named = voicesNamed(modelSpecs, {
      spec: body.spec,
      agentIds: [body.agent_id, body.addedConvo?.agent_id],
    });
    const refused = named.find((voice) => !canUseVoice(req.user, voice));
    if (refused !== undefined) {
      return res
        .status(403)
        .json({ error: 'tenant_voice_forbidden', message: REFUSAL[personLanguage(req.headers)] });
    }
    // A run the head's own scheduler starts with the routine's stored agent is not a person starting a chat from the picker: it
    // carries the signed trigger identity (`req._isAgentTrigger`, a verified JWT scope) and a schedule occurrence in its body
    // (`req._isScheduledFire`, set only from that), neither of which a request body or header can set. Interactive chats are judged below.
    if (canPickVoice(req.user) || (req._isAgentTrigger === true && req._isScheduledFire === true)) {
      return next();
    }
    const start = startVoice(req.user, modelSpecs);
    const elsewhere = named.filter((voice) => voice !== start && !isOwnVoice(voice));
    if (
      elsewhere.length === 0 ||
      (await continuesConversation(req, elsewhere, modelSpecs, getConvo))
    ) {
      return next();
    }
    return res.status(403).json({
      error: 'tenant_voice_picker_off',
      message: PICKER_OFF[personLanguage(req.headers)](startName(modelSpecs, start)),
    });
  };
}

/** The gate over the head's own conversation store. */
const tenantVoiceGate = createVoiceGate((userId, conversationId) =>
  require('~/models').getConvo(userId, conversationId),
);

/**
 * Express middleware for saving a schedule (`POST /api/schedules`, `PATCH /api/schedules/:id`): a person whose role has the
 * voice picker off may not give a routine a voice other than their start voice, which is the choice the schedule form is limited to.
 * Refused with 403 `tenant_voice_picker_off` where it is saved, whatever the form showed. A routine that already has the voice
 * keeps it (an edit that names its stored agent again passes), and an agent that is no voice is not judged. Fails closed when the
 * stored schedule cannot be read.
 * @param {(scheduleId: string, userId: string) => Promise<{ agent_id?: string } | null>} getSchedule
 */
function createScheduleVoiceGate(getSchedule) {
  return async function tenantScheduleVoiceGate(req, res, next) {
    const agentId = req.body?.agent_id;
    const modelSpecs = req.config?.modelSpecs;
    if (typeof agentId !== 'string' || canPickVoice(req.user)) {
      return next();
    }
    const named = voicesNamed(modelSpecs, { agentIds: [agentId] });
    const start = startVoice(req.user, modelSpecs);
    if (named.every((voice) => voice === start || isOwnVoice(voice))) {
      return next();
    }
    const userId = req.user?.id ?? req.user?._id;
    if (req.params?.id != null && userId != null) {
      try {
        const existing = await getSchedule(String(req.params.id), String(userId));
        if (existing?.agent_id === agentId) {
          return next();
        }
      } catch {
        // an unreadable schedule is no schedule that already has the voice
      }
    }
    return res.status(403).json({
      error: 'tenant_voice_picker_off',
      message: SCHEDULE_PICKER_OFF[personLanguage(req.headers)](startName(modelSpecs, start)),
    });
  };
}

/** The schedule gate over the head's own schedule store. */
const tenantScheduleVoiceGate = createScheduleVoiceGate((scheduleId, userId) =>
  require('~/models').getScheduleById(scheduleId, userId),
);

/** The strings a refusal to edit a voice is shown as, in the person's language. */
const READ_ONLY = {
  en: 'An agent is edited in Settings, not here.',
  it: 'Un agente si modifica nelle Impostazioni, non qui.',
};

/**
 * The agent ids of the voices (`preset.agent_id` of every rendered spec).
 * @param {{ list?: unknown } | null | undefined} modelSpecs
 * @returns {Set<string>}
 */
function voiceAgentIds(modelSpecs) {
  const ids = new Set();
  for (const entry of specsOf(modelSpecs)) {
    const agentId = entry?.preset?.agent_id;
    if (typeof agentId === 'string' && agentId !== '') {
      ids.add(agentId);
    }
  }
  return ids;
}

/**
 * Express middleware for the routes that make or change an agent (the head's builder): the person needs the `agents` section
 * (`access.agents: personal` and a role that lists it), so with `central` (the default) nobody builds an agent. The one exception
 * is LibreChat's ADMIN role: the sync (`src/render/sync-agents.mjs`) signs in as an administrator and writes the voices through
 * these same routes, so an administrator keeps the API, while the builder is shown to no one (`disableBuilder`, the rail).
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 */
function tenantAgentBuilder(req, res, next) {
  if (req.user?.role === SystemRoles.ADMIN || canSee(req.user, 'agents')) {
    return next();
  }
  return res.status(403).json({ code: 'SECTION_NOT_GRANTED', section: 'agents' });
}

/**
 * Express middleware for the routes that open an agent to be edited, or edit it: refuses (403) a request whose route
 * parameter `param` names a voice unless the caller is the voice's author. A voice belongs to the sync account and the next
 * sync overwrites an edit made anywhere else, so its prompt, tools and subagents are edited in Settings only; the sync account
 * itself is the author and is the one that writes it. An administrator who is not the author is refused as everyone else is
 * (an administrator reads and writes every agent through LibreChat's own capability, which this closes for the voices).
 * `req.config` must already be loaded (`configMiddleware`): with no spec list no id is a voice and nothing is refused.
 * @param {string} param the route parameter holding the agent id
 * @param {(filter: { id: string }) => Promise<{ author?: unknown } | null>} [getAgent] the agent lookup (the models', by default)
 */
function tenantVoiceReadOnly(param, getAgent = (filter) => require('~/models').getAgent(filter)) {
  return async (req, res, next) => {
    const id = req.params?.[param];
    if (typeof id !== 'string' || !voiceAgentIds(req.config?.modelSpecs).has(id)) {
      return next();
    }
    let agent = null;
    try {
      /* TENANT-ONLY: whether the id is one of the installation's voices, which nobody else writes. */
      agent = await installationWork('installation-record', () => getAgent({ id }));
    } catch {
      agent = null;
    }
    if (agent != null && String(agent.author) === String(req.user?.id ?? req.user?._id)) {
      return next();
    }
    const language = personLanguage(req.headers);
    return res.status(403).json({ error: 'tenant_voice_readonly', message: READ_ONLY[language] });
  };
}

module.exports = {
  voiceLabels,
  filterModelSpecs,
  filterTenantTexts,
  withoutHiddenVoices,
  voicesNamed,
  startVoice,
  createVoiceGate,
  tenantVoiceGate,
  createScheduleVoiceGate,
  tenantScheduleVoiceGate,
  voiceAgentIds,
  tenantAgentBuilder,
  tenantVoiceReadOnly,
};
