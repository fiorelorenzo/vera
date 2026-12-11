const express = require('express');
const multer = require('multer');
const request = require('supertest');
const JSZip = require('jszip');
const { Types } = require('mongoose');
const {
  DeploymentSkillRegistry,
  getDeploymentSkillRegistry,
  setDeploymentSkillRegistry,
  personSkillId,
} = require('@librechat/api');
const { createLibraryPageHandlers } = require('./libraryPage');
const { LibraryError } = require('./library');

const ADA = { id: '65f0c0ffee0123456789abcd', email: 'ada@example.com', name: 'Ada' };
const ADA_KEY = ADA.id.toLowerCase();
const BO_KEY = '65f0c0ffee0123456789abce';
const DESCRIPTION = 'Use when a quote for a client needs its own checklist.';

const registered = (key, name, extra = {}) => ({
  _id: personSkillId(key, name),
  name,
  description: DESCRIPTION,
  body: `---\nname: ${name}\ndescription: ${DESCRIPTION}\n---\n\nthe whole file`,
  frontmatter: { name, description: DESCRIPTION },
  category: '',
  author: new Types.ObjectId('de9100000000000000000000'),
  authorName: 'Deployment',
  version: 41,
  source: 'deployment',
  sourceMetadata: {
    deployment: true,
    root: 'people',
    directory: name,
    person: key,
    voices: ['chat'],
    agents: false,
  },
  fileCount: 0,
  alwaysApply: false,
  isPublic: true,
  deployment: true,
  files: [],
  createdAt: new Date('2026-11-01T10:00:00Z'),
  updatedAt: new Date('2026-11-02T10:00:00Z'),
  ...extra,
});

const team = (name) => ({
  ...registered('x', name),
  _id: new Types.ObjectId(),
  sourceMetadata: { deployment: true, root: 'team', directory: name },
});

const idOf = (key, name) => personSkillId(key, name).toString();

function makeLibrary(overrides = {}) {
  return {
    enabled: jest.fn(() => true),
    voices: jest.fn(() => ['chat', 'work']),
    get: jest.fn(async () => null),
    write: jest.fn(async () => ({ ok: true, action: 'create' })),
    remove: jest.fn(async () => ({ ok: true })),
    copyComplete: jest.fn(async () => false),
    ...overrides,
  };
}

function makeApp(library, user = ADA) {
  const page = createLibraryPageHandlers(library);
  const standard = (label) => (_req, res) => res.status(200).json({ standard: label });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = user;
    next();
  });
  const upload = multer({ storage: multer.memoryStorage() }).single('file');
  app.get('/skills', page.list, (_req, res) =>
    res.json({
      skills: [
        {
          _id: idOf(ADA_KEY, 'mine'),
          name: 'mine',
          author: 'deployment',
          sourceMetadata: { person: ADA_KEY },
        },
        { _id: 'x', name: 'team-one', author: 'deployment', sourceMetadata: { root: 'team' } },
      ],
    }),
  );
  app.post('/skills/import', upload, page.importSkill, standard('import'));
  app.post('/skills', page.create, standard('create'));
  app.get('/skills/:id', page.get, standard('get'));
  app.patch('/skills/:id', page.patch, standard('patch'));
  app.delete('/skills/:id', page.remove, standard('delete'));
  return app;
}

