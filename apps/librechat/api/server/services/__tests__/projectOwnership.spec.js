/**
 * TENANT-ONLY. Every query of chat projects, by file and function, with what it does with a record a team owns. A project is
 * its `user`'s only until `teamId` is set (`tenant/projectRole.ts`), so a new query by `user` that does not say so would hand
 * the record back to the person it came from, or take it with them. A new or moved query fails here until it is judged.
 */
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { createTeamThings } = require('@librechat/api');
const {
  tenantStorage,
  createModels,
  createMethods,
  detachUnsharedChats,
} = require('@librechat/data-schemas');

const FORK = path.resolve(__dirname, '../../../..');
const ROOT = path.resolve(FORK, '../..');
const SOURCES = [
  path.join(FORK, 'api/server'),
  path.join(FORK, 'api/models'),
  path.join(FORK, 'config'),
  path.join(FORK, 'packages/api/src'),
  path.join(FORK, 'packages/data-schemas/src'),
  path.join(ROOT, 'src'),
];

/** A call on the model, the collection or what stands for them. */
const QUERY =
  /(?:\bChatProject\b\??|modelOf\('ChatProject'\)|models\.ChatProject\??|collection\((?:"|')chatprojects(?:"|')\)|\(await projects\(\)\)|\bprojects\(\))\s*(?:\.collection\s*)?\??\.(?:find|findOne|findById|exists|countDocuments|distinct|aggregate|create|insertOne|insertMany|updateOne|updateMany|replaceOne|deleteOne|deleteMany|bulkWrite|findOneAndUpdate|findOneAndDelete|findByIdAndUpdate|findByIdAndDelete)\b|ctx\s*\.models\('ChatProject'\)/g;
/** The function a call stands in: the nearest one opened above it. `said` is its text up to and a little past each call. */
const OPENS =
  /^(?: {0,4})(?:export )?(?:async )?(?:function (\w+)|(?:async )?'?([\w-]+)'?\([^;]*\)? *\{?$|const (\w+) = (?:async )?\()/;
const NOT_A_NAME = new Set(['if', 'for', 'while', 'switch', 'return', 'await', 'catch']);

function sources(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return ['node_modules', 'dist', '__tests__'].includes(entry.name) ? [] : sources(at);
    }
    return /\.(?:js|mjs|ts)$/.test(entry.name) && !/\.(?:spec|test|fixture|d)\./.test(entry.name)
      ? [at]
      : [];
  });
}

function queries() {
  const found = {};
  for (const file of SOURCES.flatMap(sources)) {
    const text = fs
      .readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ''))
      .replace(/(?<![:'"`\\])\/\/.*$/gm, '');
    for (const match of text.matchAll(QUERY)) {
      const above = text.slice(0, match.index).split('\n');
      let name = '';
      let line = above.length - 1;
      for (; line >= 0 && !name; line--) {
        const opened = OPENS.exec(above[line]);
        const candidate = opened?.[1] ?? opened?.[2] ?? opened?.[3];
        name = candidate && !NOT_A_NAME.has(candidate) ? candidate : '';
      }
      const key = `${path.relative(ROOT, file).replace('apps/librechat/', '')}#${name}`;
      const after = text.slice(match.index).split('\n').slice(0, 8);
      found[key] ??= [];
      found[key].push([...above.slice(line + 1), ...after].join('\n'));
    }
  }
  return found;
}

const JUDGED = require('../../../../config/project-queries');

describe('every query of chat projects', () => {
  const found = queries();

  it('is judged, and no judgement is left over', () => {
    const counted = Object.fromEntries(
      Object.entries(JUDGED).map(([key, [, count]]) => [key, count]),
    );
    const counts = Object.fromEntries(
      Object.entries(found).map(([key, said]) => [key, said.length]),
    );
    expect(counts).toEqual(counted);
    for (const [kind] of Object.values(JUDGED)) {
      expect(['role', 'spares', 'record', 'activity', 'marks', 'blocks', 'mover']).toContain(kind);
    }
  });

  it('says `teamId` wherever it says it spares a team’s record', () => {
    const silent = Object.entries(JUDGED)
      .filter(([, [kind]]) => kind === 'spares')
      .map(([key]) => key)
      .filter((key) => !found[key]?.some((said) => /teamId|heldByNoTeam/.test(said)));
    expect(silent).toEqual([]);
  });
});

/** The service's entries, run by its own matrix, where the manager is not whom the project came from. */
const ELSEWHERE = {
  'src/services/projects/records.mjs#sharedWith': 'src/services/projects/teams.test.mjs',
  'src/services/projects/records.mjs#list': 'src/services/projects/teams.test.mjs',
};

describe('every query judged `role`, run by a manager the project did not come from', () => {
  const DS = 'packages/data-schemas/src/methods';
  const METHODS = `${DS}/chatProject.ts`;
  let server;
  let models;
  let methods;
  let access;
  let manager;
  let from;
  let teamId;
  let id;

  const as = (user, run) => tenantStorage.run({ tenantId: 'alpha', userId: user.id }, run);
  const stored = () => models.ChatProject.collection.findOne({ _id: id });
  const filed = async (user) =>
    (await models.Conversation.collection.findOne({ conversationId: `of-${user.id}` }))
      .chatProjectId;

  async function account(name) {
    const _id = new mongoose.Types.ObjectId();
    const record = { _id, name, email: `${name}@example.com`, role: 'USER', tenantId: 'alpha' };
    await models.User.collection.insertOne(record);
    return { ...record, id: _id.toString() };
  }

  beforeAll(async () => {
    access = process.env.TENANT_ACCESS;
    process.env.TENANT_ACCESS = JSON.stringify({ owner: 'o@example.com', teams: { name: 'A' } });
    process.env.VERA_OWNER_REFUSE = 'true';
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    models = createModels(mongoose);
    methods = createMethods(mongoose);
  }, 120_000);

  afterAll(async () => {
    delete process.env.VERA_OWNER_REFUSE;
    if (access === undefined) {
      delete process.env.TENANT_ACCESS;
    } else {
      process.env.TENANT_ACCESS = access;
    }
    await mongoose.disconnect();
    await server.stop();
  });

  beforeEach(async () => {
    await Promise.all(
      Object.values(mongoose.connection.collections).map((each) => each.deleteMany({})),
    );
    manager = await account('manager');
    from = await account('from');
    teamId = new mongoose.Types.ObjectId();
    id = new mongoose.Types.ObjectId();
    await models.VeraTeam.collection.insertOne({
      _id: teamId,
      kind: 'made',
      name: 'T',
      tenantId: 'alpha',
    });
    await models.VeraMembership.collection.insertOne({
      teamId,
      userId: manager._id,
      roles: ['owner'],
      tenantId: 'alpha',
    });
    await models.ChatProject.collection.insertOne({
      _id: id,
      name: 'Ours',
      user: from.id,
      teamId,
      tenantId: 'alpha',
      contextRevision: 0,
      file_ids: ['held'],
      instructions: 'Before.',
    });
    await models.AclEntry.collection.insertOne({
      principalType: 'team',
      principalId: teamId,
      resourceType: 'project',
      resourceId: id,
      permBits: 3,
      tenantId: 'alpha',
    });
    await models.Conversation.collection.insertMany(
      [manager, from].map((user) => ({
        conversationId: `of-${user.id}`,
        user: user.id,
        chatProjectId: id.toString(),
        tenantId: 'alpha',
      })),
    );
  });

  const RUNS = {
    'packages/api/src/tenant/teamThings.ts#installationWork': async () => {
      const list = createTeamThings({
        mongoose,
        isOwnerServing: async () => true,
        returnsTo: async () => '',
      });
      const things = await as(manager, () =>
        list({ id: manager.id, role: 'USER' }, teamId.toString(), true, async () => ({})),
      );
      return [things, [expect.objectContaining({ id: id.toString(), mine: false })]];
    },
    [`${METHODS}#mine`]: async () => {
      const { projects } = await as(manager, () => methods.listChatProjects(manager.id));
      return [projects.map((project) => [project.name, project.access]), [['Ours', undefined]]];
    },
    [`${METHODS}#conflictOrNull`]: async () => {
      await as(manager, () =>
        methods.updateChatProject(manager.id, id.toString(), { name: 'Theirs' }),
      );
      return [(await stored()).name, 'Theirs'];
    },
    [`${METHODS}#dropIfFileDeleted`]: async () => {
      await models.File.collection.insertOne({
        file_id: 'mine',
        user: manager._id,
        tenantId: 'alpha',
        context: 'message_attachment',
        embedded: true,
        source: 'vectordb',
      });
      await as(manager, () => methods.addChatProjectFile(manager.id, id.toString(), 'mine'));
      const attached = (await stored()).file_ids;
      /* The file deleted, it leaves the project, which is not under the manager's name. */
      const file = await models.File.collection.findOne({ file_id: 'mine' });
      await as(manager, () =>
        methods.deleteFiles(['mine'], undefined, { files: [file], userId: manager.id }),
      );
      return [
        [attached, (await stored()).file_ids],
        [['held', 'mine'], ['held']],
      ];
    },
    [`${METHODS}#removeChatProjectFile`]: async () => {
      await as(manager, () => methods.removeChatProjectFile(manager.id, id.toString(), 'held'));
      return [(await stored()).file_ids, []];
    },
    [`${METHODS}#deleteChatProject`]: async () => {
      await as(manager, () => methods.deleteChatProject(manager.id, id.toString()));
      return [await stored(), null];
    },
    [`${METHODS}#moveUp`]: async () => {
      const child = new mongoose.Types.ObjectId();
      await models.ChatProject.collection.insertOne({
        _id: child,
        name: 'Child',
        user: from.id,
        parentProjectId: id.toString(),
        tenantId: 'alpha',
      });
      await as(manager, () => methods.deleteChatProject(manager.id, id.toString()));
      const moved = await models.ChatProject.collection.findOne({ _id: child });
      /* A team's project is in no tree, so nothing moves up it but its owner's own. */
      return [moved.parentProjectId, undefined];
    },
    [`${DS}/chatProjectSharing.ts#withoutEndedOwners`]: async () => {
      await models.User.collection.updateOne(
        { _id: from._id },
        { $set: { accessEndedAt: new Date() } },
      );
      const opened = await as(manager, () => methods.getChatProject(manager.id, id.toString()));
      return [opened?.name, 'Ours'];
    },
    [`${DS}/chatProjectSharing.ts#detachUnsharedChats`]: async () => {
      /* Whom it came from holds no grant of it: their chats leave, and a manager's stay. */
      await as(manager, () => detachUnsharedChats(mongoose, id.toString()));
      return [
        [await filed(from), await filed(manager)],
        [undefined, id.toString()],
      ];
    },
  };

  it('has a run for each', () => {
    const role = Object.entries(JUDGED)
      .filter(([, [kind]]) => kind === 'role')
      .map(([key]) => key);
    expect([...Object.keys(RUNS), ...Object.keys(ELSEWHERE)].sort()).toEqual(role.sort());
    for (const file of Object.values(ELSEWHERE)) {
      expect(fs.readFileSync(path.join(ROOT, file), 'utf8')).toContain('"manager"');
    }
  });

  it.each(Object.keys(RUNS))('%s', async (key) => {
    const [seen, wanted] = await RUNS[key]();
    expect(seen).toEqual(wanted);
  });
});
