/**
 * TENANT-ONLY. Never goes upstream: see docs/administer/multi-user.md ("A person's own export").
 *
 * The head's part of a person's export, the mirror of `tenantErasureHead.js`: one exporter per store of `src/erasure/registry.mjs` with `by: "head"` that
 * gives anything, each writing into the export's folder (`tenantExportBundle.js`). Every query is by the person's account id, and every record is written
 * field by field from a list of what is theirs to read: a document is never written whole, so a password, a token, a key or somebody else's name that a
 * record also holds cannot go out with it. A query by account id takes no tenant filter, as in the erasure: an id is one account's in one
 * tenant.
 *
 * Nothing is required here at load but what Node has: the registry's test loads this file to hold the two together.
 */
const path = require('path');
const { Readable } = require('node:stream');

const PICK = {
  profile: [
    'name',
    'username',
    'email',
    'role',
    'provider',
    'createdAt',
    'twoFactorEnabled',
    'termsAcceptedAt',
    'personalization',
    'favorites',
    'pinnedOrder',
    'skillStates',
  ],
  conversation: [
    'conversationId',
    'title',
    'endpoint',
    'model',
    'agent_id',
    'createdAt',
    'updatedAt',
    'tags',
    'chatProjectId',
  ],
  message: [
    'messageId',
    'parentMessageId',
    'sender',
    'isCreatedByUser',
    'createdAt',
    'model',
    'text',
    'content',
    'summary',
    'quotes',
    'feedback',
  ],
  agent: [
    'id',
    'name',
    'description',
    'instructions',
    'provider',
    'model',
    'conversation_starters',
    'tools',
    'category',
    'createdAt',
    'updatedAt',
  ],
  ownAgent: [
    'state',
    'name',
    'description',
    'look',
    'answer',
    'instructions',
    'model',
    'connectors',
    'createdAt',
    'updatedAt',
  ],
};

const picked = (record, keys) =>
  Object.fromEntries(keys.filter((key) => record?.[key] != null).map((key) => [key, record[key]]));

/** A title as one path segment: the same as the services' (`src/erasure/bundle.mjs`). */
const safeName = (text, fallback = 'untitled') =>
  String(text ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 80)
    .trim() || fallback;

const originOf = (url) => {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
};

const day = (value) => (value instanceof Date ? value.toISOString() : String(value ?? ''));

/** The parts of a message by their words and their tool calls; a connector's sign-in address, which a call may carry (`auth`), never goes. */
const partsOf = (content) =>
  Array.isArray(content)
    ? content.map((part) => {
        if (part?.type === 'text' || part?.type === 'think') {
          return picked(part, ['type', 'text', 'think']);
        }
        if (part?.type === 'tool_call') {
          const call = part.tool_call ?? {};
          return { type: part.type, tool_call: picked(call, ['name', 'args', 'output']) };
        }
        return { type: part?.type };
      })
    : undefined;