describe('the skills page over the skills service’s library (LOR-920)', () => {
  const original = getDeploymentSkillRegistry();
  beforeEach(() => {
    setDeploymentSkillRegistry(
      new DeploymentSkillRegistry(null, [
        registered(ADA_KEY, 'mine'),
        registered(BO_KEY, 'his'),
        team('weekly-report'),
      ]),
    );
  });
  afterEach(() => setDeploymentSkillRegistry(original));

  describe('without a library (no tenant layer or no service)', () => {
    it('passes every request on to the database handlers', async () => {
      const library = makeLibrary({ enabled: jest.fn(() => false) });
      const app = makeApp(library);
      expect(
        (await request(app).post('/skills').send({ name: 'a', description: 'b' })).body,
      ).toEqual({ standard: 'create' });
      expect((await request(app).get(`/skills/${idOf(ADA_KEY, 'mine')}`)).body).toEqual({
        standard: 'get',
      });
      expect((await request(app).patch('/skills/abc').send({})).body).toEqual({
        standard: 'patch',
      });
      expect((await request(app).delete('/skills/abc')).body).toEqual({ standard: 'delete' });
      expect(
        (await request(app).post('/skills/import').attach('file', Buffer.from('# a'), 'a.md')).body,
      ).toEqual({ standard: 'import' });
      expect((await request(app).get('/skills')).body.skills[0].author).toBe('deployment');
      for (const method of ['get', 'write', 'remove', 'copyComplete']) {
        expect(library[method]).not.toHaveBeenCalled();
      }
    });
  });

  describe('creating', () => {
    it('writes the skill to the person’s library, for every voice and not the coding agents, and answers with it', async () => {
      const library = makeLibrary();
      const res = await request(makeApp(library))
        .post('/skills')
        // a person or a user in the body is never what the write is for
        .send({
          name: 'fresh-one',
          description: ` ${DESCRIPTION} `,
          body: ' # Steps ',
          user: { id: 'someone-else' },
          person: BO_KEY,
        });
      expect(res.status).toBe(201);
      expect(library.write).toHaveBeenCalledTimes(1);
      const [user, name, payload] = library.write.mock.calls[0];
      expect(user).toBe(ADA);
      expect(name).toBe('fresh-one');
      expect(payload).toEqual({
        description: DESCRIPTION,
        body: '# Steps',
        audience: { voices: ['chat', 'work'], agents: false },
        origin: 'authored',
        why: expect.any(String),
      });
      // the registry has not loaded it, and the answer still carries it, as the person's own
      expect(res.body).toMatchObject({
        _id: idOf(ADA_KEY, 'fresh-one'),
        name: 'fresh-one',
        description: DESCRIPTION,
        body: '# Steps',
        author: ADA.id,
        authorName: 'Ada',
        source: 'deployment',
        sourceMetadata: { person: ADA_KEY },
      });
    });

    it('answers with the registry’s skill once it has loaded, with its version', async () => {
      const library = makeLibrary();
      const res = await request(makeApp(library))
        .post('/skills')
        .send({ name: 'mine', description: DESCRIPTION, body: 'x' });
      // `mine` is in the registry but not in the library: the library is what decides a name is taken
      expect(res.status).toBe(201);
      expect(res.body.version).toBe(41);
      expect(res.body.body).toBe('x');
    });

    it('refuses a name the person has, or a built-in or team skill has, and what the service refuses', async () => {
      const app = (library) => makeApp(library);
      const taken = await request(
        app(makeLibrary({ get: jest.fn(async () => ({ name: 'mine' })) })),
      )
        .post('/skills')
        .send({ name: 'mine', description: DESCRIPTION });
      expect(taken.status).toBe(409);

      const lib = makeLibrary();
      const teamName = await request(app(lib))
        .post('/skills')
        .send({ name: 'weekly-report', description: DESCRIPTION });
      expect(teamName.status).toBe(400);
      expect(teamName.body.issues[0]).toMatchObject({ field: 'name', code: 'NAME_TAKEN' });
      expect(lib.write).not.toHaveBeenCalled();

      const refused = await request(
        app(
          makeLibrary({
            write: jest.fn(async () => {
              throw new LibraryError(400, 'refused', 'the skill was refused', [
                { message: 'the description is too short' },
              ]);
            }),
          }),
        ),
      )
        .post('/skills')
        .send({ name: 'new-one', description: 'x' });
      expect(refused.status).toBe(400);
      expect(refused.body.issues).toEqual([
        { field: 'skill', code: 'LIBRARY_REFUSED', message: 'the description is too short' },
      ]);

      expect(
        (await request(app(makeLibrary())).post('/skills').send({ description: 'x' })).status,
      ).toBe(400);
      expect((await request(app(makeLibrary())).post('/skills').send({ name: 'a-b' })).status).toBe(
        400,
      );
    });

    it('answers 403 for a role without the capability and 502 when the service is not answering', async () => {
      const failing = (error) =>
        makeLibrary({
          write: jest.fn(async () => {
            throw error;
          }),
        });
      const body = { name: 'new-one', description: DESCRIPTION };
      const denied = await request(makeApp(failing(new LibraryError(403, 'forbidden', 'no'))))
        .post('/skills')
        .send(body);
      expect(denied.status).toBe(403);
      expect(denied.body).toEqual({ code: 'CAPABILITY_NOT_GRANTED', capability: 'skills.create' });
      const down = await request(makeApp(failing(new LibraryError(502, 'unreachable', 'down'))))
        .post('/skills')
        .send(body);
      expect(down.status).toBe(502);
    });
  });

  describe('reading', () => {
    it('answers one of the person’s library skills from the library, with its own body and the person as author', async () => {
      const library = makeLibrary({
        get: jest.fn(async () => ({
          name: 'mine',
          description: DESCRIPTION,
          body: 'only the body',
        })),
      });
      const res = await request(makeApp(library)).get(`/skills/${idOf(ADA_KEY, 'mine')}`);
      expect(res.status).toBe(200);
      expect(library.get).toHaveBeenCalledWith(ADA, 'mine');
      expect(res.body).toMatchObject({
        _id: idOf(ADA_KEY, 'mine'),
        body: 'only the body',
        version: 41,
        author: ADA.id,
      });
    });

    it('does not answer another person’s skill: the database handlers do, and they say not found', async () => {
      const library = makeLibrary();
      const res = await request(makeApp(library)).get(`/skills/${idOf(BO_KEY, 'his')}`);
      expect(res.body).toEqual({ standard: 'get' });
      expect(library.get).not.toHaveBeenCalled();
    });

    it('says not found for a skill the registry still has but the library no longer does', async () => {
      const res = await request(makeApp(makeLibrary())).get(`/skills/${idOf(ADA_KEY, 'mine')}`);
      expect(res.status).toBe(404);
    });

    it('does not read a database skill once the person’s are copied, and does before', async () => {
      const id = new Types.ObjectId().toString();
      const before = makeLibrary({ copyComplete: jest.fn(async () => false) });
      expect((await request(makeApp(before)).get(`/skills/${id}`)).body).toEqual({
        standard: 'get',
      });
      const after = makeLibrary({ copyComplete: jest.fn(async () => true) });
      const app = makeApp(after);
      expect((await request(app).get(`/skills/${id}`)).status).toBe(404);
      expect(
        (await request(app).patch(`/skills/${id}`).send({ expectedVersion: 1, body: 'x' })).status,
      ).toBe(404);
      expect((await request(app).delete(`/skills/${id}`)).status).toBe(404);
      expect(after.copyComplete).toHaveBeenCalledWith(ADA);
    });

    it('lists the person’s library skills as theirs and leaves every other row alone', async () => {
      const res = await request(makeApp(makeLibrary())).get('/skills');
      expect(res.body.skills.map((s) => s.author)).toEqual([ADA.id, 'deployment']);
    });
  });

  describe('updating', () => {
    const current = { name: 'mine', description: DESCRIPTION, body: 'old body' };
    const patch = (library, body) =>
      request(makeApp(library))
        .patch(`/skills/${idOf(ADA_KEY, 'mine')}`)
        .send(body);

    it('rewrites the text through the library, keeping what the request leaves out, and not the audience', async () => {
      const library = makeLibrary({ get: jest.fn(async () => current) });
      const res = await patch(library, { expectedVersion: 41, body: ' new body ' });
      expect(res.status).toBe(200);
      expect(library.write).toHaveBeenCalledWith(ADA, 'mine', {
        description: DESCRIPTION,
        body: 'new body',
        why: expect.any(String),
      });
      expect(res.body).toMatchObject({
        _id: idOf(ADA_KEY, 'mine'),
        body: 'new body',
        author: ADA.id,
      });
    });

    it('answers a conflict with the current skill when the version moved, and writes nothing', async () => {
      const library = makeLibrary({ get: jest.fn(async () => current) });
      const res = await patch(library, { expectedVersion: 7, body: 'x' });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        error: 'skill_version_conflict',
        current: { body: 'old body', version: 41 },
      });
      expect(library.write).not.toHaveBeenCalled();
    });

    it('refuses a rename, a missing version and an empty change', async () => {
      const library = makeLibrary({ get: jest.fn(async () => current) });
      const rename = await patch(library, { expectedVersion: 41, name: 'other-name' });
      expect(rename.status).toBe(400);
      expect(rename.body.issues[0]).toMatchObject({ field: 'name', code: 'NAME_FIXED' });
      expect((await patch(library, { body: 'x' })).status).toBe(400);
      expect((await patch(library, { expectedVersion: 41 })).status).toBe(400);
      // the same name is no rename
      expect((await patch(library, { expectedVersion: 41, name: 'mine', body: 'x' })).status).toBe(
        200,
      );
    });
  });

  describe('deleting', () => {
    it('removes the skill from the person’s library', async () => {
      const library = makeLibrary();
      const res = await request(makeApp(library)).delete(`/skills/${idOf(ADA_KEY, 'mine')}`);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: idOf(ADA_KEY, 'mine'), deleted: true, cleanupComplete: true });
      expect(library.remove).toHaveBeenCalledWith(ADA, 'mine');
    });

    it('never touches another person’s skill', async () => {
      const library = makeLibrary();
      const res = await request(makeApp(library)).delete(`/skills/${idOf(BO_KEY, 'his')}`);
      expect(res.body).toEqual({ standard: 'delete' });
      expect(library.remove).not.toHaveBeenCalled();
    });
  });

  describe('importing', () => {
    const importing = (library, buffer, filename) =>
      request(makeApp(library)).post('/skills/import').attach('file', buffer, filename);
    const archive = async (files) => {
      const zip = new JSZip();
      for (const [name, content] of Object.entries(files)) {
        zip.file(name, content);
      }
      return zip.generateAsync({ type: 'nodebuffer' });
    };

    it('makes a .md file the skill: its frontmatter names and describes it and the rest is the body', async () => {
      const library = makeLibrary();
      const res = await importing(
        library,
        Buffer.from(
          `---\nname: quote-checklist\ndescription: ${DESCRIPTION}\n---\n\n# Steps\n\n1. one\n`,
        ),
        'whatever.md',
      );
      expect(res.status).toBe(201);
      expect(library.write).toHaveBeenCalledWith(ADA, 'quote-checklist', {
        description: DESCRIPTION,
        body: '# Steps\n\n1. one',
        audience: { voices: ['chat', 'work'], agents: false },
        origin: 'authored',
        why: expect.any(String),
      });
      expect(res.body._id).toBe(idOf(ADA_KEY, 'quote-checklist'));
      expect(res.body._importSummary).toBeUndefined();
    });

    it('names a .md file with no frontmatter name after the file', async () => {
      const library = makeLibrary();
      await importing(library, Buffer.from('# Just text'), 'Quote Checklist.md');
      expect(library.write.mock.calls[0][1]).toBe('quote-checklist');
      expect(library.write.mock.calls[0][2]).toMatchObject({
        description: '',
        body: '# Just text',
      });
    });

    it('maps a zip’s SKILL.md and references/*.md to a skill and its references, in a folder or at the top', async () => {
      for (const prefix of ['', 'quote-checklist/']) {
        const library = makeLibrary();
        const res = await importing(
          library,
          await archive({
            [`${prefix}SKILL.md`]: `---\nname: quote-checklist\ndescription: ${DESCRIPTION}\n---\n\nbody here`,
            [`${prefix}references/pricing.md`]: '# Pricing',
            [`${prefix}references/terms.md`]: '# Terms',
            '__MACOSX/._SKILL.md': 'junk',
          }),
          'quote-checklist.zip',
        );
        expect(res.status).toBe(201);
        const [, name, payload] = library.write.mock.calls[0];
        expect(name).toBe('quote-checklist');
        expect(payload).toMatchObject({ description: DESCRIPTION, body: 'body here' });
        expect([...payload.references].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
          { name: 'pricing.md', content: '# Pricing' },
          { name: 'terms.md', content: '# Terms' },
        ]);
        expect(res.body._importSummary).toMatchObject({ filesProcessed: 3, filesFailed: 0 });
      }
    });

    it('reads a .skill file as a zip', async () => {
      const library = makeLibrary();
      const res = await importing(
        library,
        await archive({
          'SKILL.md': `---\nname: from-skill-file\ndescription: ${DESCRIPTION}\n---\n\nb`,
        }),
        'x.skill',
      );
      expect(res.status).toBe(201);
      expect(library.write.mock.calls[0][1]).toBe('from-skill-file');
    });

    it('refuses anything else with one sentence, and writes nothing', async () => {
      const library = makeLibrary();
      const text = await importing(library, Buffer.from('plain'), 'notes.txt');
      expect(text.status).toBe(400);
      expect(text.body).toEqual({ error: 'Only .md, .zip, and .skill files are allowed' });

      const script = await importing(
        library,
        await archive({
          'SKILL.md': `---\nname: a-skill\ndescription: ${DESCRIPTION}\n---\n\nb`,
          'scripts/run.py': 'print(1)',
        }),
        'a.zip',
      );
      expect(script.status).toBe(400);
      expect(script.body.error).toBe(
        'A skill here is its SKILL.md and the markdown files of its references/ folder, and this archive also holds "scripts/run.py".',
      );

      const deep = await importing(
        library,
        await archive({ 'SKILL.md': '---\nname: a-skill\n---\n', 'references/deeper/x.md': 'x' }),
        'a.zip',
      );
      expect(deep.status).toBe(400);

      expect(
        (await importing(library, await archive({ 'README.md': 'x' }), 'a.zip')).body.error,
      ).toBe('The archive must contain a SKILL.md file');
      expect((await importing(library, Buffer.from('not a zip'), 'a.zip')).body.error).toBe(
        'That archive is invalid or corrupt',
      );
      expect(library.write).not.toHaveBeenCalled();
    });

    it('refuses a name the person already has', async () => {
      const library = makeLibrary({ get: jest.fn(async () => ({ name: 'quote-checklist' })) });
      const res = await importing(
        library,
        Buffer.from(`---\nname: quote-checklist\ndescription: ${DESCRIPTION}\n---\n\nb`),
        'a.md',
      );
      expect(res.status).toBe(409);
      expect(library.write).not.toHaveBeenCalled();
    });
  });
});