/** What a message says, as text: its own, or the parts it is made of; a tool call by its name. */
function textOf(message) {
  if (!Array.isArray(message.content) || message.content.length === 0) {
    return message.text ?? '';
  }
  return message.content
    .map((part) => {
      if (part?.type === 'text') {
        return typeof part.text === 'string' ? part.text : (part.text?.value ?? '');
      }
      if (part?.type === 'tool_call') {
        return `_Used ${part.tool_call?.name ?? part.tool_call?.function?.name ?? 'a tool'}_`;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
}

async function* transcript(conversation, messages) {
  yield Buffer.from(`# ${conversation.title || conversation.conversationId}\n\n`);
  for await (const message of messages) {
    const sender = message.sender || (message.isCreatedByUser ? 'You' : 'Vera');
    yield Buffer.from(`## ${sender} (${day(message.createdAt)})\n\n${textOf(message)}\n\n`);
  }
}

const csvLine = (row, columns) =>
  columns
    .map((column) => {
      const value = row[column] instanceof Date ? row[column].toISOString() : (row[column] ?? '');
      /** A spreadsheet runs a cell that starts like a formula. */
      const safe = /^[=+@\t\r]|^-[^0-9]/.test(String(value)) ? `'${value}` : String(value);
      return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
    })
    .join(',');

/** The file row by row, however many records there are. */
async function* csv(rows, columns) {
  yield Buffer.from(`${columns.join(',')}\n`);
  for await (const row of rows) {
    yield Buffer.from(`${csvLine(row, columns)}\n`);
  }
}

/** Every record of `collection` that is theirs, oldest first, with only `fields`: read one by one, never all at once. */
const theirs = (ctx, collection, filter, fields) =>
  ctx.db
    .collection(collection)
    .find(filter, {
      projection: { _id: 0, ...Object.fromEntries(fields.map((field) => [field, 1])) },
    })
    .sort({ _id: 1 });

/** The records of each source as the items of a JSON array, `,` between them. */
async function* items(sources, map = (record) => record) {
  let count = 0;
  for (const source of sources) {
    for await (const record of source) {
      yield Buffer.from(`${count++ > 0 ? ',' : ''}\n${JSON.stringify(map(record))}`);
    }
  }
}

/** `head`, the items and `tail` as `name`; nothing when there are no records, unless `always`. */
async function array(out, name, sources, { map, head = '[', tail = '\n]\n', always } = {}) {
  const rows = items(sources, map);
  const first = await rows.next();
  if (first.done && !always) {
    return;
  }
  await out.stream(
    name,
    Readable.from(
      (async function* () {
        yield Buffer.from(head);
        if (!first.done) {
          yield first.value;
          yield* rows;
        }
        yield Buffer.from(tail);
      })(),
    ),
  );
}

/** Writes the records as `name`, or nothing when there are none. */
const list = (out, name, sources, map) => array(out, name, [sources].flat(), { map });

/** Few records by their nature, held to be put together: past this many the part is refused rather than the head fill up. */
const HELD = 10_000;
async function held(cursor) {
  const records = await cursor.limit(HELD + 1).toArray();
  if (records.length > HELD) {
    throw new Error('too large to hold');
  }
  return records;
}

/** Their id as the head's records keep it: a string in some, an ObjectId in others. */
const eitherId = (ctx) => ({ $in: ctx.ids });

/**
 * Store → `(ctx, out) => Promise<void>`. `ctx`: `{ userId, ids, db, models, files }`: the account id, the same as string and ObjectId, the database,
 * the registered models' collections by name, and their files on disk or in the object store (`tenantErasureFiles.js`).
 */
const EXPORTERS = {
  async account(ctx, out) {
    const user = await ctx.db
      .collection(ctx.models('User'))
      .findOne(
        { _id: ctx.ids[1] },
        { projection: Object.fromEntries(PICK.profile.map((key) => [key, 1])) },
      );
    await out.json('account/profile.json', picked(user, PICK.profile));
    const mine = { userId: eitherId(ctx) };
    await list(
      out,
      'account/sign-in devices.json',
      theirs(ctx, 'tenantsignindevices', { userId: ctx.userId }, ['at']),
    );
    await list(out, 'account/keys.json', [
      theirs(ctx, ctx.models('Key'), mine, ['name', 'expiresAt']),
      theirs(ctx, ctx.models('AgentApiKey'), mine, [
        'name',
        'createdAt',
        'lastUsedAt',
        'expiresAt',
      ]),
      theirs(ctx, 'tenantprogramkeys', { userId: ctx.userId }, [
        'name',
        'createdAt',
        'lastUsedAt',
        'expiresAt',
      ]),
    ]);
    await list(
      out,
      'account/apps let in.json',
      theirs(ctx, 'tenantoutsideaccesses', { userId: ctx.userId }, [
        'name',
        'createdAt',
        'endedAt',
        'endedReason',
      ]),
    );
    await list(
      out,
      'account/apps let in, choices.json',
      theirs(ctx, 'tenantoutsidechoices', { userId: ctx.userId }, ['levels']),
    );
    await list(
      out,
      'account/apps let in, calls.json',
      theirs(ctx, 'tenantoutsidecalls', { userId: ctx.userId }, [
        'tool',
        'function',
        'outcome',
        'at',
      ]),
    );
  },

  async chats(ctx, out) {
    const mine = { user: eitherId(ctx) };
    const messages = ctx.db.collection(ctx.models('Message'));
    /* The chat of an agent's trial is no chat of theirs (`ownAgentTrial.js`). */
    const trials = [];
    for await (const draft of theirs(ctx, ctx.models('PersonAgent'), mine, ['trial'])) {
      if (draft.trial) {
        trials.push(draft.trial);
      }
    }
    const conversations = ctx.db
      .collection(ctx.models('Conversation'))
      .find(trials.length ? { ...mine, conversationId: { $nin: trials } } : mine)
      .sort({ createdAt: 1 });
    for await (const conversation of conversations) {
      const said = () =>
        messages
          .find(
            { ...mine, conversationId: conversation.conversationId },
            { projection: { _id: 0, ...Object.fromEntries(PICK.message.map((key) => [key, 1])) } },
          )
          .sort({ createdAt: 1, _id: 1 });
      const name = `chats/${day(conversation.createdAt).slice(0, 10)} ${safeName(conversation.title)} (${String(conversation.conversationId).slice(0, 8)})`;
      const about = JSON.stringify(picked(conversation, PICK.conversation)).slice(0, -1);
      await array(out, `${name}.json`, [said()], {
        map: ({ content, ...message }) => ({ ...message, content: partsOf(content) }),
        head: `${about}${about === '{' ? '' : ','}"messages":[`,
        tail: '\n]}\n',
        always: true,
      });
      await out.stream(`${name}.md`, Readable.from(transcript(conversation, said())));
    }
    /** The name a file was given, by the name it is stored under. */
    const given = new Map();
    for await (const record of theirs(ctx, ctx.models('File'), mine, ['filename', 'filepath'])) {
      if (record.filepath) {
        given.set(path.posix.basename(String(record.filepath).split('?')[0]), record.filename);
      }
    }
    for (const file of await ctx.files.list(ctx.userId)) {
      const stored = path.posix.basename(file.name);
      const name = given.get(stored) ?? given.get(encodeURIComponent(stored)) ?? stored;
      await out.stream(
        `chats/${file.base === 'uploads' ? 'attachments' : 'pictures'}/${name}`,
        await file.open(),
      );
    }
    /** A file kept as its text alone has no bytes anywhere else. */
    const texts = ctx.db
      .collection(ctx.models('File'))
      .find({ ...mine, source: 'text' }, { projection: { _id: 0, filename: 1, text: 1 } })
      .sort({ _id: 1 })
      .batchSize(1);
    for await (const record of texts) {
      if (record.text) {
        await out.file(`chats/attachments/${record.filename}.txt`, record.text);
      }
    }
    await list(
      out,
      'chats/shared links.json',
      theirs(ctx, ctx.models('SharedLink'), mine, [
        'title',
        'conversationId',
        'createdAt',
        'expiredAt',
      ]),
    );
    await list(
      out,
      'chats/tags.json',
      theirs(ctx, ctx.models('ConversationTag'), mine, ['tag', 'description', 'count']),
    );
    await list(
      out,
      'chats/presets.json',
      theirs(ctx, ctx.models('Preset'), mine, [
        'title',
        'endpoint',
        'model',
        'promptPrefix',
        'system',
        'agent_id',
      ]),
    );
    await list(
      out,
      'chats/favorite tools.json',
      theirs(ctx, ctx.models('ToolFavorite'), mine, ['toolKey', 'type', 'createdAt']),
    );
    await list(
      out,
      'chats/suggested prompts.json',
      theirs(ctx, 'quickprompts', mine, ['prompts', 'createdAt']),
    );
    await list(
      out,
      'memory/notes.json',
      theirs(ctx, ctx.models('MemoryEntry'), { userId: eitherId(ctx) }, [
        'key',
        'value',
        'updated_at',
      ]),
    );
    await list(
      out,
      'schedules/schedules.json',
      theirs(ctx, ctx.models('Schedule'), mine, [
        'id',
        'name',
        'prompt',
        'agent_id',
        'cadence',
        'cron',
        'timezone',
        'target',
        'enabled',
        'nextRunAt',
        'lastRun',
        'runCount',
        'createdAt',
      ]),
    );
    await list(
      out,
      'schedules/runs.json',
      theirs(ctx, ctx.models('ScheduleRun'), mine, [
        'scheduleId',
        'firedAt',
        'status',
        'conversationId',
        'durationMs',
        'error',
      ]),
    );
  },

  async creations(ctx, out) {
    const by = { author: eitherId(ctx) };
    await list(out, 'made/agents.json', theirs(ctx, ctx.models('Agent'), by, PICK.agent));
    const own = theirs(ctx, ctx.models('PersonAgent'), { user: eitherId(ctx) }, PICK.ownAgent);
    await list(out, 'made/own agents.json', own);
    const groups = ctx.db.collection(ctx.models('PromptGroup')).find(by).sort({ _id: 1 });
    const prompts = ctx.db.collection(ctx.models('Prompt'));
    async function* written() {
      for await (const group of groups) {
        const versions = await held(
          prompts
            .find(
              { groupId: group._id, ...by },
              { projection: { _id: 0, type: 1, prompt: 1, createdAt: 1 } },
            )
            .sort({ createdAt: 1 }),
        );
        yield {
          ...picked(group, ['name', 'category', 'oneliner', 'command', 'createdAt']),
          versions,
        };
      }
    }
    await list(out, 'made/prompts.json', written());
    const skillFiles = ctx.db.collection(ctx.models('SkillFile'));
    for await (const skill of ctx.db.collection(ctx.models('Skill')).find(by)) {
      const folder = `made/skills/${safeName(skill.name)} (${String(skill._id).slice(-6)})`;
      await out.json(
        `${folder}/about.json`,
        picked(skill, [
          'name',
          'displayTitle',
          'description',
          'frontmatter',
          'category',
          'createdAt',
        ]),
      );
      await out.file(`${folder}/SKILL.md`, skill.body ?? '');
      for await (const file of skillFiles.find({
        skillId: skill._id,
        content: { $type: 'string' },
        isBinary: { $ne: true },
      })) {
        await out.file(`${folder}/${file.relativePath}`, file.content);
      }
    }
    /** A connector's configuration holds keys, and its address may too: its name and where it points. */
    const connectors = theirs(ctx, ctx.models('MCPServer'), by, ['serverName', 'config']);
    await list(out, 'made/connectors.json', connectors, ({ serverName, config }) => ({
      name: serverName,
      title: config?.title ?? null,
      description: config?.description ?? null,
      address: originOf(config?.url),
    }));
    const user = { user: eitherId(ctx) };
    const actions = theirs(ctx, ctx.models('Action'), user, ['action_id', 'metadata']);
    await list(out, 'made/actions.json', actions, ({ action_id: id, metadata }) => ({
      id,
      domain: metadata?.domain ?? null,
    }));
    await list(
      out,
      'made/assistants.json',
      theirs(ctx, ctx.models('Assistant'), user, [
        'assistant_id',
        'endpoint',
        'conversation_starters',
      ]),
    );
    await list(
      out,
      'made/code environments.json',
      theirs(ctx, ctx.models('CodeEnvironment'), { createdBy: eitherId(ctx) }, [
        'name',
        'createdAt',
      ]),
    );
  },

  async 'shared-projects'(ctx, out) {
    await list(
      out,
      'chat projects/projects.json',
      theirs(ctx, ctx.models('ChatProject'), { user: eitherId(ctx), teamId: null }, [
        'name',
        'description',
        'instructions',
      ]),
    );
    /* What the instructions of their own projects said before; who else changed them is not theirs. A team's are the team's. */
    const own = await held(
      theirs(ctx, ctx.models('ChatProject'), { user: eitherId(ctx), teamId: null }, ['_id']),
    );
    await list(
      out,
      'chat projects/instruction-versions.json',
      theirs(
        ctx,
        ctx.models('VeraProjectVersion'),
        { user: eitherId(ctx), projectId: { $in: own.map((project) => project._id) } },
        ['projectId', 'at', 'text'],
      ),
    );
  },

  async grants(ctx, out) {
    const memberships = await held(
      theirs(ctx, ctx.models('VeraMembership'), { userId: eitherId(ctx) }, [
        'teamId',
        'roles',
        'joinedAt',
      ]),
    );
    if (memberships.length > 0) {
      const teams = await held(
        theirs(ctx, ctx.models('VeraTeam'), { _id: { $in: memberships.map((m) => m.teamId) } }, [
          '_id',
          'name',
        ]),
      );
      const named = new Map(teams.map((team) => [String(team._id), team.name]));
      await out.json(
        'account/teams.json',
        memberships.map(({ teamId, roles, joinedAt }) => ({
          team: named.get(String(teamId)) ?? null,
          roles,
          joinedAt,
        })),
      );
    }
    const groups = await held(
      theirs(ctx, ctx.models('Group'), { memberIds: ctx.userId }, ['name']),
    );
    const grants = await held(
      theirs(ctx, ctx.models('SystemGrant'), { principalId: eitherId(ctx) }, [
        'capability',
        'grantedAt',
      ]),
    );
    const guests = await held(
      theirs(ctx, 'tenantguests', { inviterId: ctx.userId }, [
        'email',
        'days',
        'expiresAt',
        'createdAt',
      ]),
    );
    /* What they gave a team as an administrator. */
    await list(
      out,
      'account/connectors given to teams.json',
      theirs(ctx, ctx.models('VeraTeamGive'), { givenBy: ctx.userId }, ['ref', 'givenAt']),
    );
    if (groups.length + grants.length + guests.length > 0) {
      await out.json('account/groups, grants and guests.json', {
        groups: groups.map((group) => group.name),
        grants,
        guests,
      });
    }
  },

  async usage(ctx, out) {
    const columns = [
      'createdAt',
      'model',
      'context',
      'tokenType',
      'rawAmount',
      'tokenValue',
      'conversationId',
    ];
    const spent = ctx.db
      .collection(ctx.models('Transaction'))
      .find(
        { user: eitherId(ctx) },
        { projection: { _id: 0, ...Object.fromEntries(columns.map((column) => [column, 1])) } },
      )
      .sort({ _id: 1 });
    if (await spent.hasNext()) {
      await out.stream('usage/spending.csv', Readable.from(csv(spent, columns)));
    }
    await list(
      out,
      'usage/balance.json',
      theirs(ctx, ctx.models('Balance'), { user: eitherId(ctx) }, [
        'tokenCredits',
        'refillAmount',
        'refillIntervalValue',
        'refillIntervalUnit',
        'lastRefill',
        'allotment',
      ]),
    );
  },

  async machines(ctx, out) {
    const mine = { user: eitherId(ctx) };
    await list(
      out,
      'account/machines.json',
      theirs(ctx, ctx.models('Machine'), mine, [
        'name',
        'hostname',
        'os',
        'clientVersion',
        'createdAt',
        'lastSeenAt',
        'revokedAt',
      ]),
    );
    await list(
      out,
      'account/machine calls.json',
      theirs(ctx, ctx.models('MachineCall'), mine, ['machine', 'server', 'tool', 'result', 'at']),
    );
  },

  async channels(ctx, out) {
    const channels = theirs(ctx, ctx.models('ChannelIdentity'), { userId: ctx.userId }, [
      'accountLabel',
      'identity',
      'state',
      'createdAt',
    ]);
    await list(out, 'account/chat channels.json', channels, ({ identity, ...channel }) => ({
      ...channel,
      channel: identity?.channelId ?? null,
    }));
  },
};

/**
 * What is the team's and nobody's own, for an installation's export: the teams and who is in them, the groups, and the agents and
 * chat projects a team owns or everybody reads. What a person made for themselves is in their folder.
 */
const TEAM = async (ctx, out) => {
  const users = new Map();
  for await (const user of ctx.db
    .collection(ctx.models('User'))
    .find({}, { projection: { email: 1 } })) {
    users.set(String(user._id), user.email);
  }
  const address = (id) => users.get(String(id)) ?? null;
  const all = (collection, fields) => theirs(ctx, collection, {}, fields);
  const home = await held(theirs(ctx, 'verateams', { kind: 'home' }, ['_id']));
  /** A team's, or shared with anyone signed in or with the installation's own team. */
  const forEveryone = async (resourceType) => {
    const grants = await held(
      theirs(
        ctx,
        ctx.models('AclEntry'),
        {
          resourceType,
          permBits: { $bitsAllSet: 1 },
          $or: [
            { principalType: 'public' },
            { principalType: 'team', principalId: { $in: home.map((team) => team._id) } },
          ],
        },
        ['resourceId'],
      ),
    );
    return { $or: [{ teamId: { $ne: null } }, { _id: { $in: grants.map((g) => g.resourceId) } }] };
  };
  await list(out, 'teams/teams.json', all('verateams', ['_id', 'name', 'closedAt', 'createdAt']));
  await list(
    out,
    'teams/members.json',
    all('veramemberships', ['teamId', 'userId', 'role', 'createdAt']),
    ({ userId, ...row }) => ({ ...row, email: address(userId) }),
  );
  await list(
    out,
    'teams/groups.json',
    all(ctx.models('Group'), ['name', 'description', 'memberIds']),
    ({ memberIds, ...row }) => ({ ...row, members: (memberIds ?? []).map(address) }),
  );
  await list(
    out,
    'agents.json',
    theirs(ctx, ctx.models('Agent'), await forEveryone('agent'), [
      'author',
      'teamId',
      ...PICK.agent,
    ]),
    ({ author, ...row }) => ({ ...row, author: address(author) }),
  );
  await list(
    out,
    'chat projects.json',
    theirs(ctx, ctx.models('ChatProject'), await forEveryone('project'), [
      '_id',
      'user',
      'teamId',
      'name',
      'description',
      'instructions',
    ]),
    ({ user, ...row }) => ({ ...row, owner: address(user) }),
  );
};

module.exports = { EXPORTERS, TEAM, safeName };
